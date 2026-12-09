import { execFile } from 'node:child_process';

const PS_TIMEOUT_MS = 15000;

function runPowerShell(script, env) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { env: { ...process.env, ...env }, timeout: PS_TIMEOUT_MS, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`DPAPI call failed: ${String(stderr || err.message).trim()}`));
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

export function isDpapiAvailable() {
  return process.platform === 'win32';
}

/**
 * Encrypt a UTF-8 string for the current Windows user. The blob can only be decrypted by the
 * same user on the same machine, so committing it leaks nothing useful elsewhere.
 * Passwords travel via environment variable to avoid them appearing in the process list.
 */
export async function dpapiProtect(plaintext) {
  if (!isDpapiAvailable()) {
    throw new Error('DPAPI encryption requires Windows.');
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$bytes = [Text.Encoding]::UTF8.GetBytes($env:DPAPI_PLAIN);',
    "$blob = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser');",
    '[Convert]::ToBase64String($blob)',
  ].join(' ');

  const base64 = await runPowerShell(script, { DPAPI_PLAIN: plaintext });
  if (!base64) {
    throw new Error('DPAPI returned an empty blob.');
  }
  return base64;
}

export async function dpapiUnprotect(base64Blob) {
  if (!isDpapiAvailable()) {
    throw new Error('DPAPI decryption requires Windows.');
  }
  const script = [
    'Add-Type -AssemblyName System.Security;',
    '$blob = [Convert]::FromBase64String($env:DPAPI_BLOB);',
    "$bytes = [Security.Cryptography.ProtectedData]::Unprotect($blob, $null, 'CurrentUser');",
    '[Text.Encoding]::UTF8.GetString($bytes)',
  ].join(' ');

  const plaintext = await runPowerShell(script, { DPAPI_BLOB: base64Blob });
  if (!plaintext) {
    throw new Error('DPAPI returned an empty value.');
  }
  return plaintext;
}

export const DPAPI_PREFIX = 'dpapi:';

export function isProtectedValue(value) {
  return typeof value === 'string' && value.startsWith(DPAPI_PREFIX);
}

export function toProtectedValue(base64Blob) {
  return `${DPAPI_PREFIX}${base64Blob}`;
}

export async function unprotectValue(value) {
  if (!isProtectedValue(value)) {
    throw new Error('Value is not a DPAPI blob.');
  }
  return dpapiUnprotect(value.slice(DPAPI_PREFIX.length));
}
