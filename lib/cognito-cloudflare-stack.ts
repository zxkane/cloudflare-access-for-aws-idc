import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import * as path from 'path';

export interface ExternalOidcProviderConfig {
  providerName: string;
  clientId: string;
  clientSecret: string;
  issuerUrl: string;
}

export interface CognitoCloudflareStackProps extends cdk.StackProps {
  identityStoreId: string;
  cloudflareTeamName: string;
  externalOidcProvider?: ExternalOidcProviderConfig;
}

export class CognitoCloudflareStack extends cdk.Stack {
  public readonly userPool: cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly userPoolDomain: cognito.UserPoolDomain;
  public readonly clientSecretSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: CognitoCloudflareStackProps) {
    super(scope, id, props);

    const { identityStoreId, cloudflareTeamName, externalOidcProvider } = props;

    // Cloudflare Access callback URL
    const cloudflareCallbackUrl = `https://${cloudflareTeamName}.cloudflareaccess.com/cdn-cgi/access/callback`;

    // Create the Pre Token Generation Lambda function with Powertools
    const preTokenGenerationFn = new NodejsFunction(this, 'PreTokenGenerationFn', {
      entry: path.join(__dirname, '../lambda/pre-token-generation/index.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      tracing: lambda.Tracing.ACTIVE, // Enable X-Ray tracing
      environment: {
        IDENTITY_STORE_ID: identityStoreId,
        // Powertools configuration
        POWERTOOLS_SERVICE_NAME: 'cognito-idc-sync',
        POWERTOOLS_METRICS_NAMESPACE: 'CognitoIdcSync',
        LOG_LEVEL: 'INFO',
      },
      bundling: {
        minify: true,
        sourceMap: true,
        // Exclude AWS SDK v3 from bundle (available in Lambda runtime)
        externalModules: ['@aws-sdk/*'],
      },
    });

    // Grant Lambda permissions to call Identity Store APIs
    preTokenGenerationFn.addToRolePolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          'identitystore:GetUserId',
          'identitystore:CreateUser',
        ],
        resources: ['*'], // Identity Store does not support resource-level permissions
      })
    );

    // Create the Cognito User Pool
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      selfSignUpEnabled: false, // Admin creates users only
      signInAliases: {
        email: true,
      },
      autoVerify: {
        email: true,
      },
      standardAttributes: {
        email: {
          required: true,
          mutable: true,
        },
        givenName: {
          required: false,
          mutable: true,
        },
        familyName: {
          required: false,
          mutable: true,
        },
      },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
      },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // Change for production
    });

    // Add the Pre Token Generation trigger (V2_0 for advanced features)
    this.userPool.addTrigger(
      cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
      preTokenGenerationFn,
      cognito.LambdaVersion.V2_0
    );

    // Create User Pool Domain (required for OAuth)
    // Domain prefix must: be lowercase, only alphanumeric and hyphens, not start/end with hyphen, globally unique
    const sanitizedTeamName = cloudflareTeamName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const uniqueSuffix = cdk.Names.uniqueId(this).toLowerCase().replace(/[^a-z0-9]/g, '').slice(-8);
    const domainPrefix = `${sanitizedTeamName}-auth-${uniqueSuffix}`;
    this.userPoolDomain = this.userPool.addDomain('UserPoolDomain', {
      cognitoDomain: {
        domainPrefix,
      },
    });

    // Configure external OIDC provider if provided
    let supportedIdentityProviders: cognito.UserPoolClientIdentityProvider[] = [
      cognito.UserPoolClientIdentityProvider.COGNITO,
    ];

    if (externalOidcProvider) {
      const oidcProvider = new cognito.UserPoolIdentityProviderOidc(this, 'ExternalOidcProvider', {
        userPool: this.userPool,
        name: externalOidcProvider.providerName,
        clientId: externalOidcProvider.clientId,
        clientSecret: externalOidcProvider.clientSecret,
        issuerUrl: externalOidcProvider.issuerUrl,
        scopes: ['openid', 'email', 'profile'],
        attributeMapping: {
          email: cognito.ProviderAttribute.other('email'),
          givenName: cognito.ProviderAttribute.other('given_name'),
          familyName: cognito.ProviderAttribute.other('family_name'),
        },
      });

      supportedIdentityProviders.push(
        cognito.UserPoolClientIdentityProvider.custom(externalOidcProvider.providerName)
      );

      // Ensure provider is created before client
      this.userPoolClient = this.userPool.addClient('CloudflareAccessClient', {
        generateSecret: true, // Required for confidential clients
        oAuth: {
          flows: {
            authorizationCodeGrant: true,
            implicitCodeGrant: false,
            clientCredentials: false,
          },
          scopes: [
            cognito.OAuthScope.OPENID,
            cognito.OAuthScope.EMAIL,
            cognito.OAuthScope.PROFILE,
          ],
          callbackUrls: [cloudflareCallbackUrl],
          logoutUrls: [`https://${cloudflareTeamName}.cloudflareaccess.com`],
        },
        supportedIdentityProviders,
        authFlows: {
          userPassword: true,
          userSrp: true,
        },
        preventUserExistenceErrors: true,
        accessTokenValidity: cdk.Duration.hours(1),
        idTokenValidity: cdk.Duration.hours(1),
        refreshTokenValidity: cdk.Duration.days(30),
      });

      this.userPoolClient.node.addDependency(oidcProvider);
    } else {
      // Create the App Client without external provider
      this.userPoolClient = this.userPool.addClient('CloudflareAccessClient', {
        generateSecret: true,
        oAuth: {
          flows: {
            authorizationCodeGrant: true,
            implicitCodeGrant: false,
            clientCredentials: false,
          },
          scopes: [
            cognito.OAuthScope.OPENID,
            cognito.OAuthScope.EMAIL,
            cognito.OAuthScope.PROFILE,
          ],
          callbackUrls: [cloudflareCallbackUrl],
          logoutUrls: [`https://${cloudflareTeamName}.cloudflareaccess.com`],
        },
        supportedIdentityProviders,
        authFlows: {
          userPassword: true,
          userSrp: true,
        },
        preventUserExistenceErrors: true,
        accessTokenValidity: cdk.Duration.hours(1),
        idTokenValidity: cdk.Duration.hours(1),
        refreshTokenValidity: cdk.Duration.days(30),
      });
    }

    // Store client secret in Secrets Manager for secure access
    this.clientSecretSecret = new secretsmanager.Secret(this, 'ClientSecretSecret', {
      description: 'Cognito User Pool Client Secret for Cloudflare Access',
      secretStringValue: this.userPoolClient.userPoolClientSecret,
    });

    // ==================== CloudWatch Alarms ====================

    // Alarm for Lambda errors
    const lambdaErrorAlarm = new cloudwatch.Alarm(this, 'LambdaErrorAlarm', {
      metric: preTokenGenerationFn.metricErrors({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      alarmDescription: 'Pre Token Generation Lambda function errors',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Alarm for Lambda throttles
    const lambdaThrottleAlarm = new cloudwatch.Alarm(this, 'LambdaThrottleAlarm', {
      metric: preTokenGenerationFn.metricThrottles({
        period: cdk.Duration.minutes(5),
        statistic: 'Sum',
      }),
      threshold: 1,
      evaluationPeriods: 1,
      alarmDescription: 'Pre Token Generation Lambda function throttled',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Alarm for Lambda duration (approaching timeout)
    const lambdaDurationAlarm = new cloudwatch.Alarm(this, 'LambdaDurationAlarm', {
      metric: preTokenGenerationFn.metricDuration({
        period: cdk.Duration.minutes(5),
        statistic: 'p99',
      }),
      threshold: 25000, // 25 seconds (timeout is 30s)
      evaluationPeriods: 2,
      alarmDescription: 'Pre Token Generation Lambda duration approaching timeout',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // Custom metric alarm for sync failures
    const syncFailureAlarm = new cloudwatch.Alarm(this, 'SyncFailureAlarm', {
      metric: new cloudwatch.Metric({
        namespace: 'CognitoIdcSync',
        metricName: 'SyncFailure',
        statistic: 'Sum',
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      evaluationPeriods: 1,
      alarmDescription: 'Identity Store user sync failures detected',
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // ==================== CloudWatch Dashboard ====================

    const dashboard = new cloudwatch.Dashboard(this, 'OperationalDashboard');

    dashboard.addWidgets(
      new cloudwatch.TextWidget({
        markdown: '# Cognito IDC Sync Operations',
        width: 24,
        height: 1,
      })
    );

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Lambda Invocations & Errors',
        left: [
          preTokenGenerationFn.metricInvocations({ period: cdk.Duration.minutes(1) }),
          preTokenGenerationFn.metricErrors({ period: cdk.Duration.minutes(1) }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Lambda Duration',
        left: [
          preTokenGenerationFn.metricDuration({ statistic: 'avg', period: cdk.Duration.minutes(1) }),
          preTokenGenerationFn.metricDuration({ statistic: 'p99', period: cdk.Duration.minutes(1) }),
        ],
        width: 12,
        height: 6,
      })
    );

    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Sync Metrics',
        left: [
          new cloudwatch.Metric({
            namespace: 'CognitoIdcSync',
            metricName: 'SyncSuccess',
            statistic: 'Sum',
            period: cdk.Duration.minutes(1),
          }),
          new cloudwatch.Metric({
            namespace: 'CognitoIdcSync',
            metricName: 'SyncFailure',
            statistic: 'Sum',
            period: cdk.Duration.minutes(1),
          }),
          new cloudwatch.Metric({
            namespace: 'CognitoIdcSync',
            metricName: 'UserCreated',
            statistic: 'Sum',
            period: cdk.Duration.minutes(1),
          }),
        ],
        width: 12,
        height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Conflict & Skip Metrics',
        left: [
          new cloudwatch.Metric({
            namespace: 'CognitoIdcSync',
            metricName: 'UserCreationConflict',
            statistic: 'Sum',
            period: cdk.Duration.minutes(1),
          }),
          new cloudwatch.Metric({
            namespace: 'CognitoIdcSync',
            metricName: 'SkippedNoEmail',
            statistic: 'Sum',
            period: cdk.Duration.minutes(1),
          }),
        ],
        width: 12,
        height: 6,
      })
    );

    dashboard.addWidgets(
      new cloudwatch.AlarmStatusWidget({
        title: 'Alarm Status',
        alarms: [lambdaErrorAlarm, lambdaThrottleAlarm, lambdaDurationAlarm, syncFailureAlarm],
        width: 24,
        height: 3,
      })
    );

    // ==================== Stack Outputs ====================

    new cdk.CfnOutput(this, 'UserPoolId', {
      value: this.userPool.userPoolId,
      description: 'Cognito User Pool ID',
    });

    new cdk.CfnOutput(this, 'UserPoolClientId', {
      value: this.userPoolClient.userPoolClientId,
      description: 'Cognito User Pool Client ID (App Client ID)',
    });

    new cdk.CfnOutput(this, 'ClientSecretArn', {
      value: this.clientSecretSecret.secretArn,
      description: 'ARN of the Secrets Manager secret containing the client secret',
    });

    new cdk.CfnOutput(this, 'UserPoolDomainName', {
      value: this.userPoolDomain.domainName,
      description: 'Cognito User Pool Domain Prefix',
    });

    new cdk.CfnOutput(this, 'CognitoIssuerUrl', {
      value: `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}`,
      description: 'OIDC Issuer URL for Cloudflare Access',
    });

    new cdk.CfnOutput(this, 'AuthorizationEndpoint', {
      value: `https://${this.userPoolDomain.domainName}.auth.${this.region}.amazoncognito.com/oauth2/authorize`,
      description: 'Authorization Endpoint for Cloudflare Access',
    });

    new cdk.CfnOutput(this, 'TokenEndpoint', {
      value: `https://${this.userPoolDomain.domainName}.auth.${this.region}.amazoncognito.com/oauth2/token`,
      description: 'Token Endpoint for Cloudflare Access',
    });

    new cdk.CfnOutput(this, 'JwksUri', {
      value: `https://cognito-idp.${this.region}.amazonaws.com/${this.userPool.userPoolId}/.well-known/jwks.json`,
      description: 'JWKS URI for Cloudflare Access',
    });

    new cdk.CfnOutput(this, 'CloudflareCallbackUrl', {
      value: cloudflareCallbackUrl,
      description: 'Callback URL configured for Cloudflare Access',
    });

    new cdk.CfnOutput(this, 'DashboardUrl', {
      value: `https://${this.region}.console.aws.amazon.com/cloudwatch/home?region=${this.region}#dashboards:name=${id}-Operations`,
      description: 'CloudWatch Dashboard URL',
    });
  }
}
