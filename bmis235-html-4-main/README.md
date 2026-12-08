# Gentle Plate

A judgment-free food tracker. Log meals and snacks, get encouragement backed by nutrition research, see your eating rhythm and food groups each week, and get a weekly recipe built from foods you like.

Plain HTML, CSS and JavaScript with no build step. Data is saved only in your browser (localStorage).

- `public/index.html`: the page
- `public/fuel.css`: styles (magazine + scrapbook style, Bubblegum look: forest green, bubblegum pink, olive, maroon)
- `public/fuel.js`: logging, encouragement, charts, recipes

Hosted on Cloudflare Workers. `wrangler.jsonc` serves the `public/` folder and runs `src/worker.js`, which adds a small `/api/sync` endpoint backed by Workers KV (binding `SYNC`) for syncing between devices.

Accounts: in My foods → Settings, people can create an account with an email address or a phone number plus a password (`/api/auth/signup` and `/api/auth/login` in `src/worker.js`). Passwords are stored only as salted PBKDF2 hashes in the same KV namespace, and logging in on any device loads that account's synced data. After 10 wrong passwords an account is locked for 15 minutes. There is no password reset yet, since that needs an email or SMS service. The older sync-code option still works.

Live at https://bms235-html-4.lpedley.workers.dev
