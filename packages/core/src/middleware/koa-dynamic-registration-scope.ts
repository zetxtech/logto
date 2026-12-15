import { type MiddlewareType } from 'koa';

import { type EnvSet } from '#src/env-set/index.js';
import { isDynamicClientRegistrationEnabled } from '#src/oidc/dynamic-registration.js';

/** The provider's registration route, relative to the mounted `/oidc` app. */
const registrationPath = '/reg';

/**
 * Strip the client-submitted `scope` from a dynamic client registration request before the
 * provider's registration action validates it.
 *
 * MCP clients apply the SEP-835 scope-selection strategy and fill `scope` with the *resource*
 * scopes advertised by the protected resource metadata. Those values are not Authorization Server
 * OP scopes, so the provider's client schema would reject the whole registration. Logto's
 * registered clients never take OP scopes from client input — the client adapter serves them from
 * the tenant ceiling — so the declaration is dropped rather than honored.
 *
 * The JSON body is already parsed by the `/oidc` body middleware, and the provider's registration
 * action reads it back from `ctx.request.body`.
 */
export default function koaDynamicRegistrationScopeStrip(envSet: EnvSet): MiddlewareType {
  return async (ctx, next) => {
    const { body } = ctx.request;

    if (
      ctx.method === 'POST' &&
      ctx.path === registrationPath &&
      isDynamicClientRegistrationEnabled(envSet) &&
      typeof body === 'object' &&
      body !== null &&
      !Array.isArray(body) &&
      'scope' in body
    ) {
      ctx.request.body = Object.fromEntries(
        Object.entries(body).filter(([key]) => key !== 'scope')
      );
    }

    return next();
  };
}
