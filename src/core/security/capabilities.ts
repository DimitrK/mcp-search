import { capabilityChanged } from './capabilityEvents';
import type { Browser } from 'playwright';
import { getEnvironment, type Environment } from '../../config/environment';
import { BrowserFailureError, ControlError } from '../errors';
import { flows, pinned } from './policy';
import { checkDeadline, scope, onCancel, track, boundedCleanup, CleanupError } from './budget';

type BrowserStatus = 'sandbox_unverified' | 'browser_missing' | 'verified' | 'probe_pending';
const status = new WeakMap<Environment, BrowserStatus>();
function buildState(
  env: Environment,
  reason: BrowserStatus,
  embeddingPinned: boolean,
  searchPinned: boolean
) {
  const browser = reason === 'verified';
  const { embed, search } = flows(env);
  return Object.freeze({
    capabilities: Object.freeze({
      httpExtraction: true,
      browserExtraction: browser,
      screenshots: browser,
      semanticSearch: embed && embeddingPinned,
    }),
    reasons: Object.freeze({
      ...(reason !== 'verified' && { browserExtraction: reason, screenshots: reason }),
      ...(embed && !embeddingPinned && { semanticSearch: 'endpoint_denied' }),
      ...(search && !searchPinned && { search: 'endpoint_denied' }),
      ...(!embed && { semanticSearch: 'disclosure_denied' }),
      ...(!search && { search: 'disclosure_denied' }),
    }),
  });
}

const published = new WeakMap<
  Environment,
  {
    reason: BrowserStatus;
    embeddingPinned: boolean;
    searchPinned: boolean;
    state: ReturnType<typeof buildState>;
  }
>();
export function capabilityState() {
  const env = getEnvironment();
  const reason = status.get(env) ?? 'sandbox_unverified';
  const embeddingPinned = pinned('embedding');
  const searchPinned = pinned(env.SEARCH_PROVIDER);
  const previous = published.get(env);
  if (
    previous?.reason === reason &&
    previous.embeddingPinned === embeddingPinned &&
    previous.searchPinned === searchPinned
  )
    return previous.state;
  const state = buildState(env, reason, embeddingPinned, searchPinned);
  published.set(env, { reason, embeddingPinned, searchPinned, state });
  return state;
}

async function launch(timeout = 10000): Promise<Browser> {
  const { chromium } = await import('playwright');
  checkDeadline();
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
    try {
      const browser = await launch();
      try {
        await assertSandbox(browser);
      } finally {
        await boundedCleanup(() => browser.close());
      }
      status.set(env, 'verified');
      if (env === getEnvironment()) await capabilityChanged();
    } catch (error) {
      status.set(
        env,
        error instanceof CleanupError
          ? 'sandbox_unverified'
          : permanentFailure(error) ?? 'probe_pending'
      );
    } finally {
      probing.delete(env);
    }
  })();
  probing.set(env, probe);
  return probe;
}

export async function retryBrowserProbe() {
  if (status.get(getEnvironment()) === 'probe_pending') {
    await probeBrowser();
  }
}

export async function withBrowser<T>(work: (browser: Browser) => Promise<T>) {
  if (!capabilityState().capabilities.browserExtraction)
    throw new ControlError('capability_unavailable');
  checkDeadline();

  const env = getEnvironment();
  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= track(
      boundedCleanup(() =>
        launching.then(
          browser => browser.close(),
          () => undefined
        )
      ).catch(error => {
        status.set(env, 'sandbox_unverified');
        if (getEnvironment() === env) void capabilityChanged();
        throw error;
      })
    ));
  const launching = launch(Math.max(1, Math.min(10000, scope().end - performance.now())));
  const detach = onCancel(close);
  try {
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
        await capabilityChanged();
      }
      throw new ControlError('capability_unavailable');
    }
    return await work(browser);
  } finally {
    try {
      await close();
    } finally {
      detach();
    }
  }
}
