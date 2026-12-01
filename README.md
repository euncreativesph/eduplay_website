# EduPlay

A responsive learning game prototype for first- and second-year BSIT students at Our Lady of Fatima University, Valenzuela.

## Run the website

EduPlay has a Node.js backend (Express + SQLite through libSQL) that stores accounts and shared data on a server, so they work
across devices. It needs **Node.js 20 or newer**. The same code runs locally (data in a file) and on Vercel (data in a hosted
Turso database); see [Deploy on Vercel](#deploy-on-vercel).

```sh
npm install
npm start          # http://localhost:8000
```

- Data is saved in `data/eduplay.db` (created on first run, ignored by git). Back up that file to back up the site.
- `npm run dev` restarts the server when server files change. `npm test` runs the API tests.
- Settings (environment variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8000` | Port to listen on |
| `EDUPLAY_DB` | `data/eduplay.db` | Local SQLite database file |
| `TURSO_DATABASE_URL` | (none) | Hosted Turso database (`libsql://…`). When set, it is used instead of the local file. Required on Vercel. |
| `TURSO_AUTH_TOKEN` | (none) | Access token for that Turso database |
| `EDUPLAY_ADMIN_EMAILS` | (none) | Comma-separated bootstrap admin emails, added to the list in `eduplay-config.js` |
| `GOOGLE_CLIENT_ID` | (none) | Google OAuth Web client ID for “Sign in with Google”; overrides `googleClientId` in `eduplay-config.js` |
| `TRUST_PROXY` | (off) | Set to `1` when running behind a proxy or host that terminates HTTPS (Render, Railway, nginx), so session cookies are marked Secure. On Vercel this is automatic. |

**Without the server:** opening `index.html` directly or with Live Server still works, as the original browser-only prototype
(everything in `localStorage`, nothing shared between devices). `backend.js` detects this automatically.

Keep the entire folder together when moving or sharing the website.

## Project structure

This folder is the single-file build of EduPlay:

```text
eduplay_website/
├── index.html         All HTML, CSS (<style id="eduplay-…"> blocks), and JavaScript (one inline <script>)
├── eduplay-config.js  Site configuration (bootstrap admin emails); loaded before the app script
├── backend.js         Connects the page to the server (EduStore / EduBackend); falls back to localStorage
├── server/            Node.js backend: app.js (routes and data), index.js (local runner), rules.js (permissions),
│                      stores.js, auth.js, google.js, db.js
├── api/index.js       Vercel entry point: hands requests to server/app.js
├── vercel.json        Vercel routing: the page and /api/* go to the function; server files are not served
├── test/              API tests (npm test)
├── data/              Local SQLite database, created at runtime (not in git)
├── assets/            Supplied logos, mascot, and hardware images
├── app.js, *.css      Empty or unused stubs from the older modular layout; index.html does not load them
└── README.md
```

New features follow the same pattern: styles in `<style id="eduplay-roles-admin">` and logic in the
"EduPlay roles, managed content, semester setup, and audit trail" section near the end of the inline script.
The `~/Downloads/eduplaywebsite` folder is an older modular copy and does not include these changes.

**Important when editing the inline script:** never write the literal text `</body>`, `</head>`, or `</html>` inside it (for example in a string). VS Code Live Server inserts its reload script before the first `</body>` it finds, which would break the app. Write them as `'<\/body>'` instead; JavaScript reads that as the same string.

## Included features

- Ten BSIT subjects across first- and second-year categories, with topic maps, flashcards, and review questions.
- Adaptive quizzes, XP, study streaks, progress tracking, quests, player levels, and badges.
- A PC component identification lab with levels, scoring, answer feedback, and assistance purchased with earned points.
- Study Bot practice, a battle lounge, friend invitations, 1v1 rooms, and group battle lobbies.
- Overall and subject leaderboards with daily, weekly, and all-time periods.
- Account creation, sign in, profile information, usernames, photos, password changes, and preferences.
- Friend lists, favorites, unfriend/block/unblock controls, messaging, message requests, and sent/seen receipts.
- Teacher question creation, PDF import, hosted review rooms, six-character join codes, invite links, room controls, and results.
- The supplied EduPlay mascot and static wordmark in the header, sidebar, sign-in screen, and browser icon.

## PDF import

PDF import loads PDF.js from jsDelivr on first use and requires internet access. Supported PDFs contain selectable text, numbered multiple-choice questions with A–D choices, and either `Answer: B` after each question or an `Answer Key: 1-B, 2-C` section. Incomplete question/answer sets are skipped. Scanned image PDFs require OCR, which this prototype does not include.

## Backend

### How it fits together

The app script reads and writes its shared data through `EduStore` (same calls as `localStorage`) instead of `localStorage`.
When the page is served by the EduPlay server:

1. The server puts the signed-in user's data into the page (`window.EDUPLAY_BOOT`), so the app starts without waiting.
2. Each write sends only the items that changed (one account, one message, one room...) to `POST /api/sync`, with the
   version the page started from. The server merges that change into its current copy, so two people editing at once don't
   overwrite each other, checks it against the rules in `server/rules.js`, and saves everything in one database transaction.
   If any part is refused, nothing is saved, the page is put back to the server's copy, and a "Not saved: …" toast explains why.
3. Each open page asks `GET /api/changes?since=<seq>` what changed: every 4 seconds while someone is using it, every 15 seconds
   after a minute without input, and not at all while the tab is hidden (it checks right away when the tab comes back). The
   answer contains only the items that changed, as that person may see them, and they reach the app as the `storage` events
   it already listened for, so messages, friend lists, leaderboards, battle lobbies, and class rooms update across devices
   without refreshing. Re-rendering keeps text you are typing in the focused field.

**Several server instances (Vercel).** Every change bumps a counter (`seq`) in the database and stamps the changed rows with
it; deletions leave a short-lived tombstone. Each instance keeps a copy of the data in memory and, at the start of every
request, loads only the rows newer than the `seq` it has (one small query when nothing changed). Writes run in one database
write transaction that first catches up, then checks and saves, so instances never overwrite each other. Login and sign-up
limits are stored in the database so they apply across instances. Housekeeping (expired presence, day-old battle rooms,
expired sessions, old tombstones) runs as part of a normal write at most once a minute.

Only the person's own progress (`eduplay-state` for guests) and the dark-mode flag stay in the browser.

| Store (storage key) | Who can see it | Who can change it |
| --- | --- | --- |
| `eduplay-accounts` | Everyone sees names, usernames, year, photos, XP and progress (progress hidden when "Player stats are public" is off). Settings and favorites are private. Admins see everything. | Your own profile, settings, progress, friends, favorites, blocks. On other accounts only links to yourself (mutual friend add/remove). Roles: admins only, and the last admin can't be removed. |
| `eduplay-direct-messages` | Only the sender and recipient | Send as yourself (not to/from blocked players); recipient marks read/seen and accepts/declines requests. No edits or deletes. Times are set by the server. |
| `eduplay-classrooms` | Everyone (join by code) | Teachers create rooms; only the host starts/ends/deletes; students only add or update their own player entry. |
| `eduplay-battle-rooms` | Everyone | Host controls the room; others can only join/leave themselves, accept/decline their invite, and save their own result. Rooms expire after 24 hours. |
| `eduplay-battle-presence` | Everyone | Only your own entry (server sets the time). Entries expire after 60 seconds. |
| `eduplay-teacher-topics` | Published topics; drafts only to their owner (and admins) | Teachers, their own topics only |
| `eduplay-premade-content` | Published items; drafts only to admins | Admins |
| `eduplay-academic-term` | Everyone | Admins |
| `eduplay-audit-log` | Admins | Append-only. The server overwrites the actor and time with the real signed-in user, and entries can't be edited or deleted. |

Guests (not signed in) can read the public parts but can't change anything.

### Accounts and sessions

- Sign-up, login, logout, password change, and account deletion go through `/api/auth/*` and `/api/account/*`.
- Sign-up and login both require a student number (5–20 digits and dashes, compared on digits only). It is unique per account, can't be changed by the student, and is visible only to its owner and admins. Accounts created before this was required save the number entered at their next login.
- Passwords are hashed with scrypt on the server and kept in a separate `credentials` table that is never sent to the browser.
- Sessions use an HttpOnly, SameSite=Lax cookie (30 days). Only a SHA-256 of the token is stored. Changing your password
  signs out your other devices; deleting your account signs it out everywhere and removes its messages, rooms, battle
  entries, friend links, and teacher topics (with audit entries).
- Login attempts are limited to 10 per 15 minutes per email and network; sign-ups to 20 per hour per network. The counters
  are kept in the database (`rate_limits`), so they hold across server instances.
- API writes must be same-origin JSON requests, which blocks cross-site form posts.
- The server only serves `index.html`, `backend.js`, `eduplay-config.js`, and `assets/`; server code, the database, and
  `.git` are never served.

### Sign in with Google

The Log in and Create account screens show a **Sign in with Google** button when the server has a Google client ID.
It only appears when the site runs on the server (not when `index.html` is opened directly).

1. In [Google Cloud Console](https://console.cloud.google.com/apis/credentials), create an **OAuth client ID** of type **Web application**.
2. Under **Authorized JavaScript origins**, add every address the site is opened from, for example `http://localhost:8000`
   and your deployed `https://…` address. (No redirect URI is needed; the button uses a popup.)
3. Put the client ID in `eduplay-config.js` as `googleClientId`, or set `GOOGLE_CLIENT_ID`, and restart the server.

How it works:

- The page sends Google's ID token to `POST /api/auth/google`. `server/google.js` checks its signature against Google's
  published keys, its issuer, audience (your client ID), expiry, and that the email is verified. The verified Google email is the account.
- The student number is still required: students type it before clicking the Google button. Log in checks it against the account;
  Create account also needs the year level and eligibility checkbox. The account name comes from the Google profile.
- An existing password account can also use Google with the same email. An account created with Google has no password;
  the student can set one from Account → password (the current password is not asked for in that case).

### Limitations

- XP, scores, and progress are still calculated in the browser and saved as the player's own data, so a determined player
  could edit their own score. Making scores cheat-proof would mean moving quiz checking to the server.
- Hosted class rooms contain their questions and answers, visible to anyone who has the room (as before).
- Account emails are visible to signed-in players, because the app identifies players by email.
- Email delivery and password-reset emails are not connected; an admin can't reset a password yet.
- Accounts made in the old browser-only version are not copied to the server; people sign up again.
- Updates from other people arrive within a few seconds (polling), not instantly.
- On Vercel's free (Hobby) plan, function calls are limited per month. Each open, active page makes about 15 polls and 4
  presence updates a minute, plus one call per change; hidden tabs make none. That suits a class or two; a whole school
  would need a paid plan or a longer polling interval (`ACTIVE_MS` / `IDLE_MS` in `backend.js`).
- Every request reads the whole shared data set into memory on a cold start. That is fine for thousands of accounts, but
  very large deployments would want per-request queries instead.

## Deploy on Vercel

Vercel runs `api/index.js` as a serverless function for the page and `/api/*`, and serves `backend.js`, `eduplay-config.js`,
and `assets/` as static files (see `vercel.json`). Vercel functions have no lasting disk, so the data goes in a hosted
**Turso** database (SQLite-compatible, free plan available).

1. **Create the database.** In the Vercel dashboard, open the project → **Storage** → **Create Database** → choose
   **Turso** (Marketplace) and connect it to this project. This adds `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN` to the
   project's environment variables. (Or create one at [turso.tech](https://turso.tech) and add those two variables yourself
   under **Settings → Environment Variables**.) The tables are created automatically on the first request.
2. **Optional variables:** `EDUPLAY_ADMIN_EMAILS` for the first admin, and `GOOGLE_CLIENT_ID` if it isn't in `eduplay-config.js`.
3. **Redeploy** (Deployments → ⋯ → Redeploy) so the new variables are picked up.
4. **Google sign-in:** in Google Cloud Console add `https://<your-site>.vercel.app` to the OAuth client's
   **Authorized JavaScript origins**.

Until the database is connected, the deployed site still works in browser-only mode (as when `index.html` is opened
directly), and the API answers 503.

To try the Vercel setup locally against Turso: `TURSO_DATABASE_URL=… TURSO_AUTH_TOKEN=… npm start`.

## Guest access

Visitors can open the site without an account and browse **Overview, Game worlds, subject pages, Arcade, and the Leaderboard**,
including the list of published class games and quizzes. Starting any activity (quizzes, games, flashcards, the PC lab, battles,
joining a class room) or opening Messages, Player stats, profiles, Account, or Settings takes them to Log in / Create account.
A **Continue browsing** button returns to the site, and after signing in they go back to the page they were on (or straight to the
class room if they entered a join code). This check runs before every click and also when a page is drawn, so activities can't
start for a signed-out visitor even if called directly.

## Roles and permissions

Every account has one role. New accounts start as **Student**.

| Role | Can do |
| --- | --- |
| Guest (not signed in) | Browse only; must log in or sign up to play anything. |
| Student | Play games and take quizzes that are published for the active term, plus all existing review modes. |
| Teacher | Everything a student can do, plus Teacher Desk: create, edit, publish/unpublish, and delete **their own** game and quiz topics; add/import question-bank questions; host classroom rooms (only the host can start or end a room). |
| Admin | Play content, add and manage **premade** games and quizzes, assign roles, configure the semester, and review the audit trail. Admins cannot create, edit, publish, or delete teacher-owned topics, and do not get Teacher Desk. |

Checks run in the data functions (`saveManagedItem`, `setManagedStatus`, `deleteManagedItem`, `changeUserRole`,
`saveTermSettings`, `createHostedRoom`, question import), not only in the menus. Write checks re-read the role from storage.

When the site runs on the EduPlay server, these checks are repeated on the server for every request (see **Backend**), using
the role stored on the server, so editing browser storage doesn't get around them. In browser-only mode (no server) the data
is in `localStorage` and can be edited with developer tools.

### Setting up the first admin

1. Add the email to `bootstrapAdminEmails` in `eduplay-config.js`.
2. Create that account (or log in to it). It becomes Admin only if no Admin exists yet (on the server, or in this browser in
   browser-only mode). You can also set `EDUPLAY_ADMIN_EMAILS` instead of editing the file.
3. Open **Admin → Users & roles** to make teachers and other admins. The last remaining admin cannot be demoted or delete their account.

## Teacher topics and premade content

- Teachers: **Teacher Desk → My game & quiz topics**. Admins: **Admin → Premade content**.
- Each item has a type (Quiz = full review round; Game = Study Bot battle using its questions), subject, term, and 1–50 multiple-choice questions (2–4 choices).
- New items are drafts. Students see an item only after it is published and its term is the active term (or “Any term”).
- Published items appear under **Class games & quizzes** in the Arcade and on each subject page.
- Teacher topics (`eduplay-teacher-topics`) and premade content (`eduplay-premade-content`) are stored separately. If a teacher deletes their account, their topics are deleted (and audited). If a teacher is demoted, their topics stay published but nobody can edit them until the teacher role is restored.

## First-semester setup

The codebase only records year level for subjects, not semester, so EduPlay does not assume which courses are taught in the
first semester and adds no academic content of its own. Defaults: active term = 1st semester, no school year, no subjects selected.
An admin should open **Admin → Semester setup** and:

1. Confirm the active term and enter the school year (for example `2026-2027`).
2. Tick the subjects your college offers in the 1st semester. They get a “1st sem” badge and are labelled in topic forms.

Teachers and admins then add first-semester topics or premade content (term = 1st semester) and publish them.

## Audit trail

**Admin → Audit trail** lists entries newest first, with filters, search, before/after details, and JSON export. Each entry stores the
actor (email, name, role), action, affected item, timestamp, and before/after values where practical. Recorded actions: account
created, profile edited, password changed, role changed, account deleted; teacher topic and premade item created, edited, published,
unpublished, deleted; semester setup changed; question-bank additions and PDF imports; hosted rooms created, started, and closed.
Topic, premade, role, and semester changes are saved together with their audit entry: if either cannot be written, neither is saved
and an error is shown. On the server, entries are kept in the database and can't be edited or deleted; the Admin view shows
the newest 5,000.

## CCS branding

- `assets/ccs-logo.png` is the OLFU College of Computer Studies seal. It replaces the old EduPlay bird logo in the browser tab icon, sidebar, login screen, home hero, and battle radar. The “EduPlay” name text stays.
- Colors follow the seal: maroon `#5a0a0e` on white. The palette variables are at the top of `<style id="eduplay-ccs-brand">` (`--ccs-maroon`, `--ccs-maroon-dark`, `--ccs-tint`).
- Earlier gold, cream, and decorative green colors were converted to maroon tones of the same brightness, so text contrast did not change. Green is kept only where it means something (correct answers, success, online status, published).
- `<style id="eduplay-pill-ui">` adds the newer look: pill-shaped buttons, inputs, and tabs, flatter cards, and a focused quiz screen. It is CSS only; delete that block to go back to the previous shapes.
- `assets/ccs-logo.png` has a transparent background (only the white area outside the seal was removed; the white lettering band and details inside are kept). To change the logo later, replace it with a square transparent PNG of the same name.

## Icons

EduPlay uses its own two-tone SVG icon set (55 icons: menu, subjects, games, stats, medals, quests, empty states) instead of emoji, so icons look the same on every device. The icons are `<symbol>`s in the `#eduplay-icons` sprite at the top of `<body>`, styled by `<style id="eduplay-icons-style">`.

- Colors come from `--ic-ink` (outline), `--ic-soft` (fill), and `--ic-accent` (highlight). Maroon surfaces switch them to white automatically; dark mode has its own set.
- Subject and game icons sit on glossy maroon tiles.
- Templates still contain the original emoji. The "EduPlay icon set" section of the script replaces each emoji listed in `EDUPLAY_EMOJI_ICONS` with its icon as the page renders, so to change an icon, edit that map or the symbol. To use an icon in new markup, call `icon('name')`.
- Plain arrows and ticks (→ ← ✓ ✕ ★) stay as text.

## Design, animations, and effects

The playful look lives in two places in `index.html`:

- `<style id="eduplay-fx-design">`: display headings (Bricolage Grotesque, loaded from Google Fonts with Manrope; without internet the system font is used), a pill sidebar with a filled maroon active item, a frosted top bar, pixel-mosaic backgrounds on the home banner and login panel, twinkling sparkles, button sheen and press effects, card tilt, quiz feedback (bounce on correct, shake on wrong, shimmering progress bar), and dark-mode versions.
- The "Visual effects" section of the inline script: it generates the mosaic backgrounds, adds sparkles, animates cards in when you change pages, draws button ripples, tilts cards toward the pointer, fires confetti on correct answers and on results of 75% or more, shows a "+N XP" float when XP goes up, and adds the **What do you want to master today?** search on the Overview page.

The Overview search matches subject names, topics, flashcard terms, and question topics, and replies with links to the matching game worlds. It is a search, not an AI chat.

All effects are decoration only. If the visitor's device has **Reduce motion** turned on, every animation, confetti burst, ripple, and tilt is switched off.

## Mini-games

Every subject has four quick games, generated from that subject's flashcards and question bank (including questions a teacher adds to their own bank), so new questions feed the games automatically:

| Game | How it plays | XP |
| --- | --- | --- |
| ⚡ Lightning Round | 45 seconds to answer as many questions as possible. Every 3 correct in a row raises the multiplier (up to ×4); a wrong answer costs 3 seconds. Keys 1–4 answer. | 12 per correct |
| ✅ True or False Blitz | 10 statements: is the answer shown correct? 7 seconds each; faster answers score more. Keys T / F. | 8 per correct |
| 🃏 Memory Match | Flip cards to pair terms with meanings and questions with answers (3–6 pairs). Question pairs that restate a flashcard are left out so every match is unambiguous. | 6 per pair, +20 for few moves |
| 🔤 Word Scramble | Unscramble 5 key terms from a clue. Reveal a letter (−30 points) or skip. | 15 per word |

Random play: **🎲 Random game** on each subject page, **Game Roulette** in the Arcade (spins a game and a subject for the selected year), and **Surprise me** on the Overview search.

Finished games add XP to the player's total and the subject leaderboard, count as a round played, update the study streak, and save a best score per game and subject. They don't change subject mastery, which still comes from adaptive quizzes. Leaving a game early awards nothing. Guests can spin the roulette but must log in to play. The code is in the "Mini-games" section of the inline script and `<style id="eduplay-mini-games">`.

## Hands-on labs

Every subject has one hands-on lab where the game is the real task. Labs appear as a featured card on each subject page and under **Hands-on labs** in the Arcade, and the random game picker can choose them.

| Subject | Lab | What you do |
| --- | --- | --- |
| PC Assembly | 🔧 PC Builder | Put on an anti-static strap, install each part in the right slot (CPU, RAM, and graphics card need the motherboard first; the monitor needs the graphics card), connect power cables, then power on and watch it boot. Tap or drag parts. |
| Fundamentals of Programming | Code the Robot | Program a robot with Move / Turn blocks (tap Move to repeat ×2–×4) across 3 levels; crashes and short programs are explained. |
| Introduction to Computing | Binary Bits | Flip 8 bit switches to make numbers and read binary back to decimal. |
| Web Development | Page Builder | Arrange HTML lines into a valid page (3 pages) with a live browser preview; nesting errors are explained. |
| OOP I | Class Builder | Sort members of Student, Car, and BankAccount into attributes, methods, or "doesn't belong". |
| Data Structures and Algorithm | Stack & Queue Lab | Apply push/enqueue, then tap the item that pop/dequeue removes (LIFO vs FIFO). |
| Web Development II | Request Builder | Match requests to GET/POST/PUT/DELETE, then responses to status codes. |
| App Dev & Emerging Tech | Launch Planner | Sort cloud services into IaaS/PaaS/SaaS, then order the development stages. |
| Database System Admin | Query Builder | Build SQL from clause tiles; queries run on a sample `students` table and show their results. |
| OOP II | Family Tree | Put subclasses under their parent class, then sort is-a vs has-a relationships. |

Labs count mistakes and time; finishing awards 35–55 XP (more for a perfect run), saves a best score, and counts as a round played. On the home page, **PC Parts Quest** and the featured build card open the PC Builder; the subject page's **Identify PC parts** button opens the identification lab. Lab content lives in `LABS` in the "Hands-on labs" section of the script; styles are in `<style id="eduplay-labs">`.

### PC part artwork

The PC part images in `assets/pc-parts/*.svg` and the reference sheet `assets/pc-components-reference.svg` are EduPlay's own drawings, generated as SVG in the CCS palette. Both the PC Builder and the identification lab use them. The earlier `.png` photos in `assets/pc-parts/` are no longer referenced and can be deleted.
