/**
 * @overview OAuth 2.0 Dynamic Client Registration (RFC 7591) support.
 *
 * The oidc-provider fork implements the registration endpoint (validation, ID/secret factories,
 * policies, RFC 7592 management) — this module wires the feature into the provider, defines
 * which metadata a registration may carry, and materializes each registration as a Logto
 * application row so the rest of the system (client resolution, consent, admin management)
 * treats it like any other registered client.
 *
 * Dynamically registered clients are third-party by definition. Unlike admin-created third-party
 * applications there is no per-application consent configuration to consult, so their resource
 * scopes are governed by the tenant-wide ceiling — the same enforcement path as the CIMD clients
 * (`filterResourceScopesForTheCimdClient`).
 *
 * @see {@link https://www.rfc-editor.org/rfc/rfc7591 | RFC 7591}
 */

import { mobileUriSchemeProtocolRegEx, ReservedScope } from '@logto/core-kit';
import {
  ApplicationType,
  CustomClientMetadataKey,
  GrantType,
  internalPrefix,
  isBuiltInApplicationId,
  isCimdClientId,
  type OidcClientMetadata,
} from '@logto/schemas';
import { generateStandardId, generateStandardSecret } from '@logto/shared';
import { conditional, type Optional, trySafe } from '@silverhand/essentials';
import { errors, type AllClientMetadata } from 'oidc-provider';

import type { EnvSet } from '#src/env-set/index.js';
import type Queries from '#src/tenants/Queries.js';

import { buildOidcClientMetadata } from './utils.js';

/**
 * Whether the tenant has enabled dynamic client registration in its configs. The provider is
 * built once per stored config, so every consumer observes the same value for its lifetime.
 */
export const isDynamicClientRegistrationEnabled = (envSet: EnvSet): boolean =>
  envSet.oidc.dcrEnabled;

/**
 * Build the `features.registration` entry for the provider configuration, or `undefined` when the
 * feature is disabled — with the entry absent the fork keeps registration off, so discovery does
 * not publish `registration_endpoint` and the routes are not mounted.
 *
 * The stock `idFactory` generates a nanoid directly; replacing it with the Logto-style generator
 * keeps identifiers uniform with other applications and pins the length to the `applications.id`
 * column width (21).
 */
export const buildDynamicRegistrationFeature = (
  envSet: EnvSet
): Optional<{
  registration: {
    enabled: true;
    issueRegistrationAccessToken: false;
    idFactory: () => string;
  };
}> =>
  conditional(
    isDynamicClientRegistrationEnabled(envSet) && {
      registration: {
        enabled: true,
        /**
         * RFC 7592 management routes stay disabled, so a registration access token would serve
         * nothing; skipping it also sidesteps the model's undefined TTL, which the account's
         * adapter cannot persist (`expires_at` is `NOT NULL`, and "never" has no representation).
         */
        issueRegistrationAccessToken: false,
        idFactory: () => generateStandardId(),
      },
    }
  );

/**
 * The scope-enforcement class of a resolved client identifier.
 *
 * - `dynamic`: created through dynamic client registration — governed by the tenant ceiling.
 * - `third-party`: a registered third-party application — governed by its own consent config.
 * - `first-party`: everything else — full scopes.
 */
type ApplicationEnforcementClass = 'dynamic' | 'third-party' | 'first-party';

/**
 * Resolve which scope-enforcement rules apply to a client identifier with a single application
 * lookup — the resource-scope paths need both the dynamic-registration marker and the
 * third-party flag, and resolving them together keeps the hot authorization path at one read.
 *
 * Built-in and CIMD (URL-shaped) identifiers resolve by shape alone, keeping those paths
 * database-free. Lookup failures fold into `third-party`, the same fail-closed direction as
 * `isThirdPartyApplication`, so a database outage can never grant first-party treatment.
 */
export const resolveApplicationEnforcementClass = async (
  queries: Queries,
  clientId: string
): Promise<ApplicationEnforcementClass> => {
  if (isBuiltInApplicationId(clientId)) {
    return 'first-party';
  }

  if (isCimdClientId(clientId)) {
    return 'third-party';
  }

  try {
    const application = await queries.applications.findApplicationById(clientId);

    if (
      application.customClientMetadata[CustomClientMetadataKey.DynamicClientRegistration] === true
    ) {
      return 'dynamic';
    }

    return application.isThirdParty ? 'third-party' : 'first-party';
  } catch {
    return 'third-party';
  }
};

/**
 * The OP scopes of a dynamically registered client, mirroring the CIMD client transform: the
 * tenant-wide user-scope ceiling stands in for the per-application consent configuration that
 * registered third-party applications read.
 */
export const getDynamicClientOpScopes = async (cimdQueries: Queries['cimd']): Promise<string[]> => [
  ReservedScope.OpenId,
  ReservedScope.OfflineAccess,
  ...(await cimdQueries.userScopes.findAll()),
];

/** Hosts whose plain `http` redirect targets are loopback, per the MCP authorization guidance. */
const loopbackHostnames = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Schemes that must never be accepted as a redirect target even though they match the mobile pattern. */
// eslint-disable-next-line no-script-url -- scheme names to deny, not an executable URL
const forbiddenRedirectSchemes = new Set(['javascript:', 'data:', 'file:', 'vbscript:']);

const invalidRedirectUri = (uri: string) =>
  new errors.InvalidClientMetadata(
    `redirect_uri ${uri} must use https, loopback http, or a custom URI scheme`
  );

/**
 * Validate a dynamically registered redirect target. Web clients must use `https`; native clients
 * may use loopback `http` (the MCP recommended pattern) or a custom URI scheme — the same scheme
 * family native applications register through the admin console, minus the executable protocols.
 */
export const assertDynamicRegistrationRedirectUri = (uri: string) => {
  const parsed = trySafe(() => new URL(uri));

  if (!parsed) {
    throw new errors.InvalidClientMetadata(`redirect_uri ${uri} is not a valid absolute URI`);
  }

  if (parsed.hash) {
    throw new errors.InvalidClientMetadata(`redirect_uri ${uri} must not contain a fragment`);
  }

  if (parsed.protocol === 'https:') {
    return;
  }

  if (parsed.protocol === 'http:') {
    if (loopbackHostnames.has(parsed.hostname)) {
      return;
    }

    throw invalidRedirectUri(uri);
  }

  if (
    forbiddenRedirectSchemes.has(parsed.protocol) ||
    !mobileUriSchemeProtocolRegEx.test(parsed.protocol)
  ) {
    throw invalidRedirectUri(uri);
  }
};

const redirectUriCountLimit = 10;

const parseRedirectUriList = (value: unknown, field: string): string[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new errors.InvalidClientMetadata(`${field} must be an array of strings`);
  }

  const items = value.filter((item): item is string => typeof item === 'string');

  if (items.length !== value.length) {
    throw new errors.InvalidClientMetadata(`${field} must be an array of strings`);
  }

  if (items.length > redirectUriCountLimit) {
    throw new errors.InvalidClientMetadata(
      `${field} must not contain more than ${redirectUriCountLimit} entries`
    );
  }

  const uris = [...new Set(items)];

  for (const uri of uris) {
    assertDynamicRegistrationRedirectUri(uri);
  }

  return uris;
};

/** Native clients get the native application type; everything else (the provider default, `web`) is an SPA. */
export const applicationTypeFromDynamicRegistrationMetadata = (
  metadata: AllClientMetadata
): ApplicationType =>
  metadata.application_type === 'native' ? ApplicationType.Native : ApplicationType.SPA;

const dynamicClientFallbackName = 'Dynamic client';

const normalizeClientName = (value: unknown): string => {
  if (typeof value !== 'string') {
    return dynamicClientFallbackName;
  }

  const cleaned = value
    // eslint-disable-next-line no-control-regex -- strip control characters from an untrusted remote value before persisting it as a name
    .replaceAll(/[\u0000-\u001F\u007F]/gu, ' ')
    .replaceAll(/\s+/gu, ' ')
    .trim();

  return cleaned ? cleaned.slice(0, 256) : dynamicClientFallbackName;
};

const allowedGrantTypes = new Set<string>([GrantType.AuthorizationCode, GrantType.RefreshToken]);

/**
 * Materialize a dynamic registration as a Logto application row.
 *
 * Invoked by the client adapter's `upsert` for every RFC 7591 registration — the provider
 * constructor has already normalized and validated the metadata; this function re-asserts the
 * tenant policy (public client, pinned grants, registrable redirect targets) before anything is
 * written, then stores the row so the standard client resolution path serves it from here on.
 */
export const upsertDynamicClientApplication = async (
  envSet: EnvSet,
  queries: Queries,
  clientId: string,
  metadata: AllClientMetadata
): Promise<void> => {
  if (!isDynamicClientRegistrationEnabled(envSet)) {
    throw new errors.InvalidClientMetadata('dynamic client registration is not enabled');
  }

  /** Only public clients participate; confidential registrations would need a secret lifecycle. */
  if (metadata.token_endpoint_auth_method !== 'none' || metadata.client_secret !== undefined) {
    throw new errors.InvalidClientMetadata(
      'dynamically registered clients must be public; set token_endpoint_auth_method to "none"'
    );
  }

  const grantTypes = metadata.grant_types;

  if (
    grantTypes !== undefined &&
    (!Array.isArray(grantTypes) || grantTypes.some((grant) => !allowedGrantTypes.has(grant)))
  ) {
    throw new errors.InvalidClientMetadata(
      'grant_types must only contain authorization_code and refresh_token'
    );
  }

  const redirectUris = parseRedirectUriList(metadata.redirect_uris, 'redirect_uris');

  if (redirectUris.length === 0) {
    throw new errors.InvalidClientMetadata('redirect_uris must contain at least one entry');
  }

  const postLogoutRedirectUris = parseRedirectUriList(
    metadata.post_logout_redirect_uris,
    'post_logout_redirect_uris'
  );

  const name = normalizeClientName(metadata.client_name);
  const type = applicationTypeFromDynamicRegistrationMetadata(metadata);
  const oidcClientMetadata: OidcClientMetadata = buildOidcClientMetadata({
    redirectUris,
    postLogoutRedirectUris,
  });
  const customClientMetadata = {
    [CustomClientMetadataKey.DynamicClientRegistration]: true,
  };

  const existing = await trySafe(async () => queries.applications.findApplicationById(clientId));

  if (existing) {
    /**
     * RFC 7592 updates share this path, but only ever for a registration this feature created —
     * anything else colliding on the identifier must stay untouched.
     */
    if (!existing.customClientMetadata[CustomClientMetadataKey.DynamicClientRegistration]) {
      throw new errors.InvalidClientMetadata(`client id ${clientId} is already in use`);
    }

    await queries.applications.updateApplicationById(clientId, { name, oidcClientMetadata });
    return;
  }

  await queries.applications.insertApplication({
    id: clientId,
    name,
    /**
     * The column stores an internal secret for every application; public clients authenticate
     * with none, so this never reaches a client and no `application_secrets` row is created.
     */
    secret: internalPrefix + generateStandardSecret(),
    type,
    oidcClientMetadata,
    customClientMetadata,
    isThirdParty: true,
    appLevelAccessControlEnabled: false,
  });
};
