import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { chromium } from 'playwright';

export const DEFAULT_CHANNEL = process.env.PW_CHANNEL || 'chrome';
export const DEFAULT_LOGIN_URL = 'https://accounts.google.com/';
export const DEFAULT_OPEN_URL = 'https://www.google.com/';
export const DEFAULT_CHECK_URL = 'https://myaccount.google.com/';
// The page a signed-in profile is dropped onto: the client's Google listing, so signing in
// and landing on the listing are one step instead of two.
export const DEFAULT_LISTING_URL =
  'https://www.google.com/maps/place/Home+Cartel/@14.633509,120.9988941,17z/data=!4m8!3m7!1s0x3397b66dd630372d:0xfab63658f8f6c5f5!8m2!3d14.633509!4d121.001469!9m1!1b1!16s%2Fg%2F11gfdr08_7?entry=ttu&g_ep=EgoyMDI2MTIwNi4wIKXMDSoASAFQAw%3D%3D';

// Chrome refuses to reuse a user-data-dir that another instance has locked.
const STALE_LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile'];

function normalizeChannel(channel) {
  return !channel || channel === 'chromium' || channel === 'default' ? undefined : channel;
}

export function clearStaleProfileLocks(profileDir) {
  const removed = [];
  for (const name of STALE_LOCK_FILES) {
    const lockPath = path.join(profileDir, name);
    try {
      fs.rmSync(lockPath, { force: true });
      if (!fs.existsSync(lockPath)) removed.push(name);
    } catch {
      // Lock is held by a live process; leave it and let Chrome report the error.
    }
  }
  return removed;
}

export function describeLaunchFailure(err, profileDir, channel, platform = process.platform) {
  const message = String(err?.message || err);
  if (
    /ProcessSingleton|SingletonLock|lockfile|already (in use|running)|cannot create|user data directory is already in use|Opening in existing browser session/i.test(
      message
    )
  ) {
    if (platform === 'win32') {
      return new Error(
        `Profile directory is locked: ${profileDir}\n` +
          'Another Chrome instance is already using this profile. Close that Chrome window (or any earlier\n' +
          'review/open/login run for the same account) and try again. If no window is visible, end lingering\n' +
          'chrome.exe processes or remove any stale lockfile inside the profile directory.'
      );
    }
    return new Error(
      `Profile directory is locked: ${profileDir}\n` +
        'Another Chrome instance is already using this profile. Close that window (or any other run of this\n' +
        'script for the same account) and try again. If no window is open, delete the SingletonLock file\n' +
        'inside the profile directory.'
    );
  }
  if (channel) {
    return new Error(
      `Failed to launch Chrome (channel "${channel}") with profile ${profileDir}: ${message}\n` +
        'Try --channel chromium (after `npx playwright install chromium`) or --channel msedge.'
    );
  }
  return err instanceof Error ? err : new Error(message);
}

export async function launchBrowser({ headless = false, channel = DEFAULT_CHANNEL } = {}) {
  const normalizedChannel = normalizeChannel(channel);
  const launchOptions = normalizedChannel
    ? { headless, channel: normalizedChannel }
    : { headless };

  try {
    return await chromium.launch(launchOptions);
  } catch (err) {
    if (normalizedChannel) {
      throw new Error(
        `Failed to launch Playwright browser with channel "${normalizedChannel}": ${err.message}
` +
          'Try passing --channel chromium (after `npx playwright install chromium`) or --channel msedge.'
      );
    }
    throw err;
  }
}

/**
 * Launch a persistent Chrome profile for one account. Unlike a storageState file, the
 * profile keeps the whole signed-in browser state on disk, so a one-time manual sign-in
 * stays valid across runs without re-authenticating.
 */
export async function launchProfileContext(account, options = {}) {
  const { headless = false, channel = DEFAULT_CHANNEL, contextOptions = {} } = options;
  const profileDir = account.resolvedProfileDir;
  if (!profileDir) {
    throw new Error(`Account "${account.id}" has no resolvedProfileDir.`);
  }

  fs.mkdirSync(profileDir, { recursive: true });
  clearStaleProfileLocks(profileDir);

  const normalizedChannel = normalizeChannel(channel);
  try {
    const context = await chromium.launchPersistentContext(profileDir, {
      headless,
      // Without these, Chrome reports navigator.webdriver=true, which makes Google's
      // sign-in page refuse the browser ("This browser or app may not be secure").
      ignoreDefaultArgs: ['--enable-automation'],
      args: ['--disable-blink-features=AutomationControlled'],
      ...(normalizedChannel ? { channel: normalizedChannel } : {}),
      ...contextOptions,
    });
    const page = context.pages()[0] || (await context.newPage());
    return { context, page, profileDir };
  } catch (err) {
    throw describeLaunchFailure(err, profileDir, normalizedChannel);
  }
}

export async function closeProfileContext(context) {
  try {
    await context.close();
  } catch {
    // Chrome already gone.
  }
}

/**
 * Accessible landing pages that prove the profile is signed in. myaccount.google.com
 * redirects to the sign-in page when the session is dead.
 */
export async function isProfileSignedIn(page, { checkUrl = DEFAULT_CHECK_URL, timeoutMs = 30000 } = {}) {
  await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  return {
    signedIn: isGoogleAccountSignedInUrl(page.url()),
    finalUrl: page.url(),
    title: await page.title().catch(() => ''),
  };
}

export async function waitForEnter(promptText) {
  const rl = readline.createInterface({ input, output });
  try {
    await rl.question(promptText);
  } finally {
    rl.close();
  }
}

export async function captureSession(account, options = {}) {
  const {
    startUrl = DEFAULT_LOGIN_URL,
    channel = DEFAULT_CHANNEL,
    fresh = false,
    headless = false,
    waitForConfirmation,
  } = options;

  const statePath = account.resolvedStatePath;
  const hasExistingState = !fresh && fs.existsSync(statePath);

  const browser = await launchBrowser({ headless, channel });
  let closedEarly = false;
  browser.once('disconnected', () => {
    closedEarly = true;
  });

  try {
    const context = await browser.newContext(
      hasExistingState ? { storageState: statePath } : {}
    );
    context.once('close', () => {
      closedEarly = true;
    });

    const page = await context.newPage();
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' });

    if (typeof waitForConfirmation === 'function') {
      await waitForConfirmation({ browser, context, page, account });
    } else {
      console.log(`\nAccount: ${account.id}${account.email ? ` (${account.email})` : ''}`);
      console.log(`Browser opened at: ${startUrl}`);
      console.log('Complete Google sign-in manually in the browser window (including any 2FA or verification).');
      console.log('Leave the browser window open until after you press ENTER below.');
      await waitForEnter('Press ENTER here to save the storageState JSON (Ctrl+C to cancel)... ');
    }

    if (closedEarly) {
      throw new Error(
        'Browser was closed before saving. Re-run login and press ENTER in the terminal BEFORE closing the browser.'
      );
    }

    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    const state = await context.storageState({ path: statePath });

    return {
      id: account.id,
      email: account.email,
      storageStatePath: statePath,
      cookieCount: state.cookies.length,
      originCount: state.origins.length,
    };
  } finally {
    if (browser.isConnected()) {
      await browser.close();
    }
  }
}

export async function createSessionContext(account, options = {}) {
  const {
    headless = false,
    channel = DEFAULT_CHANNEL,
    contextOptions = {},
  } = options;

  const statePath = account.resolvedStatePath;
  if (!fs.existsSync(statePath)) {
    throw new Error(
      `No saved session found for "${account.id}" at ${statePath}. Run "npm run login -- ${account.id}" first.`
    );
  }

  const browser = await launchBrowser({ headless, channel });
  try {
    const context = await browser.newContext({
      ...contextOptions,
      storageState: statePath,
    });
    const page = await context.newPage();
    return { browser, context, page };
  } catch (err) {
    if (browser.isConnected()) {
      await browser.close();
    }
    throw err;
  }
}

export async function openWithSession(account, options = {}) {
  const {
    url = DEFAULT_OPEN_URL,
    channel = DEFAULT_CHANNEL,
    saveOnExit = false,
    waitForConfirmation,
  } = options;

  const { browser, context, page } = await createSessionContext(account, {
    headless: false,
    channel,
  });

  let closedEarly = false;
  browser.once('disconnected', () => {
    closedEarly = true;
  });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    console.log(`Opened ${url} with saved session for "${account.id}".`);

    if (saveOnExit) {
      if (typeof waitForConfirmation === 'function') {
        await waitForConfirmation({ browser, context, page, account });
      } else {
        await waitForEnter('Press ENTER here to save updated session cookies and close the browser... ');
      }
      if (!closedEarly && browser.isConnected()) {
        const state = await context.storageState({ path: account.resolvedStatePath });
        return {
          saved: true,
          cookieCount: state.cookies.length,
          originCount: state.origins.length,
        };
      }
      return { saved: false };
    }

    console.log('Close the browser window when finished.');
    await new Promise((resolve) => {
      const checkDone = () => {
        if (!browser.isConnected() || context.pages().length === 0) {
          resolve();
        }
      };
      browser.once('disconnected', resolve);
      context.once('close', resolve);
      const attachPage = (p) => p.once('close', checkDone);
      for (const existingPage of context.pages()) {
        attachPage(existingPage);
      }
      context.on('page', attachPage);
    });

    return { saved: false };
  } finally {
    if (browser.isConnected()) {
      await browser.close();
    }
  }
}

export function isGoogleAccountSignedInUrl(finalUrl) {
  try {
    const parsed = new URL(finalUrl);
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if (host === 'accounts.google.com') return false;
    if (pathname.includes('/servicelogin') || pathname.includes('/signin')) return false;
    if (host.endsWith('google.com') && pathname.startsWith('/account/about')) return false;
    return true;
  } catch {
    return false;
  }
}

export async function checkSession(account, options = {}) {
  const {
    checkUrl = DEFAULT_CHECK_URL,
    headed = false,
    channel = DEFAULT_CHANNEL,
    timeoutMs = 30000,
    isSignedIn,
  } = options;

  const { browser, page } = await createSessionContext(account, {
    headless: !headed,
    channel,
  });

  try {
    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const finalUrl = page.url();
    const title = await page.title();
    const signedIn =
      typeof isSignedIn === 'function'
        ? Boolean(await isSignedIn({ page, finalUrl, title }))
        : isGoogleAccountSignedInUrl(finalUrl);

    return {
      id: account.id,
      email: account.email,
      signedIn,
      finalUrl,
      title,
      storageStatePath: account.resolvedStatePath,
    };
  } finally {
    if (browser.isConnected()) {
      await browser.close();
    }
  }
}

/**
 * One-time manual sign-in into the account's persistent profile. Nothing is written at
 * the end — Chrome persists the session as you browse — so pressing ENTER just closes it.
 */
export async function captureProfile(account, options = {}) {
  const {
    startUrl = DEFAULT_LOGIN_URL,
    channel = DEFAULT_CHANNEL,
    headless = false,
    waitForConfirmation,
  } = options;

  const { context, page, profileDir } = await launchProfileContext(account, { headless, channel });

  let closedEarly = false;
  context.once('close', () => {
    closedEarly = true;
  });

  try {
    await page.goto(startUrl, { waitUntil: 'domcontentloaded' });

    if (typeof waitForConfirmation === 'function') {
      await waitForConfirmation({ context, page, account });
    } else {
      console.log(`\nAccount: ${account.id}${account.email ? ` (${account.email})` : ''}`);
      console.log(`Profile directory: ${profileDir}`);
      console.log(`Browser opened at: ${startUrl}`);
      console.log('Sign in to Google in this window, including any 2FA or verification.');
      console.log('This is a one-time step — the profile keeps you signed in on future runs.');
      await waitForEnter('Press ENTER here once you are signed in (Ctrl+C to cancel)... ');
    }

    if (closedEarly) {
      return {
        id: account.id,
        email: account.email,
        profileDir,
        signedIn: false,
        closedEarly: true,
        finalUrl: null,
      };
    }

    const status = await isProfileSignedIn(page).catch(() => ({
      signedIn: false,
      finalUrl: page.url(),
      title: '',
    }));

    return {
      id: account.id,
      email: account.email,
      profileDir,
      signedIn: status.signedIn,
      closedEarly: false,
      finalUrl: status.finalUrl,
    };
  } finally {
    if (!closedEarly) {
      await closeProfileContext(context);
    }
  }
}

/**
 * Unattended open: the profile is already signed in, so this performs no authentication.
 * `--all` over a list of accounts is the batch entry point.
 */
export async function openProfile(account, options = {}) {
  const {
    url = DEFAULT_OPEN_URL,
    channel = DEFAULT_CHANNEL,
    headless = false,
    keepOpen = false,
    timeoutMs = 30000,
  } = options;

  const { context, page, profileDir } = await launchProfileContext(account, { headless, channel });

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    return {
      id: account.id,
      email: account.email,
      profileDir,
      finalUrl: page.url(),
      title: await page.title().catch(() => ''),
      signedIn: isGoogleAccountSignedInUrl(page.url()),
      keepOpen,
    };
  } finally {
    if (!keepOpen) {
      await closeProfileContext(context);
    }
  }
}

export async function checkProfile(account, options = {}) {
  const {
    checkUrl = DEFAULT_CHECK_URL,
    channel = DEFAULT_CHANNEL,
    headed = false,
    timeoutMs = 30000,
    isSignedIn,
  } = options;

  const { context, page, profileDir } = await launchProfileContext(account, {
    headless: !headed,
    channel,
  });

  try {
    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const finalUrl = page.url();
    const title = await page.title().catch(() => '');
    const signedIn =
      typeof isSignedIn === 'function'
        ? Boolean(await isSignedIn({ page, finalUrl, title }))
        : isGoogleAccountSignedInUrl(finalUrl);

    return {
      id: account.id,
      email: account.email,
      signedIn,
      finalUrl,
      title,
      profileDir,
    };
  } finally {
    await closeProfileContext(context);
  }
}
