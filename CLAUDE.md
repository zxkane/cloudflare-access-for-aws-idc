# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

CDK project that creates a Cognito User Pool configured as an OIDC provider for Cloudflare Access, with automatic user synchronization to AWS Identity Center (IDC).

**Authentication Flow:**
```
AWS Identity Center (SAML SP) → Cloudflare Access (SAML IdP) → Cognito (OIDC Provider)
```

## Commands

```bash
# Build
npm run build

# Run unit tests (excludes e2e)
npm test

# Run E2E tests (requires deployed stack)
npm run test:e2e

# Synthesize CDK stack
npx cdk synth --context identityStoreId=<id> --context cloudflareTeamName=<name>

# Deploy
npm run deploy -- --context identityStoreId=<id> --context cloudflareTeamName=<name>

# Run single test file
npx jest test/lambda/pre-token-generation.test.ts
```

## Architecture

### CDK Stack (`lib/cognito-cloudflare-stack.ts`)
Creates:
- Cognito User Pool with email sign-in, self-signup disabled
- User Pool Client (confidential) with authorization code flow
- User Pool Domain for OAuth endpoints
- Pre Token Generation Lambda trigger (V2_0)
- Optional external OIDC provider federation

### Lambda Function (`lambda/pre-token-generation/index.ts`)
Triggered synchronously before tokens are generated. On each authentication:
1. Looks up user in Identity Store by email (`GetUserId`)
2. Creates user if not exists (`CreateUser`)
3. Adds `identity_store_user_id` claim to tokens

This ensures users exist in Identity Center before they can proceed with SAML-based AWS access.

## CDK Context Parameters

**Required:**
- `identityStoreId` - Identity Store ID (format: `d-xxxxxxxxxx`)
- `cloudflareTeamName` - Cloudflare Access team name

**Optional (all-or-nothing for external OIDC):**
- `externalOidcProviderName`
- `externalOidcClientId`
- `externalOidcClientSecret`
- `externalOidcIssuerUrl`

## Testing

- **Unit tests**: Use `aws-sdk-client-mock` for mocking AWS SDK clients
- **CDK tests**: Use `aws-cdk-lib/assertions` Template matching
- **E2E tests**: Require environment variables from stack outputs (`COGNITO_USER_POOL_ID`, `COGNITO_DOMAIN`)

**Lambda test pattern**: Set environment variables before imports since the handler reads `process.env` at module load time.
