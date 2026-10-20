import {
  LicenseEnv,
  LicenseKey,
  licenseDeploymentIdGuard,
  licenseQuotaGuard,
  selfHostedPlanIds,
  adminTenantId,
  defaultTenantId,
  getManagementApiResourceIndicator,
  PredefinedScope,
  StorageProviderKey,
  storageProviderDataGuard,
} from '@logto/schemas';
import { generateStandardId } from '@logto/shared';
import { tryThat } from '@silverhand/essentials';
import { sql } from '@silverhand/slonik';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';

import { EnvSet } from '#src/env-set/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import LicenseReader from '#src/license/LicenseReader.js';
import {
  LicenseVerificationError,
  LicenseVerificationErrorCode,
  verifyLicenseKey,
} from '#src/license/verify.js';
import {
  extractBearerTokenFromHeaders,
  getAdminTenantTokenValidationSet,
} from '#src/middleware/koa-auth/utils.js';
import koaGuard from '#src/middleware/koa-guard.js';
import { createSystemsQuery } from '#src/queries/system.js';
import SystemContext from '#src/tenants/SystemContext.js';
import assertThat from '#src/utils/assert-that.js';

import type { ManagementApiRouter, ManagementApiRouterContext, RouterInitArgs } from './types.js';

/**
 * The license as the Management API exposes it. The installed key itself is never returned, so a
 * caller cannot copy it to another deployment.
 */
const licenseResponseGuard = z.object({
  plan: z.enum(selfHostedPlanIds),
  /** The environment the key was issued for. Not checked against this deployment. */
  env: z.nativeEnum(LicenseEnv),
  /** The effective entitlements: the self-hosted defaults with the key's overrides applied. */
  quota: licenseQuotaGuard,
  expiresAt: z.string(),
  installedAt: z.string(),
  lastRefreshedAt: z.string(),
  graceEndsAt: z.string(),
  refusalReason: z.string().optional(),
});

/**
 * A license belongs to a self-hosted deployment: on Cloud the subscription is the entitlement
 * source, and there is nothing for a tenant to install.
 */
const assertNotCloud = () => {
  assertThat(
    !EnvSet.values.isCloud,
    new RequestError({ code: 'request.feature_not_supported', status: 501 })
  );
};

/** The verification failures the submitted key is responsible for. */
const invalidKeyErrorCodes = Object.freeze([
  LicenseVerificationErrorCode.InvalidSignature,
  LicenseVerificationErrorCode.InvalidPayload,
]);

/**
 * Verify a license key against the public key this build trusts and read its claims.
 *
 * A public key this build does not have or cannot use is a server misconfiguration rather than a
 * bad key, so it surfaces as a server error instead of telling the caller their key is invalid.
 *
 * @throws {RequestError} `license.invalid_key` when the key is not signed by a trusted key or its
 * claims are not a license payload.
 */
const readLicensePayload = async (license: string) => {
  try {
    return await verifyLicenseKey(license);
  } catch (error: unknown) {
    if (error instanceof LicenseVerificationError && invalidKeyErrorCodes.includes(error.code)) {
      throw new RequestError({ code: 'license.invalid_key' });
    }

    throw error;
  }
};

export default function systemRoutes<T extends ManagementApiRouter>(
  ...[
    router,
    {
      id: tenantId,
      libraries: { protectedApps },
    },
  ]: RouterInitArgs<T>
) {
  const assertStorageAdmin = async (
    ctx: Pick<ManagementApiRouterContext, 'auth' | 'headers' | 'set'>
  ) => {
    assertNotCloud();
    assertThat(
      (tenantId === defaultTenantId || tenantId === adminTenantId) &&
        ctx.auth.type === 'user' &&
        ctx.auth.scopes.has(PredefinedScope.All),
      new RequestError({ code: 'auth.forbidden', status: 403 })
    );

    // Tenant-local Management API tokens must not authorize access to global storage credentials.
    const { keys, issuer } = await getAdminTenantTokenValidationSet();
    const { payload } = await tryThat(
      async () =>
        jwtVerify(extractBearerTokenFromHeaders(ctx.headers), createLocalJWKSet({ keys }), {
          issuer,
          audience: getManagementApiResourceIndicator(tenantId),
        }),
      new RequestError({ code: 'auth.forbidden', status: 403 })
    );
    assertThat(
      payload.sub === ctx.auth.id &&
        typeof payload.scope === 'string' &&
        payload.scope.split(' ').includes(PredefinedScope.All),
      new RequestError({ code: 'auth.forbidden', status: 403 })
    );
    ctx.set('Cache-Control', 'no-store');
  };

  router.get(
    '/systems/application',
    koaGuard({
      response: z.object({ protectedApps: z.object({ defaultDomain: z.string() }) }),
      status: [200, 501],
    }),
    async (ctx, next) => {
      const defaultDomain = await protectedApps.getDefaultDomain();

      ctx.body = { protectedApps: { defaultDomain } };

      return next();
    }
  );

  router.get(
    '/systems/storage-provider',
    koaGuard({
      response: storageProviderDataGuard.nullable(),
      status: [200, 204, 401, 403, 501],
    }),
    async (ctx, next) => {
      await assertStorageAdmin(ctx);
      const config = SystemContext.shared.experienceBlobsProviderConfig;
      ctx.body = config ?? null;

      return next();
    }
  );

  router.put(
    '/systems/storage-provider',
    koaGuard({
      body: storageProviderDataGuard,
      response: storageProviderDataGuard,
      status: [200, 400, 401, 403, 501],
    }),
    async (ctx, next) => {
      await assertStorageAdmin(ctx);
      const { body } = ctx.guard;
      const adminPool = await EnvSet.sharedPool;
      const { upsertSystem } = createSystemsQuery(adminPool);

      await upsertSystem(StorageProviderKey.ExperienceBlobsProvider, body);
      await SystemContext.shared.loadProviderConfigs(adminPool);

      ctx.body = body;
      return next();
    }
  );

  router.delete(
    '/systems/storage-provider',
    koaGuard({
      status: [204, 401, 403, 501],
    }),
    async (ctx, next) => {
      await assertStorageAdmin(ctx);
      const adminPool = await EnvSet.sharedPool;

      await adminPool.query(sql`
        DELETE FROM systems WHERE key IN (
          ${StorageProviderKey.ExperienceBlobsProvider},
          ${StorageProviderKey.ExperienceZipsProvider}
        )
      `);
      await SystemContext.shared.loadProviderConfigs(adminPool);

      ctx.status = 204;
      return next();
    }
  );

  router.get(
    '/systems/license',
    koaGuard({
      response: licenseResponseGuard,
      status: [200, 404, 501],
    }),
    async (ctx, next) => {
      assertNotCloud();

      const license = await LicenseReader.shared.read(await EnvSet.sharedPool);

      assertThat(license, new RequestError({ code: 'license.not_installed', status: 404 }));

      ctx.body = {
        plan: license.payload.plan,
        env: license.payload.env,
        quota: license.quota,
        expiresAt: new Date(license.payload.exp * 1000).toISOString(),
        installedAt: license.installedAt,
        lastRefreshedAt: license.lastRefreshedAt,
        graceEndsAt: license.graceEndsAt,
        ...(license.refusalReason && { refusalReason: license.refusalReason }),
      };

      return next();
    }
  );

  router.put(
    '/systems/license',
    koaGuard({
      body: z.object({ license: z.string().min(1) }),
      status: [204, 400, 501],
    }),
    async (ctx, next) => {
      assertNotCloud();

      const { license } = ctx.guard.body;
      const { iat, exp } = await readLicensePayload(license);

      // A key past `exp` is a stale copy. An installed key keeps its entitlements past its own
      // expiration, so installing is the one place the claim is checked.
      assertThat(exp * 1000 > Date.now(), new RequestError({ code: 'license.expired_key' }));

      /**
       * The `systems` table is global and revoked from the row-level-security restricted tenant
       * role, so the license is read and written through the shared pool, like
       * `SystemContext`'s provider configs.
       */
      const { findSystemByKey, upsertSystem } = createSystemsQuery(await EnvSet.sharedPool);
      const deploymentIdRecord = await findSystemByKey(LicenseKey.LicenseDeploymentId);
      const deploymentIdResult = licenseDeploymentIdGuard.safeParse(deploymentIdRecord?.value);
      const deploymentId = deploymentIdResult.success
        ? deploymentIdResult.data
        : generateStandardId();

      await upsertSystem(LicenseKey.License, {
        jwt: license,
        installedAt: new Date().toISOString(),
      });
      await upsertSystem(LicenseKey.LicenseRefreshState, {
        lastRefreshedAt: new Date(iat * 1000).toISOString(),
      });
      if (!deploymentIdResult.success) {
        await upsertSystem(LicenseKey.LicenseDeploymentId, deploymentId);
      }
      LicenseReader.shared.invalidate();

      ctx.status = 204;

      return next();
    }
  );
}
