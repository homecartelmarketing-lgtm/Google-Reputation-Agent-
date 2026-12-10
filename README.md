# Google Session Manager (persistent Chrome profiles)

Local Node.js + Playwright helper for keeping a set of Google accounts signed in and driving
them unattended. Each account in `accounts.json` gets its own dedicated Chrome profile
directory; you complete Google's sign-in **once** per account by hand, and every run after
that starts already signed in with no authentication step.

## Why profiles instead of scripted logins

Google actively blocks automated password entry: a Playwright-driven browser is refused with
"This browser or app may not be secure", and a scripted login from a new device usually
triggers 2FA, a captcha, or an account lock. A persistent profile sidesteps all of it — the
sign-in is a normal human sign-in, and automation only reuses the resulting browser state.
No passwords or 2FA secrets are ever stored.

This was measured on this machine, not assumed. Driving a fresh profile against
`accounts.google.com` with a throwaway address produced:

```
OUTCOME : blocked
DETAIL  : Google refused the automated browser ("this browser or app may not be secure").
FINALURL: https://accounts.google.com/v3/signin/rejected?...
```

Google refused **before** validating the account, so the refusal is about the browser, not the
credentials. It would refuse a real account the same way.

## Automated sign-in (`creds:*`) — what it can and cannot do

There is an automated path, and it is honest about failing. Store credentials once, then let
`login` try to authenticate without you:

```bash
npm run creds:set -- --id flammaramaria          # prompts; password is not echoed
npm run login -- flammaramaria --auto-only       # never opens a window; exit 1 on failure
```

**It works for an already-trusted profile and is expected to be blocked on a cold one.** Because
the flow checks for an existing session first, a healthy profile short-circuits with
`alreadySignedIn` and never touches the login form at all — that case is fully automatic and
reliable. Treat the scripted login as a *re-authentication* attempt, not a way to bootstrap a
brand new account.

Reported outcomes, one per account, never retried in a loop:

| Outcome | Meaning |
| --- | --- |
| `signed-in` | Session is active, or credentials completed the flow. |
| `no-credentials` | Nothing stored for that id — run `creds:set`. |
| `bad-credentials` | Google rejected the stored password. |
| `blocked` | Google refused the automated browser. No automation gets past this. |
| `needs-manual` | 2FA push, SMS code, captcha, or device verification — a human must answer. |
| `timeout` / `error` | The flow did not settle, or the browser failed to launch. |

Anything other than `signed-in` falls back to opening the browser for you (unless
`--auto-only`), so a scheduled run degrades to "needs attention" rather than silently failing.

### Where a successful sign-in lands

Signing in is only half the job, so a `signed-in` result immediately navigates that profile to
the client's Google listing — the Home Cartel Maps place page — and reports the URL it settled
on. For a single account the window then stays open until you press ENTER, so you can post from
it; a `--all` run closes each window unless you pass `--keep-open`, and headless runs always close.

```bash
npm run login -- flammaramaria                 # sign in, land on the listing, keep the window
npm run login -- flammaramaria --after https://www.google.com/maps/...   # land elsewhere
npm run login -- flammaramaria --after ""      # no redirect, stay where the flow stopped
npm run login:auto                             # headless: land, report the URL, close
```

The landing URL is `DEFAULT_LISTING_URL` in `src/session.mjs`. A failed sign-in is never
redirected — the outcome is reported exactly as it happened.

### Credential storage

Credentials live in `credentials.json` (gitignored), separate from `accounts.json`. Values are
encrypted with Windows DPAPI for the current user, so the file is inert on another machine or
under another account. `--allow-plaintext` opts out; `list` warns when it is used.

```bash
npm run creds:list          # shows each account and whether secrets are encrypted
npm run creds:rm -- --id flammaramaria
```

Passing the password on the command line is not supported — it would land in your shell
history. Use the prompt, or `--password-stdin` to pipe from a secrets manager.

## Security Notes

- Never store plaintext passwords in `accounts.json`. The loader intentionally rejects entries
  with `password` or secret keys.
- Treat `profiles/` and `sessions/` as sensitive credentials — they hold live session cookies.
  Both are gitignored. `profiles/` in particular is a complete signed-in browser identity.
- To revoke access for an account, sign out in its profile (`npm run open -- <id> --keep-open`)
  and delete `profiles/<id>/`, then change that account's Google password.

## Configuration

Accounts are defined in `accounts.json` (see `accounts.example.json`):

```json
{
  "accounts": [
    {
      "id": "flammaramaria",
      "label": "Flammara Maria",
      "email": "flammaramaria@gmail.com",
      "profileDir": "profiles/flammaramaria",
      "storageStatePath": "sessions/flammaramaria.storageState.json"
    }
  ]
}
```

`profileDir` defaults to `profiles/<id>`; `storageStatePath` is only used in `--storage-state`
mode and defaults to `sessions/<id>.storageState.json`.

## Usage

Check status of every account (shows whether each profile exists and has been signed in):

```bash
npm run list
```

### 1. Sign in once per account

Opens Chrome in that account's profile. Sign in (including 2FA), then press ENTER in the
terminal to close the window. The session is written to disk as you browse.

```bash
npm run login -- flammaramaria
```

Or step through every account in `accounts.json`, one at a time:

```bash
npm run login:all
```

### 2. Use the accounts unattended

No login step — the profile is already signed in:

```bash
npm run open -- flammaramaria
npm run open -- flammaramaria --url https://mail.google.com --keep-open
npm run open:all
```

`--keep-open` leaves the window up (useful interactively); without it the window closes after
the page loads and the command reports whether the account was signed in. `--url` takes the
same listing URL that `login` lands on by default (`DEFAULT_LISTING_URL` in `src/session.mjs`).

### 3. Verify sessions are still alive

```bash
npm run check
npm run check -- flammaramaria --headed
```

Exits non-zero if any account is signed out — suitable for a cron/scheduled task that then
re-runs `npm run login -- <id>` when a human needs to intervene.

### 4. Write a review on the listing

```bash
# Fill the composer and stop: rating + the reviewer's own words, nothing submitted
npm run review -- flammaramaria --rating 5 --text-file reviews/maria.txt

# Read it over in the window, then submit
npm run review -- flammaramaria --rating 5 --text-file reviews/maria.txt --post

npm run review -- flammaramaria              # just open the composer and leave it up
npm run review -- --all --headless           # unattended: click and close, no window
```

`review` navigates to the Maps listing in the account's profile, clicks Google's **Write a
review** control, sets `--rating`, clicks any `--details "Food,Service"` chips the listing
offers, types the comment, and — only with `--post` — clicks Post. Without `--post` it fills
everything and stops, because a posted review is public and cannot be taken back.

**The comment is never generated here.** It comes from `--text`, `--text-file` or
`--text-stdin`, and `--post` refuses to run without one. Google's review policy and the FTC
rule on fake reviews (16 CFR 465) both require the review to be written by someone with real
experience of the business; invented text risks the whole listing, not just the one review.
`--rating` is likewise required with `--post`: the star rating is the reviewer's call.

#### What the live site actually does

Two things were measured against the real listing, and both change what this command can do:

1. **The composer is not on the page.** Clicking "Write a review" loads it into a Google-hosted
   iframe (`ReviewsService.LoadWriteWidget`). Every composer query therefore searches the page
   *and* its frames; a page-only locator finds nothing at all — which is what it looked like
   before this was fixed.
2. **Home Cartel has contributions switched off.** The widget loads with Post disabled and
   Google's own notice: *"Our policies do not permit contributions to this type of place.
   Posting is currently turned off."* (`contributionpolicy/answer/13036130`). Nothing in this
   tool can post a review for this place while that stands — the button is inert and the server
   would refuse the review anyway. `review` reports it as
   `[POSTING DISABLED BY GOOGLE]` and exits non-zero rather than pretending to work.

Also measured: `xennashtine` is signed out (`npm run check` → `EXPIRED/SIGNED_OUT`), so its
review widget answers with a sign-in iframe; `flammaramaria` is active. Run `npm run check
-- --all` before trusting either.

#### Selectors

Maps rewrites and obfuscates its class names on every deploy — the control was
`span.DVeyrd > span.GMtm7c.fontTitleSmall` when this was built, and those names are already
stale. Selectors are anchored on accessible labels (`aria-label="Write a review"`,
`aria-label="Five stars"`, `aria-label="Enter review"`) with the old classes kept only as
fallbacks. `tests/review.test.mjs` pins this against copies of the real markup: the listing
page, an iframed composer, and Google's contributions-turned-off state.

`--details` chip labels are per business category and could not be observed on this listing
(posting is off, so Google renders no chips). A label that is not offered is reported as
`details not offered: …`, not treated as a failure. `--dump` writes the live page and widget
iframes to `review-dumps/` for fixing selectors against real markup.

### 5. Draft business-owner replies to existing reviews

Configure your OpenAI-compatible LLM provider in `.env` (gitignored; see `.env.example`):

```dotenv
LLM_BASE_URL=https://api.abliteration.ai/v1
LLM_API_KEY=ak_...
LLM_MODEL=abliterated-model-large-flash
```

Verify the API key and see available models:

```bash
npm run llm:models
```

Draft an owner reply for a single pasted customer review (no browser needed):

```bash
npm run reply -- --text "Great lamps and fast delivery!" --rating 5 --reviewer "Maria" --business "Home Cartel"
```

Or read recent reviews directly from the Google Maps listing and save drafts for approval:

```bash
npm run reply -- flammaramaria --limit 5 --unanswered --out reply-drafts.md
```

Drafts are printed or written to disk for human review before posting from your Google Business
Profile.

### Adding an account

```bash
npm run add -- --id work --email work@gmail.com --label "Work Account"
npm run login -- work
```

## When a session expires

Google occasionally invalidates a long-lived session (password change, security event, long
inactivity). `npm run login -- <id>` fixes it — the manual step is needed again for that
account only, and the profile keeps every other account untouched.

## Legacy storageState mode

The original cookie-snapshot approach still works via `--storage-state`, on the same accounts:

```bash
npm run list --storage-state
npm run login -- flammaramaria --storage-state
npm run open -- flammaramaria --storage-state --save
```

Use it when you want a portable, inspectable cookie file rather than a browser profile — for
example copying a session to another machine. Profiles are the better default: they preserve
device trust and survive far longer.

## Reusing a session in your own script

See `src/example-reuse.mjs`:

```js
import { findAccount, loadAccounts } from './src/accounts.mjs';
import { launchProfileContext } from './src/session.mjs';

const { accounts } = loadAccounts();
const account = findAccount(accounts, 'flammaramaria');
const { context, page } = await launchProfileContext(account, { headless: true });

try {
  await page.goto('https://www.google.com/', { waitUntil: 'domcontentloaded' });
  // ...do work as the signed-in account
} finally {
  await context.close();
}
```

## Browser Channel

Defaults to installed Google Chrome (`--channel chrome`). Pass `--channel msedge` or
`--channel chromium` (or set `PW_CHANNEL`) to use another browser. Two runs must never share
the same `profileDir` at once; the script detects a locked profile and tells you which window
to close.
