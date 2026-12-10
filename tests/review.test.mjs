import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { chromium } from 'playwright';
import { addAccount } from '../src/accounts.mjs';
import {
  clickDetailChips,
  clickWriteReview,
  detectPostingBlocked,
  fillReviewText,
  mapsSignedIn,
  openReviewComposer,
  resolveReviewSubmit,
  runReview,
  setStarRating,
  submitReview,
  WRITE_REVIEW_SELECTORS,
  writeReviewLocator,
} from '../src/review.mjs';

const CHANNEL = process.env.PW_CHANNEL || 'chrome';
// The widget iframe URL Maps actually uses, kept in the fixture so frame matching is exercised.
const WIDGET_PATH = '/maps/api/js/ReviewsService.LoadWriteWidget?hl=en&authuser=0';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'google-review-'));
}

const ACCOUNT_CHIP =
  '<a href="https://accounts.google.com/SignOutOptions?hl=en&amp;continue=x" aria-label="Google Account">me</a>';

/** The composer behaviour, shared by the inline and iframed fixtures. */
const COMPOSER_SCRIPT = `
  const composer = document.getElementById('composer');
  const textarea = composer.querySelector('textarea');
  const post = composer.querySelector('button');
  window.__rating = null;
  window.__posted = null;
  for (const star of composer.querySelectorAll('[role="radio"]')) {
    star.addEventListener('click', () => {
      for (const other of composer.querySelectorAll('[role="radio"]')) {
        other.setAttribute('aria-checked', String(other === star));
      }
      window.__rating = star.getAttribute('aria-label');
      post.disabled = !textarea.value.trim();
    });
  }
  for (const chip of composer.querySelectorAll('[role="checkbox"]')) {
    chip.addEventListener('click', () => {
      chip.setAttribute('aria-checked', String(chip.getAttribute('aria-checked') !== 'true'));
    });
  }
  textarea.addEventListener('input', () => {
    post.disabled = !window.__rating || !textarea.value.trim();
  });
  post.addEventListener('click', () => {
    if (post.disabled) return;
    window.__posted = {
      rating: window.__rating,
      chips: [...composer.querySelectorAll('[role="checkbox"][aria-checked="true"]')].map((c) =>
        c.getAttribute('aria-label')
      ),
      text: textarea.value,
    };
    composer.hidden = true;
  });
`;

const COMPOSER_MARKUP = `
  <div id="composer" role="dialog" hidden>
    <div role="radiogroup" aria-label="Rating stars">
      <div role="radio" aria-label="One star" aria-checked="false" data-rating="1">1</div>
      <div role="radio" aria-label="Two stars" aria-checked="false" data-rating="2">2</div>
      <div role="radio" aria-label="Three stars" aria-checked="false" data-rating="3">3</div>
      <div role="radio" aria-label="Four stars" aria-checked="false" data-rating="4">4</div>
      <div role="radio" aria-label="Five stars" aria-checked="false" data-rating="5">5</div>
    </div>
    <div>Share details about your experience</div>
    <div role="checkbox" aria-label="Food" aria-checked="false">Food</div>
    <div role="checkbox" aria-label="Service" aria-checked="false">Service</div>
    <textarea rows="3" aria-label="Enter review" placeholder="Share details of your own experience at this place"></textarea>
    <button disabled>Post</button>
  </div>
`;

/**
 * The markup Google Maps served when this was written, copied verbatim off the listing page
 * (the outer button is implicit in the paste). The class names are obfuscated and rotate, so
 * keeping the archive here is what proves the text-based selector survives them.
 */
const LISTING_HTML = `<!doctype html>
<html><head><title>Home Cartel - Google Maps</title></head>
<body>
  ${ACCOUNT_CHIP}
  <div class="m6QErb">
    <button class="S9kvJb" aria-label="Write a review" data-value="Write a review">
      <span class="DVeyrd ">
        <div class="NRH0ac pMsEOd"></div>
        <span class="Cw1rxd google-symbols" aria-hidden="true" style="font-size: 18px;">&#xe8d7;</span>
        <span class="GMtm7c fontTitleSmall">Write a review</span>
      </span>
    </button>
  </div>
  ${COMPOSER_MARKUP}
  <script>
    ${COMPOSER_SCRIPT}
    document.querySelector('button[aria-label="Write a review"]').addEventListener('click', () => {
      window.__clicked = (window.__clicked || 0) + 1;
      document.getElementById('composer').hidden = false;
    });
  </script>
</body></html>`;

/**
 * The real thing: Maps loads the composer into a Google-hosted iframe, so a tool that only
 * queries the page finds nothing. This fixture pins that.
 */
const IFRAME_LISTING_HTML = `<!doctype html>
<html><head><title>Home Cartel - Google Maps</title></head>
<body>
  ${ACCOUNT_CHIP}
  <button class="S9kvJb" aria-label="Write a review">
    <span class="DVeyrd "><span class="GMtm7c fontTitleSmall">Write a review</span></span>
  </button>
  <script>
    document.querySelector('button[aria-label="Write a review"]').addEventListener('click', () => {
      window.__clicked = (window.__clicked || 0) + 1;
      const frame = document.createElement('iframe');
      frame.src = '${WIDGET_PATH}';
      frame.id = 'widget';
      frame.style.cssText = 'width:600px;height:500px';
      document.body.appendChild(frame);
    });
  </script>
</body></html>`;

const WIDGET_HTML = `<!doctype html>
<html><head><title>Write a review</title></head>
<body>
  ${COMPOSER_MARKUP}
  <script>
    document.getElementById('composer').hidden = false;
    ${COMPOSER_SCRIPT}
  </script>
</body></html>`;

/** Quoting Google's own answer for a place it will not accept contributions for. */
const BLOCKED_WIDGET_HTML = `<!doctype html>
<html><head><title>Write a review</title></head>
<body>
  ${COMPOSER_MARKUP}
  <div>Our policies do not permit contributions to this type of place. Posting is currently turned off.</div>
  <script>
    document.getElementById('composer').hidden = false;
  </script>
</body></html>`;

/** Real Google Maps widgets embed the blocked message strings inside AF_initDataCallback scripts even when enabled. */
const SCRIPT_CATALOG_WIDGET_HTML = `<!doctype html>
<html><head><title>Write a review</title></head>
<body>
  ${COMPOSER_MARKUP}
  <script>
    document.getElementById('composer').hidden = false;
    ${COMPOSER_SCRIPT}
    window['AF_initDataCallback']({ key: 'ds:1', data: ["Share details of your own experience at this place",
      [[[1,["Our policies do not permit contributions to this type of place.","Posting is currently turned off"]]]]] });
  </script>
</body></html>`;

/** Real Google Maps widgets sometimes auto-open a persistent info tooltip over the stars/textarea. */
const TOOLTIP_OVERLAY_WIDGET_HTML = `<!doctype html>
<html><head><title>Write a review</title></head>
<body>
  <button type="button" data-tooltip-is-persistent="true" aria-expanded="true" id="info-btn">Info</button>
  ${COMPOSER_MARKUP}
  <div id="ucc-0" role="dialog" aria-label="Posting publicly across Google" data-mdc-tooltip-persistent="true"
       style="position:fixed;top:44px;left:0;right:0;bottom:0;z-index:2101;background:rgba(255,255,255,0.95);">
    <p class="MIaus">Posts may appear on and be used across Google services.</p>
  </div>
  <script>
    document.getElementById('composer').hidden = false;
    ${COMPOSER_SCRIPT}
    const btn = document.getElementById('info-btn');
    const tip = document.getElementById('ucc-0');
    btn.addEventListener('click', () => {
      const open = btn.getAttribute('aria-expanded') === 'true';
      btn.setAttribute('aria-expanded', String(!open));
      tip.style.display = open ? 'none' : 'block';
    });
  </script>
</body></html>`;

const SIGNED_OUT_HTML = `<!doctype html>
<html><head><title>Home Cartel - Google Maps</title></head>
<body>
  <a href="https://accounts.google.com/ServiceLogin?continue=x">Sign in</a>
  <button class="S9kvJb" aria-label="Write a review">
    <span class="DVeyrd "><span class="GMtm7c fontTitleSmall">Write a review</span></span>
  </button>
</body></html>`;

async function startServer(routes) {
  const server = http.createServer((req, res) => {
    const pathname = req.url.split('?')[0];
    const body = routes[pathname];
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Not Found</title></head><body>nope</body></html>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function listenRoutes(...routes) {
  const merged = {};
  for (const route of routes) Object.assign(merged, route);
  return startServer(merged);
}

const LISTING_ROUTE = { '/listing': LISTING_HTML, '/widget': WIDGET_HTML };

test('write review selectors anchor on the label text, not the rotating class names', () => {
  const joined = WRITE_REVIEW_SELECTORS.join(', ');
  assert.match(joined, /Write a review/);
  assert.match(joined, /aria-label="Write a review"/);
  // Guard against a future "fix" that drops the text anchor back to obfuscated classes only.
  assert.ok(WRITE_REVIEW_SELECTORS.some((sel) => /button:has-text|role="button"/.test(sel)));
});

test('clickWriteReview clicks the Write a review control in Google Maps markup', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });

    await clickWriteReview(page);

    assert.equal(await page.evaluate(() => window.__clicked), 1);
    // The exact span from the live markup must resolve to an element that carries the label
    // (the button wins the selector list, so the icon glyph rides along in its text).
    assert.match(await writeReviewLocator(page).innerText(), /Write a review/);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('clickWriteReview still works when Maps renames every class', async () => {
  const renamed = LISTING_HTML.replace(/class="[^"]*"/g, 'class="a1b2c3"');
  const { server, baseUrl } = await listenRoutes({ '/listing': renamed, ...LISTING_ROUTE });
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });
    await clickWriteReview(page);
    assert.equal(await page.evaluate(() => window.__clicked), 1);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('clickWriteReview fails loudly with a useful message when the control is absent', async () => {
  const { server, baseUrl } = await listenRoutes({
    '/listing': '<html><head><title>Home Cartel</title></head><body>No controls here</body></html>',
  });
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });
    await assert.rejects(
      () => clickWriteReview(page, { timeoutMs: 500 }),
      /Could not find a "Write a review" control/
    );
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('mapsSignedIn reads the account chip rather than the page URL', async () => {
  const { server, baseUrl } = await listenRoutes({ ...LISTING_ROUTE, '/signed-out': SIGNED_OUT_HTML });
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });

  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });
    assert.equal(await mapsSignedIn(page, { timeoutMs: 2000 }), true);

    await page.goto(`${baseUrl}/signed-out`, { waitUntil: 'domcontentloaded' });
    assert.equal(await mapsSignedIn(page, { timeoutMs: 2000 }), false);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** Open the composer on a local listing page and hand the caller the live page. */
async function withComposer(baseUrl, run) {
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });
  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });
    await clickWriteReview(page);
    return await run(page);
  } finally {
    await browser.close();
  }
}

test('setStarRating clicks the star and reports what Google acknowledged', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  try {
    const result = await withComposer(baseUrl, (page) => setStarRating(page, 5));
    assert.equal(result.rating, 5);
    assert.equal(result.ariaChecked, 'true');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('setStarRating rejects a rating outside 1-5 instead of clicking something arbitrary', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  try {
    await withComposer(baseUrl, async (page) => {
      await assert.rejects(() => setStarRating(page, 6), /1 to 5/);
      await assert.rejects(() => setStarRating(page, 0), /1 to 5/);
      await assert.rejects(() => setStarRating(page, 'good'), /1 to 5/);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('clickDetailChips clicks the chips that exist and reports the ones that do not', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  try {
    const result = await withComposer(baseUrl, (page) =>
      clickDetailChips(page, ['Food', 'Service', 'Atmosphere'], { timeoutMs: 500 })
    );
    assert.deepEqual(result.clicked, ['Food', 'Service']);
    assert.deepEqual(result.missing, ['Atmosphere']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('fillReviewText refuses empty text rather than typing nothing', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  try {
    await withComposer(baseUrl, async (page) => {
      await assert.rejects(() => fillReviewText(page, '   '), /nothing to type/);
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('submitReview waits for Post to become enabled, then waits for Google to accept it', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  try {
    const result = await withComposer(baseUrl, async (page) => {
      await setStarRating(page, 5);
      await fillReviewText(page, 'Third visit this year and still spot on.');
      return submitReview(page);
    });
    assert.equal(result.posted, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('runReview fills the whole composer and stops short of posting by default', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  const comment = 'Booked same-week delivery and the crew walked me through the setup.';

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'fill-only', email: 'f@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      rating: 5,
      text: comment,
      details: ['Food', 'Atmosphere'],
      onProgress: () => {},
    });

    assert.equal(result.rating, 5);
    assert.equal(result.filled, true);
    assert.equal(result.posted, false);
    assert.equal(result.postingBlocked, false);
    assert.deepEqual(result.detailsClicked, ['Food']);
    assert.deepEqual(result.detailsMissing, ['Atmosphere']);
    assert.equal(result.confirmation, '');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReview with submit posts the rating, chips and comment the reviewer supplied', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  const comment = 'Second unit we have fitted through them; quoting was quick and honest.';

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'post-test', email: 'p@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      rating: 4,
      text: comment,
      details: ['Service'],
      submit: true,
      onProgress: () => {},
    });

    assert.equal(result.posted, true);
    assert.equal(result.rating, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReview reaches a composer that Maps loaded into an iframe', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({
    '/listing': IFRAME_LISTING_HTML,
    [WIDGET_PATH.split('?')[0]]: WIDGET_HTML,
  });
  const comment = 'Asked for a site visit before quoting, which I appreciated.';

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'iframe-test', email: 'i@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      rating: 5,
      text: comment,
      submit: true,
      onProgress: () => {},
    });

    assert.equal(result.signedIn, true);
    assert.equal(result.composerOpened, true);
    assert.equal(result.rating, 5);
    assert.equal(result.filled, true);
    assert.equal(result.posted, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectPostingBlocked reads Google refusing contributions, and blocks the flow', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({
    '/listing': IFRAME_LISTING_HTML,
    [WIDGET_PATH.split('?')[0]]: BLOCKED_WIDGET_HTML,
  });

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'blocked-test', email: 'b@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      rating: 5,
      text: 'Anything at all.',
      submit: true,
      onProgress: () => {},
    });

    assert.equal(result.postingBlocked, true);
    assert.match(result.postingMessage, /do not permit contributions/i);
    // No point filling a form Google will not accept, and nothing may be submitted.
    assert.equal(result.filled, false);
    assert.equal(result.posted, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('openReviewComposer reports the posting block instead of claiming success', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({
    '/listing': IFRAME_LISTING_HTML,
    [WIDGET_PATH.split('?')[0]]: BLOCKED_WIDGET_HTML,
  });

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'blocked-open', email: 'b2@example.com' });
    const result = await openReviewComposer(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
    });
    assert.equal(result.signedIn, true);
    assert.equal(result.postingBlocked, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectPostingBlocked ignores policy strings embedded in widget scripts when posting is enabled', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({
    '/listing': IFRAME_LISTING_HTML,
    [WIDGET_PATH.split('?')[0]]: SCRIPT_CATALOG_WIDGET_HTML,
  });

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'script-catalog-test', email: 'sc@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      rating: 5,
      text: 'Warm showroom lighting and helpful staff.',
      submit: false,
      onProgress: () => {},
    });

    assert.equal(result.postingBlocked, false);
    assert.equal(result.rating, 5);
    assert.equal(result.filled, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReview dismisses a persistent Google tooltip dialog that overlays the star row', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({
    '/listing': IFRAME_LISTING_HTML,
    [WIDGET_PATH.split('?')[0]]: TOOLTIP_OVERLAY_WIDGET_HTML,
  });

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'tooltip-test', email: 'tt@example.com' });

    const result = await runReview(account, {
      url: `${baseUrl}/listing`,
      channel: CHANNEL,
      headless: true,
      clickTimeoutMs: 3000,
      rating: 5,
      text: 'Helpful showroom staff and crisp pendant lighting.',
      submit: false,
      onProgress: () => {},
    });

    assert.equal(result.rating, 5);
    assert.equal(result.filled, true);
    assert.equal(result.posted, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectPostingBlocked stays quiet on a place that accepts reviews', async () => {
  const { server, baseUrl } = await listenRoutes(LISTING_ROUTE);
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });
  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/listing`, { waitUntil: 'domcontentloaded' });
    await clickWriteReview(page);
    assert.equal((await detectPostingBlocked(page)).blocked, false);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('openReviewComposer refuses to click when the profile is signed out', async () => {
  const dir = makeTempDir();
  const { server, baseUrl } = await listenRoutes({ '/signed-out': SIGNED_OUT_HTML });

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'signed-out', email: 's@example.com' });

    const result = await openReviewComposer(account, {
      url: `${baseUrl}/signed-out`,
      channel: CHANNEL,
      headless: true,
      timeoutMs: 5000,
    });

    assert.equal(result.signedIn, false);
    assert.equal(result.clicked, false);
    assert.equal(result.composerOpened, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReview refuses to submit without a rating or without a comment', async () => {
  const dir = makeTempDir();
  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'no-input', email: 'n@example.com' });

    await assert.rejects(() => runReview(account, { submit: true, rating: 5, text: '  ' }), /empty review/);
    await assert.rejects(() => runReview(account, { submit: true, text: 'Nice work' }), /1 to 5/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveReviewSubmit submits automatically for --generate or rating+text unless --no-post is set', () => {
  assert.equal(resolveReviewSubmit({ generate: true, rating: 5 }), true);
  assert.equal(resolveReviewSubmit({ rating: 5, text: 'Great showroom.' }), true);
  assert.equal(resolveReviewSubmit({ generate: true, rating: 5, noPost: true }), false);
  assert.equal(resolveReviewSubmit({ rating: 5, text: 'Great showroom.', noPost: true }), false);
  assert.equal(resolveReviewSubmit({ post: true, rating: 5 }), true);
  assert.equal(resolveReviewSubmit({ rating: 5 }), false);
  assert.equal(resolveReviewSubmit({}), false);
});

test('submitReview waits for the visible modal dialog rather than an earlier hidden dialog', async () => {
  const html = `<!doctype html>
  <html><body>
    <div role="dialog" style="display: none;">Hidden disclosure</div>
    <div id="composer" role="dialog" aria-modal="true">
      <div role="radio" aria-label="Five stars" aria-checked="true">5</div>
      <textarea aria-label="Enter review">Great chandelier</textarea>
      <button id="post-btn" type="button">Post</button>
    </div>
    <script>
      // Keep the visible modal open after Post is clicked so an accurate check sees posted=false.
      document.getElementById('post-btn').addEventListener('click', () => {
        window.__postClicked = true;
      });
    </script>
  </body></html>`;

  const { server, baseUrl } = await listenRoutes({ '/modal': html });
  const browser = await chromium.launch({ headless: true, ...(CHANNEL ? { channel: CHANNEL } : {}) });
  try {
    const page = await browser.newPage();
    await page.goto(`${baseUrl}/modal`, { waitUntil: 'domcontentloaded' });
    const result = await submitReview(page, { timeoutMs: 800 });
    assert.equal(await page.evaluate(() => window.__postClicked), true);
    assert.equal(result.posted, false);
  } finally {
    await browser.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
