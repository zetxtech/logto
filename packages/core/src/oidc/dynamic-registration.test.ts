import { ReservedScope } from '@logto/core-kit';
import {
  accountCenterApplicationId,
  ApplicationType,
  CustomClientMetadataKey,
  type Application,
} from '@logto/schemas';
import type { AllClientMetadata } from 'oidc-provider';

import { type EnvSet } from '#src/env-set/index.js';
import type Queries from '#src/tenants/Queries.js';

import {
  applicationTypeFromDynamicRegistrationMetadata,
  assertDynamicRegistrationRedirectUri,
  buildDynamicRegistrationFeature,
  getDynamicClientOpScopes,
  isDynamicClientRegistrationEnabled,
  resolveApplicationEnforcementClass,
  upsertDynamicClientApplication,
} from './dynamic-registration.js';

const { jest } = import.meta;

const buildEnvSet = (dcrEnabled: boolean): EnvSet => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- minimal env-set stub scoped to the fields the module reads
  return { oidc: { dcrEnabled } } as EnvSet;
};

const buildApplication = (customClientMetadata: Record<string, unknown> = {}): Application =>
  ({
    id: 'abcdefghij',
    customClientMetadata,
  }) as unknown as Application;

const buildQueries = ({
  findApplicationById = jest.fn(async (): Promise<Application> => {
    throw new Error('not found');
  }),
  insertApplication = jest.fn(async (application: unknown) => application),
  updateApplicationById = jest.fn(async () => buildApplication()),
}: {
  findApplicationById?: jest.Mock;
  insertApplication?: jest.Mock;
  updateApplicationById?: jest.Mock;
} = {}): Queries => {
  return {
    applications: { findApplicationById, insertApplication, updateApplicationById },
  } as unknown as Queries;
};

const buildMetadata = (overrides: AllClientMetadata = {}): AllClientMetadata => ({
  redirect_uris: ['http://127.0.0.1:5321/callback'],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  client_name: 'DSH Skill Panel',
  ...overrides,
});

const captureRejection = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
    return undefined;
  } catch (error: unknown) {
    return error;
  }
};

describe('isDynamicClientRegistrationEnabled', () => {
  it('follows the tenant config', () => {
    expect(isDynamicClientRegistrationEnabled(buildEnvSet(true))).toBe(true);
    expect(isDynamicClientRegistrationEnabled(buildEnvSet(false))).toBe(false);
  });
});

describe('buildDynamicRegistrationFeature', () => {
  it('is absent when the tenant config is off', () => {
    expect(buildDynamicRegistrationFeature(buildEnvSet(false))).toBeUndefined();
  });

  it('enables registration with a logto-style id factory', () => {
    const feature = buildDynamicRegistrationFeature(buildEnvSet(true));
    expect(feature).toMatchObject({
      registration: { enabled: true, issueRegistrationAccessToken: false },
    });

    const id = feature?.registration.idFactory();
    expect(id).toMatch(/^[\da-z]{21}$/);
  });
});

describe('assertDynamicRegistrationRedirectUri', () => {
  it.each([
    'https://client.example.com/callback',
    'http://127.0.0.1:5321/callback',
    'http://localhost:3000/callback',
    'http://[::1]:8080/callback',
    'com.example.app:/callback',
    'myapp://callback',
  ])('accepts %s', (uri) => {
    expect(() => {
      assertDynamicRegistrationRedirectUri(uri);
    }).not.toThrow();
  });

  it.each([
    'http://example.com/callback',
    // eslint-disable-next-line no-script-url -- asserting the scheme is rejected as a redirect target
    'javascript:alert(1)',
    'data:text/html,hello',
    'file:///etc/passwd',
    'https://client.example.com/callback#fragment',
    '/callback',
  ])('rejects %s', (uri) => {
    expect(() => {
      assertDynamicRegistrationRedirectUri(uri);
    }).toThrow();
  });
});

describe('applicationTypeFromDynamicRegistrationMetadata', () => {
  it('maps native to native and everything else to SPA', () => {
    expect(
      applicationTypeFromDynamicRegistrationMetadata(buildMetadata({ application_type: 'native' }))
    ).toBe(ApplicationType.Native);
    expect(applicationTypeFromDynamicRegistrationMetadata(buildMetadata())).toBe(
      ApplicationType.SPA
    );
  });
});

describe('getDynamicClientOpScopes', () => {
  it('combines the reserved scopes with the tenant ceiling user scopes', async () => {
    const findAll = jest.fn(async () => ['profile', 'email']);
    const scopes = await getDynamicClientOpScopes({
      userScopes: { findAll },
    } as unknown as Queries['cimd']);

    expect(scopes).toEqual([ReservedScope.OpenId, ReservedScope.OfflineAccess, 'profile', 'email']);
  });
});

describe('resolveApplicationEnforcementClass', () => {
  it('routes an application carrying the marker to the ceiling class', async () => {
    const queries = buildQueries({
      findApplicationById: jest.fn(async () =>
        buildApplication({ [CustomClientMetadataKey.DynamicClientRegistration]: true })
      ),
    });
    await expect(resolveApplicationEnforcementClass(queries, 'abcdefghij')).resolves.toBe(
      'dynamic'
    );
  });

  it('routes a registered third-party application to its own consent class', async () => {
    const queries = buildQueries({
      findApplicationById: jest.fn(async () => ({ ...buildApplication(), isThirdParty: true })),
    });
    await expect(resolveApplicationEnforcementClass(queries, 'abcdefghij')).resolves.toBe(
      'third-party'
    );
  });

  it('routes a first-party application to the default class', async () => {
    const queries = buildQueries({
      findApplicationById: jest.fn(async () => ({ ...buildApplication(), isThirdParty: false })),
    });
    await expect(resolveApplicationEnforcementClass(queries, 'abcdefghij')).resolves.toBe(
      'first-party'
    );
  });

  it('folds a lookup failure into the fail-closed third-party class', async () => {
    const queries = buildQueries({
      findApplicationById: jest.fn(async () => {
        throw new Error('connection reset');
      }),
    });
    await expect(resolveApplicationEnforcementClass(queries, 'abcdefghij')).resolves.toBe(
      'third-party'
    );
  });

  it('resolves built-in and URL-shaped identifiers by shape without a lookup', async () => {
    const findApplicationById = jest.fn();
    const queries = buildQueries({ findApplicationById });

    await expect(
      resolveApplicationEnforcementClass(queries, 'https://client.example.com/metadata.json')
    ).resolves.toBe('third-party');
    await expect(
      resolveApplicationEnforcementClass(queries, accountCenterApplicationId)
    ).resolves.toBe('first-party');
    expect(findApplicationById).not.toHaveBeenCalled();
  });
});

describe('upsertDynamicClientApplication', () => {
  const clientId = 'abcdefghijklmnopqrstu';

  it('rejects when the feature is disabled', async () => {
    const insertApplication = jest.fn();
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(false),
        buildQueries({ insertApplication }),
        clientId,
        buildMetadata()
      )
    );

    expect(error).toMatchObject({
      message: 'invalid_client_metadata',
      error_description: 'dynamic client registration is not enabled',
    });
    expect(insertApplication).not.toHaveBeenCalled();
  });

  it('rejects confidential clients', async () => {
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(true),
        buildQueries(),
        clientId,
        buildMetadata({ token_endpoint_auth_method: 'client_secret_basic' })
      )
    );

    expect(error).toMatchObject({ message: 'invalid_client_metadata' });
  });

  it('rejects a plain http redirect to a non-loopback host', async () => {
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(true),
        buildQueries(),
        clientId,
        buildMetadata({ redirect_uris: ['http://example.com/callback'] })
      )
    );

    expect(error).toMatchObject({
      message: 'invalid_client_metadata',
      error_description:
        'redirect_uri http://example.com/callback must use https, loopback http, or a custom URI scheme',
    });
  });

  it('rejects unsupported grant types', async () => {
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(true),
        buildQueries(),
        clientId,
        buildMetadata({ grant_types: ['authorization_code', 'client_credentials'] })
      )
    );

    expect(error).toMatchObject({ message: 'invalid_client_metadata' });
  });

  it('rejects an empty redirect uri list', async () => {
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(true),
        buildQueries(),
        clientId,
        buildMetadata({ redirect_uris: [] })
      )
    );

    expect(error).toMatchObject({
      message: 'invalid_redirect_uri',
      error_description: 'redirect_uris must contain at least one entry',
    });
  });

  it('inserts an application carrying the marker and the registration metadata', async () => {
    const insertApplication = jest.fn(async (application: unknown) => application);
    await upsertDynamicClientApplication(
      buildEnvSet(true),
      buildQueries({ insertApplication }),
      clientId,
      buildMetadata({ application_type: 'native' })
    );

    expect(insertApplication).toHaveBeenCalledTimes(1);
    const [application] = insertApplication.mock.calls[0] as [Record<string, unknown>];

    expect(application).toMatchObject({
      id: clientId,
      name: 'DSH Skill Panel',
      type: ApplicationType.Native,
      oidcClientMetadata: {
        redirectUris: ['http://127.0.0.1:5321/callback'],
        postLogoutRedirectUris: [],
      },
      customClientMetadata: { [CustomClientMetadataKey.DynamicClientRegistration]: true },
      isThirdParty: true,
      appLevelAccessControlEnabled: false,
    });
    expect(String(application.secret)).toMatch(/^#internal:/);
  });

  it('falls back to a default name and truncates an over-long one', async () => {
    const insertApplication = jest.fn(async (application: unknown) => application);
    await upsertDynamicClientApplication(
      buildEnvSet(true),
      buildQueries({ insertApplication }),
      clientId,
      buildMetadata({ client_name: undefined })
    );
    const calls = insertApplication.mock.calls as Array<[Record<string, unknown>]>;
    expect(calls[0]?.[0]).toMatchObject({ name: 'Dynamic client' });

    await upsertDynamicClientApplication(
      buildEnvSet(true),
      buildQueries({ insertApplication }),
      clientId,
      buildMetadata({ client_name: 'a'.repeat(300) })
    );
    expect(String(calls[1]?.[0]?.name)).toHaveLength(256);
  });

  it('updates the row when the same dynamically registered client re-upserts', async () => {
    const updateApplicationById = jest.fn(async () => buildApplication());
    const insertApplication = jest.fn();
    await upsertDynamicClientApplication(
      buildEnvSet(true),
      buildQueries({
        findApplicationById: jest.fn(async () =>
          buildApplication({ [CustomClientMetadataKey.DynamicClientRegistration]: true })
        ),
        insertApplication,
        updateApplicationById,
      }),
      clientId,
      buildMetadata()
    );

    expect(updateApplicationById).toHaveBeenCalledWith(clientId, {
      name: 'DSH Skill Panel',
      oidcClientMetadata: {
        redirectUris: ['http://127.0.0.1:5321/callback'],
        postLogoutRedirectUris: [],
      },
    });
    expect(insertApplication).not.toHaveBeenCalled();
  });

  it('refuses to overwrite an existing non-registered application', async () => {
    const error = await captureRejection(async () =>
      upsertDynamicClientApplication(
        buildEnvSet(true),
        buildQueries({
          findApplicationById: jest.fn(async () => buildApplication({ maxAllowedGrants: 3 })),
        }),
        clientId,
        buildMetadata()
      )
    );

    expect(error).toMatchObject({
      message: 'invalid_client_metadata',
      error_description: `client id ${clientId} is already in use`,
    });
  });
});
