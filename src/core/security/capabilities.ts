import type { Browser } from 'playwright';
import { getEnvironment, type Environment } from '../../config/environment';
import { BrowserFailureError, ControlError } from '../errors';
import { flows, pinned } from './policy';
import { checkDeadline, scope } from './budget';

type BrowserStatus = 'sandbox_unverified' | 'browser_missing' | 'verified' | 'probe_pending';
const status = new WeakMap<Environment, BrowserStatus>();
// Every input that can change within a deployment participates in the key.
const states = new WeakMap<Environment, ReturnType<typeof makeState>>();
export function capabilityState() {
  const env = getEnvironment();
  const reason = status.get(env) ?? 'sandbox_unverified';
  const embedding = pinned('embedding');
  const provider = pinned(env.SEARCH_PROVIDER);
  let state = states.get(env);
  if (
    !state ||
    state.reason !== reason ||
    state.embedding !== embedding ||
    state.provider !== provider
  ) {
    state = makeState(env, reason, embedding, provider);
    states.set(env, state);
  }
  return state.meta;
}
function makeState(env: Environment, reason: BrowserStatus, embedding: boolean, provider: boolean) {
  const browser = reason === 'verified';
  const { embed, search } = flows(env);
  const meta = {
    capabilities: {
      httpExtraction: true,
      browserExtraction: browser,
      screenshots: browser,
      semanticSearch: embed && embedding,
    },
    reasons: {
      ...(reason !== 'verified' && { browserExtraction: reason, screenshots: reason }),
      ...(embed && !embedding && { semanticSearch: 'endpoint_denied' }),
      ...(search && !provider && { search: 'endpoint_denied' }),
      ...(!embed && { semanticSearch: 'disclosure_denied' }),
      ...(!search && { search: 'disclosure_denied' }),
    },
  };
  Object.freeze(meta.capabilities);
  Object.freeze(meta.reasons);
  return { reason, embedding, provider, meta: Object.freeze(meta) };
}

async function launch(timeout = 10000): Promise<Browser> {
  const { chromium } = await import('playwright');
  return chromium.launch({
    // Full Chromium supports chrome://sandbox, unlike the default headless shell.
    channel: 'chromium',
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

function permanentFailure(error: unknown): BrowserStatus | undefined {
  if (error instanceof ControlError && error.reason === 'capability_unavailable')
    return 'sandbox_unverified';
  if (!(error instanceof Error)) return;
  if (
    /executable (doesn't exist|not found)|ENOENT|Cannot find (module|package)/i.test(error.message)
  )
    return 'browser_missing';
  if (
    /sandboxing failed|no usable sandbox|without --no-sandbox|ERR_INVALID_URL/i.test(error.message)
  )
    return 'sandbox_unverified';
}

const probing = new WeakMap<Environment, Promise<void>>();
export async function probeBrowser() {
  const env = getEnvironment();
  const previous = status.get(env);
  if (previous && previous !== 'probe_pending') return;
  if (probing.has(env)) return probing.get(env);
  const probe = (async () => {
    let browser: Browser | undefined;
    try {
      browser = await launch();
      await assertSandbox(browser);
      status.set(env, 'verified');
    } catch (error) {
      status.set(env, permanentFailure(error) ?? 'probe_pending');
    } finally {
      await browser?.close().catch(() => {});
      probing.delete(env);
    }
  })();
  probing.set(env, probe);
  return probe;
}

let changed: (() => Promise<void>) | undefined;
export function onBrowserChange(notify: () => Promise<void>) {
  changed = notify;
}
export async function retryBrowserProbe() {
  if (status.get(getEnvironment()) === 'probe_pending') {
    await probeBrowser();
    if (capabilityState().capabilities.screenshots) await changed?.().catch(() => {});
  }
}

export async function withBrowser<T>(work: (browser: Browser) => Promise<T>) {
  if (!capabilityState().capabilities.browserExtraction)
    throw new ControlError('capability_unavailable');
  const { signal } = scope();
  checkDeadline();

  let closing: Promise<void> | undefined;
  const close = () => (closing ??= launching.then(browser => browser.close()).catch(() => {}));
  signal.addEventListener('abort', close, { once: true });
  const launching = launch(Math.max(1, Math.min(10000, scope().end - performance.now())));
  try {
    const env = getEnvironment();
    let browser: Browser;
    try {
      browser = await launching;
      checkDeadline();
      await assertSandbox(browser);
      checkDeadline();
    } catch (error) {
      checkDeadline();
      const reason = permanentFailure(error);
      if (!reason) throw new BrowserFailureError();
      if (status.get(env) === 'verified') {
        status.set(env, reason);
        await changed?.().catch(() => {});
      }
      throw new ControlError('capability_unavailable');
    }
    return await work(browser);
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}
