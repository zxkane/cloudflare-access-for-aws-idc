import { Logger } from '@aws-lambda-powertools/logger';
import type { LogLevel } from '@aws-lambda-powertools/logger/types';
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics';
import { Tracer } from '@aws-lambda-powertools/tracer';
import {
  IdentitystoreClient,
  GetUserIdCommand,
  CreateUserCommand,
  ResourceNotFoundException,
  ConflictException,
} from '@aws-sdk/client-identitystore';

/**
 * Cognito Pre Token Generation V2 Event
 * https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html
 */
export interface PreTokenGenerationV2Event {
  version: string;
  triggerSource:
    | 'TokenGeneration_HostedAuth'
    | 'TokenGeneration_Authentication'
    | 'TokenGeneration_NewPasswordChallenge'
    | 'TokenGeneration_AuthenticateDevice'
    | 'TokenGeneration_RefreshTokens';
  region: string;
  userPoolId: string;
  userName: string;
  callerContext: {
    awsSdkVersion: string;
    clientId: string;
  };
  request: {
    userAttributes: Record<string, string>;
    groupConfiguration: {
      groupsToOverride?: string[];
      iamRolesToOverride?: string[];
      preferredRole?: string;
    };
    scopes?: string[];
  };
  response: {
    claimsAndScopeOverrideDetails?: {
      idTokenGeneration?: {
        claimsToAddOrOverride?: Record<string, string>;
        claimsToSuppress?: string[];
      };
      accessTokenGeneration?: {
        claimsToAddOrOverride?: Record<string, string>;
        claimsToSuppress?: string[];
        scopesToAdd?: string[];
        scopesToSuppress?: string[];
      };
      groupOverrideDetails?: {
        groupsToOverride?: string[];
        iamRolesToOverride?: string[];
        preferredRole?: string;
      };
    };
  };
}

// Initialize Powertools
const serviceName = process.env.POWERTOOLS_SERVICE_NAME || 'cognito-idc-sync';

const logger = new Logger({
  serviceName,
  logLevel: (process.env.LOG_LEVEL as LogLevel) || 'INFO',
});

const tracer = new Tracer({
  serviceName,
});

const metrics = new Metrics({
  serviceName,
  namespace: process.env.POWERTOOLS_METRICS_NAMESPACE || 'CognitoIdcSync',
});

// Initialize client outside handler for connection reuse
// Instrument with X-Ray tracer
const identityStoreClient = tracer.captureAWSv3Client(new IdentitystoreClient({}));

const IDENTITY_STORE_ID = process.env.IDENTITY_STORE_ID;

/**
 * Find user in Identity Store by email
 */
async function findUserInIdentityStore(email: string): Promise<string | null> {
  const segment = tracer.getSegment();
  const subsegment = segment?.addNewSubsegment('findUserInIdentityStore');

  try {
    if (!IDENTITY_STORE_ID) {
      throw new Error('IDENTITY_STORE_ID environment variable is not set');
    }

    const command = new GetUserIdCommand({
      IdentityStoreId: IDENTITY_STORE_ID,
      AlternateIdentifier: {
        UniqueAttribute: {
          AttributePath: 'emails.value',
          AttributeValue: email,
        },
      },
    });

    const response = await identityStoreClient.send(command);
    logger.info('User found in Identity Store', { userId: response.UserId, email });
    subsegment?.addAnnotation('userFound', true);
    return response.UserId ?? null;
  } catch (error) {
    if (error instanceof ResourceNotFoundException) {
      logger.info('User not found in Identity Store', { email });
      subsegment?.addAnnotation('userFound', false);
      return null;
    }
    subsegment?.addError(error as Error);
    throw error;
  } finally {
    subsegment?.close();
  }
}

/**
 * Create user in Identity Store
 */
async function createUserInIdentityStore(
  email: string,
  givenName: string,
  familyName: string,
  displayName: string
): Promise<string> {
  const segment = tracer.getSegment();
  const subsegment = segment?.addNewSubsegment('createUserInIdentityStore');

  try {
    if (!IDENTITY_STORE_ID) {
      throw new Error('IDENTITY_STORE_ID environment variable is not set');
    }

    const command = new CreateUserCommand({
      IdentityStoreId: IDENTITY_STORE_ID,
      UserName: email,
      DisplayName: displayName,
      Name: {
        GivenName: givenName || undefined,
        FamilyName: familyName || undefined,
      },
      Emails: [
        {
          Value: email,
          Primary: true,
          Type: 'work',
        },
      ],
    });

    const response = await identityStoreClient.send(command);
    logger.info('User created in Identity Store', { userId: response.UserId, email });
    subsegment?.addAnnotation('userCreated', true);
    metrics.addMetric('UserCreated', MetricUnit.Count, 1);
    return response.UserId!;
  } catch (error) {
    subsegment?.addError(error as Error);
    throw error;
  } finally {
    subsegment?.close();
  }
}

/**
 * Sync user to Identity Store with idempotency handling
 * Handles race conditions where concurrent requests may create the same user
 */
async function syncUserToIdentityStore(
  email: string,
  givenName: string,
  familyName: string,
  displayName: string
): Promise<string> {
  // Check if user exists in Identity Store
  let identityStoreUserId = await findUserInIdentityStore(email);

  // Create user if not exists
  if (!identityStoreUserId) {
    logger.info('Creating user in Identity Store', { email });
    try {
      identityStoreUserId = await createUserInIdentityStore(
        email,
        givenName,
        familyName,
        displayName
      );
    } catch (error) {
      // Handle race condition: another concurrent request created the user
      if (error instanceof ConflictException) {
        logger.warn('User creation conflict, fetching existing user', { email });
        metrics.addMetric('UserCreationConflict', MetricUnit.Count, 1);
        identityStoreUserId = await findUserInIdentityStore(email);
        if (!identityStoreUserId) {
          // This should not happen, but handle it gracefully
          throw new Error(`User conflict but not found after retry: ${email}`);
        }
      } else {
        throw error;
      }
    }
  }

  return identityStoreUserId;
}

/**
 * Lambda handler for Pre Token Generation trigger
 * Syncs user to Identity Center before returning tokens
 */
export const handler = async (
  event: PreTokenGenerationV2Event
): Promise<PreTokenGenerationV2Event> => {
  // Add correlation IDs to logger
  logger.appendKeys({
    userPoolId: event.userPoolId,
    userName: event.userName,
    triggerSource: event.triggerSource,
    clientId: event.callerContext.clientId,
  });

  logger.info('Pre Token Generation trigger invoked');
  tracer.annotateColdStart();
  tracer.addServiceNameAnnotation();

  const { userAttributes } = event.request;
  const email = userAttributes.email;

  if (!email) {
    logger.warn('No email found in user attributes, skipping Identity Store sync');
    metrics.addMetric('SkippedNoEmail', MetricUnit.Count, 1);
    metrics.publishStoredMetrics();
    return event;
  }

  // Extract name attributes with fallbacks
  // Identity Store requires Name with at least GivenName or FamilyName
  const emailPrefix = email.split('@')[0];
  let givenName = userAttributes.given_name || userAttributes.name?.split(' ')[0] || '';
  let familyName = userAttributes.family_name || userAttributes.name?.split(' ').slice(1).join(' ') || '';

  // If both names are empty, derive from email prefix
  if (!givenName && !familyName) {
    // Try to split email prefix by common separators (., _, -)
    const nameParts = emailPrefix.split(/[._-]/);
    if (nameParts.length >= 2) {
      givenName = nameParts[0].charAt(0).toUpperCase() + nameParts[0].slice(1);
      familyName = nameParts.slice(1).map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    } else {
      // Use email prefix as given name, 'User' as family name
      givenName = emailPrefix.charAt(0).toUpperCase() + emailPrefix.slice(1);
      familyName = 'User';
    }
    logger.info('Derived name from email', { email, givenName, familyName });
  }

  const displayName = userAttributes.name || `${givenName} ${familyName}`.trim() || emailPrefix;

  try {
    const identityStoreUserId = await syncUserToIdentityStore(
      email,
      givenName,
      familyName,
      displayName
    );

    // Add Identity Store User ID to claims
    event.response.claimsAndScopeOverrideDetails = {
      idTokenGeneration: {
        claimsToAddOrOverride: {
          identity_store_user_id: identityStoreUserId,
        },
      },
      accessTokenGeneration: {
        claimsToAddOrOverride: {
          identity_store_user_id: identityStoreUserId,
        },
      },
    };

    logger.info('Successfully processed user', { email, identityStoreUserId });
    metrics.addMetric('SyncSuccess', MetricUnit.Count, 1);
  } catch (error) {
    // Log error with full context
    logger.error('Error syncing user to Identity Store', {
      error: error instanceof Error ? error.message : String(error),
      email,
    });
    metrics.addMetric('SyncFailure', MetricUnit.Count, 1);

    // Fail authentication if sync fails - user must exist in Identity Store
    throw error;
  } finally {
    // Publish all stored metrics
    metrics.publishStoredMetrics();
  }

  return event;
};
