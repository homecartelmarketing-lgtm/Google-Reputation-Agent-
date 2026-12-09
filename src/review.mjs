import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LISTING_URL,
  closeProfileContext,
  launchProfileContext,
} from './session.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// The client's Google listing is the default destination: the same URL a successful sign-in
// lands on, so `npm run review` continues exactly where `npm run login` left off.
export const DEFAULT_REVIEW_URL = DEFAULT_LISTING_URL;
export const WRITE_REVIEW_TEXT = 'Write a review';
export const DIALOG_SELECTOR = '[role="dialog"]';
export const DUMP_DIR = path.join(PROJECT_ROOT, 'review-dumps');

/**
 * Maps does not render the review composer in the page. Clicking "Write a review" loads it
 * into a Google-hosted iframe, so every composer query has to cross into one of these.
 */
export const REVIEW_WIDGET_FRAME_PATTERN = /ReviewsService|ReviewsWidget/i;
/** ...and when that iframe asks for a sign-in, the profile is not signed in (whatever the page says). */
export const WIDGET_SIGNIN_PATTERN = /ReviewsWidgetUi\/signin|ReviewsService\/.*signin/i;
/** Google's own words when it has switched contributions off for the place. */
export const POSTING_BLOCKED_PATTERN =
  /Posting is currently turned off|do not permit contributions to this type of place/i;

export const STAR_LABELS = {
  1: 'One star',
  2: 'Two stars',
  3: 'Three stars',
  4: 'Four stars',
  5: 'Five stars',
};

/**
 * Google rewrites Maps class names on every deploy (the markup this was built against was
 * `span.DVeyrd > span.GMtm7c.fontTitleSmall`), so the visible text is the only stable anchor.
 * The span is listed as well as the button because the span is what the DOM actually shows;
 * Playwright clicks its centre, which lands on whatever ancestor handles the click.
 */
export const WRITE_REVIEW_SELECTORS = [
  'button[aria-label="Write a review"]',
  `button:has-text("${WRITE_REVIEW_TEXT}")`,
  `[role="button"]:has-text("${WRITE_REVIEW_TEXT}")`,
  `a:has-text("${WRITE_REVIEW_TEXT}")`,
  `span.GMtm7c:has-text("${WRITE_REVIEW_TEXT}")`,
  `span.DVeyrd:has-text("${WRITE_REVIEW_TEXT}")`,
];

/** Markers that the composer actually opened, rather than a click that went nowhere. */
export const REVIEW_COMPOSER_SELECTORS = [
  'textarea[aria-label*="review" i]',
  'textarea[placeholder*="Share details" i]',
  'textarea[placeholder*="experience" i]',
  '[role="radio"][aria-label="Five stars"]',
  '[role="radiogroup"][aria-label*="rating" i]',
  '[aria-label="Enter review"]',
];

/** The star row, addressed by the accessible label Google puts on each star. */
export function ratingSelectors(rating) {
  const label = STAR_LABELS[rating];
  return [
    `[role="radio"][aria-label="${label}"]`,
    `[data-rating="${rating}"]`,
    `button[aria-label="${label}"]`,
    `[aria-label="${label}"]`,
    `${DIALOG_SELECTOR} [aria-label="${rating} star"]`,
  ];
}

export const REVIEW_TEXT_SELECTORS = [
  'textarea[aria-label="Enter review"]',
  'textarea[aria-label*="review" i]',
  'textarea[placeholder*="Share details" i]',
  'textarea[placeholder*="experience" i]',
  `${DIALOG_SELECTOR} textarea`,
  'textarea',
  `${DIALOG_SELECTOR} [contenteditable="true"]`,
];

export const POST_SELECTORS = [
  'button:has-text("Post")',
  `${DIALOG_SELECTOR} button:has-text("Post")`,
  `${DIALOG_SELECTOR} [role="button"]:has-text("Post")`,
  'button[aria-label="Post"]',
];

/** The "Share details about your experience" chips, addressed by their own label. */
export function detailChipSelectors(label) {
  const quoted = String(label).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return [
    `[role="checkbox"]:has-text("${quoted}")`,
    `[role="radio"]:has-text("${quoted}")`,
    `[aria-label="${quoted}"]`,
    `button:has-text("${quoted}")`,
  ];
}

function frameScore(url) {
  if (REVIEW_WIDGET_FRAME_PATTERN.test(url)) return 3;
  if (/google\.com/.test(url)) return 1;
  return 0;
}

/**
 * Query roots in priority order: the page itself, then child frames with the review widget
 * first. `mainOnly` is for things that only ever live on the page — the "Write a review"
 * button itself, which must not be hunted for inside the widget iframes.
 */
function searchRoots(page, { mainOnly = false } = {}) {
  const main = page.mainFrame();
  if (mainOnly) return [main];
  const children = page.frames().filter((frame) => frame !== main);
  children.sort((a, b) => frameScore(b.url()) - frameScore(a.url()));
  return [main, ...children];
}

/** Poll every candidate root and selector instead of waiting out the timeout on each in turn. */
async function resolveVisible(page, selectors, { timeoutMs = 30000, description, mainOnly = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  let sawSome = false;
  do {
    for (const frame of searchRoots(page, { mainOnly })) {
      for (const selector of selectors) {
        const locator = frame.locator(selector).first();
        try {
          if ((await locator.count()) === 0) continue;
          sawSome = true;
          if (await locator.isVisible()) return { locator, selector, frame };
        } catch {
          // The locator raced a Maps re-render (or the frame detached); try again next pass.
        }
      }
    }
    if (Date.now() < deadline) await page.waitForTimeout(250);
  } while (Date.now() < deadline);

  if (sawSome) {
    throw new Error(`Could not find ${description} — a candidate matched but never became visible.`);
  }
  throw new Error(`Could not find ${description}`);
}

export function writeReviewLocator(page) {
  return page.locator(WRITE_REVIEW_SELECTORS.join(', ')).first();
}

/**
 * The page-level "signed in?" check (myaccount.google.com) means nothing on a Maps URL, which
 * is a google.com page either way. The account chip's sign-out href is the real evidence.
 */
export async function mapsSignedIn(page, { timeoutMs = 15000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  do {
    const count = await page.locator('a[href*="SignOutOptions"]').count().catch(() => 0);
    if (count > 0) return true;
    const signInLinks = await page.getByRole('link', { name: /^Sign in$/ }).count().catch(() => 0);
    if (signInLinks > 0) return false;
    await page.waitForTimeout(500);
  } while (Date.now() < deadline);
  return false;
}

export async function clickWriteReview(page, { timeoutMs = 30000, onProgress } = {}) {
  const description = `a "${WRITE_REVIEW_TEXT}" control on ${page.url()}`;
  let found;
  try {
    found = await resolveVisible(page, WRITE_REVIEW_SELECTORS, {
      timeoutMs: Math.max(1000, Math.floor(timeoutMs / 2)),
      description,
      mainOnly: true,
    });
  } catch {
    // Maps sometimes renders the listing pane with the button below the fold; scroll the
    // listing and look once more before giving up.
    onProgress?.(`"${WRITE_REVIEW_TEXT}" not visible yet — scrolling the listing pane`);
    await page.mouse.wheel(0, 600).catch(() => {});
    found = await resolveVisible(page, WRITE_REVIEW_SELECTORS, { timeoutMs, description, mainOnly: true });
  }
  await found.locator.scrollIntoViewIfNeeded().catch(() => {});
  await found.locator.click({ timeout: timeoutMs });
  return found.locator;
}

/** The composer opened if a star row or the review textarea is up, in any frame. */
async function composerOpened(page, timeoutMs = 20000) {
  try {
    await resolveVisible(page, REVIEW_COMPOSER_SELECTORS, { timeoutMs, description: 'the review composer' });
    return true;
  } catch {
    return false;
  }
}

async function widgetFrames(page) {
  return page.frames().filter((frame) => REVIEW_WIDGET_FRAME_PATTERN.test(frame.url()));
}

/**
 * Read Google's own verdict off the widget: when it has contributions switched off for a
 * place it renders the composer with Post disabled and says so. There is nothing to automate
 * in that state — the button is inert and the server would refuse the review anyway.
 */
export async function detectPostingBlocked(page) {
  for (const frame of await widgetFrames(page)) {
    let html = '';
    try {
      html = await frame.content();
    } catch {
      continue;
    }
    const match = html.match(POSTING_BLOCKED_PATTERN);
    if (!match) continue;

    let message = 'Posting is currently turned off for this place.';
    try {
      const innerText = await frame.evaluate(() => document.body?.innerText || '');
      const line = innerText
        .split('\n')
        .map((l) => l.trim())
        .find((l) => POSTING_BLOCKED_PATTERN.test(l));
      if (line) message = line;
    } catch {
      // Cross-origin frame we cannot read the rendered text from; the HTML match stands.
    }
    if (/do not permit contributions/i.test(html)) {
      message = 'Our policies do not permit contributions to this type of place. Posting is currently turned off.';
    }
    return { blocked: true, message };
  }
  return { blocked: false, message: '' };
}

/** A widget iframe that asks for a sign-in means this profile cannot review, page or no page. */
async function widgetWantsSignIn(page) {
  const frames = page.frames();
  return frames.some((frame) => WIDGET_SIGNIN_PATTERN.test(frame.url()));
}

function normalizeRating(rating) {
  const value = Number(rating);
  if (!Number.isInteger(value) || value < 1 || value > 5) {
    throw new Error(`Rating must be a whole number from 1 to 5 (got "${rating}").`);
  }
  return value;
}

/** Click the Nth star. Returns what Google acknowledged, so the caller need not trust the click. */
export async function setStarRating(page, rating, { timeoutMs = 20000, onProgress } = {}) {
  const value = normalizeRating(rating);
  const description = `the ${STAR_LABELS[value]} rating control in the review dialog`;
  try {
    const { locator, selector } = await resolveVisible(page, ratingSelectors(value), {
      timeoutMs,
      description,
    });
    onProgress?.(`Clicking ${STAR_LABELS[value]} (${selector})`);
    await locator.click({ timeout: timeoutMs });
    const ariaChecked = await locator.getAttribute('aria-checked').catch(() => null);
    return { rating: value, ariaChecked };
  } catch (err) {
    throw new Error(await explainMissing(page, err.message));
  }
}

export async function fillReviewText(page, text, { timeoutMs = 20000, onProgress } = {}) {
  const body = String(text ?? '').trim();
  if (!body) {
    throw new Error('The review text is empty — there is nothing to type.');
  }
  try {
    const { locator } = await resolveVisible(page, REVIEW_TEXT_SELECTORS, {
      timeoutMs,
      description: 'the review text box in the review dialog',
    });
    onProgress?.(`Typing the review (${body.length} characters)`);
    await locator.click({ timeout: timeoutMs });
    await locator.fill(body);
    return locator;
  } catch (err) {
    throw new Error(await explainMissing(page, err.message));
  }
}

/**
 * Click chips in the "Share details about your experience" section by their label. A label
 * Google does not offer for this listing is reported back, not treated as a fatal error —
 * the chip set differs per business category, and is absent entirely when posting is off.
 */
export async function clickDetailChips(page, labels, { timeoutMs = 4000, onProgress } = {}) {
  const clicked = [];
  const missing = [];
  for (const label of labels) {
    try {
      const { locator } = await resolveVisible(page, detailChipSelectors(label), {
        timeoutMs,
        description: `the "${label}" detail chip`,
      });
      await locator.click({ timeout: timeoutMs });
      onProgress?.(`Clicked detail chip "${label}"`);
      clicked.push(label);
    } catch {
      missing.push(label);
    }
  }
  return { clicked, missing };
}

async function explainMissing(page, message) {
  const blocked = await detectPostingBlocked(page);
  if (blocked.blocked) {
    return `${message}\n  Google has posting turned off for this place: ${blocked.message}`;
  }
  return message;
}

/**
 * Press Post and wait for Google to take the dialog away. The dialog closing is the only
 * signal the page gives that the review was accepted; nothing here can be undone.
 */
export async function submitReview(page, { timeoutMs = 30000, onProgress } = {}) {
  let found;
  try {
    found = await resolveVisible(page, POST_SELECTORS, {
      timeoutMs,
      description: 'the Post button in the review dialog',
    });
  } catch (err) {
    throw new Error(await explainMissing(page, err.message));
  }
  const { locator } = found;

  // Google keeps Post inert until a rating and some text exist, so give the page a moment.
  // If it stays disabled, that is Google refusing the review, not a slow page.
  const deadline = Date.now() + timeoutMs;
  let waitedDisabled = false;
  while (Date.now() < deadline) {
    const disabled = await locator.isDisabled().catch(() => false);
    if (!disabled) break;
    waitedDisabled = true;
    await page.waitForTimeout(250);
  }
  if (waitedDisabled && (await locator.isDisabled().catch(() => false))) {
    const blocked = await detectPostingBlocked(page);
    throw new Error(
      blocked.blocked
        ? `Google will not accept a review for this place: ${blocked.message}`
        : 'The Post button never became clickable. Google is refusing the review for this account.'
    );
  }

  onProgress?.('Clicking Post');
  await locator.click({ timeout: timeoutMs });

  const closed = await page
    .locator(DIALOG_SELECTOR)
    .first()
    .waitFor({ state: 'hidden', timeout: timeoutMs })
    .then(() => true)
    .catch(() => false);

  const confirmation = await page
    .locator('[role="alert"], [role="status"]')
    .first()
    .innerText({ timeout: 2000 })
    .catch(() => '');

  return { posted: closed, confirmation: (confirmation || '').trim() };
}

/**
 * Save the page's live markup. Maps' selectors are the fragile part of this tool, so a failed
 * run leaves the real DOM behind instead of a guess about what the page looked like.
 */
export async function dumpReviewDom(page, id) {
  try {
    fs.mkdirSync(DUMP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(DUMP_DIR, `${id}-${stamp}.html`);
    fs.writeFileSync(file, await page.content(), 'utf8');
    for (const [index, frame] of (await widgetFrames(page)).entries()) {
      try {
        fs.writeFileSync(path.join(DUMP_DIR, `${id}-${stamp}-widget-${index}.html`), await frame.content(), 'utf8');
      } catch {
        // Cross-origin frame; the main dump is still on disk.
      }
    }
    return file;
  } catch {
    return null;
  }
}

async function openReviewDialog(account, options = {}) {
  const {
    url = DEFAULT_REVIEW_URL,
    channel,
    headless = false,
    timeoutMs = 45000,
    clickTimeoutMs = 30000,
    onProgress,
  } = options;

  const { context, page } = await launchProfileContext(account, { headless, channel });

  try {
    onProgress?.(`Opening ${url}`);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

    if (!(await mapsSignedIn(page, { timeoutMs }))) {
      return { context, page, signedIn: false, composerOpened: false, postingBlocked: null, reason: '' };
    }

    await clickWriteReview(page, { timeoutMs: clickTimeoutMs, onProgress });
    const opened = await composerOpened(page);

    if (opened) {
      onProgress?.('Review composer is open.');
      const blocked = await detectPostingBlocked(page);
      if (blocked.blocked) {
        onProgress?.(`Google says: ${blocked.message}`);
      }
      return { context, page, signedIn: true, composerOpened: true, postingBlocked: blocked, reason: '' };
    }

    if (await widgetWantsSignIn(page)) {
      return {
        context,
        page,
        signedIn: false,
        composerOpened: false,
        postingBlocked: null,
        reason: 'the review widget asked this profile to sign in',
      };
    }

    const blocked = await detectPostingBlocked(page);
    onProgress?.(blocked.blocked ? `Google says: ${blocked.message}` : 'Clicked, but no composer was detected.');
    return { context, page, signedIn: true, composerOpened: false, postingBlocked: blocked, reason: '' };
  } catch (err) {
    await closeProfileContext(context);
    throw err;
  }
}

function baseResult(account, opened, keepOpen) {
  return {
    id: account.id,
    email: account.email,
    signedIn: opened.signedIn,
    reason: opened.reason || '',
    clicked: opened.signedIn,
    composerOpened: opened.composerOpened,
    postingBlocked: Boolean(opened.postingBlocked?.blocked),
    postingMessage: opened.postingBlocked?.message || '',
    finalUrl: opened.page.url(),
    keepOpen,
  };
}

/**
 * Open the listing in the account's signed-in profile and press "Write a review".
 * Stops there: nothing is typed, nothing is submitted.
 */
export async function openReviewComposer(account, options = {}) {
  const { keepOpen = false } = options;
  const opened = await openReviewDialog(account, options);
  try {
    return baseResult(account, opened, keepOpen);
  } finally {
    if (!keepOpen) {
      await closeProfileContext(opened.context);
    }
  }
}

/**
 * Drive the whole composer: rating, detail chips, review text, and — only when `submit` is
 * passed — Post. `submit: false` fills everything and stops, which is the default, because a
 * posted review is public and cannot be taken back.
 */
export async function runReview(account, options = {}) {
  const {
    rating,
    text,
    details = [],
    submit = false,
    keepOpen = false,
    dump = false,
    onProgress,
  } = options;

  if (submit) {
    normalizeRating(rating);
    if (!String(text ?? '').trim()) {
      throw new Error("Cannot post an empty review — pass the reviewer's own words.");
    }
  }

  let opened;
  try {
    opened = await openReviewDialog(account, options);
    const base = baseResult(account, opened, keepOpen);

    if (!opened.signedIn) {
      return { ...base, rating: null, detailsClicked: [], detailsMissing: [], posted: false, filled: false, dumpPath: null };
    }

    const dumpPath = dump ? await dumpReviewDom(opened.page, account.id) : null;

    // Nothing here can be posted, so filling the fields would be busywork that looks like
    // progress. Report Google's refusal and stop.
    if (opened.postingBlocked?.blocked) {
      return {
        ...base,
        rating: null,
        detailsClicked: [],
        detailsMissing: [],
        filled: false,
        posted: false,
        confirmation: '',
        dumpPath,
      };
    }

    const star = rating === undefined ? { rating: null } : await setStarRating(opened.page, rating, { onProgress });
    const chips = details.length
      ? await clickDetailChips(opened.page, details, { onProgress })
      : { clicked: [], missing: [] };
    const filled = String(text ?? '').trim()
      ? Boolean(await fillReviewText(opened.page, text, { onProgress }))
      : false;

    const result = {
      ...base,
      rating: star.rating,
      detailsClicked: chips.clicked,
      detailsMissing: chips.missing,
      filled,
      posted: false,
      confirmation: '',
      dumpPath,
      finalUrl: opened.page.url(),
    };

    if (!submit) {
      onProgress?.('Filled the composer; stopping before Post (pass --post to submit).');
      return result;
    }

    const submission = await submitReview(opened.page, { onProgress });
    return { ...result, posted: submission.posted, confirmation: submission.confirmation, finalUrl: opened.page.url() };
  } catch (err) {
    if (opened?.page) {
      const file = await dumpReviewDom(opened.page, account.id);
      if (file) console.error(`Saved the live page for debugging: ${file}`);
    }
    throw err;
  } finally {
    if (opened?.context && !keepOpen) {
      await closeProfileContext(opened.context);
    }
  }
}
