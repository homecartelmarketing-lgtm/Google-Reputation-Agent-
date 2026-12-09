import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dpapiProtect,
  isDpapiAvailable,
  isProtectedValue,
  unprotectValue,
} from './dpapi.mjs';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CREDENTIALS_PATH = path.join(PROJECT_ROOT, 'credentials.json');

/**
 * Credentials live in their own file, never in accounts.json, so that the file the CLI loads
 * for ids/paths can be shared while secrets stay behind one DPAPI-protected file.
 */
export function resolveCredentialsPath(customPath) {
  if (customPath) return path.resolve(customPath);
  return process.env.GOOGLE_CREDENTIALS_PATH
    ? path.resolve(process.env.GOOGLE_CREDENTIALS_PATH)
    : DEFAULT_CREDENTIALS_PATH;
}

function readRaw(credentialsPath) {
  if (!fs.existsSync(credentialsPath)) {
    return { exists: false, accounts: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(credentialsPath, 'utf8'));
  } catch (err) {
    throw new Error(`Invalid JSON in ${credentialsPath}: ${err.message}`);
  }
  const accounts = parsed && typeof parsed.accounts === 'object' && parsed.accounts !== null
    ? parsed.accounts
    : {};
  return { exists: true, accounts };
}

export function loadCredentials(customPath) {
  const credentialsPath = resolveCredentialsPath(customPath);
  const { exists, accounts } = readRaw(credentialsPath);
  return { credentialsPath, exists, entries: accounts };
}

/** Per-account summary that never returns secret material. */
export function describeCredential(entry) {
  if (!entry || typeof entry !== 'object') {
    return { configured: false };
  }
  const password = typeof entry.password === 'string' ? entry.password : '';
  const totpSecret = typeof entry.totpSecret === 'string' ? entry.totpSecret : '';
  const passwordProtected = isProtectedValue(password);
  const totpProtected = isProtectedValue(totpSecret);
  return {
    configured: Boolean(entry.email || password || totpSecret),
    email: typeof entry.email === 'string' ? entry.email : '',
    hasPassword: Boolean(password),
    hasTotpSecret: Boolean(totpSecret),
    passwordProtected,
    totpProtected,
    plaintextSecrets: (password && !passwordProtected) || (totpSecret && !totpProtected),
  };
}

export function describeAllCredentials(customPath) {
  const { credentialsPath, exists, entries } = loadCredentials(customPath);
  return {
    credentialsPath,
    exists,
    byId: Object.fromEntries(
      Object.entries(entries).map(([id, entry]) => [id, describeCredential(entry)])
    ),
  };
}

/**
 * Resolve usable secrets for one account, decrypting DPAPI blobs.
 * Returns null when nothing is configured for that id.
 */
export async function resolveCredentials(accountId, customPath) {
  const { entries } = loadCredentials(customPath);
  const entry = entries[accountId] || entries[String(accountId).toLowerCase()];
  if (!entry) return null;

  const summary = describeCredential(entry);
  if (!summary.configured) return null;

  const decrypt = async (value) => {
    if (typeof value !== 'string' || !value) return '';
    return isProtectedValue(value) ? unprotectValue(value) : value;
  };

  return {
    id: accountId,
    email: summary.email,
    password: await decrypt(entry.password),
    totpSecret: await decrypt(entry.totpSecret),
    plaintextSecrets: summary.plaintextSecrets,
  };
}

export async function protectSecret(value) {
  if (!value) return '';
  if (!isDpapiAvailable()) {
    throw new Error(
      'Cannot encrypt credentials: DPAPI is only available on Windows. ' +
        'Set GOOGLE_ALLOW_PLAINTEXT_CREDENTIALS=1 to store them unprotected instead.'
    );
  }
  return `dpapi:${await dpapiProtect(value)}`;
}

function assertSafeWrite(credentialsPath) {
  fs.mkdirSync(path.dirname(credentialsPath), { recursive: true });
  // Best effort on Windows; the file is gitignored regardless.
  try {
    fs.chmodSync(credentialsPath, 0o600);
  } catch {
    // chmod is a no-op on Windows; ACLs govern access there.
  }
}

export async function setCredentials({
  credentialsPath: customPath,
  id,
  email,
  password,
  totpSecret,
  allowPlaintext = false,
}) {
  if (!id) throw new Error('An account id is required.');

  const credentialsPath = resolveCredentialsPath(customPath);
  const { accounts } = readRaw(credentialsPath);
  const existing = accounts[id] && typeof accounts[id] === 'object' ? accounts[id] : {};

  const encode = async (value, previous) => {
    if (value === undefined) return previous || '';
    if (value === '') return '';
    if (allowPlaintext) return value;
    return protectSecret(value);
  };

  accounts[id] = {
    email: email || existing.email || '',
    password: await encode(password, existing.password),
    totpSecret: await encode(totpSecret, existing.totpSecret),
  };

  const payload = {
    _comment:
      'Secrets for automated Google sign-in. Values prefixed with "dpapi:" are encrypted for ' +
      'the current Windows user. Keep this file out of version control.',
    accounts,
  };

  fs.writeFileSync(credentialsPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  assertSafeWrite(credentialsPath);
  return describeCredential(accounts[id]);
}

export function removeCredentials(id, customPath) {
  const credentialsPath = resolveCredentialsPath(customPath);
  const { accounts } = readRaw(credentialsPath);
  if (!accounts[id]) return false;
  delete accounts[id];
  fs.writeFileSync(credentialsPath, `${JSON.stringify({ accounts }, null, 2)}\n`, 'utf8');
  return true;
}
