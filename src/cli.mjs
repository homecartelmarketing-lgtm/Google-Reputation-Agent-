import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import {
  addAccount,
  findAccount,
  inspectProfile,
  inspectStorageState,
  loadAccounts,
} from './accounts.mjs';
import {
  describeAllCredentials,
  removeCredentials,
  resolveCredentials,
  setCredentials,
} from './credentials.mjs';
import { AUTO_LOGIN_OUTCOME, attemptAutoLogin } from './auto-login.mjs';
import { openReviewComposer, resolveReviewSubmit, runReview } from './review.mjs';
import { draftOwnerReply, draftReviewComment, listModels, resolveLlmConfig } from './llm.mjs';
import {
  DEFAULT_BUSINESS_NAME,
  draftRepliesForReviews,
  fetchListingReviews,
  writeDraftsFile,
} from './reply.mjs';
import { promptHidden, promptLine, readStdin } from './prompt.mjs';
import {
  captureProfile,
  captureSession,
  checkProfile,
  checkSession,
  DEFAULT_CHANNEL,
  DEFAULT_CHECK_URL,
  DEFAULT_LISTING_URL,
  DEFAULT_LOGIN_URL,
  DEFAULT_OPEN_URL,
  openProfile,
  openWithSession,
} from './session.mjs';

function printHelp() {
  console.log(
    [
      'Google Session Manager (persistent Chrome profiles)',
      '',
      'Usage:',
      '  npm run list',
      '  npm run creds:set -- --id <id> [--email <email>] [--password-stdin]',
      '  npm run creds:list',
      '  npm run creds:rm -- --id <id>',
      '  npm run login -- <accountId> [--manual] [--auto-only] [--headless] [--after <url>]',
      '  npm run login -- --all [--manual] [--auto-only] [--after <url>]',
      '  npm run open -- <accountId> [--url <url>] [--keep-open]',
      '  npm run open -- --all [--url <url>]',
      '  npm run check -- [accountId|--all] [--headless] [--url <url>]',
      '  npm run review -- <accountId> [--url <mapsUrl>] [--rating <1-5>] [--text "..."]',
      '  npm run review -- <accountId> --post [--rating <1-5>] --text-file <path>',
      '  npm run review -- --all [--url <mapsUrl>] [--headless]',
      '  npm run reply -- --text "<review>" [--rating <1-5>] [--reviewer "<name>"] [--business "<name>"]',
      '  npm run reply -- <accountId> [--url <mapsUrl>] [--limit 5] [--unanswered] [--out drafts.md]',
      '  npm run llm:models',
      '  npm run add -- --id <id> --email <email> [--label <label>] [--profile <dir>]',
      '',
      'login modes:',
      '  default     Try automated sign-in from stored credentials, then fall back to',
      '              opening the browser for you to finish by hand.',
      '  --manual    Skip automation and sign in by hand.',
      '  --auto-only Never open an interactive window; exit non-zero if Google blocks',
      '              automation. Use this for scheduled runs.',
      '',
      'After a successful sign-in the window is sent to the Home Cartel Google listing, the',
      'page the accounts are signed in for. For a single account that window stays open until',
      'you press ENTER (--keep-open forces it for --all runs; headless runs always close).',
      '  --after <url>  Land on a different page instead; --after "" stays put.',
      '',
      'The browser window is visible for every command by default, so you can watch the',
      'automation work. Pass --headless for unattended runs (cron, CI) to hide it.',
      '',
      'Automated sign-in works for trusted profiles but Google frequently answers a',
      'scripted login with a block page, captcha, or a phone prompt. Those outcomes are',
      'reported per account; they are not retried in a loop.',
      '',
      'Review mode:',
      '  review opens the listing in the account\'s signed-in profile, clicks "Write a',
      '  review", then fills the composer: --rating picks the star, --details clicks the',
      '  "Share details" chips you name, and --text / --text-file / --text-stdin supplies',
      '  the comment. With --generate or --rating + comment it clicks Post automatically',
      '  unless --no-post is passed; a posted review is public and cannot be taken back.',
      '  --generate asks the configured LLM (see .env) to write the comment instead of',
      '  passing it by hand.',
      '',
      '  The comment has to be the reviewer\'s own words — it is not generated here.',
      '  Google\'s review policy and the FTC rule on fake reviews (16 CFR 465) both turn on',
      '  the review being written by someone with real experience of the business. Invented',
      '  or spun-up text risks the whole listing: reviews get pulled and can be suspended.',
      '',
      '  --rating <1-5>      Star rating to set (required with --post)',
      '  --text "<comment>"  The review text',
      '  --text-file <path>  Read the review text from a file (UTF-8)',
      '  --text-stdin        Read the review text from stdin',
      '  --details "A,B"     Detail chips to click, comma separated',
      '  --post              Submit the review (automatic with --generate or rating + text)',
      '  --no-post           Fill the composer only and stop before clicking Post',
      '  --generate          Generate the review comment with the configured LLM',
      '  --context "<desc>"  Business description/type for LLM prompts (or LLM_BUSINESS_CONTEXT)',
      '  --dump              Save the live page HTML to review-dumps/ for selector debugging',
      '',
      'Owner reply drafting (LLM):',
      '  reply drafts business-owner replies to existing customer reviews for your approval.',
      '  Pass --text / --text-file / --text-stdin for a single pasted review, or pass an',
      '  <accountId> to read recent reviews directly off the Google Maps listing.',
      '  Configure LLM_BASE_URL, LLM_API_KEY, and LLM_MODEL in .env (see .env.example).',
      '  --business "<name>" Business name (default: listing title or Home Cartel)',
      '  --reviewer "<name>" Customer name (single-review mode)',
      '  --tone "<style>"    Reply tone (default: "warm and professional")',
      '  --instructions ".." Extra guidance for the reply drafter',
      '  --model "<id>"      Override LLM_MODEL for this run',
      '  --limit <n>         Max reviews to fetch from listing (default: 5)',
      '  --unanswered        Skip reviews that already have an owner reply',
      '  --out <path>        Save drafts to a .md or .json file for review/approval',
      '',
      'Other modes:',
      '  --state     Legacy Playwright storageState cookie snapshots instead of profiles.',
      '',
      'Global options:',
      '  --accounts <path>   Path to accounts JSON file (default: ./accounts.json)',
      '  --creds <path>      Path to credentials JSON file (default: ./credentials.json)',
      `  --channel <name>    Browser channel: chrome, msedge, or chromium (default: ${DEFAULT_CHANNEL})`,
      '  --help, -h          Show this help message',
    ].join('\n')
  );
}

function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      accounts: { type: 'string' },
      creds: { type: 'string' },
      channel: { type: 'string' },
      url: { type: 'string' },
      after: { type: 'string' },
      id: { type: 'string' },
      email: { type: 'string' },
      label: { type: 'string' },
      state: { type: 'string' },
      profile: { type: 'string' },
      all: { type: 'boolean', default: false },
      fresh: { type: 'boolean', default: false },
      save: { type: 'boolean', default: false },
      headed: { type: 'boolean', default: true },
      headless: { type: 'boolean', default: false },
      manual: { type: 'boolean', default: false },
      'auto-only': { type: 'boolean', default: false },
      'allow-plaintext': { type: 'boolean', default: false },
      'password-stdin': { type: 'boolean', default: false },
      'no-totp': { type: 'boolean', default: false },
      'keep-open': { type: 'boolean', default: false },
      'storage-state': { type: 'boolean', default: false },
      rating: { type: 'string' },
      text: { type: 'string' },
      'text-file': { type: 'string' },
      'text-stdin': { type: 'boolean', default: false },
      details: { type: 'string' },
      post: { type: 'boolean', default: false },
      'no-post': { type: 'boolean', default: false },
      generate: { type: 'boolean', default: false },
      dump: { type: 'boolean', default: false },
      business: { type: 'string' },
      context: { type: 'string' },
      reviewer: { type: 'string' },
      tone: { type: 'string' },
      instructions: { type: 'string' },
      model: { type: 'string' },
      limit: { type: 'string' },
      unanswered: { type: 'boolean', default: false },
      out: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  return { values, positionals };
}

function formatAccountRow(acc, useStorageState) {
  if (useStorageState) {
    const info = inspectStorageState(acc.resolvedStatePath);
    if (!info.exists) {
      return `${acc.id} | ${acc.email || '-'} | NO SESSION | ${acc.storageStatePath}`;
    }
    if (!info.validJson) {
      return `${acc.id} | ${acc.email || '-'} | INVALID JSON (${info.error}) | ${acc.storageStatePath}`;
    }
    const authNote =
      info.googleAuthCookieCount > 0
        ? `${info.googleAuthCookieCount} Google auth cookie(s)` +
          (info.expiredGoogleAuthCookieCount > 0
            ? `, ${info.expiredGoogleAuthCookieCount} expired`
            : '')
        : 'no Google auth cookies';
    return `${acc.id} | ${acc.email || '-'} | SAVED (${info.cookieCount} cookies, ${authNote}, updated ${info.mtimeIso}) | ${acc.storageStatePath}`;
  }

  const info = inspectProfile(acc.resolvedProfileDir);
  if (!info.exists) {
    return `${acc.id} | ${acc.email || '-'} | NO PROFILE — run "npm run login -- ${acc.id}" | ${acc.profileDir}`;
  }
  if (!info.initialized) {
    return `${acc.id} | ${acc.email || '-'} | PROFILE EMPTY (sign-in never completed) | ${acc.profileDir}`;
  }
  return `${acc.id} | ${acc.email || '-'} | PROFILE READY (updated ${info.updatedIso}) | ${acc.profileDir}`;
}

async function cmdList(values) {
  const { accountsPath, accounts } = loadAccounts(values.accounts);
  const useStorageState = values['storage-state'];
  const creds = describeAllCredentials(values.creds);

  console.log(`Accounts file: ${accountsPath}`);
  console.log(`Credentials:   ${creds.exists ? creds.credentialsPath : `${creds.credentialsPath} (not created yet)`}`);
  console.log(`Mode: ${useStorageState ? 'storageState (--state)' : 'persistent profile'}`);
  if (accounts.length === 0) {
    console.log('No accounts configured yet.');
    return;
  }
  for (const acc of accounts) {
    console.log('  - ' + formatAccountRow(acc, useStorageState));
    const info = creds.byId[acc.id];
    if (!info || !info.configured) {
      console.log(`      auto sign-in: not configured — run "npm run creds:set -- ${acc.id}"`);
    } else {
      const parts = [];
      parts.push(info.hasPassword ? 'password' : 'no password');
      parts.push(info.hasTotpSecret ? 'TOTP' : 'no TOTP');
      if (info.plaintextSecrets) parts.push('PLAINTEXT — run creds:set to encrypt');
      console.log(`      auto sign-in: ${parts.join(', ')}`);
    }
  }
}

function selectAccounts(accounts, target, all, { requireTarget = true } = {}) {
  if (all) return accounts;
  if (!target) {
    if (!requireTarget) return accounts;
    throw new Error('Specify an account id/email or pass --all. Run `npm run list` to view ids.');
  }
  const found = findAccount(accounts, target);
  if (!found) {
    throw new Error(`Account "${target}" not found. Run "npm run list" to see configured accounts.`);
  }
  return [found];
}

const OUTCOME_LABEL = {
  [AUTO_LOGIN_OUTCOME.SIGNED_IN]: 'SIGNED IN',
  [AUTO_LOGIN_OUTCOME.NO_CREDENTIALS]: 'NO CREDENTIALS',
  [AUTO_LOGIN_OUTCOME.BAD_CREDENTIALS]: 'BAD CREDENTIALS',
  [AUTO_LOGIN_OUTCOME.BLOCKED]: 'BLOCKED BY GOOGLE',
  [AUTO_LOGIN_OUTCOME.NEEDS_MANUAL]: 'NEEDS A HUMAN',
  [AUTO_LOGIN_OUTCOME.TIMEOUT]: 'TIMED OUT',
  [AUTO_LOGIN_OUTCOME.ERROR]: 'ERROR',
};

async function loginAutomatically(acc, values, channel, { postLoginUrl, keepOpen } = {}) {
  const credentials = await resolveCredentials(acc.id, values.creds);
  if (!credentials) {
    return {
      id: acc.id,
      outcome: AUTO_LOGIN_OUTCOME.NO_CREDENTIALS,
      detail: `No stored credentials for "${acc.id}".`,
    };
  }
  if (credentials.email && acc.email && credentials.email.toLowerCase() !== acc.email.toLowerCase()) {
    console.warn(
      `Warning: credentials email (${credentials.email}) differs from accounts.json (${acc.email}) for "${acc.id}".`
    );
  }
  if (credentials.plaintextSecrets) {
    console.warn(`Warning: credentials for "${acc.id}" are stored unencrypted.`);
  }

  console.log(`Attempting automated sign-in for "${acc.id}"...`);
  return attemptAutoLogin(acc, credentials, {
    channel,
    headless: !values.headed || values.headless,
    postLoginUrl,
    keepOpen,
    onProgress: (step) => console.log(`  - ${step}`),
  });
}

async function signInManually(acc, values, channel, startUrl) {
  if (values['storage-state']) {
    const result = await captureSession(acc, { startUrl, channel, fresh: values.fresh });
    console.log(
      `Saved session for "${result.id}": ${result.cookieCount} cookie(s), ${result.originCount} origin(s) -> ${result.storageStatePath}`
    );
    const savedInfo = inspectStorageState(result.storageStatePath);
    if (savedInfo.validJson && savedInfo.googleAuthCookieCount === 0) {
      console.warn(
        'Warning: 0 Google auth cookies were saved. You are not signed in yet — finish signing in inside Chrome before pressing ENTER.'
      );
    }
    return;
  }

  const result = await captureProfile(acc, { startUrl, channel });
  if (result.closedEarly) {
    throw new Error(
      `Browser for "${result.id}" was closed before you confirmed. Re-run "npm run login -- ${result.id}".`
    );
  }
  if (result.signedIn) {
    console.log(`Profile ready for "${result.id}" -> ${result.profileDir}`);
  } else {
    console.warn(
      `Warning: "${result.id}" does not look signed in (landed on ${result.finalUrl}).\n` +
        `Re-run "npm run login -- ${result.id}" and finish the Google sign-in this time.`
    );
  }
}

async function cmdLogin(target, values) {
  const { accounts } = loadAccounts(values.accounts);
  const channel = values.channel || DEFAULT_CHANNEL;
  const startUrl = values.url || DEFAULT_LOGIN_URL;
  const selected = selectAccounts(accounts, target, values.all);
  const headless = !values.headed || values.headless;

  // A successful sign-in lands the profile on the client's listing (--after <url> overrides,
  // --after "" leaves the browser where it stopped). Single-account runs keep that window
  // open, since the whole point of landing there is to use it.
  const postLoginUrl = values.after === undefined ? DEFAULT_LISTING_URL : values.after || null;
  // The implicit keep-open waits on ENTER, so it only applies when there is a terminal to
  // press it in — a piped/cron run must not stall on a prompt nobody can answer.
  const keepOpen =
    values['keep-open'] ||
    (selected.length === 1 && !headless && !values['auto-only'] && process.stdin.isTTY === true);

  if (values['storage-state']) {
    if (!values.manual && !values['auto-only']) {
      throw new Error(
        'storageState mode has no automated sign-in. Re-run with --manual, or drop --state to use profiles.'
      );
    }
    for (const acc of selected) {
      await signInManually(acc, values, channel, startUrl);
    }
    return;
  }

  let failures = 0;

  for (const acc of selected) {
    if (values.manual) {
      await signInManually(acc, values, channel, startUrl);
      continue;
    }

    const result = await loginAutomatically(acc, values, channel, { postLoginUrl, keepOpen });
    const label = OUTCOME_LABEL[result.outcome] || result.outcome;

    if (result.outcome === AUTO_LOGIN_OUTCOME.SIGNED_IN) {
      console.log(`[${label}] ${acc.id}${result.alreadySignedIn ? ' (session was already active)' : ''}`);
      if (result.finalUrl) {
        console.log(`  -> ${result.finalUrl}`);
      }
      continue;
    }

    console.log(`[${label}] ${acc.id}${result.detail ? ` — ${result.detail}` : ''}`);
    failures += 1;

    if (values['auto-only']) {
      continue;
    }

    // Automation did not finish the job; let the human close it out in the same profile.
    console.log('  Falling back to interactive sign-in for this account.');
    try {
      await signInManually(acc, values, channel, startUrl);
      failures -= 1;
    } catch (err) {
      console.error(`  Interactive fallback failed for "${acc.id}": ${err.message}`);
    }
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

async function cmdCredsSet(values) {
  const id = values.id;
  if (!id) {
    throw new Error('Pass --id <accountId>. Run `npm run list` to see ids.');
  }

  // Confirm the id exists so typos do not create orphan credential entries.
  const { accounts } = loadAccounts(values.accounts);
  const account = findAccount(accounts, id);
  if (!account) {
    throw new Error(`Account "${id}" not found in accounts.json. Run "npm run add -- --id ${id}" first.`);
  }

  let password;
  if (values['password-stdin']) {
    password = (await readStdin()).split('\n')[0];
  } else {
    password = await promptHidden(`Google password for ${account.email || id}: `);
  }
  if (!password) {
    throw new Error('No password provided; nothing was stored.');
  }

  let totpSecret = '';
  if (!values['no-totp']) {
    totpSecret = (await promptLine('TOTP secret (base32, blank to skip): ')).trim();
  }

  const summary = await setCredentials({
    credentialsPath: values.creds,
    id: account.id,
    email: values.email || account.email,
    password,
    totpSecret,
    allowPlaintext: values['allow-plaintext'],
  });

  console.log(`Stored credentials for "${account.id}".`);
  console.log(`  password: ${summary.passwordProtected ? 'encrypted (DPAPI)' : 'PLAINTEXT'}`);
  console.log(
    `  TOTP:     ${summary.hasTotpSecret ? (summary.totpProtected ? 'encrypted (DPAPI)' : 'PLAINTEXT') : 'not set'}`
  );
  console.log(`Next: npm run login -- ${account.id}`);
}

async function cmdCredsList(values) {
  const creds = describeAllCredentials(values.creds);
  console.log(`Credentials file: ${creds.credentialsPath}`);
  if (!creds.exists) {
    console.log('Not created yet. Run `npm run creds:set -- --id <id>`.');
    return;
  }
  const ids = Object.keys(creds.byId);
  if (ids.length === 0) {
    console.log('No credentials stored.');
    return;
  }
  for (const id of ids) {
    const info = creds.byId[id];
    const parts = [info.email || '(no email)'];
    parts.push(info.hasPassword ? (info.passwordProtected ? 'password: encrypted' : 'password: PLAINTEXT') : 'password: missing');
    parts.push(info.hasTotpSecret ? (info.totpProtected ? 'TOTP: encrypted' : 'TOTP: PLAINTEXT') : 'TOTP: none');
    console.log(`  - ${id} | ${parts.join(' | ')}`);
  }
}

async function cmdCredsRm(values) {
  if (!values.id) {
    throw new Error('Pass --id <accountId>.');
  }
  const removed = removeCredentials(values.id, values.creds);
  console.log(removed ? `Removed credentials for "${values.id}".` : `No credentials stored for "${values.id}".`);
}

async function cmdOpen(target, values) {
  const { accounts } = loadAccounts(values.accounts);
  const channel = values.channel || DEFAULT_CHANNEL;
  const url = values.url || DEFAULT_OPEN_URL;
  const selected = selectAccounts(accounts, target, values.all);

  let failures = 0;
  for (const acc of selected) {
    if (values['storage-state']) {
      if (selected.length > 1) {
        throw new Error('--all is not supported with --storage-state (each open needs its own window).');
      }
      const res = await openWithSession(acc, { url, channel, saveOnExit: values.save });
      if (res.saved) {
        console.log(`Updated session saved (${res.cookieCount} cookie(s), ${res.originCount} origin(s)).`);
      }
      continue;
    }

    const res = await openProfile(acc, {
      url,
      channel,
      keepOpen: values['keep-open'],
    });
    const badge = res.signedIn ? '[SIGNED IN]' : '[NOT SIGNED IN]';
    console.log(`${badge} ${res.id} (${res.email || '-'}) -> ${res.finalUrl}`);
    if (!res.signedIn) failures += 1;
  }

  if (failures > 0) process.exitCode = 1;
}

async function cmdCheck(target, values) {
  const { accounts } = loadAccounts(values.accounts);
  const channel = values.channel || DEFAULT_CHANNEL;
  const checkUrl = values.url || DEFAULT_CHECK_URL;
  const selected = selectAccounts(accounts, target, values.all, { requireTarget: false });

  let failures = 0;
  for (const acc of selected) {
    if (values['storage-state']) {
      const info = inspectStorageState(acc.resolvedStatePath);
      if (!info.exists) {
        console.log(`[MISSING] ${acc.id} (${acc.email || '-'}) — run "npm run login -- ${acc.id}" first.`);
        failures += 1;
        continue;
      }
      const result = await checkSession(acc, { checkUrl, headed: values.headed && !values.headless, channel });
      console.log(
        `${result.signedIn ? '[ACTIVE]' : '[EXPIRED/SIGNED_OUT]'} ${result.id} (${result.email || '-'}) -> ${result.finalUrl}`
      );
      if (!result.signedIn) failures += 1;
      continue;
    }

    const profileInfo = inspectProfile(acc.resolvedProfileDir);
    if (!profileInfo.exists || !profileInfo.initialized) {
      console.log(`[MISSING] ${acc.id} (${acc.email || '-'}) — run "npm run login -- ${acc.id}" first.`);
      failures += 1;
      continue;
    }

    const result = await checkProfile(acc, { checkUrl, headed: values.headed && !values.headless, channel });
    console.log(
      `${result.signedIn ? '[ACTIVE]' : '[EXPIRED/SIGNED_OUT]'} ${result.id} (${result.email || '-'}) -> ${result.finalUrl}`
    );
    if (!result.signedIn) failures += 1;
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

async function resolveReviewText(values) {
  if (typeof values.text === 'string') return values.text.trim();
  if (values['text-file']) {
    const file = path.resolve(values['text-file']);
    if (!fs.existsSync(file)) {
      throw new Error(`Review text file not found: ${file}`);
    }
    return fs.readFileSync(file, 'utf8').trim();
  }
  if (values['text-stdin']) {
    return (await readStdin()).trim();
  }
  return '';
}

function parseDetails(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

async function cmdReview(target, values) {
  const { accounts } = loadAccounts(values.accounts);
  const channel = values.channel || DEFAULT_CHANNEL;
  const selected = selectAccounts(accounts, target, values.all);
  const headless = !values.headed || values.headless;
  const details = parseDetails(values.details);
  let text = await resolveReviewText(values);

  let rating;
  if (values.rating !== undefined) {
    rating = Number(values.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new Error(`--rating must be a whole number from 1 to 5 (got "${values.rating}").`);
    }
  }

  // --generate: ask the configured LLM to write the comment, then submit like any other.
  if (values.generate) {
    if (rating === undefined) rating = 5;
    const businessName = values.business || DEFAULT_BUSINESS_NAME;
    console.log(`Generating review comment with the LLM for ${businessName} (${rating} star(s))...`);
    const generated = await draftReviewComment({
      businessName,
      businessContext: values.context,
      rating,
      tone: values.tone,
      instructions: values.instructions,
      model: values.model,
    });
    text = generated.comment;
    console.log(`Model: ${generated.model}`);
    console.log(`Generated comment: ${text}`);
  }

  const submit = resolveReviewSubmit({
    post: values.post,
    noPost: values['no-post'],
    generate: values.generate,
    rating,
    text,
  });

  if (submit) {
    if (!text) {
      throw new Error(
        'Refusing to post an empty review: --post needs --text "...", --text-file <path> or --text-stdin.\n' +
          'The comment must be written by the person whose account this is — Google\'s review policy and the\n' +
          'FTC rule on fake reviews (16 CFR 465) both require it. Write it once per reviewer, not once per run.'
      );
    }
    if (rating === undefined) {
      throw new Error('--post needs --rating <1-5>: the star rating is the reviewer\'s call, not a default.');
    }
  }

  const keepOpen = values['keep-open'] || (!headless && selected.length === 1);

  let failures = 0;
  for (const acc of selected) {
    const profileInfo = inspectProfile(acc.resolvedProfileDir);
    if (!profileInfo.exists || !profileInfo.initialized) {
      console.log(`[MISSING] ${acc.id} (${acc.email || '-'}) — run "npm run login -- ${acc.id}" first.`);
      failures += 1;
      continue;
    }

    const options = {
      url: values.url,
      channel,
      headless,
      keepOpen,
      rating,
      text,
      details,
      submit,
      dump: values.dump,
      onProgress: (step) => console.log(`  - ${step}`),
    };

    // No star, no comment, no chips: this is the plain "open the composer" case, which is
    // what review did before it grew the rest of the flow.
    const result =
      rating === undefined && !text && details.length === 0 && !submit
        ? await openReviewComposer(acc, options)
        : await runReview(acc, options);

    if (!result.signedIn) {
      console.log(`[NOT SIGNED IN] ${acc.id} (${acc.email || '-'}) -> ${result.finalUrl}`);
      if (result.reason) console.log(`  Google says: ${result.reason}.`);
      console.log(`  Re-run "npm run login -- ${acc.id}" to restore the session.`);
      failures += 1;
      continue;
    }

    // Google refusing to accept a review for this place is not a bug to work around; it is
    // the whole answer, so it is reported as the outcome rather than buried in a log line.
    if (result.postingBlocked) {
      console.log(`[POSTING DISABLED BY GOOGLE] ${acc.id} (${acc.email || '-'}) — ${result.postingMessage}`);
      console.log('  https://support.google.com/contributionpolicy/answer/13036130');
      failures += 1;
      continue;
    }

    const parts = [];
    if (result.rating) parts.push(`${result.rating} star(s)`);
    if (result.detailsClicked?.length) parts.push(`details: ${result.detailsClicked.join(', ')}`);
    if (result.detailsMissing?.length) parts.push(`details not offered: ${result.detailsMissing.join(', ')}`);
    if (result.filled) parts.push(`comment: ${text.length} chars`);

    if (result.posted) {
      console.log(`[POSTED] ${acc.id} (${acc.email || '-'}) — ${parts.join(' | ')}`);
      if (result.confirmation) console.log(`  Google says: ${result.confirmation}`);
      console.log(`  -> ${result.finalUrl}`);
      continue;
    }

    if (!result.composerOpened) {
      console.log(`[CLICKED (composer not detected)] ${acc.id} (${acc.email || '-'}) -> ${result.finalUrl}`);
      failures += 1;
      continue;
    }

    if (submit) {
      console.log(`[NOT POSTED] ${acc.id} (${acc.email || '-'}) — ${parts.join(' | ')}`);
      console.log('  Post was clicked but Google did not close the composer. Check the window.');
      failures += 1;
      continue;
    }

    if (rating === undefined && !text && details.length === 0) {
      console.log(`[COMPOSER OPEN] ${acc.id} (${acc.email || '-'}) -> ${result.finalUrl}`);
      continue;
    }

    console.log(`[FILLED, NOT POSTED] ${acc.id} (${acc.email || '-'}) — ${parts.join(' | ')}`);
    console.log(`  Review: ${text.slice(0, 120)}${text.length > 120 ? '…' : ''}`);
    console.log(
      keepOpen
        ? '  Read it in the window, close that Chrome window, then re-run with --post to submit.'
        : '  Re-run with --post to submit.'
    );
  }

  if (failures > 0) process.exitCode = 1;
}

async function cmdLlmModels(values) {
  const config = resolveLlmConfig({ model: values.model });
  const models = await listModels({ model: values.model });
  console.log(`Provider: ${config.baseUrl}`);
  console.log(`Default model: ${config.model}`);
  if (models.length === 0) {
    console.log('No models returned by provider.');
    return;
  }
  console.log('Available models:');
  for (const m of models) {
    const label = m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id;
    const avail = m.access?.available === false ? ' [locked]' : '';
    console.log(`  - ${label}${avail}`);
  }
}

async function cmdReply(target, values) {
  const text = await resolveReviewText(values);

  let rating = null;
  if (values.rating !== undefined) {
    rating = Number(values.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw new Error(`--rating must be a whole number from 1 to 5 (got "${values.rating}").`);
    }
  }

  const tone = values.tone || 'warm and professional';
  const instructions = values.instructions || '';

  // Single pasted review mode (no browser needed)
  if (!target && (text || rating !== null)) {
    const businessName = values.business || DEFAULT_BUSINESS_NAME;
    const drafted = await draftOwnerReply({
      businessName,
      businessContext: values.context,
      reviewerName: values.reviewer || '',
      rating,
      reviewText: text,
      tone,
      instructions,
      model: values.model,
    });
    const results = [
      {
        review: {
          reviewId: '',
          reviewer: values.reviewer || 'Customer',
          rating,
          relativeDate: '',
          text,
          ownerReply: '',
          hasOwnerReply: false,
        },
        draft: drafted.draft,
        model: drafted.model,
        usage: drafted.usage,
      },
    ];

    console.log(`Business: ${businessName}`);
    console.log(`Model:    ${drafted.model}`);
    console.log('');
    console.log('Draft owner reply (review before posting):');
    console.log(drafted.draft);

    if (values.out) {
      const saved = writeDraftsFile(values.out, results, { businessName, listingUrl: values.url || '' });
      console.log(`\nSaved draft -> ${saved}`);
    }
    return;
  }

  if (!target) {
    throw new Error(
      'Pass either --text "<customer review>" (single-review mode) or an <accountId> to fetch reviews from the listing.'
    );
  }

  let limit = 5;
  if (values.limit !== undefined) {
    limit = Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new Error(`--limit must be a whole number from 1 to 50 (got "${values.limit}").`);
    }
  }

  const { accounts } = loadAccounts(values.accounts);
  const [acc] = selectAccounts(accounts, target, false);
  const profileInfo = inspectProfile(acc.resolvedProfileDir);
  if (!profileInfo.exists || !profileInfo.initialized) {
    throw new Error(`Profile for "${acc.id}" is missing — run "npm run login -- ${acc.id}" first.`);
  }

  const channel = values.channel || DEFAULT_CHANNEL;
  const headless = !values.headed || values.headless;
  const fetched = await fetchListingReviews(acc, {
    url: values.url,
    channel,
    headless,
    limit,
    onProgress: (step) => console.log(`  - ${step}`),
  });

  const businessName = values.business || fetched.businessName || DEFAULT_BUSINESS_NAME;
  if (fetched.reviews.length === 0) {
    console.log(`No customer reviews found on ${fetched.listingUrl}`);
    return;
  }

  console.log(`Found ${fetched.reviews.length} review(s) for ${businessName}.`);
  const results = await draftRepliesForReviews(fetched.reviews, {
    businessName,
    businessContext: values.context,
    unansweredOnly: values.unanswered,
    tone,
    instructions,
    model: values.model,
    onProgress: (step) => console.log(`  - ${step}`),
  });

  if (results.length === 0) {
    console.log('All fetched reviews already have an owner reply.');
    return;
  }

  console.log('');
  results.forEach((item, index) => {
    const stars = item.review.rating !== null ? `${item.review.rating}/5` : 'unrated';
    console.log(`--- ${index + 1}. ${item.review.reviewer} (${stars}${item.review.relativeDate ? `, ${item.review.relativeDate}` : ''}) ---`);
    console.log(`Review: ${item.review.text || '(rating only)'}`);
    console.log(`Draft:  ${item.draft}`);
    console.log('');
  });

  if (values.out) {
    const saved = writeDraftsFile(values.out, results, {
      businessName,
      listingUrl: fetched.listingUrl,
    });
    console.log(`Saved ${results.length} draft(s) -> ${saved}`);
  }
}

async function cmdAdd(values) {
  if (!values.id) {
    throw new Error('Pass --id <accountId> (and optionally --email <email> --label <label>).');
  }
  const added = addAccount({
    accountsPath: values.accounts,
    id: values.id,
    email: values.email || '',
    label: values.label,
    storageStatePath: values.state,
    profileDir: values.profile,
  });
  console.log(`Added account "${added.id}" (${added.email || 'no email'})`);
  console.log(`  profile:      ${added.profileDir}`);
  console.log(`  storageState: ${added.storageStatePath}`);
  console.log(`Next: npm run login -- ${added.id}`);
}

async function main() {
  const { values, positionals } = parseCli(process.argv.slice(2));
  const [command, target] = positionals;

  if (values.help || !command || command === 'help') {
    printHelp();
    return;
  }

  switch (command) {
    case 'list':
      await cmdList(values);
      break;
    case 'login':
      await cmdLogin(target, values);
      break;
    case 'open':
      await cmdOpen(target, values);
      break;
    case 'check':
      await cmdCheck(target, values);
      break;
    case 'review':
      await cmdReview(target, values);
      break;
    case 'reply':
      await cmdReply(target, values);
      break;
    case 'llm:models':
      await cmdLlmModels(values);
      break;
    case 'add':
      await cmdAdd(values);
      break;
    case 'creds:set':
      await cmdCredsSet(values);
      break;
    case 'creds:list':
      await cmdCredsList(values);
      break;
    case 'creds:rm':
      await cmdCredsRm(values);
      break;
    default:
      throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
