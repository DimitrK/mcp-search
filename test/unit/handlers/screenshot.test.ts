import { runTool, failure } from '../../../src/mcp/results/publish';
import {
  fitDimensions,
  MAX_BASE64,
  MAX_EDGE,
  MAX_PIXELS,
} from '../../../src/handlers/screenshotImage';
import { assertPublicHttpUrl, BlockedAddressError } from '../../../src/core/security/publicHttpUrl';
import { assertPublicWebSocketUrl } from '../../../src/handlers/screenshotAddresses';
import { overlayAction } from '../../../src/handlers/screenshotOverlays';

import { ScreenshotInput } from '../../../src/mcp/schemas';

const blocked = [
  'http://127.0.0.1/',
  'http://10.0.0.1/',
  'http://172.16.0.1/',
  'http://192.168.1.1/',
  'http://169.254.169.254/',
  'http://100.64.0.1/',
  'http://100.100.100.200/',
  'http://[::1]/',
  'http://[fc00::1]/',
  'http://[::ffff:7f00:1]/',
  'http://localhost/',
  'http://foo.local/',
  'http://metadata.google.internal/',
];

describe('screenshot bounds and guards', () => {
  it('fits dimensions within both raster budgets and preserves aspect ratio', () => {
    expect(ScreenshotInput.parse({ url: 'https://example.com' })).toMatchObject({
      width: 1280,
      height: 800,
      quality: 80,
      capture: 'viewport',
      dismissOverlays: true,
    });
    expect(ScreenshotInput.safeParse({ url: 'https://example.com', width: 319 }).success).toBe(
      false
    );
    expect(ScreenshotInput.safeParse({ url: 'https://example.com', height: 1201 }).success).toBe(
      false
    );
    for (const [width, height] of [
      [1280, 800],
      [1920, 1200],
      [1280, 4000],
      [320, 4000],
      [8000, 200],
    ]) {
      const fitted = fitDimensions(width, height);
      expect(fitted.width * fitted.height).toBeLessThanOrEqual(MAX_PIXELS);
      expect(Math.max(fitted.width, fitted.height)).toBeLessThanOrEqual(MAX_EDGE);
      expect(Math.abs(fitted.width / fitted.height / (width / height) - 1)).toBeLessThan(0.01);
    }
    expect(MAX_BASE64).toBe(1_500_000);
  });

  it.each(blocked)('blocks private or metadata address %s', url => {
    expect(() => assertPublicHttpUrl(url)).toThrow(BlockedAddressError);
  });

  it('preserves fragments on public URLs', () => {
    expect(assertPublicHttpUrl('https://example.com/#/route')).toBe('https://example.com/#/route');
    expect(() => assertPublicWebSocketUrl('ws://10.0.0.1/feed')).toThrow(BlockedAddressError);
  });

  it('maps blocked_address into the standard tool error envelope', async () => {
    const result = await runTool(async () => failure(new BlockedAddressError()));
    expect(result.structuredContent.error).toEqual({
      code: 'blocked_address',
      recovery: 'none',
      message: expect.any(String),
    });
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    expect(result.structuredContent.error).not.toHaveProperty('retryAfterMs');
  });

  it('selects only unambiguous reject or close controls', () => {
    expect(overlayAction('Reject all')).toBe('reject');
    expect(overlayAction('Only necessary')).toBe('reject');
    expect(overlayAction('Close')).toBe('close');
    expect(overlayAction('×')).toBe('close');
    for (const label of [
      'Accept all',
      'Allow cookies',
      'Continue',
      'Sign in',
      'Subscribe',
      'Manage choices',
    ]) {
      expect(overlayAction(label)).toBeUndefined();
    }
  });
});
