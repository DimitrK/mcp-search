import type { Browser, LaunchOptions } from 'playwright';
import { ControlError } from '../errors';
import { checkDeadline } from './budget';

export async function launchSandboxed(options: LaunchOptions): Promise<Browser> {
  const { chromium } = await import('playwright');
  checkDeadline();
  return chromium.launch({ ...options, chromiumSandbox: true });
}

// Read Chromium's own runtime assessment in a fresh context before any remote content.
export async function assertSandbox(browser: Browser) {
  const page = await browser.newPage();
  try {
    await page.goto('chrome://sandbox/', { timeout: 3000 });
    const report = await page.locator('body').innerText({ timeout: 3000 });
    if (
      page.url() !== 'chrome://sandbox/' ||
      !/Seccomp-BPF sandbox\s+Yes\b/i.test(report) ||
      !/PID namespaces\s+Yes\b/i.test(report) ||
      !/you are adequately sandboxed/i.test(report)
    )
      throw new ControlError('capability_unavailable');
  } finally {
    await page.close();
  }
}
