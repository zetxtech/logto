import {
  adminTenantId,
  defaultTenantId,
  getManagementApiResourceIndicator,
  PredefinedScope,
  StorageProvider,
  StorageProviderKey,
} from '@logto/schemas';
import { createMockUtils, pickDefault } from '@logto/shared/esm';
import { createMockPool, createMockQueryResult } from '@silverhand/slonik';
import type { JWK, JWTPayload } from 'jose';

import { EnvSet } from '#src/env-set/index.js';
import type { WithAuthContext } from '#src/middleware/koa-auth/types.js';
import koaErrorHandler from '#src/middleware/koa-error-handler.js';
import koaI18next from '#src/middleware/koa-i18next.js';
import { createLicenseKeyPair, signLicenseKey } from '#src/test-utils/license.js';
import { mockIdGenerators } from '#src/test-utils/nanoid.js';

const { jest } = import.meta;
const { mockEsm, mockEsmWithActual } = createMockUtils(jest);

await mockIdGenerators();

const keyPair = await createLicenseKeyPair();
const upsertSystem = jest.fn(async (key: string, value: unknown) => ({ key, value }));
mockEsm('#src/queries/system.js', () => ({
  createSystemsQuery: () => ({ upsertSystem }),
}));

const adminIssuer = 'https://admin.logto.test/oidc';
const getAdminTenantTokenValidationSet = jest.fn(async () => ({
  keys: [JSON.parse(keyPair.publicKey) as JWK],
  issuer: [adminIssuer],
}));
await mockEsmWithActual('#src/middleware/koa-auth/utils.js', () => ({
  getAdminTenantTokenValidationSet,
}));

const { MockTenant } = await import('#src/test-utils/tenant.js');
const { createRequester } = await import('#src/utils/test-utils.js');
const systemRoutes = await pickDefault(import('./system.js'));
const SystemContext = await pickDefault(import('#src/tenants/SystemContext.js'));

const requesterOptions = {
  middlewares: [koaI18next(), koaErrorHandler()],
};

describe('system storage-provider route', () => {
  const storageMethods = ['get', 'put', 'delete'] as const;
  const storageAuth: WithAuthContext['auth'] = {
    type: 'user',
    id: 'storage-admin',
    scopes: new Set([PredefinedScope.All]),
  };
  const storageConfig = {
    provider: StorageProvider.S3Storage,
    bucket: 'test-experience-blobs',
    accessKeyId: 'test-access-key-id',
    accessSecretKey: 'test-access-secret-key',
  };
  const initialPool = EnvSet.sharedPool;
  const { isCloud: initialIsCloud } = EnvSet.values;
  const initialConfig = SystemContext.shared.experienceBlobsProviderConfig;
  const query = jest.fn(async () => createMockQueryResult([]));
  const pool = createMockPool({ query });

  const createStorageRequester = (
    tenantId = defaultTenantId,
    auth: WithAuthContext['auth'] = storageAuth
  ) => {
    const tenantContext = new MockTenant();
    Reflect.set(tenantContext, 'id', tenantId);

    return createRequester({
      ...requesterOptions,
      tenantContext,
      authedRoutes: (router, tenant) => {
        router.use(async (ctx, next) => {
          ctx.auth = auth;
          return next();
        });
        systemRoutes(router, tenant);
      },
    });
  };

  const signStorageToken = async (claims: JWTPayload = {}, privateKey = keyPair.privateKey) =>
    signLicenseKey(
      {
        iss: adminIssuer,
        aud: getManagementApiResourceIndicator(defaultTenantId),
        sub: storageAuth.id,
        scope: PredefinedScope.All,
        exp: Math.floor(Date.now() / 1000) + 300,
        ...claims,
      },
      privateKey
    );

  const requestStorage = (
    method: (typeof storageMethods)[number],
    token?: string,
    requester = createStorageRequester()
  ) => {
    const request = requester[method]('/systems/storage-provider');

    if (token !== undefined) {
      void request.set('Authorization', `Bearer ${token}`);
    }

    return method === 'put' ? request.send(storageConfig) : request;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    Reflect.set(EnvSet.values, 'isCloud', false);
    Reflect.set(EnvSet, 'sharedPool', Promise.resolve(pool));
    Reflect.set(SystemContext.shared, 'experienceBlobsProviderConfig', storageConfig);
    jest.spyOn(SystemContext.shared, 'loadProviderConfigs').mockResolvedValue();
    getAdminTenantTokenValidationSet.mockResolvedValue({
      keys: [JSON.parse(keyPair.publicKey) as JWK],
      issuer: [adminIssuer],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    Reflect.set(EnvSet, 'sharedPool', initialPool);
    Reflect.set(EnvSet.values, 'isCloud', initialIsCloud);
    Reflect.set(SystemContext.shared, 'experienceBlobsProviderConfig', initialConfig);
  });

  it.each([defaultTenantId, adminTenantId])(
    'allows an admin-issued user token to read, write and delete global storage through %s',
    async (tenantId) => {
      const requester = createStorageRequester(tenantId);
      const token = await signStorageToken({
        aud: getManagementApiResourceIndicator(tenantId),
      });

      const getResponse = await requestStorage('get', token, requester);

      expect(getResponse.status).toEqual(200);
      expect(getResponse.body).toStrictEqual(storageConfig);
      expect(getResponse.headers['cache-control']).toEqual('no-store');
      expect(query).not.toHaveBeenCalled();
      expect(upsertSystem).not.toHaveBeenCalled();
      expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();

      const putResponse = await requestStorage('put', token, requester);

      expect(putResponse.status).toEqual(200);
      expect(putResponse.body).toStrictEqual(storageConfig);
      expect(putResponse.headers['cache-control']).toEqual('no-store');
      expect(upsertSystem).toHaveBeenCalledTimes(1);
      expect(upsertSystem).toHaveBeenCalledWith(
        StorageProviderKey.ExperienceBlobsProvider,
        storageConfig
      );
      expect(query).not.toHaveBeenCalled();
      expect(SystemContext.shared.loadProviderConfigs).toHaveBeenCalledTimes(1);
      expect(SystemContext.shared.loadProviderConfigs).toHaveBeenLastCalledWith(pool);

      const deleteResponse = await requestStorage('delete', token, requester);

      expect(deleteResponse.status).toEqual(204);
      expect(deleteResponse.text).toEqual('');
      expect(deleteResponse.headers['cache-control']).toEqual('no-store');
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith(
        expect.stringMatching(/DELETE FROM systems WHERE key IN/),
        [StorageProviderKey.ExperienceBlobsProvider, StorageProviderKey.ExperienceZipsProvider]
      );
      expect(upsertSystem).toHaveBeenCalledTimes(1);
      expect(SystemContext.shared.loadProviderConfigs).toHaveBeenCalledTimes(2);
      expect(SystemContext.shared.loadProviderConfigs).toHaveBeenLastCalledWith(pool);
      expect(getAdminTenantTokenValidationSet).toHaveBeenCalledTimes(3);
    }
  );

  it('returns no content when global storage is not configured', async () => {
    Reflect.set(SystemContext.shared, 'experienceBlobsProviderConfig', undefined);
    const token = await signStorageToken();
    const response = await requestStorage('get', token);

    expect(response.status).toEqual(204);
    expect(response.text).toEqual('');
    expect(response.headers['cache-control']).toEqual('no-store');
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a tenant-local issuer with a trusted signature',
      claims: { iss: 'https://local.logto.test/oidc' },
    },
    {
      name: 'the other permitted tenant audience',
      claims: { aud: getManagementApiResourceIndicator(adminTenantId) },
    },
    { name: 'an unrelated audience', claims: { aud: 'urn:test:unrelated-api' } },
    { name: 'a different subject', claims: { sub: 'another-user' } },
    { name: 'a missing subject', claims: { sub: undefined } },
    { name: 'a missing all scope', claims: { scope: 'read:storage' } },
    { name: 'a scope containing all only as a substring', claims: { scope: 'all:storage' } },
    { name: 'a missing scope claim', claims: { scope: undefined } },
    { name: 'a non-string scope claim', claims: { scope: [PredefinedScope.All] } },
    { name: 'an expired token', claims: { exp: Math.floor(Date.now() / 1000) - 60 } },
  ])('rejects $name for every storage operation', async ({ claims }) => {
    const token = await signStorageToken(claims);
    const responses = await Promise.all(
      storageMethods.map(async (method) => requestStorage(method, token))
    );

    for (const response of responses) {
      expect(response.status).toEqual(403);
      expect(response.body).toMatchObject({ code: 'auth.forbidden' });
      expect(JSON.stringify(response.body)).not.toContain(storageConfig.accessSecretKey);
    }
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });

  it('rejects a tenant-local signature even when the token claims the admin issuer', async () => {
    const localKeyPair = await createLicenseKeyPair();
    const token = await signStorageToken({}, localKeyPair.privateKey);
    const responses = await Promise.all(
      storageMethods.map(async (method) => requestStorage(method, token))
    );

    for (const response of responses) {
      expect(response.status).toEqual(403);
      expect(response.body).toMatchObject({ code: 'auth.forbidden' });
    }
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });

  it.each([undefined, 'not-a-jwt'])(
    'rejects a missing or malformed bearer token (%s) for every storage operation',
    async (token) => {
      const responses = await Promise.all(
        storageMethods.map(async (method) => requestStorage(method, token))
      );

      for (const response of responses) {
        expect(response.status).toEqual(403);
        expect(response.body).toMatchObject({ code: 'auth.forbidden' });
      }
      expect(upsertSystem).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
    }
  );

  it.each([
    { name: 'an application', auth: { ...storageAuth, type: 'app' as const } },
    { name: 'a user without all', auth: { ...storageAuth, scopes: new Set(['read:storage']) } },
  ])('rejects $name even with a valid admin-issued JWT', async ({ auth }) => {
    const token = await signStorageToken();
    const requester = createStorageRequester(defaultTenantId, auth);
    const responses = await Promise.all(
      storageMethods.map(async (method) => requestStorage(method, token, requester))
    );

    for (const response of responses) {
      expect(response.status).toEqual(403);
      expect(response.body).toMatchObject({ code: 'auth.forbidden' });
    }
    expect(getAdminTenantTokenValidationSet).not.toHaveBeenCalled();
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });

  it('rejects another tenant even with a valid admin-issued JWT for its management audience', async () => {
    const tenantId = 'other-tenant';
    const token = await signStorageToken({ aud: getManagementApiResourceIndicator(tenantId) });
    const requester = createStorageRequester(tenantId);
    const responses = await Promise.all(
      storageMethods.map(async (method) => requestStorage(method, token, requester))
    );

    for (const response of responses) {
      expect(response.status).toEqual(403);
      expect(response.body).toMatchObject({ code: 'auth.forbidden' });
    }
    expect(getAdminTenantTokenValidationSet).not.toHaveBeenCalled();
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });

  it.each([defaultTenantId, adminTenantId])(
    'rejects every storage operation on Cloud (%s)',
    async (tenantId) => {
      Reflect.set(EnvSet.values, 'isCloud', true);
      const token = await signStorageToken({ aud: getManagementApiResourceIndicator(tenantId) });
      const requester = createStorageRequester(tenantId);
      const responses = await Promise.all(
        storageMethods.map(async (method) => requestStorage(method, token, requester))
      );

      for (const response of responses) {
        expect(response.status).toEqual(501);
        expect(response.body).toMatchObject({ code: 'request.feature_not_supported' });
      }
      expect(getAdminTenantTokenValidationSet).not.toHaveBeenCalled();
      expect(upsertSystem).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
      expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
    }
  );

  it('rejects invalid storage data without writing or reloading', async () => {
    const token = await signStorageToken();
    const response = await createStorageRequester()
      .put('/systems/storage-provider')
      .set('Authorization', `Bearer ${token}`)
      .send({ provider: StorageProvider.S3Storage });

    expect(response.status).toEqual(400);
    expect(response.body).toMatchObject({ code: 'guard.invalid_input' });
    expect(upsertSystem).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
    expect(SystemContext.shared.loadProviderConfigs).not.toHaveBeenCalled();
  });
});
