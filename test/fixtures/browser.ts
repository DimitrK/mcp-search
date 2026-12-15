import { expect, jest } from '@jest/globals';
import { capabilityState, probeBrowser } from '../../src/core/security/capabilities';
import * as sandbox from '../../src/core/security/chromiumSandbox';
import * as addresses from '../../src/core/security/publicHttpUrl';
import * as policy from '../../src/core/security/policy';

// Exercise real Chromium rendering with trusted fixture HTML. Only the host
// sandbox is a test double. The production probe is covered in securityI1a.
export async function useFixtureBrowser(origins: ReadonlySet<string>) {
  const { chromium } = await import('playwright');
  const validate = addresses.assertPublicHttpUrl;
  jest
    .spyOn(addresses, 'assertPublicHttpUrl')
    .mockImplementation(value => (origins.has(new URL(value).origin) ? value : validate(value)));
  const destination = policy.publicDestination;
  jest.spyOn(policy, 'publicDestination').mockImplementation(url => {
    if (!origins.has(url.origin)) throw new addresses.BlockedAddressError();
    return destination(url);
  });
  jest.spyOn(sandbox, 'launchSandboxed').mockImplementation(options => chromium.launch(options));
  jest.spyOn(sandbox, 'assertSandbox').mockResolvedValue(undefined);
  await probeBrowser();
  expect(capabilityState().capabilities.browserExtraction).toBe(true);
}
