// Set environment variables BEFORE any imports
const IDENTITY_STORE_ID = 'd-1234567890';
process.env.IDENTITY_STORE_ID = IDENTITY_STORE_ID;
process.env.POWERTOOLS_SERVICE_NAME = 'cognito-idc-sync-test';
process.env.POWERTOOLS_METRICS_NAMESPACE = 'CognitoIdcSync/Test';
process.env.LOG_LEVEL = 'WARN'; // Reduce noise in tests

// Mock Powertools modules before importing handler
jest.mock('@aws-lambda-powertools/logger', () => ({
  Logger: jest.fn().mockImplementation(() => ({
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    appendKeys: jest.fn(),
  })),
}));

jest.mock('@aws-lambda-powertools/tracer', () => ({
  Tracer: jest.fn().mockImplementation(() => ({
    captureAWSv3Client: jest.fn((client) => client),
    getSegment: jest.fn(() => ({
      addNewSubsegment: jest.fn(() => ({
        addAnnotation: jest.fn(),
        addError: jest.fn(),
        close: jest.fn(),
      })),
    })),
    annotateColdStart: jest.fn(),
    addServiceNameAnnotation: jest.fn(),
  })),
}));

jest.mock('@aws-lambda-powertools/metrics', () => ({
  Metrics: jest.fn().mockImplementation(() => ({
    addMetric: jest.fn(),
    publishStoredMetrics: jest.fn(),
  })),
  MetricUnit: {
    Count: 'Count',
  },
}));

import {
  IdentitystoreClient,
  GetUserIdCommand,
  CreateUserCommand,
  ResourceNotFoundException,
  ConflictException,
} from '@aws-sdk/client-identitystore';
import { mockClient } from 'aws-sdk-client-mock';

// Must mock before importing handler
const identityStoreMock = mockClient(IdentitystoreClient);

// Import handler after mock setup
import { handler, PreTokenGenerationV2Event } from '../../lambda/pre-token-generation/index';

describe('Pre Token Generation Lambda', () => {
  beforeEach(() => {
    identityStoreMock.reset();
  });

  const createMockEvent = (overrides: Partial<PreTokenGenerationV2Event> = {}): PreTokenGenerationV2Event => ({
    version: '2',
    triggerSource: 'TokenGeneration_Authentication',
    region: 'ap-southeast-1',
    userPoolId: 'ap-southeast-1_test',
    userName: 'test-user',
    callerContext: {
      awsSdkVersion: '3.0.0',
      clientId: 'test-client-id',
    },
    request: {
      userAttributes: {
        email: 'test@example.com',
        given_name: 'Test',
        family_name: 'User',
        sub: 'test-sub-123',
      },
      groupConfiguration: {},
      scopes: ['openid', 'email', 'profile'],
    },
    response: {},
    ...overrides,
  });

  describe('User exists in Identity Store', () => {
    it('should not create user when already exists', async () => {
      const existingUserId = 'existing-user-id-123';

      identityStoreMock.on(GetUserIdCommand).resolves({
        UserId: existingUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent();
      const result = await handler(event);

      expect(result.response.claimsAndScopeOverrideDetails?.idTokenGeneration?.claimsToAddOrOverride?.identity_store_user_id)
        .toBe(existingUserId);

      // Verify CreateUserCommand was not called
      expect(identityStoreMock.commandCalls(CreateUserCommand)).toHaveLength(0);
    });
  });

  describe('User does not exist in Identity Store', () => {
    it('should create user when not exists', async () => {
      const newUserId = 'new-user-id-456';

      // First call: GetUserId throws ResourceNotFoundException
      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      // Second call: CreateUser succeeds
      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent();
      const result = await handler(event);

      expect(result.response.claimsAndScopeOverrideDetails?.idTokenGeneration?.claimsToAddOrOverride?.identity_store_user_id)
        .toBe(newUserId);

      // Verify CreateUserCommand was called
      expect(identityStoreMock.commandCalls(CreateUserCommand)).toHaveLength(1);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input).toMatchObject({
        IdentityStoreId: IDENTITY_STORE_ID,
        UserName: 'test@example.com',
        DisplayName: 'Test User',
        Emails: [{ Value: 'test@example.com', Primary: true, Type: 'work' }],
      });
    });
  });

  describe('Missing email attribute', () => {
    it('should skip sync when email is missing', async () => {
      const event = createMockEvent({
        request: {
          userAttributes: {
            sub: 'test-sub-123',
            // No email
          },
          groupConfiguration: {},
        },
      });

      const result = await handler(event);

      // Should return event without modifications
      expect(result.response.claimsAndScopeOverrideDetails).toBeUndefined();

      // Verify no Identity Store calls were made
      expect(identityStoreMock.commandCalls(GetUserIdCommand)).toHaveLength(0);
      expect(identityStoreMock.commandCalls(CreateUserCommand)).toHaveLength(0);
    });
  });

  describe('Error handling', () => {
    it('should fail authentication when Identity Store call fails', async () => {
      identityStoreMock.on(GetUserIdCommand).rejects(new Error('Network error'));

      const event = createMockEvent();

      // Should throw error - authentication must fail if sync fails
      await expect(handler(event)).rejects.toThrow('Network error');
    });

    it('should fail when CreateUser fails', async () => {
      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).rejects(new Error('Create failed'));

      const event = createMockEvent();

      // Should throw error - authentication must fail if sync fails
      await expect(handler(event)).rejects.toThrow('Create failed');
    });
  });

  describe('Idempotency handling (ConflictException)', () => {
    it('should handle race condition when concurrent requests create same user', async () => {
      const existingUserId = 'existing-user-from-conflict-789';

      // First GetUserId call: user not found
      // After conflict: user is found
      identityStoreMock
        .on(GetUserIdCommand)
        .rejectsOnce(new ResourceNotFoundException({ message: 'User not found', $metadata: {} }))
        .resolvesOnce({ UserId: existingUserId, IdentityStoreId: IDENTITY_STORE_ID });

      // CreateUser fails with ConflictException (another request created the user)
      identityStoreMock.on(CreateUserCommand).rejects(
        new ConflictException({ message: 'User already exists', $metadata: {} })
      );

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'concurrent@example.com',
            given_name: 'Concurrent',
            family_name: 'User',
            sub: 'test-sub-concurrent',
          },
          groupConfiguration: {},
        },
      });

      const result = await handler(event);

      // Should successfully get the user after conflict
      expect(result.response.claimsAndScopeOverrideDetails).toBeDefined();
      expect(
        result.response.claimsAndScopeOverrideDetails?.idTokenGeneration?.claimsToAddOrOverride?.identity_store_user_id
      ).toBe(existingUserId);

      // Verify GetUserId was called twice (once before create, once after conflict)
      expect(identityStoreMock.commandCalls(GetUserIdCommand)).toHaveLength(2);
      // Verify CreateUser was attempted once
      expect(identityStoreMock.commandCalls(CreateUserCommand)).toHaveLength(1);
    });

    it('should fail if user not found after ConflictException', async () => {
      // GetUserId always returns user not found
      identityStoreMock
        .on(GetUserIdCommand)
        .rejects(new ResourceNotFoundException({ message: 'User not found', $metadata: {} }));

      // CreateUser fails with ConflictException
      identityStoreMock.on(CreateUserCommand).rejects(
        new ConflictException({ message: 'User already exists', $metadata: {} })
      );

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'ghost@example.com',
            sub: 'test-sub-ghost',
          },
          groupConfiguration: {},
        },
      });

      // Should throw error - authentication must fail if sync fails
      await expect(handler(event)).rejects.toThrow('User conflict but not found after retry: ghost@example.com');
    });
  });

  describe('Name attribute handling', () => {
    it('should derive name from email with dot separator (john.doe@example.com)', async () => {
      const newUserId = 'new-user-id-789';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'john.doe@example.com',
            sub: 'test-sub-123',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'John',
        FamilyName: 'Doe',
      });
      expect(createCall.args[0].input.DisplayName).toBe('John Doe');
    });

    it('should derive name from email with underscore separator (john_doe@example.com)', async () => {
      const newUserId = 'new-user-id-790';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'john_doe@example.com',
            sub: 'test-sub-124',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'John',
        FamilyName: 'Doe',
      });
      expect(createCall.args[0].input.DisplayName).toBe('John Doe');
    });

    it('should derive name from email with hyphen separator (john-doe@example.com)', async () => {
      const newUserId = 'new-user-id-791';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'john-doe@example.com',
            sub: 'test-sub-125',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'John',
        FamilyName: 'Doe',
      });
    });

    it('should use email prefix + User when no separator in email (johndoe@example.com)', async () => {
      const newUserId = 'new-user-id-792';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'johndoe@example.com',
            sub: 'test-sub-126',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'Johndoe',
        FamilyName: 'User',
      });
      expect(createCall.args[0].input.DisplayName).toBe('Johndoe User');
    });

    it('should handle email like me@example.com', async () => {
      const newUserId = 'new-user-id-793';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'me@kane.mx',
            sub: 'test-sub-127',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'Me',
        FamilyName: 'User',
      });
      expect(createCall.args[0].input.DisplayName).toBe('Me User');
    });

    it('should use full name attribute when provided', async () => {
      const newUserId = 'new-user-id-101';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'test@example.com',
            name: 'John Doe',
            sub: 'test-sub-123',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.DisplayName).toBe('John Doe');
      // When 'name' is provided, it splits into given/family
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'John',
        FamilyName: 'Doe',
      });
    });

    it('should prefer given_name and family_name over derived names', async () => {
      const newUserId = 'new-user-id-102';

      identityStoreMock.on(GetUserIdCommand).rejects(
        new ResourceNotFoundException({
          message: 'User not found',
          $metadata: {},
        })
      );

      identityStoreMock.on(CreateUserCommand).resolves({
        UserId: newUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event = createMockEvent({
        request: {
          userAttributes: {
            email: 'random@example.com',
            given_name: 'Alice',
            family_name: 'Smith',
            sub: 'test-sub-128',
          },
          groupConfiguration: {},
        },
      });

      await handler(event);

      const createCall = identityStoreMock.commandCalls(CreateUserCommand)[0];
      expect(createCall.args[0].input.Name).toEqual({
        GivenName: 'Alice',
        FamilyName: 'Smith',
      });
    });
  });

  describe('Different trigger sources', () => {
    const triggerSources = [
      'TokenGeneration_HostedAuth',
      'TokenGeneration_Authentication',
      'TokenGeneration_NewPasswordChallenge',
      'TokenGeneration_AuthenticateDevice',
      'TokenGeneration_RefreshTokens',
    ] as const;

    it.each(triggerSources)('should handle %s trigger source', async (triggerSource) => {
      const existingUserId = 'existing-user-id';

      identityStoreMock.on(GetUserIdCommand).resolves({
        UserId: existingUserId,
        IdentityStoreId: IDENTITY_STORE_ID,
      });

      const event: PreTokenGenerationV2Event = {
        version: '2',
        triggerSource,
        region: 'ap-southeast-1',
        userPoolId: 'ap-southeast-1_test',
        userName: 'test-user',
        callerContext: {
          awsSdkVersion: '3.0.0',
          clientId: 'test-client-id',
        },
        request: {
          userAttributes: {
            email: 'test@example.com',
            sub: 'test-sub',
          },
          groupConfiguration: {},
        },
        response: {},
      };

      const result = await handler(event);

      expect(result.response.claimsAndScopeOverrideDetails).toBeDefined();
    });
  });
});
