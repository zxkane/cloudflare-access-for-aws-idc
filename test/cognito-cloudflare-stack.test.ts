import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { CognitoCloudflareStack } from '../lib/cognito-cloudflare-stack';

describe('CognitoCloudflareStack', () => {
  const defaultProps = {
    identityStoreId: 'd-1234567890',
    cloudflareTeamName: 'testteam',
    env: {
      account: '123456789012',
      region: 'ap-southeast-1',
    },
  };

  describe('User Pool', () => {
    it('should create User Pool with self sign-up disabled', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPool', {
        AdminCreateUserConfig: {
          AllowAdminCreateUserOnly: true,
        },
      });
    });

    it('should create User Pool with email as sign-in alias', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPool', {
        UsernameAttributes: ['email'],
        AutoVerifiedAttributes: ['email'],
      });
    });

    it('should create User Pool with password policy', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPool', {
        Policies: {
          PasswordPolicy: {
            MinimumLength: 12,
            RequireLowercase: true,
            RequireUppercase: true,
            RequireNumbers: true,
            RequireSymbols: true,
          },
        },
      });
    });
  });

  describe('User Pool Client', () => {
    it('should create App Client with client secret', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        GenerateSecret: true,
      });
    });

    it('should configure OAuth with authorization code grant', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        AllowedOAuthFlows: ['code'],
        AllowedOAuthFlowsUserPoolClient: true,
        AllowedOAuthScopes: ['openid', 'email', 'profile'],
      });
    });

    it('should configure Cloudflare callback URL', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        CallbackURLs: ['https://testteam.cloudflareaccess.com/cdn-cgi/access/callback'],
      });
    });

    it('should configure token validity', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      // CDK converts Duration to minutes in CloudFormation
      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        AccessTokenValidity: 60,  // 1 hour in minutes
        IdTokenValidity: 60,      // 1 hour in minutes
        RefreshTokenValidity: 43200,  // 30 days in minutes
        TokenValidityUnits: {
          AccessToken: 'minutes',
          IdToken: 'minutes',
          RefreshToken: 'minutes',
        },
      });
    });
  });

  describe('Lambda Function', () => {
    it('should create Pre Token Generation Lambda with Powertools config', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Lambda::Function', {
        Runtime: 'nodejs20.x',
        Timeout: 30,
        MemorySize: 256,
        Environment: {
          Variables: {
            IDENTITY_STORE_ID: 'd-1234567890',
            POWERTOOLS_SERVICE_NAME: 'cognito-idc-sync',
            POWERTOOLS_METRICS_NAMESPACE: 'CognitoIdcSync',
            LOG_LEVEL: 'INFO',
          },
        },
      });
    });

    it('should enable X-Ray tracing', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Lambda::Function', {
        TracingConfig: {
          Mode: 'Active',
        },
      });
    });

    it('should have IAM permissions for Identity Store', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::IAM::Policy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Action: [
                'identitystore:GetUserId',
                'identitystore:CreateUser',
              ],
              Effect: 'Allow',
              Resource: '*',
            }),
          ]),
        },
      });
    });
  });

  describe('User Pool Domain', () => {
    it('should create User Pool Domain', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);
    });
  });

  describe('Secrets Manager', () => {
    it('should store client secret in Secrets Manager', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::SecretsManager::Secret', {
        Description: 'Cognito User Pool Client Secret for Cloudflare Access',
      });
    });
  });

  describe('CloudWatch Alarms', () => {
    it('should create Lambda error alarm', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        MetricName: 'Errors',
        Namespace: 'AWS/Lambda',
        Statistic: 'Sum',
        Period: 300,
        Threshold: 1,
        EvaluationPeriods: 1,
        TreatMissingData: 'notBreaching',
      });
    });

    it('should create Lambda throttle alarm', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        MetricName: 'Throttles',
        Namespace: 'AWS/Lambda',
        Threshold: 1,
        TreatMissingData: 'notBreaching',
      });
    });

    it('should create Lambda duration alarm', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        MetricName: 'Duration',
        Namespace: 'AWS/Lambda',
        Threshold: 25000,
        EvaluationPeriods: 2,
        TreatMissingData: 'notBreaching',
      });
    });

    it('should create sync failure alarm', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::CloudWatch::Alarm', {
        MetricName: 'SyncFailure',
        Namespace: 'CognitoIdcSync',
        Threshold: 1,
        TreatMissingData: 'notBreaching',
      });
    });
  });

  describe('CloudWatch Dashboard', () => {
    it('should create operational dashboard', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      // Dashboard exists (name is auto-generated by CDK)
      template.resourceCountIs('AWS::CloudWatch::Dashboard', 1);
    });
  });

  describe('External OIDC Provider', () => {
    it('should create OIDC provider when configured', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', {
        ...defaultProps,
        externalOidcProvider: {
          providerName: 'Google',
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
          issuerUrl: 'https://accounts.google.com',
        },
      });
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPoolIdentityProvider', {
        ProviderName: 'Google',
        ProviderType: 'OIDC',
        ProviderDetails: {
          client_id: 'google-client-id',
          client_secret: 'google-client-secret',
          oidc_issuer: 'https://accounts.google.com',
          authorize_scopes: 'openid email profile',
        },
      });
    });

    it('should not create OIDC provider when not configured', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.resourceCountIs('AWS::Cognito::UserPoolIdentityProvider', 0);
    });

    it('should include external provider in supported identity providers', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', {
        ...defaultProps,
        externalOidcProvider: {
          providerName: 'Google',
          clientId: 'google-client-id',
          clientSecret: 'google-client-secret',
          issuerUrl: 'https://accounts.google.com',
        },
      });
      const template = Template.fromStack(stack);

      template.hasResourceProperties('AWS::Cognito::UserPoolClient', {
        SupportedIdentityProviders: ['COGNITO', 'Google'],
      });
    });
  });

  describe('Stack Outputs', () => {
    it('should output User Pool ID', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasOutput('UserPoolId', {});
    });

    it('should output User Pool Client ID', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasOutput('UserPoolClientId', {});
    });

    it('should output Client Secret ARN', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasOutput('ClientSecretArn', {});
    });

    it('should output OAuth endpoints', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasOutput('AuthorizationEndpoint', {});
      template.hasOutput('TokenEndpoint', {});
      template.hasOutput('JwksUri', {});
    });

    it('should output Dashboard URL', () => {
      const app = new cdk.App();
      const stack = new CognitoCloudflareStack(app, 'TestStack', defaultProps);
      const template = Template.fromStack(stack);

      template.hasOutput('DashboardUrl', {});
    });
  });
});
