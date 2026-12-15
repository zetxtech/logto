import { type EnvSet } from '#src/env-set/index.js';
import createMockContext from '#src/test-utils/jest-koa-mocks/create-mock-context.js';

import koaDynamicRegistrationScopeStrip from './koa-dynamic-registration-scope.js';

const { jest } = import.meta;

const buildEnvSet = (dcrEnabled: boolean): EnvSet => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions -- minimal env-set stub scoped to the field the middleware reads
  return { oidc: { dcrEnabled } } as EnvSet;
};

const run = async (
  {
    method = 'POST',
    path = '/reg',
    body,
  }: { method?: 'POST' | 'GET'; path?: string; body?: unknown },
  { dcrEnabled = true } = {}
) => {
  const ctx = createMockContext({ url: path, method, requestBody: body });
  const next = jest.fn();

  await koaDynamicRegistrationScopeStrip(buildEnvSet(dcrEnabled))(ctx, next);

  expect(next).toHaveBeenCalledTimes(1);

  return ctx.request.body;
};

describe('koaDynamicRegistrationScopeStrip()', () => {
  it('strips the scope declaration from a registration body', async () => {
    await expect(
      run({
        body: {
          client_name: 'MCP client',
          scope: 'read:users offline_access',
          redirect_uris: ['http://127.0.0.1:5321/callback'],
        },
      })
    ).resolves.toEqual({
      client_name: 'MCP client',
      redirect_uris: ['http://127.0.0.1:5321/callback'],
    });
  });

  it('keeps a body without a scope declaration as-is', async () => {
    const body = { client_name: 'MCP client' };

    await expect(run({ body })).resolves.toBe(body);
  });

  it('ignores non-registration routes, other methods, and non-object bodies', async () => {
    await expect(run({ path: '/auth', body: { scope: 'openid' } })).resolves.toEqual({
      scope: 'openid',
    });
    await expect(run({ method: 'GET', body: { scope: 'openid' } })).resolves.toEqual({
      scope: 'openid',
    });
    await expect(run({ body: 'scope=openid' })).resolves.toBe('scope=openid');
  });

  it('does nothing while the feature is disabled', async () => {
    await expect(run({ body: { scope: 'read:users' } }, { dcrEnabled: false })).resolves.toEqual({
      scope: 'read:users',
    });
  });
});
