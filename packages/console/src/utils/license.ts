import { forkSelfHostedQuota } from '@logto/schemas';

import { type License } from '@/types/license';

/**
 * Key expiry and refresh refusals do not remove entitlements until the offline grace ends.
 *
 * Fork (zetxtech/logto): without a license the deployment gets `forkSelfHostedQuota` rather than the
 * locked OSS defaults, matching what core reports for the same deployment.
 */
export const getEffectiveLicenseQuota = (license?: License, now = Date.now()) =>
  license && Date.parse(license.graceEndsAt) > now ? license.quota : forkSelfHostedQuota;
