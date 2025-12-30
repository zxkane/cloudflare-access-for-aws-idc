#!/usr/bin/env node
import 'source-map-support/register';
import * as cdk from 'aws-cdk-lib';
import { CognitoCloudflareStack } from '../lib/cognito-cloudflare-stack';

const app = new cdk.App();

// Get required context values
const identityStoreId = app.node.tryGetContext('identityStoreId');
const cloudflareTeamName = app.node.tryGetContext('cloudflareTeamName');

// Validate required context parameters
if (!identityStoreId) {
  throw new Error(
    'Context variable "identityStoreId" is required. ' +
    'Provide it via --context identityStoreId=<value> or in cdk.context.json'
  );
}

if (!cloudflareTeamName) {
  throw new Error(
    'Context variable "cloudflareTeamName" is required. ' +
    'Provide it via --context cloudflareTeamName=<value> or in cdk.context.json'
  );
}

// Get optional external OIDC provider context values
const externalOidcProviderName = app.node.tryGetContext('externalOidcProviderName');
const externalOidcClientId = app.node.tryGetContext('externalOidcClientId');
const externalOidcClientSecret = app.node.tryGetContext('externalOidcClientSecret');
const externalOidcIssuerUrl = app.node.tryGetContext('externalOidcIssuerUrl');

// Validate external OIDC provider configuration (all or nothing)
const hasExternalOidc = externalOidcProviderName || externalOidcClientId || externalOidcClientSecret || externalOidcIssuerUrl;
if (hasExternalOidc) {
  if (!externalOidcProviderName || !externalOidcClientId || !externalOidcClientSecret || !externalOidcIssuerUrl) {
    throw new Error(
      'When configuring external OIDC provider, all parameters are required: ' +
      'externalOidcProviderName, externalOidcClientId, externalOidcClientSecret, externalOidcIssuerUrl'
    );
  }
}

new CognitoCloudflareStack(app, 'CognitoCloudflareIdcStack', {
  identityStoreId,
  cloudflareTeamName,
  externalOidcProvider: hasExternalOidc ? {
    providerName: externalOidcProviderName,
    clientId: externalOidcClientId,
    clientSecret: externalOidcClientSecret,
    issuerUrl: externalOidcIssuerUrl,
  } : undefined,
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION,
  },
});

app.synth();
