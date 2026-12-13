import type { Browser } from 'playwright';
import { getEnvironment, type Environment } from '../../config/environment';
import { BrowserFailureError, ControlError } from '../errors';
import { flows } from './policy';
import { checkDeadline, scope } from './budget';

type BrowserStatus = 'sandbox_unverified' | 'browser_missing' | 'verified' | 'probe_timeout';
const status = new WeakMap<Environment, BrowserStatus>();
export function capabilityState() {
  const env = getEnvironment();
  const reason = status.get(env) ?? 'sandbox_unverified';
  const browser = reason === 'verified' || reason === 'probe_timeout';
  const { embed, search } = flows(env);
  return {
    capabilities: {
      httpExtraction: true,
      browserExtraction: browser,
      screenshots: browser,
      semanticSearch: embed,
    },
    reasons: {
      ...(reason !== 'verified' && { browserExtraction: reason, screenshots: reason }),
      ...(!embed && { semanticSearch: 'disclosure_denied' }),
      ...(!search && { search: 'disclosure_denied' }),
    },
  };
}

async function launch(timeout = 10000): Promise<Browser> {
  const { chromium } = await import('playwright');
  return chromium.launch({
    chromiumSandbox: true,
    headless: true,
    timeout,
    // Only fulfilled routes may communicate with the network.
    args: [
      '--disable-background-networking',
      '--disable-quic',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:0',
      '--proxy-bypass-list=<-loopback>',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ],
  });
}

// Read Chromium's own runtime assessment in a fresh context before any remote content.
async function assertSandbox(browser: Browser) {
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

export async function probeBrowser() {
  const env = getEnvironment();
  if (status.has(env)) return;
  let browser: Browser | undefined;
  try {
    browser = await launch();
    await assertSandbox(browser);
    status.set(env, 'verified');
  } catch (error) {
    // A transient launch failure still requires successful verification on every use.
    if (
      error instanceof Error &&
      (error.name === 'TimeoutError' || /ENOMEM|EAGAIN|EMFILE/.test(error.message))
    )
      status.set(env, 'probe_timeout');
    else if (
      !browser &&
      error instanceof Error &&
      /executable (doesn't exist|not found)|ENOENT|Cannot find (module|package)/i.test(
        error.message
      )
    )
      status.set(env, 'browser_missing');
    else status.set(env, 'sandbox_unverified');
  } finally {
    await browser?.close().catch(() => {});
  }
}

export async function withBrowser<T>(work: (browser: Browser) => Promise<T>) {
  if (!capabilityState().capabilities.browserExtraction)
    throw new ControlError('capability_unavailable');
  const { signal } = scope();
  checkDeadline();
  let launching: Promise<Browser>;
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= launching.then(browser => browser.close()).catch(() => {}));
  signal.addEventListener('abort', close, { once: true });
  launching = launch(Math.max(1, Math.min(10000, scope().end - performance.now())));
  try {
    const browser = await launching.catch(() => {
      throw new BrowserFailureError();
    });
    checkDeadline();
    await assertSandbox(browser);
    checkDeadline();
    return await work(browser);
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}
