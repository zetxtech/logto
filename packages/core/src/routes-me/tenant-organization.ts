import {
  TenantRole,
  Users,
  defaultTenantId,
  forkSelfHostedQuota,
  getTenantOrganizationId,
  getTenantRole,
  type LicenseQuota,
} from '@logto/schemas';

import { EnvSet } from '#src/env-set/index.js';
import RequestError from '#src/errors/RequestError/index.js';
import LicenseReader from '#src/license/LicenseReader.js';
import type OrganizationQueries from '#src/queries/organization/index.js';
import assertThat from '#src/utils/assert-that.js';

/**
 * The organization in the admin tenant that represents the only tenant of a self-hosted
 * deployment. Its members are the people who can sign in to Console.
 */
export const tenantOrganizationId = getTenantOrganizationId(defaultTenantId);

/** Tenant organizations on Cloud are managed by the Cloud service, not by their members here. */
export const assertNotCloud = () => {
  assertThat(
    !EnvSet.values.isCloud,
    new RequestError({ code: 'request.feature_not_supported', status: 501 })
  );
};

/**
 * Refuse a change the installed license does not grant. A license past its grace period grants
 * nothing, the same as in `SubscriptionLibrary.getSelfHostedSubscription`.
 *
 * Fork (zetxtech/logto): without a license the deployment gets `forkSelfHostedQuota`, matching the
 * entitlements core reports everywhere else on this fork.
 */
export const assertLicenseGrants = async (
  feature: Exclude<keyof LicenseQuota, 'samlApplicationsLimit'>
) => {
  const license = await LicenseReader.shared.read(await EnvSet.sharedPool);
  const granted =
    license && Date.parse(license.graceEndsAt) > Date.now()
      ? license.quota
      : forkSelfHostedQuota;

  assertThat(
    granted[feature],
    new RequestError({ code: 'subscription.limit_exceeded', status: 403, data: { key: feature } })
  );
};

/** Authorization of the tenant organization members, by their tenant roles. */
export const createTenantMemberAuthorization = ({
  queries: { organizations },
}: {
  queries: { organizations: OrganizationQueries };
}) => {
  const isAdmin = async (userId: string) =>
    organizations.relations.usersRoles.exists({
      organizationId: tenantOrganizationId,
      organizationRoleId: getTenantRole(TenantRole.Admin).id,
      userId,
    });

  // Not `auth.forbidden`: Console signs the user out on it, while a removed member should only
  // see the request fail.
  const assertAdmin = async (userId: string) => {
    assertThat(
      await isAdmin(userId),
      new RequestError({ code: 'auth.expected_role_not_found', status: 403 })
    );
  };

  /** Refuse to remove the only admin left. */
  const assertNotLastAdmin = async (userId: string) => {
    const [count, admins] = await organizations.relations.usersRoles.getEntities(
      Users,
      {
        organizationId: tenantOrganizationId,
        organizationRoleId: getTenantRole(TenantRole.Admin).id,
      },
      { limit: 2, offset: 0 }
    );

    assertThat(
      count > 1 || admins[0]?.id !== userId,
      new RequestError({
        code: 'request.invalid_input',
        status: 422,
        details: 'You cannot remove the last admin.',
      })
    );
  };

  return { isAdmin, assertAdmin, assertNotLastAdmin };
};
