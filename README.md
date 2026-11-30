# EduPlay

A responsive learning game prototype for first- and second-year BSIT students at Our Lady of Fatima University, Valenzuela.

## Open the website

Open `index.html` in a modern browser, or use **Open with Live Server** in VS Code. No build step or package installation is required.

You can also run this command from the `eduplay` folder and open `http://localhost:8000`:

```sh
python3 -m http.server 8000
```

Keep the entire `eduplay` folder together when moving or sharing the website. The HTML loads CSS, JavaScript, and images from the adjacent folders.

## Project structure

This folder is the single-file build of EduPlay:

```text
eduplay_website/
├── index.html         All HTML, CSS (<style id="eduplay-…"> blocks), and JavaScript (one inline <script>)
├── eduplay-config.js  Site configuration (bootstrap admin emails); loaded before the app script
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

## Browser storage

Accounts, progress, custom questions, messages, friendships, and rooms are stored in browser storage. Passwords are salted and hashed with Web Crypto. Shared interactions operate where the same browser storage is available; cross-device multiplayer and messaging require a connected server. Email delivery and production account recovery are not connected.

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

**Limitation:** EduPlay has no server. All data, including roles, is in the browser's `localStorage`, so someone with
browser developer tools can still edit it. Real enforcement requires moving accounts, content, and the audit log to a server
that checks the role on every request.

### Setting up the first admin

1. Add the email to `bootstrapAdminEmails` in `eduplay-config.js`.
2. Create that account (or log in to it). It becomes Admin only if no Admin exists yet in this browser.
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
and an error is shown. Entries are kept until browser storage is cleared.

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
