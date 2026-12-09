import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { addAccount } from '../src/accounts.mjs';
import { AUTO_LOGIN_OUTCOME, attemptAutoLogin, classifySignInPage } from '../src/auto-login.mjs';
import {
  describeAllCredentials,
  removeCredentials,
  resolveCredentials,
  setCredentials,
} from '../src/credentials.mjs';
import { generateTotp, secondsUntilNextCode } from '../src/totp.mjs';

const CHANNEL = process.env.PW_CHANNEL || 'chrome';
const EMAIL = 'fixture@example.com';
const PASSWORD = 'correct-horse-battery';
const TOTP_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'google-auto-login-'));
}

const PAGE = (title, body) =>
  `<html><head><title>${title}</title></head><body>${body}</body></html>`;

/**
 * Minimal stand-in for Google's sign-in flow, faithful where it matters: a form per step,
 * deterministic success, and the block/challenge pages that have no automation path.
 * Signed-in state is a cookie, and /myaccount redirects away when it is absent.
 */
function createFakeGoogle() {
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const { pathname } = url;
    const signedIn = (req.headers.cookie || '').includes('demo_session=1');

    if (pathname === '/signin/v2/identifier') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        PAGE(
          'Sign in',
          `<form action="/v2/challenge/pwd" method="get">
             <input type="email" name="identifier" id="identifierId">
             <div id="identifierNext"><button type="submit">Next</button></div>
           </form>`
        )
      );
      return;
    }

    if (pathname === '/v2/challenge/pwd') {
      if (url.searchParams.get('identifier') !== EMAIL) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(PAGE('Sign in', "Couldn't find your Google Account"));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        PAGE(
          'Sign in',
          `<form action="/totp" method="get">
             <input type="password" name="Passwd">
             <div id="passwordNext"><button type="submit">Next</button></div>
           </form>`
        )
      );
      return;
    }

    if (pathname === '/totp') {
      if (url.searchParams.get('Passwd') !== PASSWORD) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(PAGE('Sign in', 'Wrong password. Try again or click Forgot password.'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        PAGE(
          '2-Step Verification',
          `<form action="/submit-code" method="get">
             <input type="tel" id="totpPin" name="totpPin">
             <div id="totpNext"><button type="submit">Next</button></div>
           </form>`
        )
      );
      return;
    }

    if (pathname === '/myaccount') {
      if (!signedIn) {
        res.writeHead(302, { Location: '/signin/v2/identifier' });
        res.end();
        return;
      }
      res.writeHead(302, { Location: '/home' });
      res.end();
      return;
    }

    if (pathname === '/home') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(PAGE('Account Home', '<p>Welcome back</p>'));
      return;
    }

    // Stands in for the listing page a signed-in profile is landed on.
    if (pathname === '/listing') {
      res.writeHead(signedIn ? 200 : 302, signedIn ? { 'Content-Type': 'text/html' } : { Location: '/signin/v2/identifier' });
      res.end(signedIn ? PAGE('Home Cartel', '<p>Write a review</p>') : '');
      return;
    }

    if (pathname === '/submit-code') {
      const code = url.searchParams.get('totpPin') || '';
      if (!/^\d{6}$/.test(code)) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(PAGE('2-Step Verification', 'Enter the code'));
        return;
      }
      res.writeHead(302, {
        'Set-Cookie': 'demo_session=1; Path=/; Expires=Wed, 09 Jun 2100 10:18:14 GMT',
        Location: '/myaccount',
      });
      res.end();
      return;
    }

    if (pathname === '/blocked') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        PAGE(
          "Couldn't sign you in",
          'This browser or app may not be secure. Try using a different browser.'
        )
      );
      return;
    }

    if (pathname === '/challenge') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(PAGE('2-Step Verification', 'Check your phone. Tap Yes on the prompt sent to your device.'));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end(PAGE('Not found', 'Not found'));
  });
}

async function withServer(run) {
  const server = createFakeGoogle();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    return await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// The fixture is not Google, so signed-in state is a path check rather than host check.
const fixtureSignedIn = (url) => new URL(url).pathname === '/home';

test('generateTotp matches the RFC 6238 reference vectors', () => {
  const vectors = [
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
    [20000000000, '65353130'],
  ];
  for (const [timestamp, expected] of vectors) {
    assert.equal(generateTotp(TOTP_SECRET, { timestamp: timestamp * 1000, digits: 8 }), expected);
  }
});

test('generateTotp produces a 6-digit code and a sane rotation window', () => {
  const code = generateTotp(TOTP_SECRET);
  assert.match(code, /^\d{6}$/);
  const remaining = secondsUntilNextCode();
  assert.ok(remaining > 0 && remaining <= 30);
});

test('credentials round-trip through DPAPI and never report secret material', async () => {
  const dir = makeTempDir();
  try {
    const credsPath = path.join(dir, 'credentials.json');
    const summary = await setCredentials({
      credentialsPath: credsPath,
      id: 'acct-1',
      email: EMAIL,
      password: PASSWORD,
      totpSecret: TOTP_SECRET,
    });

    assert.equal(summary.hasPassword, true);
    assert.equal(summary.hasTotpSecret, true);
    assert.equal(summary.passwordProtected, process.platform === 'win32');
    assert.equal(summary.plaintextSecrets, false);

    // The on-disk file must not contain the password in the clear.
    const raw = fs.readFileSync(credsPath, 'utf8');
    assert.ok(!raw.includes(PASSWORD), 'password leaked to disk in plaintext');
    assert.match(raw, /dpapi:/);

    const resolved = await resolveCredentials('acct-1', credsPath);
    assert.equal(resolved.password, PASSWORD);
    assert.equal(resolved.totpSecret, TOTP_SECRET);
    assert.equal(generateTotp(resolved.totpSecret).length, 6);

    const described = describeAllCredentials(credsPath);
    assert.equal(described.byId['acct-1'].plaintextSecrets, false);
    assert.equal(JSON.stringify(described).includes(PASSWORD), false);

    assert.equal(removeCredentials('acct-1', credsPath), true);
    assert.equal(await resolveCredentials('acct-1', credsPath), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setCredentials flags plaintext storage when explicitly allowed', async () => {
  const dir = makeTempDir();
  try {
    const credsPath = path.join(dir, 'credentials.json');
    await setCredentials({
      credentialsPath: credsPath,
      id: 'plain',
      email: EMAIL,
      password: PASSWORD,
      allowPlaintext: true,
    });
    const described = describeAllCredentials(credsPath);
    assert.equal(described.byId.plain.plaintextSecrets, true);
    assert.equal(described.byId.plain.passwordProtected, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('classifySignInPage distinguishes blocks, challenges, and mid-flow pages', async () => {
  const { chromium } = await import('playwright');

  await withServer(async (base) => {
    const browser = await chromium.launch({ headless: true, channel: CHANNEL });
    try {
      const page = await browser.newPage();

      await page.goto(`${base}/blocked`, { waitUntil: 'domcontentloaded' });
      const blocked = await classifySignInPage(page, { isSignedIn: fixtureSignedIn });
      assert.equal(blocked.outcome, AUTO_LOGIN_OUTCOME.BLOCKED);

      await page.goto(`${base}/challenge`, { waitUntil: 'domcontentloaded' });
      const challenge = await classifySignInPage(page, { isSignedIn: fixtureSignedIn });
      assert.equal(challenge.outcome, AUTO_LOGIN_OUTCOME.NEEDS_MANUAL);

      await page.goto(`${base}/v2/challenge/pwd?identifier=${EMAIL}`, {
        waitUntil: 'domcontentloaded',
      });
      assert.equal(await classifySignInPage(page, { isSignedIn: fixtureSignedIn }), null);

      await page.goto(`${base}/home`, { waitUntil: 'domcontentloaded' });
      const signedIn = await classifySignInPage(page, { isSignedIn: fixtureSignedIn });
      assert.equal(signedIn.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
    } finally {
      await browser.close();
    }
  });
});

test('attemptAutoLogin reports no-credentials without launching a browser', async () => {
  const dir = makeTempDir();
  try {
    const account = addAccount({
      accountsPath: path.join(dir, 'accounts.json'),
      id: 'no-creds',
      email: EMAIL,
    });
    const result = await attemptAutoLogin(account, null, { channel: CHANNEL });
    assert.equal(result.outcome, AUTO_LOGIN_OUTCOME.NO_CREDENTIALS);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attemptAutoLogin drives email, password, and TOTP to a signed-in session', async () => {
  const dir = makeTempDir();
  try {
    await withServer(async (base) => {
      const account = addAccount({
        accountsPath: path.join(dir, 'accounts.json'),
        id: 'auto-ok',
        email: EMAIL,
      });

      const result = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );

      assert.equal(result.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
      assert.equal(result.finalUrl, `${base}/home`);

      // The profile now carries the session, so a second attempt needs no credentials.
      const reopened = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );
      assert.equal(reopened.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
      assert.equal(reopened.alreadySignedIn, true);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attemptAutoLogin lands the signed-in profile on postLoginUrl', async () => {
  const dir = makeTempDir();
  try {
    await withServer(async (base) => {
      const account = addAccount({
        accountsPath: path.join(dir, 'accounts.json'),
        id: 'auto-landing',
        email: EMAIL,
      });

      const result = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          postLoginUrl: `${base}/listing`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );

      assert.equal(result.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
      assert.equal(result.finalUrl, `${base}/listing`);
      assert.equal(result.postLoginUrl, `${base}/listing`);

      // An already-active session is also expected to land, not just a fresh sign-in.
      const reopened = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          postLoginUrl: `${base}/listing`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );
      assert.equal(reopened.alreadySignedIn, true);
      assert.equal(reopened.finalUrl, `${base}/listing`);

      // A failed sign-in must not be papered over by the redirect. Its own account, so it
      // cannot inherit the session the runs above left in this profile.
      const failAccount = addAccount({
        accountsPath: path.join(dir, 'accounts.json'),
        id: 'auto-landing-fail',
        email: EMAIL,
      });
      const bad = await attemptAutoLogin(
        failAccount,
        { email: EMAIL, password: 'wrong-password' },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          postLoginUrl: `${base}/listing`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );
      assert.notEqual(bad.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attemptAutoLogin reports bad credentials instead of looping', async () => {
  const dir = makeTempDir();
  try {
    await withServer(async (base) => {
      const account = addAccount({
        accountsPath: path.join(dir, 'accounts.json'),
        id: 'auto-bad',
        email: EMAIL,
      });

      const result = await attemptAutoLogin(
        account,
        { email: EMAIL, password: 'wrong-password', totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/signin/v2/identifier`,
          checkUrl: `${base}/myaccount`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );

      assert.equal(result.outcome, AUTO_LOGIN_OUTCOME.BAD_CREDENTIALS);
      assert.match(result.detail, /wrong password/i);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('attemptAutoLogin surfaces a Google block page as BLOCKED', async () => {
  const dir = makeTempDir();
  try {
    await withServer(async (base) => {
      const account = addAccount({
        accountsPath: path.join(dir, 'accounts.json'),
        id: 'auto-blocked',
        email: EMAIL,
      });

      const result = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/blocked`,
          checkUrl: `${base}/myaccount`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );

      assert.equal(result.outcome, AUTO_LOGIN_OUTCOME.BLOCKED);
      assert.match(result.detail, /refused the automated browser/i);

      // A block must leave no signed-in session behind: a second attempt has to re-run the
      // flow rather than short-circuit on an existing session.
      const retry = await attemptAutoLogin(
        account,
        { email: EMAIL, password: PASSWORD, totpSecret: TOTP_SECRET },
        {
          signinUrl: `${base}/blocked`,
          checkUrl: `${base}/myaccount`,
          channel: CHANNEL,
          headless: true,
          isSignedIn: fixtureSignedIn,
        }
      );
      assert.notEqual(retry.alreadySignedIn, true);
      assert.notEqual(retry.outcome, AUTO_LOGIN_OUTCOME.SIGNED_IN);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
