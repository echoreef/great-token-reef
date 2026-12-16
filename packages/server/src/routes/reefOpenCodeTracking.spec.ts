import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../app.ts';
import type { OpenCodeUsageScanner } from '../services/openCodeUsageScanner.ts';
import { reefOpenCode } from './reefOpenCode.ts';

function app(scanner?: Partial<OpenCodeUsageScanner>) {
  const routes = new Hono<AppEnv>();
  routes.use('*', async (c, next) => {
    if (scanner) c.set('openCodeScanner', scanner as OpenCodeUsageScanner);
    await next();
  });
  return routes.route('/opencode', reefOpenCode);
}

describe('OpenCode tracking route adapters', () => {
  it('returns an idle status when no scanner is attached', async () => {
    const response = await app().request('/opencode/status');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      enabled: false, lastScanAt: null, backfilling: false, files: 0,
      diagnosticCount: 0, errors: [], rootErrors: [],
    });
  });

  it('delegates GET /status without triggering a scan', async () => {
    const status = {
      enabled: true, lastScanAt: 123, backfilling: false, files: 1,
      diagnosticCount: 0, errors: [], rootErrors: [],
    };
    const scan = vi.fn();
    const response = await app({ status: () => status, scan }).request('/opencode/status');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(status);
    expect(scan).not.toHaveBeenCalled();
  });
});
