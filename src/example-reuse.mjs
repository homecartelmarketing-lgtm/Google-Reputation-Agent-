import { findAccount, loadAccounts } from './accounts.mjs';
import { launchProfileContext } from './session.mjs';

const targetId = process.argv[2];
if (!targetId) {
  console.error('Usage: node src/example-reuse.mjs <accountId> [url]');
  process.exit(1);
}

const targetUrl = process.argv[3] || 'https://www.google.com/';
const { accounts } = loadAccounts();
const account = findAccount(accounts, targetId);
if (!account) {
  console.error(`Account "${targetId}" not found in accounts.json.`);
  process.exit(1);
}

// The profile is already signed in, so this authenticates nothing — it just reopens the
// browser as that account. Run `npm run login -- <id>` once first if it is not set up.
const { context, page } = await launchProfileContext(account, { headless: false });
try {
  await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
  console.log(`Loaded ${page.url()} (${await page.title()}) as ${account.id}`);
} finally {
  await context.close();
}
