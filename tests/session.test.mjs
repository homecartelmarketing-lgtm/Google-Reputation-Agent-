import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import {
  addAccount,
  findAccount,
  inspectProfile,
  inspectStorageState,
  loadAccounts,
} from '../src/accounts.mjs';
import {
  captureProfile,
  captureSession,
  checkSession,
  clearStaleProfileLocks,
  describeLaunchFailure,
  isGoogleAccountSignedInUrl,
  openProfile,
} from '../src/session.mjs';

const CHANNEL = process.env.PW_CHANNEL || 'chrome';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'google-session-mgr-'));
}

test('loadAccounts loads valid accounts.json and resolves paths', () => {
  const dir = makeTempDir();
  try {
    const accountsPath = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      accountsPath,
      JSON.stringify({
        accounts: [
          {
            id: 'demo-user',
            email: 'demo@example.com',
            storageStatePath: 'sessions/demo-user.storageState.json',
          },
        ],
      }),
      'utf8'
    );

    const { accounts } = loadAccounts(accountsPath);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].id, 'demo-user');
    assert.equal(accounts[0].label, 'demo-user');
    assert.equal(
      accounts[0].resolvedStatePath,
      path.join(dir, 'sessions', 'demo-user.storageState.json')
    );
    assert.equal(findAccount(accounts, 'DEMO@example.com')?.id, 'demo-user');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadAccounts rejects entries containing password or secret fields', () => {
  const dir = makeTempDir();
  try {
    const accountsPath = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      accountsPath,
      JSON.stringify({
        accounts: [{
          id: 'bad-entry',
          email: 'bad@example.com',
          password: 'do-not-store-passwords',
        }],
      }),
      'utf8'
    );

    assert.throws(() => loadAccounts(accountsPath), /forbidden key "password"/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('addAccount creates and appends accounts while rejecting duplicates', () => {
  const dir = makeTempDir();
  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const added = addAccount({
      accountsPath,
      id: 'acct-1',
      email: 'acct1@example.com',
      label: 'Account One',
    });
    assert.equal(added.id, 'acct-1');
    assert.equal(added.storageStatePath, 'sessions/acct-1.storageState.json');
    assert.equal(added.profileDir, 'profiles/acct-1');
    assert.equal(added.resolvedProfileDir, path.join(dir, 'profiles', 'acct-1'));

    assert.throws(
      () => addAccount({ accountsPath, id: 'ACCT-1', email: 'dup@example.com' }),
      /already exists/i
    );

    // profileDir survives a reload from disk.
    const reloaded = loadAccounts(accountsPath).accounts[0];
    assert.equal(reloaded.profileDir, 'profiles/acct-1');
    assert.equal(reloaded.resolvedProfileDir, path.join(dir, 'profiles', 'acct-1'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('profileDir defaults from the account id and honours an explicit override', () => {
  const dir = makeTempDir();
  try {
    const accountsPath = path.join(dir, 'accounts.json');
    fs.writeFileSync(
      accountsPath,
      JSON.stringify({
        accounts: [
          { id: 'defaulted', email: 'a@example.com' },
          { id: 'explicit', email: 'b@example.com', profileDir: 'custom/prof-dir' },
        ],
      }),
      'utf8'
    );

    const { accounts } = loadAccounts(accountsPath);
    assert.equal(accounts[0].resolvedProfileDir, path.join(dir, 'profiles', 'defaulted'));
    assert.equal(accounts[1].resolvedProfileDir, path.join(dir, 'custom', 'prof-dir'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectProfile reports missing, empty, and initialized profiles', () => {
  const dir = makeTempDir();
  try {
    const profileDir = path.join(dir, 'profiles', 'acct');
    assert.deepEqual(inspectProfile(profileDir), { exists: false });

    fs.mkdirSync(profileDir, { recursive: true });
    assert.deepEqual(inspectProfile(profileDir), { exists: true, initialized: false });

    const cookieDir = path.join(profileDir, 'Default', 'Network');
    fs.mkdirSync(cookieDir, { recursive: true });
    fs.writeFileSync(path.join(cookieDir, 'Cookies'), 'sqlite-placeholder', 'utf8');

    const info = inspectProfile(profileDir);
    assert.equal(info.exists, true);
    assert.equal(info.initialized, true);
    assert.ok(info.cookieDbBytes > 0);
    assert.ok(info.updatedIso);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('captureProfile persists a signed-in session that openProfile reuses without logging in', async () => {
  const dir = makeTempDir();
  const server = http.createServer((req, res) => {
    if (req.url === '/login') {
      // Chrome only writes persistent cookies to the profile's SQLite store; a session
      // cookie would be dropped on close. Real Google auth cookies carry a long expiry.
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'demo_session=authenticated_123; Path=/; Expires=Wed, 09 Jun 2100 10:18:14 GMT; HttpOnly',
      });
      res.end('<html><head><title>Login Complete</title></head><body>Signed in</body></html>');
      return;
    }
    if (req.url === '/account') {
      const cookieHeader = req.headers.cookie || '';
      if (cookieHeader.includes('demo_session=authenticated_123')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Account Home</title></head><body>Welcome back</body></html>');
      } else {
        res.writeHead(302, { Location: '/signin' });
        res.end();
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>Sign In</title></head><body>Please sign in</body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({ accountsPath, id: 'profile-test', email: 'p@example.com' });

    const captured = await captureProfile(account, {
      startUrl: `${baseUrl}/login`,
      channel: CHANNEL,
      headless: true,
      waitForConfirmation: async ({ page }) => {
        await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
      },
    });

    assert.equal(captured.closedEarly, false);
    assert.equal(fs.existsSync(account.resolvedProfileDir), true);
    assert.equal(inspectProfile(account.resolvedProfileDir).initialized, true);

    // Fresh context over the same profile directory: no auth step, still signed in.
    const opened = await openProfile(account, {
      url: `${baseUrl}/account`,
      channel: CHANNEL,
      headless: true,
    });
    assert.equal(opened.title, 'Account Home');
    assert.equal(opened.signedIn, true);
    assert.equal(opened.finalUrl, `${baseUrl}/account`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isGoogleAccountSignedInUrl detects Google sign-in redirects', () => {
  assert.equal(isGoogleAccountSignedInUrl('https://myaccount.google.com/'), true);
  assert.equal(
    isGoogleAccountSignedInUrl('https://accounts.google.com/v3/signin/identifier'),
    false
  );
  assert.equal(
    isGoogleAccountSignedInUrl('https://accounts.google.com/ServiceLogin?continue=x'),
    false
  );
  assert.equal(
    isGoogleAccountSignedInUrl('https://www.google.com/account/about/?hl=en-US'),
    false
  );
});

test('captureSession saves storageState and checkSession reuses saved cookies', async () => {
  const dir = makeTempDir();
  const server = http.createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'demo_session=authenticated_123; Path=/; HttpOnly',
      });
      res.end('<html><head><title>Login Complete</title></head><body>Signed in</body></html>');
      return;
    }
    if (req.url === '/account') {
      const cookieHeader = req.headers.cookie || '';
      if (cookieHeader.includes('demo_session=authenticated_123')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><head><title>Account Home</title></head><body>Welcome back</body></html>');
      } else {
        res.writeHead(302, { Location: '/signin' });
        res.end();
      }
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>Sign In</title></head><body>Please sign in</body></html>');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const accountsPath = path.join(dir, 'accounts.json');
    const account = addAccount({
      accountsPath,
      id: 'local-test',
      email: 'local@example.com',
    });

    const saved = await captureSession(account, {
      startUrl: `${baseUrl}/login`,
      headless: true,
      waitForConfirmation: async ({ page }) => {
        await page.waitForSelector('body');
      },
    });

    assert.equal(saved.id, 'local-test');
    assert.ok(saved.cookieCount >= 1);
    assert.equal(fs.existsSync(account.resolvedStatePath), true);

    const inspected = inspectStorageState(account.resolvedStatePath);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.validJson, true);
    assert.ok(inspected.cookieCount >= 1);

    const check = await checkSession(account, {
      checkUrl: `${baseUrl}/account`,
      headed: false,
    });
    assert.equal(check.signedIn, true);
    assert.equal(check.title, 'Account Home');
    assert.equal(check.finalUrl, `${baseUrl}/account`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI list command prints configured accounts in profile mode', () => {
  const cliPath = path.resolve('src/cli.mjs');
  const output = execFileSync(process.execPath, [cliPath, 'list'], { encoding: 'utf8' });
  assert.match(output, /Mode: persistent profile/);
  assert.match(output, /flammaramaria/);
  assert.match(output, /xennashtine/);
  assert.doesNotMatch(output, /NO SESSION/);
});

test('CLI list --storage-state still reports legacy cookie snapshots', () => {
  const cliPath = path.resolve('src/cli.mjs');
  const output = execFileSync(process.execPath, [cliPath, 'list', '--storage-state'], {
    encoding: 'utf8',
  });
  assert.match(output, /Mode: storageState/);
  assert.match(output, /flammaramaria/);
});

test('CLI help documents automated sign-in and the unattended entry points', () => {
  const cliPath = path.resolve('src/cli.mjs');
  const output = execFileSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.match(output, /npm run creds:set/);
  assert.match(output, /--manual/);
  assert.match(output, /--auto-only/);
  assert.match(output, /npm run open -- --all/);
  assert.match(output, /--context/);
  assert.doesNotMatch(output, /undefined/);
});

test('describeLaunchFailure tailors profile lock guidance to the current OS', () => {
  const err = new Error('Failed to create ProcessSingleton for profile directory');
  const winMsg = describeLaunchFailure(err, 'C:\\profiles\\demo', 'chrome', 'win32').message;
  assert.match(winMsg, /Profile directory is locked:/);
  assert.match(winMsg, /lockfile/i);
  assert.doesNotMatch(winMsg, /SingletonLock/);

  const linuxMsg = describeLaunchFailure(err, '/tmp/profiles/demo', 'chrome', 'linux').message;
  assert.match(linuxMsg, /SingletonLock/);
});

test('clearStaleProfileLocks removes leftover lock files including Windows lockfile', () => {
  const dir = makeTempDir();
  try {
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile']) {
      fs.writeFileSync(path.join(dir, name), 'stale', 'utf8');
    }
    const removed = clearStaleProfileLocks(dir);
    assert.deepEqual(removed.sort(), ['SingletonCookie', 'SingletonLock', 'SingletonSocket', 'lockfile']);
    assert.equal(fs.existsSync(path.join(dir, 'lockfile')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
