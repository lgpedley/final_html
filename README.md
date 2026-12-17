# Gentle Plate

A judgment-free food tracker. Log meals and snacks, get encouragement backed by nutrition research, see your eating rhythm and food groups each week, and get a weekly recipe built from foods you like.

Plain HTML, CSS and JavaScript with no build step. Data is saved only in your browser (localStorage).

- `public/index.html`: the page
- `public/fuel.css`: styles (magazine + scrapbook style, Bubblegum look: forest green, bubblegum pink, olive, maroon)
- `public/fuel.js`: logging, encouragement, charts, recipes
- `public/mobile.js`: phone layout (700px wide or less): bottom tab bar, fold-up cards (tap a heading), Plan one day at a time, swipeable idea cards. Styles are in the "Phone layout" block at the end of `fuel.css`.

For someone who doesn't eat fruit or veggies: the Ideas tab opens with a card on getting fiber, potassium, vitamin C and protein from other foods, hiding veggies where they can't be tasted, easy lighter swaps, and things to ask the doctor about with Parkinson's (protein and levodopa timing, constipation, swallowing, exercise). My foods → Settings → "Make it easier" has two switches: **Bigger text and buttons** (zooms the whole app about 20% for easier reading and tapping) and **I don't eat fruit or veggies** (the app stops suggesting fruit and veggies in its nudges and food ideas).

Gentle reminders: a water tracker on the Today tab, plus nudges to drink water every few hours and to eat when it has been a while since the last logged meal or snack. They are set in My foods → Settings (on by default, 8 am to 10 pm), show as a small banner in the app, and can also pop up a browser notification. They only run while the app is open (a background tab is fine); reminders when the app is fully closed would need Web Push.

Hosted on Cloudflare Workers. `wrangler.jsonc` serves the `public/` folder and runs `src/worker.js`, which adds a small `/api/sync` endpoint backed by Workers KV (binding `SYNC`) for syncing between devices.

Accounts: the app opens on a login screen. People log in, or create an account, with an email address or a phone number plus a password (`/api/auth/signup` and `/api/auth/login` in `src/worker.js`). Passwords are stored only as salted PBKDF2 hashes in the same KV namespace, and logging in on any device loads that account's synced data. A login lasts 24 hours (a session token kept in KV with a 24 hour expiry), then the login screen comes back. A new account starts blank (no foods, default settings) so each person builds their own list. When a different person logs in on a device, the device switches to that person's own data. The only exception is the first login on a device that has data from before accounts existed: the person can tick a box to keep that data. After 10 wrong passwords an account is locked for 15 minutes. Once logged in, Settings → "Your account & sync" has an "Edit account" section (`/api/account` in `src/worker.js`): change or add an email, add or change a phone number (either one logs in), remove one of them as long as one is left, and change the password. Every change asks for the current password. Changing the password logs out every other device; the current one stays logged in. There is no password reset yet, since that needs an email or SMS service.

Live at https://final-html.lpedley.workers.dev
