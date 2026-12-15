import { dcrConfigGuard } from '@logto/schemas';

import koaGuard from '#src/middleware/koa-guard.js';

import type { ManagementApiRouter, RouterInitArgs } from '../types.js';

/**
 * Routes for the OAuth 2.0 Dynamic Client Registration (RFC 7591) settings, stored as the
 * optional `dcr` tenant config object.
 */
export default function logtoConfigDcrRoutes<T extends ManagementApiRouter>(
  ...[router, tenant]: RouterInitArgs<T>
) {
  const { getDcrConfig, upsertDcrConfig } = tenant.queries.logtoConfigs;

  router.get(
    '/configs/dcr',
    koaGuard({
      response: dcrConfigGuard,
      status: [200],
    }),
    async (ctx, next) => {
      ctx.body = await getDcrConfig();

      return next();
    }
  );

  router.patch(
    '/configs/dcr',
    koaGuard({
      body: dcrConfigGuard.partial(),
      response: dcrConfigGuard,
      status: [200],
    }),
    async (ctx, next) => {
      const current = await getDcrConfig();
      const updated = { ...current, ...ctx.guard.body };
      await upsertDcrConfig(updated);

      ctx.body = updated;

      // The switch is applied at provider construction; rebuild the tenant on the next request.
      void tenant.invalidateCache();

      return next();
    }
  );
}
