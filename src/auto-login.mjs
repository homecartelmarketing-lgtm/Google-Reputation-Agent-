import {
  DEFAULT_CHANNEL,
  DEFAULT_CHECK_URL,
  isGoogleAccountSignedInUrl,
  launchProfileContext,
  waitForEnter,
} from './session.mjs';
import { generateTotp, secondsUntilNextCode } from './totp.mjs';

export const DEFAULT_SIGNIN_URL = 'https://accounts.google.com/signin/v2/identifier';

export const AUTO_LOGIN_OUTCOME = {
  SIGNED_IN: 'signed-in',
  NO_CREDENTIALS: 'no-credentials',
  BAD_CREDENTIALS: 'bad-credentials',
  BLOCKED: 'blocked',
  NEEDS_MANUAL: 'needs-manual',
  TIMEOUT: 'timeout',
  ERROR: 'error',
};

const SELECTORS = {
  email: ['input[type="email"]', 'input[name="identifier"]', '#identifierId'],
  emailNext: ['#identifierNext button', '#identifierNext'],
  password: ['input[type="password"][name="Passwd"]', 'input[type="password"]'],
  passwordNext: ['#passwordNext button', '#passwordNext'],
  totp: ['input#totpPin', 'input[name="totpPin"]', 'input[type="tel"][name="totpPin"]'],
  totpNext: ['#totpNext button', '#totpNext'],
};

// Google refuses to render the sign-in form for a browser it judges automated. No amount of
// further automation gets past this — the account must be signed in by hand in that profile.
const BLOCK_PHRASES = [
  'this browser or app may not be secure',
  'couldn’t sign you in',
  "couldn't sign you in",
  'try using a different browser',
  'browser or app may not be secure',
];

// Real challenges a human must answer. Listed so we report them instead of spinning.
const MANUAL_CHALLENGE_PHRASES = [
  'check your phone',
  'tap yes',
  '2-step verification',
  'verify it’s you',
  'choose how you want to sign in',
  'get a verification code',
  'enter the code sent',
  'enter the 6-digit code sent',
  'text message',
  'recovery email',
  'recovery phone',
  'confirm you’re not a robot',
  'unusual traffic',
  'not a robot',
  'select a device',
  'your device',
];

const BAD_PASSWORD_PHRASES = [
  'wrong password',
  'password was incorrect',
  'couldn’t find your google account',
];

async function firstVisible(page, selectors, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const selector of selectors) {
      const locator = page.locator(selector).first();
      try {
        if (await locator.isVisible({ timeout: 250 })) {
          return locator;
        }
      } catch {
        // Selector not present yet; keep polling the rest.
      }
    }
    await page.waitForTimeout(250);
  }
  return null;
}

async function bodyText(page) {
  try {
    return (await page.locator('body').innerText({ timeout: 2000 })).toLowerCase();
  } catch {
    return '';
  }
}

function matchesAny(text, phrases) {
  return phrases.find((phrase) => text.includes(phrase)) || null;
}

/**
 * Classify the current page into an outcome, or null while it is still mid-flow.
 * TOTP is checked by the presence of its input, not by text — the text is ambiguous.
 *
 * `isSignedIn` is injectable so the flow can be exercised against a non-Google target.
 */
export async function classifySignInPage(page, options = {}) {
  const { isSignedIn = isGoogleAccountSignedInUrl } = options;
  const url = page.url();
  if (isSignedIn(url)) {
    return { outcome: AUTO_LOGIN_OUTCOME.SIGNED_IN, finalUrl: url };
  }

  const totpInput = page.locator(SELECTORS.totp.join(', ')).first();
  const hasTotp = await totpInput.isVisible({ timeout: 500 }).catch(() => false);
  if (hasTotp) {
    return { outcome: 'totp', finalUrl: url };
  }

  const text = await bodyText(page);
  if (!text) {
    return null;
  }

  const block = matchesAny(text, BLOCK_PHRASES);
  if (block) {
    return {
      outcome: AUTO_LOGIN_OUTCOME.BLOCKED,
      finalUrl: url,
      detail: `Google refused the automated browser ("${block}").`,
    };
  }

  const badPassword = matchesAny(text, BAD_PASSWORD_PHRASES);
  if (badPassword) {
    return {
      outcome: AUTO_LOGIN_OUTCOME.BAD_CREDENTIALS,
      finalUrl: url,
      detail: `Google rejected the stored credentials ("${badPassword}").`,
    };
  }

  const challenge = matchesAny(text, MANUAL_CHALLENGE_PHRASES);
  if (challenge) {
    return {
      outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
      finalUrl: url,
      detail: `Google is asking for a challenge only a human can complete ("${challenge}").`,
    };
  }

  return null;
}

/**
 * Wait out the end of a TOTP window. A code generated in the last seconds of a period is
 * usually rejected because it rotates before Google validates it.
 */
async function waitForFreshTotpWindow(page, minSeconds = 5) {
  const remaining = secondsUntilNextCode();
  if (remaining < minSeconds) {
    const waitMs = (remaining + 1) * 1000;
    await page.waitForTimeout(waitMs);
  }
}

async function submitTotp(page, totpSecret, options = {}) {
  const input = await firstVisible(page, SELECTORS.totp, 10000);
  if (!input) {
    return { outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL, detail: 'TOTP field disappeared before it could be filled.' };
  }

  // Try up to two codes: the first can be rejected at a window boundary.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await waitForFreshTotpWindow(page);
    await input.fill(generateTotp(totpSecret));
    const next = await firstVisible(page, SELECTORS.totpNext, 3000);
    if (next) {
      await next.click().catch(() => {});
    } else {
      await input.press('Enter').catch(() => {});
    }

    const settled = await pollUntilSettled(page, { timeoutMs: 15000, isSignedIn: options.isSignedIn });
    if (settled) return settled;
  }

  return {
    outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
    detail: 'The authenticator code was rejected twice — the stored TOTP secret may be out of date.',
  };
}

/**
 * Put the freshly signed-in page on the URL the account was signed in for. Signing in is only
 * the first half of the job; the caller passes `postLoginUrl` (null = stay where we are).
 * With `keepOpen` the window waits for ENTER instead of closing, so the human can use it.
 */
async function landOnTarget(page, postLoginUrl, options = {}) {
  const { timeoutMs = 60000, keepOpen = false, onProgress = () => {} } = options;
  if (!postLoginUrl) {
    return { finalUrl: page.url(), landed: false };
  }

  onProgress(`opening ${postLoginUrl}`);
  await page
    .goto(postLoginUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    .catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});

  if (keepOpen) {
    await waitForEnter(
      'Signed in and on the target page. Press ENTER here to close the browser... '
    );
  }
  return { finalUrl: page.url(), landed: true };
}

async function pollUntilSettled(page, options = {}) {
  const { timeoutMs = 30000, isSignedIn } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const verdict = await classifySignInPage(page, { isSignedIn });
    // A TOTP prompt is returned too — the caller decides whether it can answer one.
    if (verdict) return verdict;
    await page.waitForTimeout(400);
  }
  return null;
}

/**
 * Attempt a fully automated sign-in into the account's persistent profile.
 *
 * Returns a structured outcome rather than throwing, because "Google demanded a human" is an
 * expected result, not an error. Never saves or logs the password.
 */
export async function attemptAutoLogin(account, credentials, options = {}) {
  const {
    signinUrl = DEFAULT_SIGNIN_URL,
    checkUrl = DEFAULT_CHECK_URL,
    channel = DEFAULT_CHANNEL,
    headless = false,
    timeoutMs = 60000,
    isSignedIn = isGoogleAccountSignedInUrl,
    onProgress = () => {},
    // Where to land once the session is live; null keeps the current page.
    postLoginUrl = null,
    keepOpen = false,
  } = options;

  if (!credentials || !credentials.password) {
    return {
      id: account.id,
      outcome: AUTO_LOGIN_OUTCOME.NO_CREDENTIALS,
      detail: `No stored credentials for "${account.id}". Run "npm run creds:set -- ${account.id}".`,
    };
  }

  const { context, page, profileDir } = await launchProfileContext(account, { headless, channel });
  const classifyOptions = { isSignedIn };
  const settleOptions = { isSignedIn };
  const landOptions = { timeoutMs, keepOpen, onProgress };

  // Every signed-in exit goes through here so no path can skip the landing URL.
  const finishSignedIn = async (extra = {}) => {
    const landed = await landOnTarget(page, postLoginUrl, landOptions);
    return {
      id: account.id,
      outcome: AUTO_LOGIN_OUTCOME.SIGNED_IN,
      finalUrl: landed.finalUrl,
      postLoginUrl: landed.landed ? postLoginUrl : undefined,
      profileDir,
      ...extra,
    };
  };

  try {
    onProgress('checking existing session');
    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    if (isSignedIn(page.url())) {
      return await finishSignedIn({ alreadySignedIn: true });
    }

    onProgress('opening sign-in form');
    await page.goto(signinUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    const early = await pollUntilSettled(page, { ...settleOptions, timeoutMs: 8000 });
    if (early && early.outcome !== 'totp') return { id: account.id, ...early, profileDir };

    onProgress('submitting email');
    const emailInput = await firstVisible(page, SELECTORS.email, 15000);
    if (!emailInput) {
      const verdict = (await classifySignInPage(page, classifyOptions)) || {
        outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
        detail: 'The email field never appeared.',
      };
      return { id: account.id, ...verdict, profileDir };
    }
    await emailInput.fill(credentials.email || account.email || '');
    const emailNext = await firstVisible(page, SELECTORS.emailNext, 5000);
    if (emailNext) await emailNext.click().catch(() => {});
    else await emailInput.press('Enter').catch(() => {});

    onProgress('submitting password');
    const passwordInput = await firstVisible(page, SELECTORS.password, 20000);
    if (!passwordInput) {
      const verdict = (await pollUntilSettled(page, { ...settleOptions, timeoutMs: 5000 })) || {
        outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
        detail: 'The password field never appeared (Google skipped straight to a challenge).',
      };
      if (verdict.outcome === 'totp') {
        // Password-less flow: Google trusted the profile and only wants the code.
        const totpResult = credentials.totpSecret
          ? await submitTotp(page, credentials.totpSecret, settleOptions)
          : {
              outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
              detail: 'Google asked for an authenticator code but no totpSecret is stored.',
            };
        if (totpResult.outcome === AUTO_LOGIN_OUTCOME.SIGNED_IN) {
          return await finishSignedIn();
        }
        return { id: account.id, ...totpResult, profileDir };
      }
      return { id: account.id, ...verdict, profileDir };
    }

    await passwordInput.fill(credentials.password);
    const passwordNext = await firstVisible(page, SELECTORS.passwordNext, 5000);
    if (passwordNext) await passwordNext.click().catch(() => {});
    else await passwordInput.press('Enter').catch(() => {});

    const afterPassword = await pollUntilSettled(page, { ...settleOptions, timeoutMs });

    if (afterPassword && afterPassword.outcome === 'totp') {
      onProgress('submitting authenticator code');
      if (!credentials.totpSecret) {
        return {
          id: account.id,
          outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
          detail: 'Google asked for an authenticator code but no totpSecret is stored.',
          finalUrl: page.url(),
          profileDir,
        };
      }
      const totpResult = await submitTotp(page, credentials.totpSecret, settleOptions);
      if (totpResult.outcome !== AUTO_LOGIN_OUTCOME.SIGNED_IN) {
        return { id: account.id, ...totpResult, profileDir };
      }
    } else if (!afterPassword) {
      return {
        id: account.id,
        outcome: AUTO_LOGIN_OUTCOME.TIMEOUT,
        detail: `Sign-in did not settle within ${timeoutMs}ms.`,
        finalUrl: page.url(),
        profileDir,
      };
    } else if (afterPassword.outcome !== AUTO_LOGIN_OUTCOME.SIGNED_IN) {
      return { id: account.id, ...afterPassword, profileDir };
    }

    onProgress('verifying session');
    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    const finalUrl = page.url();
    if (!isSignedIn(finalUrl)) {
      return {
        id: account.id,
        outcome: AUTO_LOGIN_OUTCOME.NEEDS_MANUAL,
        detail: 'Submitted credentials but the session is not active.',
        finalUrl,
        profileDir,
      };
    }
    return await finishSignedIn();
  } catch (err) {
    return {
      id: account.id,
      outcome: AUTO_LOGIN_OUTCOME.ERROR,
      detail: err.message,
      profileDir,
    };
  } finally {
    await context.close().catch(() => {});
  }
}
