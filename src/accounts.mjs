import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_ACCOUNTS_PATH = path.join(PROJECT_ROOT, 'accounts.json');

const ACCOUNT_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  'password',
  'passwd',
  'pass',
  'pwd',
  'secret',
  'otp',
  'totp',
  'recoverycode',
  'recovery_code',
  'apikey',
  'api_key',
]);

const GOOGLE_AUTH_COOKIE_NAMES = new Set([
  'SID',
  'HSID',
  'SSID',
  'SAPISID',
  '__Secure-1PSID',
  '__Secure-3PSID',
]);

export function resolveAccountsPath(customPath) {
  return customPath ? path.resolve(customPath) : DEFAULT_ACCOUNTS_PATH;
}

export function resolveRelativeToAccounts(targetPath, accountsFilePath, fieldName = 'path') {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw new Error(`${fieldName} must be a non-empty string.`);
  }
  return path.resolve(path.dirname(accountsFilePath), targetPath);
}

export function resolveStorageStatePath(storageStatePath, accountsFilePath) {
  return resolveRelativeToAccounts(storageStatePath, accountsFilePath, 'storageStatePath');
}

export function validateAccountEntry(entry, index, accountsFilePath) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`Account entry #${index + 1} must be a JSON object.`);
  }

  for (const key of Object.keys(entry)) {
    if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `Account entry #${index + 1} contains forbidden key "${key}". ` +
          'Do not store passwords or secrets in accounts.json; sign in manually via `npm run login -- <id>` to save a Playwright storageState session instead.'
      );
    }
  }

  const id = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (!id || !ACCOUNT_ID_PATTERN.test(id)) {
    throw new Error(
      `Account entry #${index + 1} has an invalid id "${entry.id ?? ''}". Use letters, numbers, dots, underscores, or hyphens.`
    );
  }

  const email = entry.email === undefined ? '' : String(entry.email).trim();
  const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : id;
  const storageStatePath =
    typeof entry.storageStatePath === 'string' && entry.storageStatePath.trim()
      ? entry.storageStatePath.trim()
      : `sessions/${id}.storageState.json`;
  const profileDir =
    typeof entry.profileDir === 'string' && entry.profileDir.trim()
      ? entry.profileDir.trim()
      : `profiles/${id}`;

  return {
    id,
    label,
    email,
    storageStatePath,
    profileDir,
    resolvedStatePath: resolveStorageStatePath(storageStatePath, accountsFilePath),
    resolvedProfileDir: resolveRelativeToAccounts(profileDir, accountsFilePath, 'profileDir'),
  };
}

export function loadAccounts(customPath) {
  const accountsPath = resolveAccountsPath(customPath);
  if (!fs.existsSync(accountsPath)) {
    throw new Error(
      `Accounts file not found at ${accountsPath}. Copy accounts.example.json to accounts.json or run "npm run add -- --id <id> --email <email>".`
    );
  }

  const raw = fs.readFileSync(accountsPath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${accountsPath}: ${err.message}`);
  }

  if (!parsed || !Array.isArray(parsed.accounts)) {
    throw new Error(`${accountsPath} must contain a top-level "accounts" array.`);
  }

  const seenIds = new Set();
  const accounts = parsed.accounts.map((entry, idx) => {
    const normalized = validateAccountEntry(entry, idx, accountsPath);
    const lowerId = normalized.id.toLowerCase();
    if (seenIds.has(lowerId)) {
      throw new Error(`Duplicate account id "${normalized.id}" in ${accountsPath}.`);
    }
    seenIds.add(lowerId);
    return normalized;
  });

  return { accountsPath, accounts };
}

export function findAccount(accounts, idOrEmail) {
  const needle = String(idOrEmail || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    accounts.find(
      (acc) => acc.id.toLowerCase() === needle || (acc.email && acc.email.toLowerCase() === needle)
    ) || null
  );
}

export function addAccount({
  accountsPath: customPath,
  id,
  email = '',
  label,
  storageStatePath,
  profileDir,
}) {
  const accountsPath = resolveAccountsPath(customPath);
  let existing = [];
  if (fs.existsSync(accountsPath)) {
    existing = loadAccounts(accountsPath).accounts.map((acc) => ({
      id: acc.id,
      label: acc.label,
      email: acc.email,
      storageStatePath: acc.storageStatePath,
      profileDir: acc.profileDir,
    }));
  }

  const candidate = validateAccountEntry(
    {
      id,
      label: label || id,
      email,
      storageStatePath: storageStatePath || `sessions/${id}.storageState.json`,
      profileDir: profileDir || `profiles/${id}`,
    },
    existing.length,
    accountsPath
  );

  if (existing.some((acc) => acc.id.toLowerCase() === candidate.id.toLowerCase())) {
    throw new Error(`Account id "${candidate.id}" already exists in ${accountsPath}.`);
  }

  existing.push({
    id: candidate.id,
    label: candidate.label,
    email: candidate.email,
    storageStatePath: candidate.storageStatePath,
    profileDir: candidate.profileDir,
  });

  fs.mkdirSync(path.dirname(accountsPath), { recursive: true });
  fs.writeFileSync(accountsPath, `${JSON.stringify({ accounts: existing }, null, 2)}
`, 'utf8');
  return candidate;
}

export function inspectStorageState(resolvedStatePath) {
  if (!fs.existsSync(resolvedStatePath)) {
    return { exists: false };
  }

  const stat = fs.statSync(resolvedStatePath);
  try {
    const parsed = JSON.parse(fs.readFileSync(resolvedStatePath, 'utf8'));
    const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    const origins = Array.isArray(parsed.origins) ? parsed.origins : [];
    const nowSec = Date.now() / 1000;

    let googleAuthCookieCount = 0;
    let expiredGoogleAuthCookieCount = 0;
    for (const cookie of cookies) {
      const domain = String(cookie.domain || '').toLowerCase();
      const isGoogle = domain.endsWith('google.com');
      if (isGoogle && GOOGLE_AUTH_COOKIE_NAMES.has(cookie.name)) {
        googleAuthCookieCount += 1;
        if (typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires < nowSec) {
          expiredGoogleAuthCookieCount += 1;
        }
      }
    }

    return {
      exists: true,
      validJson: true,
      mtimeIso: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      cookieCount: cookies.length,
      originCount: origins.length,
      googleAuthCookieCount,
      expiredGoogleAuthCookieCount,
    };
  } catch (err) {
    return {
      exists: true,
      validJson: false,
      mtimeIso: stat.mtime.toISOString(),
      sizeBytes: stat.size,
      error: err.message,
    };
  }
}

const PROFILE_COOKIE_DB_CANDIDATES = [
  path.join('Default', 'Network', 'Cookies'),
  path.join('Default', 'Cookies'),
];

export function inspectProfile(resolvedProfileDir) {
  if (!resolvedProfileDir || !fs.existsSync(resolvedProfileDir)) {
    return { exists: false };
  }

  const cookieDbRel = PROFILE_COOKIE_DB_CANDIDATES.find((rel) =>
    fs.existsSync(path.join(resolvedProfileDir, rel))
  );
  if (!cookieDbRel) {
    return { exists: true, initialized: false };
  }

  const cookieDbPath = path.join(resolvedProfileDir, cookieDbRel);
  const stat = fs.statSync(cookieDbPath);
  return {
    exists: true,
    initialized: true,
    cookieDbPath,
    cookieDbBytes: stat.size,
    updatedIso: stat.mtime.toISOString(),
  };
}
