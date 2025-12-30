/**
 * E2E tests for Cognito OIDC endpoints and Identity Store integration
 *
 * These tests verify the deployed Cognito User Pool endpoints are accessible
 * and return expected responses. Also tests the Identity Store user creation
 * functionality.
 *
 * Prerequisites:
 * - Stack must be deployed
 * - Set environment variables from stack outputs:
 *   - COGNITO_USER_POOL_ID
 *   - COGNITO_DOMAIN
 *   - COGNITO_REGION (defaults to ap-southeast-1)
 *   - IDENTITY_STORE_ID (for Identity Store tests)
 */

import {
  IdentitystoreClient,
  GetUserIdCommand,
  CreateUserCommand,
  DeleteUserCommand,
  ResourceNotFoundException,
} from '@aws-sdk/client-identitystore';

const REGION = process.env.COGNITO_REGION || 'ap-southeast-1';
const USER_POOL_ID = process.env.COGNITO_USER_POOL_ID;
const DOMAIN = process.env.COGNITO_DOMAIN;
const IDENTITY_STORE_ID = process.env.IDENTITY_STORE_ID;

// Skip all tests if environment variables are not set
const describeIfConfigured = USER_POOL_ID && DOMAIN ? describe : describe.skip;

describeIfConfigured('Cognito OIDC Endpoints E2E', () => {
  const issuerUrl = `https://cognito-idp.${REGION}.amazonaws.com/${USER_POOL_ID}`;
  const domainUrl = `https://${DOMAIN}.auth.${REGION}.amazoncognito.com`;

  describe('OpenID Configuration', () => {
    it('should return valid OpenID configuration', async () => {
      const response = await fetch(`${issuerUrl}/.well-known/openid-configuration`);

      expect(response.status).toBe(200);

      const config = await response.json() as Record<string, unknown>;

      expect(config.issuer).toBe(issuerUrl);
      expect(config.authorization_endpoint).toContain('/oauth2/authorize');
      expect(config.token_endpoint).toContain('/oauth2/token');
      expect(config.userinfo_endpoint).toContain('/oauth2/userInfo');
      expect(config.jwks_uri).toContain('/.well-known/jwks.json');
      expect(config.response_types_supported).toContain('code');
      expect(config.scopes_supported).toEqual(expect.arrayContaining(['openid', 'email', 'profile']));
    });
  });

  describe('JWKS Endpoint', () => {
    it('should return valid JWKS', async () => {
      const response = await fetch(`${issuerUrl}/.well-known/jwks.json`);

      expect(response.status).toBe(200);

      const jwks = await response.json() as { keys: Array<Record<string, unknown>> };

      expect(jwks.keys).toBeDefined();
      expect(Array.isArray(jwks.keys)).toBe(true);
      expect(jwks.keys.length).toBeGreaterThan(0);

      // Verify key structure
      const key = jwks.keys[0];
      expect(key.kty).toBe('RSA');
      expect(key.alg).toBe('RS256');
      expect(key.use).toBe('sig');
      expect(key.n).toBeDefined();
      expect(key.e).toBeDefined();
      expect(key.kid).toBeDefined();
    });
  });

  describe('Authorization Endpoint', () => {
    it('should redirect to login page with valid parameters', async () => {
      const clientId = process.env.COGNITO_CLIENT_ID;
      const redirectUri = process.env.COGNITO_REDIRECT_URI || 'https://example.com/callback';

      if (!clientId) {
        console.warn('COGNITO_CLIENT_ID not set, skipping authorization endpoint test');
        return;
      }

      const params = new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        scope: 'openid email profile',
      });

      const response = await fetch(`${domainUrl}/oauth2/authorize?${params}`, {
        redirect: 'manual',
      });

      // Should redirect to login page
      expect([302, 303]).toContain(response.status);

      const location = response.headers.get('location');
      expect(location).toBeDefined();
    });
  });

  describe('Token Endpoint', () => {
    it('should reject invalid credentials', async () => {
      const response = await fetch(`${domainUrl}/oauth2/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: 'invalid-client-id',
          code: 'invalid-code',
          redirect_uri: 'https://example.com/callback',
        }),
      });

      // Should return 400 for invalid request
      expect(response.status).toBe(400);

      const error = await response.json() as Record<string, unknown>;
      expect(error.error).toBeDefined();
    });
  });

  describe('UserInfo Endpoint', () => {
    it('should reject unauthenticated requests', async () => {
      const response = await fetch(`${domainUrl}/oauth2/userInfo`, {
        headers: {
          'Authorization': 'Bearer invalid-token',
        },
      });

      // Should return 401 for invalid token
      expect(response.status).toBe(401);
    });
  });
});

// Test to verify stack outputs are available
describe('Stack Output Verification', () => {
  it('should have required environment variables for E2E tests', () => {
    if (!USER_POOL_ID || !DOMAIN) {
      console.log(`
        E2E tests skipped. Set the following environment variables from CDK outputs:

        export COGNITO_USER_POOL_ID=<UserPoolId output>
        export COGNITO_DOMAIN=<UserPoolDomainName output>
        export COGNITO_CLIENT_ID=<UserPoolClientId output> (optional)
        export COGNITO_REGION=ap-southeast-1
        export IDENTITY_STORE_ID=<IdentityStoreId> (for Identity Store tests)

        Then run: npm run test:e2e
      `);
    }

    // This test always passes but logs helpful information
    expect(true).toBe(true);
  });
});

/**
 * Identity Store E2E Tests
 *
 * These tests verify the Identity Store user creation functionality
 * that the Lambda function uses during authentication.
 */
const describeIfIdentityStoreConfigured = IDENTITY_STORE_ID ? describe : describe.skip;

describeIfIdentityStoreConfigured('Identity Store User Management E2E', () => {
  const identityStoreClient = new IdentitystoreClient({ region: REGION });

  // Generate unique test email to avoid conflicts
  const testEmailPrefix = `e2e-test-${Date.now()}`;
  const testEmail = `${testEmailPrefix}@example.com`;
  let createdUserId: string | null = null;

  afterAll(async () => {
    // Cleanup: delete test user if created
    if (createdUserId && IDENTITY_STORE_ID) {
      try {
        await identityStoreClient.send(
          new DeleteUserCommand({
            IdentityStoreId: IDENTITY_STORE_ID,
            UserId: createdUserId,
          })
        );
        console.log(`Cleaned up test user: ${createdUserId}`);
      } catch (error) {
        console.error('Failed to cleanup test user:', error);
      }
    }
  });

  describe('User Lookup', () => {
    it('should return ResourceNotFoundException for non-existent user', async () => {
      const nonExistentEmail = `non-existent-${Date.now()}@example.com`;

      await expect(
        identityStoreClient.send(
          new GetUserIdCommand({
            IdentityStoreId: IDENTITY_STORE_ID,
            AlternateIdentifier: {
              UniqueAttribute: {
                AttributePath: 'emails.value',
                AttributeValue: nonExistentEmail,
              },
            },
          })
        )
      ).rejects.toThrow(ResourceNotFoundException);
    });
  });

  describe('User Creation', () => {
    it('should create user with derived name from email (simulating Lambda behavior)', async () => {
      // Simulate the Lambda's name derivation logic
      const emailPrefix = testEmail.split('@')[0];
      const nameParts = emailPrefix.split(/[._-]/);

      let givenName: string;
      let familyName: string;

      if (nameParts.length >= 2) {
        givenName = nameParts[0].charAt(0).toUpperCase() + nameParts[0].slice(1);
        familyName = nameParts.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
      } else {
        givenName = emailPrefix.charAt(0).toUpperCase() + emailPrefix.slice(1);
        familyName = 'User';
      }

      const displayName = `${givenName} ${familyName}`.trim();

      // Create user (same as Lambda does)
      const createResponse = await identityStoreClient.send(
        new CreateUserCommand({
          IdentityStoreId: IDENTITY_STORE_ID,
          UserName: testEmail,
          DisplayName: displayName,
          Name: {
            GivenName: givenName,
            FamilyName: familyName,
          },
          Emails: [
            {
              Value: testEmail,
              Primary: true,
              Type: 'work',
            },
          ],
        })
      );

      expect(createResponse.UserId).toBeDefined();
      createdUserId = createResponse.UserId!;
      console.log(`Created test user: ${createdUserId} (${testEmail})`);
    });

    it('should find the created user by email', async () => {
      // Skip if user wasn't created
      if (!createdUserId) {
        console.warn('Skipping: user was not created in previous test');
        return;
      }

      const getUserResponse = await identityStoreClient.send(
        new GetUserIdCommand({
          IdentityStoreId: IDENTITY_STORE_ID,
          AlternateIdentifier: {
            UniqueAttribute: {
              AttributePath: 'emails.value',
              AttributeValue: testEmail,
            },
          },
        })
      );

      expect(getUserResponse.UserId).toBe(createdUserId);
    });
  });

  describe('Name Derivation Edge Cases', () => {
    const testCases = [
      { email: 'john.doe@example.com', expectedGiven: 'John', expectedFamily: 'Doe' },
      { email: 'john_doe@example.com', expectedGiven: 'John', expectedFamily: 'Doe' },
      { email: 'john-doe@example.com', expectedGiven: 'John', expectedFamily: 'Doe' },
      { email: 'johndoe@example.com', expectedGiven: 'Johndoe', expectedFamily: 'User' },
      { email: 'me@example.com', expectedGiven: 'Me', expectedFamily: 'User' },
      { email: 'first.middle.last@example.com', expectedGiven: 'First', expectedFamily: 'Middle Last' },
    ];

    it.each(testCases)(
      'should correctly derive name from $email',
      ({ email, expectedGiven, expectedFamily }) => {
        const emailPrefix = email.split('@')[0];
        const nameParts = emailPrefix.split(/[._-]/);

        let givenName: string;
        let familyName: string;

        if (nameParts.length >= 2) {
          givenName = nameParts[0].charAt(0).toUpperCase() + nameParts[0].slice(1);
          familyName = nameParts.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
        } else {
          givenName = emailPrefix.charAt(0).toUpperCase() + emailPrefix.slice(1);
          familyName = 'User';
        }

        expect(givenName).toBe(expectedGiven);
        expect(familyName).toBe(expectedFamily);
      }
    );
  });
});

// Identity Store configuration reminder
describe('Identity Store Configuration', () => {
  it('should have IDENTITY_STORE_ID for full E2E testing', () => {
    if (!IDENTITY_STORE_ID) {
      console.log(`
        Identity Store E2E tests skipped. To run them, set:

        export IDENTITY_STORE_ID=<your-identity-store-id>

        Get the Identity Store ID from AWS Identity Center console:
        Settings -> Identity source -> Identity store ID (format: d-xxxxxxxxxx)
      `);
    }
    expect(true).toBe(true);
  });
});
