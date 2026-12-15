import { defaultDcrConfig, type DcrConfig } from '@logto/schemas';
import { pickDefault } from '@logto/shared/esm';

import { MockTenant } from '#src/test-utils/tenant.js';
import { createRequester } from '#src/utils/test-utils.js';

const { jest } = import.meta;

const logtoConfigQueries = {
  getDcrConfig: jest.fn(async (): Promise<DcrConfig> => defaultDcrConfig),
  upsertDcrConfig: jest.fn(),
};

const settingRoutes = await pickDefault(import('./index.js'));

describe('DCR config routes', () => {
  const tenantContext = new MockTenant(undefined, { logtoConfigs: logtoConfigQueries });

  const routeRequester = createRequester({
    authedRoutes: settingRoutes,
    tenantContext,
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('GET /configs/dcr', () => {
    it('resolves a missing config row to the disabled state', async () => {
      const response = await routeRequester.get('/configs/dcr');

      expect(response.status).toEqual(200);
      expect(response.body).toEqual({ enabled: false });
    });

    it('returns the stored config', async () => {
      logtoConfigQueries.getDcrConfig.mockResolvedValueOnce({ enabled: true });

      const response = await routeRequester.get('/configs/dcr');

      expect(response.status).toEqual(200);
      expect(response.body).toEqual({ enabled: true });
    });
  });

  describe('PATCH /configs/dcr', () => {
    it('merges the patch onto the current config and upserts the whole object', async () => {
      const response = await routeRequester.patch('/configs/dcr').send({ enabled: true });

      expect(response.status).toEqual(200);
      expect(logtoConfigQueries.upsertDcrConfig).toHaveBeenCalledWith({ enabled: true });
      expect(response.body).toEqual({ enabled: true });
    });
  });
});
