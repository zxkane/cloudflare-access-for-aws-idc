# Cloudflare Access for AWS Identity Center

Use [Cloudflare Access](https://www.cloudflare.com/products/zero-trust/access/) as a SAML Identity Provider for [AWS Identity Center](https://aws.amazon.com/iam/identity-center/) with automatic user provisioning.

## Overview

This AWS CDK project creates infrastructure that enables Cloudflare Access to act as a SAML IdP for AWS Identity Center. It uses Amazon Cognito as an OIDC bridge and automatically provisions users in AWS Identity Center on first login.

### Architecture

```
┌─────────────────────┐     SAML      ┌─────────────────────┐     OIDC      ┌─────────────────────┐
│  AWS Identity       │◄──────────────│  Cloudflare         │◄──────────────│  Amazon Cognito     │
│  Center (SSO)       │               │  Access             │               │  User Pool          │
│                     │               │                     │               │                     │
│  - SAML SP          │               │  - SAML IdP         │               │  - OIDC Provider    │
│  - Permission Sets  │               │  - Zero Trust       │               │  - User Directory   │
│  - AWS Accounts     │               │  - Access Policies  │               │  - Pre-Token Lambda │
└─────────────────────┘               └─────────────────────┘               └──────────┬──────────┘
                                                                                       │
                                                                                       │ Sync
                                                                                       ▼
                                                                            ┌─────────────────────┐
                                                                            │  AWS Identity Store │
                                                                            │                     │
                                                                            │  - User Provisioning│
                                                                            │  - JIT Creation     │
                                                                            └─────────────────────┘
```

### Authentication Flow

1. User accesses AWS access portal or an AWS application
2. AWS Identity Center redirects to Cloudflare Access (SAML IdP)
3. Cloudflare Access authenticates user via Cognito (OIDC)
4. Cognito's Pre-Token Lambda creates user in Identity Store if not exists
5. Tokens returned with `identity_store_user_id` claim
6. Cloudflare sends SAML assertion to AWS Identity Center
7. User gains access to AWS resources based on permission sets

## Features

- **Just-In-Time User Provisioning**: Users are automatically created in AWS Identity Center on first login
- **Zero Trust Integration**: Leverage Cloudflare Access policies for AWS access
- **Serverless**: Fully serverless architecture using Lambda and Cognito
- **Observable**: Built-in CloudWatch dashboards and alarms
- **Secure**: Secrets stored in AWS Secrets Manager, least-privilege IAM

## Prerequisites

- AWS Account with Identity Center enabled
- Cloudflare account with Access (Zero Trust)
- Node.js 18+ and npm
- AWS CLI configured with appropriate credentials

## Installation

```bash
# Clone the repository
git clone https://github.com/zxkane/cloudflare-access-for-aws-idc.git
cd cloudflare-access-for-aws-idc

# Install dependencies
npm install

# Build the project
npm run build
```

## Configuration

### Required CDK Context Parameters

| Parameter | Description | Example |
|-----------|-------------|---------|
| `identityStoreId` | AWS Identity Store ID | `d-1234567890` |
| `cloudflareTeamName` | Your Cloudflare Access team name | `mycompany` |

### Optional: External OIDC Provider

To federate Cognito with an external OIDC provider (e.g., Google, Okta), provide all of these:

| Parameter | Description |
|-----------|-------------|
| `externalOidcProviderName` | Display name for the provider |
| `externalOidcClientId` | OAuth client ID |
| `externalOidcClientSecret` | OAuth client secret |
| `externalOidcIssuerUrl` | OIDC issuer URL |

### Finding Your Identity Store ID

```bash
aws sso-admin list-instances --query 'Instances[0].IdentityStoreId' --output text
```

## Deployment

```bash
# Synthesize CloudFormation template
npx cdk synth \
  --context identityStoreId=<your-identity-store-id> \
  --context cloudflareTeamName=<your-team-name>

# Deploy the stack
npx cdk deploy \
  --context identityStoreId=<your-identity-store-id> \
  --context cloudflareTeamName=<your-team-name>
```

### Stack Outputs

After deployment, note these outputs for Cloudflare configuration:

| Output | Description |
|--------|-------------|
| `CognitoIssuerUrl` | OIDC Issuer URL |
| `AuthorizationEndpoint` | OAuth authorization endpoint |
| `TokenEndpoint` | OAuth token endpoint |
| `JwksUri` | JSON Web Key Set URI |
| `UserPoolClientId` | Cognito client ID |
| `ClientSecretArn` | ARN of client secret in Secrets Manager |
| `CloudflareCallbackUrl` | Callback URL to configure in Cloudflare |

## Cloudflare Access Setup

### 1. Add OIDC Identity Provider

In Cloudflare Zero Trust dashboard:

1. Go to **Settings** > **Authentication** > **Login methods**
2. Click **Add new** > **OpenID Connect**
3. Configure:
   - **Name**: AWS Cognito (or your preference)
   - **App ID**: `<UserPoolClientId>` from stack outputs
   - **Client Secret**: Retrieve from Secrets Manager using `ClientSecretArn`
   - **Auth URL**: `<AuthorizationEndpoint>` from stack outputs
   - **Token URL**: `<TokenEndpoint>` from stack outputs
   - **Certificate URL**: `<JwksUri>` from stack outputs
   - **Scopes**: `openid email profile`
4. Save the configuration

### 2. Create SAML Application for AWS

1. Go to **Access** > **Applications** > **Add an application**
2. Select **SaaS** > **AWS**
3. Configure SAML settings:
   - **Entity ID**: `urn:amazon:webservices`
   - **ACS URL**: Get from AWS Identity Center external IdP settings
   - **Name ID Format**: Email
4. Configure attribute mappings as needed
5. Assign access policies

## AWS Identity Center Setup

### 1. Configure External Identity Provider

1. Open AWS Identity Center console
2. Go to **Settings** > **Identity source** > **Actions** > **Change identity source**
3. Select **External identity provider**
4. Download the AWS metadata or note:
   - **AWS SSO ACS URL**
   - **AWS SSO Issuer URL**
5. Upload Cloudflare's SAML metadata or configure manually
6. Complete the configuration

### 2. Create Permission Sets

Create permission sets to define what AWS access authenticated users will have.

## Testing

```bash
# Run unit tests
npm test

# Run E2E tests (requires deployed stack)
export COGNITO_USER_POOL_ID=<user-pool-id>
export COGNITO_DOMAIN=<user-pool-domain>
export IDENTITY_STORE_ID=<identity-store-id>
npm run test:e2e
```

## Monitoring

The stack creates a CloudWatch dashboard with:

- Lambda invocation metrics
- Error rates and sync failures
- Throttling alerts
- User sync success/failure counts

Access the dashboard URL from the `DashboardUrl` stack output.

### Alarms

| Alarm | Threshold | Description |
|-------|-----------|-------------|
| Lambda Errors | > 0 in 5 min | Any Lambda execution errors |
| Lambda Throttles | > 0 in 5 min | Lambda throttling events |
| Sync Failures | > 5 in 5 min | Identity Store sync failures |

## Troubleshooting

### User Login Fails with "Looks like this code isn't right"

This usually means the user's `UserName` in Identity Store doesn't match the SAML NameID (email). Users created manually may have mismatched usernames. Delete the user in Identity Center and let the Lambda recreate them on next login.

### Lambda Times Out

The Lambda has a 30-second timeout. If Identity Store API calls are slow, consider:
- Checking AWS service health
- Reviewing CloudWatch logs for specific errors

### User Not Created in Identity Store

Check CloudWatch Logs for the Pre-Token Generation Lambda. Common issues:
- Missing IAM permissions
- Invalid Identity Store ID
- API rate limiting

### Session Expires After ~24 Hours

By default, Cloudflare Access sessions expire after **24 hours**, requiring users to re-authenticate. This is independent of Cognito token lifetimes.

**Token Lifetimes in This Solution:**

| Component | Token Type | Lifetime |
|-----------|------------|----------|
| Cognito | Access Token | 1 hour |
| Cognito | ID Token | 1 hour |
| Cognito | Refresh Token | 30 days |
| Cloudflare Access | Session | 24 hours (default) |

The Cloudflare Access session duration is typically the limiting factor. To extend session duration:

**Global Setting:**
1. Go to Cloudflare Zero Trust Dashboard
2. Navigate to **Settings** > **Authentication** > **Session duration**
3. Select your preferred duration (15 minutes to 1 month)

**Per-Application Setting:**
1. Go to **Access** > **Applications**
2. Select your AWS application
3. Click **Configure**
4. Adjust **Session Duration** as needed

**Per-Policy Setting:**
1. Go to **Access** > **Applications** > [Your App] > **Policies**
2. Select the policy to modify
3. Adjust **Session Duration** for specific user groups

> **Security Note**: Longer session durations reduce authentication friction but increase risk if a session is compromised. Choose a balance appropriate for your security requirements.

## Project Structure

```
.
├── bin/
│   └── app.ts                 # CDK app entry point
├── lib/
│   └── cognito-cloudflare-stack.ts  # Main CDK stack
├── lambda/
│   └── pre-token-generation/
│       └── index.ts           # User sync Lambda
├── test/
│   ├── cognito-cloudflare-stack.test.ts  # CDK tests
│   ├── lambda/
│   │   └── pre-token-generation.test.ts  # Lambda unit tests
│   └── e2e/
│       └── cognito-endpoints.test.ts     # E2E tests
├── CLAUDE.md                  # AI assistant guidelines
├── cdk.json                   # CDK configuration
└── package.json
```

## Security Considerations

- **Secrets**: Client secrets are stored in AWS Secrets Manager
- **IAM**: Lambda uses least-privilege permissions (only `GetUserId` and `CreateUser`)
- **User Pool**: Self-signup disabled, admin-only user creation
- **OAuth**: Only authorization code flow enabled (no implicit grant)
- **Tracing**: X-Ray tracing enabled for debugging

## License

MIT License - see [LICENSE](LICENSE) for details.

## Contributing

Contributions are welcome! Please read our contributing guidelines and submit pull requests.

## Related Resources

- [AWS Identity Center Documentation](https://docs.aws.amazon.com/singlesignon/)
- [Cloudflare Access Documentation](https://developers.cloudflare.com/cloudflare-one/policies/access/)
- [Amazon Cognito Documentation](https://docs.aws.amazon.com/cognito/)
- [AWS CDK Documentation](https://docs.aws.amazon.com/cdk/)
