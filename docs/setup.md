# Setting up the question engine

The game runs without any of this: it falls back to the built-in bank and the daily files. The steps below add the database that the question engine, Raid mode and the admin dashboard use.

## 1. Create a Supabase project

1. Sign up at https://supabase.com (the free plan is enough).
2. Create a new project. Save the database password somewhere safe.
3. In **Project Settings → API**, note the project URL, the `anon` key and the `service_role` key.

Free projects pause after a week without activity. The daily questions Action talks to the database every day once later milestones are in, which keeps it awake.

## 2. Create the tables

With the Supabase CLI (`npx supabase` works without installing it). These are for version 3 of the CLI (`npx supabase --version`):

```bash
npx supabase login
npx supabase link --project-ref <project-ref>
npx supabase db push --remote --dry-run
npx supabase db push --remote
```

`<project-ref>` is the part of the project URL before `.supabase.co`. `link` makes the project the one `--remote` means. In version 3, `db push` without `--remote` applies the migrations to a **local** database, not to your project. The dry run lists the migrations it would apply and changes nothing; on a new project that is every file in `supabase/migrations/`. The last line applies them in order and records each one in `supabase_migrations.schema_migrations`. These commands are checked against the CLI 3.6.0's own help, not run against a project. If your version's `npx supabase db push --help` has no `--remote` (versions before 3), `npx supabase db push` alone pushes to the linked project.

**Updating a project.** Run the same two `db push` lines after an update that adds a migration, from a checkout linked to the project. Read the dry run's list first: it should name only the migrations the update added. If it names one that was already run by hand in the SQL Editor, don't push it: see [Migrations run by hand](operations.md#migrations-run-by-hand). Some migrations go with a new version of a function: redeploy the functions the update changes (steps 5, 5b and 6) straight after the push, as the migration's own comment says.

## 3. Load the starting questions

`supabase/seed.sql` contains the 46 starting questions and their 4,000+ answers. Load it with `psql`, using the connection string from **Project Settings → Database**:

```bash
psql "<connection string>" -f supabase/seed.sql
```

Load it into a **new, empty** database, right after step 2. The file keeps the exact ids from when it was built, so it is a starting point, not an update: running it again later skips every row that already exists and adds nothing new. To bring new questions into a live database, use the import tools from Milestone 2 instead.

To rebuild the seed after editing `js/questions.js` or after new daily files arrive:

```bash
deno task seed
```

## 4. Import Wikidata questions

`tools/import-wikidata.mjs` turns each list in `engine/wikidata-categories.js` into a question, or refreshes the existing one. Try it without touching your database first:

```bash
deno task import-wikidata --local --only elements,popes
```

`--local` loads the seed into an in-memory database and prints what would change. To import for real, set `SUPABASE_DB_URL` and run without `--local`:

```bash
SUPABASE_DB_URL="<connection string>" deno task import-wikidata
```

What an import does:

- **New lists** become questions in `reviewing`. Nothing is published until an admin approves it.
- **Existing lists** are refreshed. Answers are matched by Wikidata entity ID, so a renamed entity keeps its answer and gains the new name as an alternative.
- **Approved questions** never change silently. New answers are stored switched off and listed in the review queue (`imported_answers`), along with any answers Wikidata no longer returns. Nothing is deleted automatically.
- **Sources:** every run records the query, the licence (Wikidata is CC0) and what was kept or dropped, in `question_sources`.
- **Politeness:** requests are spaced out, retried with back-off when Wikidata is busy, and cached in `.cache/wikidata` for 5 days. That is less than the week between scheduled imports, so each weekly run asks Wikidata afresh; a run within 5 days of another reuses its responses.
- **Order:** lists that have never been tried go first, then the one tried longest ago. A list a run had to skip counts as tried, so one that fails every time waits its turn like the others. With `--minutes 45` the import starts no new list after 45 minutes and says which ones it didn't reach; they go first on the next run.
- **Skipped lists:** a list that can't be imported (too few answers, cut off, one of its well-known answers gone, Wikidata not answering) is left as it was. The reason is printed, shown as a warning on the Action's run page, and listed in the dashboard under **Activity**.
- **Deleted questions:** if you delete a list's question, later imports leave that list out. `--only <key>` (or the Action's `only` box) imports it again. To keep a question out of the game without this, reject it instead.

Each list is read in two steps: which items it has, then their names, a hundred items at a time. Lists drawn from a very large class (`rivers`, `mountains`, `novels`) use the `popular()` pattern in `engine/wikidata-categories.js`, which starts from the items many Wikipedias cover. Sorting through all 430,000 rivers takes the query service most of the 60 seconds it allows, and often more. A list may have up to 699 items. One with more is skipped with a note to raise its bar, because the query service would return only part of it, and a different part each run.

An answer's name is Wikidata's English label, or the label Wikidata keeps for all languages when a name is written the same everywhere (film titles, people, brands). A list marked `articleNames` names each answer by its English Wikipedia article instead and keeps the label as another accepted name: species are often labelled with the scientific name, an airline with its legal name ("Qantas Airways"), and the label of a famous person is sometimes vandalised. Lists of office holders ask for real people, because Wikidata gives a fictional president the same office as a real one. A name longer than 40 characters is too long to show, so the item is named by a shorter one it has: the name without the list's own ending ("Hartsfield–Jackson Atlanta" for the airport), another of its names that the full one starts with, or the longest of its other names. The full name is still accepted if it fits the answer box (48 characters), and the item is left out only when it has no shorter name.

Each list also says how hard its question is (`difficulty`). The question gets that difficulty when it is created, and once more whenever the list is given a different one, on a live question too. A change an editor makes in between stands, and so does one made before the lists stated a difficulty: the first import after that sets it only on questions nobody has set by hand.

**Adding a list.** A list has to accept the answers people give first, and Wikidata often files those somewhere unexpected: Trafalgar is a "naval battle", not a battle; Sicily is a region, not an island; a band that split up counts as ended and is left out unless the list says `former`. So before adding one, look at what it returns with `--local --only <key>` and check the obvious answers are there, and that the built-in bank in `js/questions.js` does not already ask the same thing. Then put a few of them in the list's `known`. On every import, a list that no longer accepts one of its `known` answers is skipped with a note saying which, and its question is left as it was: Wikidata re-files things over time, and nothing else would notice. The comment at the top of `engine/wikidata-categories.js` lists what went wrong with the lists that were tried.

The **Wikidata import** Action (`.github/workflows/wikidata-import.yml`) runs this every Monday with `--minutes 90`, about twice what reading every list takes, and can be started by hand from the Actions tab, for all lists or for the ones you name, and with other minutes (up to 180). It does nothing until you add the `SUPABASE_DB_URL` secret.

## 5. Turn on Raid mode

Raid mode needs players to be signed in, but not to register. In **Authentication → Sign In / Providers**, turn on **Allow anonymous sign-ins**. Then deploy the Raid function:

```bash
npx supabase@latest functions deploy raid --use-api --no-verify-jwt
```

`--use-api` has Supabase bundle the function itself, which lets it include the shared code in `engine/` from outside `supabase/functions`. (Bundling with Docker, the older default, can't.) `--no-verify-jwt` turns off Supabase's own token check in front of the function: each function checks the player's sign-in itself, with Supabase Auth (`supabase/functions/_shared/serve.ts`), and refuses anyone not signed in. The raid, daily and admin functions are all deployed this way. Supabase gives the function its URL, keys and database connection itself. To accept requests only from the game, set `ALLOWED_ORIGINS` to its address (for example `https://<your-username>.github.io`). The game's Raid screens call this function in the project named in `js/config.js` (step 7).

## 5b. Play the daily and endless delves through the server

1. In **Authentication → Sign In / Providers**, turn on **Allow anonymous sign-ins** and save. (Raid mode needs this too.)
2. Deploy the daily function:

   ```bash
   npx supabase@latest functions deploy daily --use-api --no-verify-jwt
   ```

The game signs each device in anonymously the first time it's needed; players never see a sign-in. It plays the daily through the server once the daily Action has scheduled and locked today's challenge, and falls back to the offline daily otherwise. An endless delve asks from the question bank through the same function, and only questions past daily challenges and revealed Raid rounds have asked. Until they have asked at least as many as the game's own files hold (51, not counting those held back for today's and scheduled dailies and Raids in progress), it asks from those files; nothing needs setting up for it. After an update that changes the function (`supabase/functions/daily` or `engine/`), apply any new migrations (step 2) and deploy it again; a game newer than the function keeps working, on its own questions. `deno task game-dev` runs the game locally against the real daily and Raid code, with no Supabase project; add `--bank=60` for a bank big enough for endless delves.

## 6. Make yourself an admin

Sign in to the game once (or create a user in **Authentication → Users**). Then in the **SQL Editor**:

```sql
update profiles set role = 'admin' where id = '<your user id>';
```

Only admins and editors can manage questions. Players can never change their own role; the database blocks it. Use `'editor'` instead of `'admin'` for someone who should review and edit questions but not delete them, import datasets or start AI batches.

## 7. Open the admin dashboard

1. Put the project URL and the `anon` key from step 1 in `js/config.js` and push. Both are meant to be public.
2. Deploy the admin function:

   ```bash
   npx supabase@latest functions deploy admin --use-api --no-verify-jwt
   ```

3. In **Authentication → URL Configuration**, add the dashboard's address (for example `https://<your-username>.github.io/delve/admin.html`) to **Redirect URLs**, so sign-in links can return to it.
4. In **Authentication → Email Templates → Magic Link**, add the one-time code to the email, for example `<p>Or type this code: {{ .Token }}</p>` under the link. The dashboard installed on a phone's home screen signs in with the code, because there the link opens the browser instead of the app.
5. Open `admin.html` on the site. It leads to the sign-in page, `admin/login/`. For the first sign-in choose **Use an email link instead**, enter the email of the account you made an admin in step 6, and follow the link you're sent (or type the code from it). Then set a password (step 9), and that is all you need from then on.

To try the dashboard without a Supabase project:

```bash
deno task admin-dev
```

Then open http://127.0.0.1:8787/admin.html. It uses an in-memory copy of the starting questions and you're signed in as an admin (`deno task admin-dev --editor` for an editor). Nothing is saved. `deno task admin-dev --signin` starts at the sign-in page instead: the password is `local preview password`, or use any email and the code `123456`. It also schedules today and the next few days, with a few daily plays and a Raid lobby, so the Daily schedule and Players & Raids pages have something to show (`--quiet-game` leaves that out). `deno task admin-dev --checker` also runs the question checker, with stand-ins for the AI and Wikipedia, so its verdicts, the suggestions to tick and **Run now** can be tried.

## 8. Run now for the question checker (optional)

**Checker → Run now** in the dashboard asks for a run, and the **Question checker** Action finds it at its next hourly look, which GitHub often starts late. Give the admin function a GitHub token and Run now starts the Action itself: the run begins within a minute, and the Checker page shows the result when it's done.

1. On GitHub, open your account's **Settings → Developer settings → Personal access tokens → Fine-grained tokens** and choose **Generate new token**.
2. Name it (for example `delve-run-now`) and pick an expiry. When it runs out, Run now goes back to the hourly look and the Checker page says the token has expired; make a new one the same way.
3. Under **Repository access**, choose **Only select repositories** and pick this repository.
4. Under **Permissions → Repository permissions**, set **Actions** to **Read and write**. Leave the rest alone (GitHub adds **Metadata: Read-only** by itself). With this the token can start, cancel and re-run this repository's Actions; it can't read or change code, secrets or settings.
5. Generate the token and copy it. GitHub shows it only once.
6. Store it for the admin function, with the repository as `owner/name`:

   ```bash
   npx supabase@latest secrets set GITHUB_DISPATCH_TOKEN=<the token> GITHUB_REPO=<your-username>/delve
   ```

   Or add both in the Supabase dashboard under **Edge Functions → Secrets**. The function reads them on its next request; nothing needs deploying again.
7. Open **Checker** in the dashboard. Its first paragraph now says that Run now starts a run on GitHub. Press **Run now**: the button changes to **Run waiting to start**, and the page shows the run's result by itself a minute or two later.

The Action is started on the `main` branch, told that the dashboard started it (its `from_dashboard` input), so it does the run you asked for and no other. If GitHub refuses (the token expired, it lacks the Actions permission, the repository's name is mistyped), the Checker page says which, and the run waits for the hourly look as it would without a token. The token is only ever sent to GitHub: never to the page, the database or a log.

## 9. Set or change the admin password

The password belongs to your admin account in Supabase Auth, which keeps only a hash of it. It is never in this repository, in the site's files or in a setting.

1. Sign in to the dashboard, with the emailed link if you have no password yet or forgot it.
2. Choose **Password** at the top, type a new one twice (at least 14 characters, used nowhere else; a password manager can make one) and **Save password**. Every other device is signed out.

Type it only there and on the sign-in page: not in the SQL Editor, a terminal, a chat or a file, which may all keep a copy.

The password page signs in the one account with the `admin` role. If you make a second admin, say which one it is for with `ADMIN_LOGIN_EMAIL` below; other admins, and editors, sign in with the emailed link. A sign-in lasts 12 hours. To change that, set `ADMIN_SESSION_HOURS`, from 1 to 168:

```bash
npx supabase@latest secrets set ADMIN_SESSION_HOURS=8
```

**In Supabase's dashboard**, these make a guessed password or a stolen sign-in worth less. None needs a deploy, and each can be switched back:

- **Turn the Data API off** (**Integrations → Data API → Overview → Enable Data API**). Delve doesn't use it: the game and the dashboard go through the server functions, which connect to the database themselves. Left on, it takes an admin's sign-in without the dashboard's time limit, log-out check or admin log. Signing in isn't part of it. Straight after, play one daily answer and open the dashboard; if either fails, switch it back on.
- **Raise the minimum password length to 14** (**Authentication → Sign In / Providers → Email**). The Password page asks for 14, but Supabase itself accepts 6 unless told otherwise.
- **Turn on secure password change** (same place), so that a sign-in more than a day old can't change the password. The dashboard's 12-hour sign-ins aren't affected.
- **Set the Site URL** (**Authentication → URL Configuration**) to the site's own address, not `http://localhost:3000`, where Supabase sends anyone whose link names no allowed page.
- Leave the **Rate Limits** at their defaults or lower.

**Updating a dashboard from before the password page:** deploy the admin function first (step 7), then publish the site. There is no migration to run. In between, the old page keeps working; if it says your session has ended, reload it and sign in again.

## Environment variables

| Name | Where it lives | Secret? | Used for |
|---|---|---|---|
| `SUPABASE_URL` | Game page, server functions | No | Where the game and functions reach the database |
| `SUPABASE_ANON_KEY` | Game page | No (designed to be public) | Anonymous and signed-in players. Row-level security limits what it can read. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase function secrets, GitHub Actions secrets | **Yes** | Server functions and background jobs. Bypasses row-level security, so it must never reach the browser. |
| `SUPABASE_DB_URL` | GitHub Actions secrets, your shell | **Yes** | Direct database connection for the Wikidata import. Use the connection string from **Project Settings → Database** (session pooler). |
| `ALLOWED_ORIGINS` | Supabase function secrets (optional) | No | Sites allowed to call the Raid function, comma-separated. Defaults to any. |
| `ADMIN_SESSION_HOURS` | Supabase function secrets (optional) | No | How long an admin or editor stays signed in to the dashboard, 1 to 168 hours. 12 without it. |
| `ADMIN_LOGIN_EMAIL` | Supabase function secrets (optional) | Keep private | Which admin the password page signs in, when there is more than one. |
| `GEMINI_API_KEY` | GitHub Actions secrets, Supabase function secrets | **Yes** | AI question batches |
| `GEMINI_MODEL` | GitHub Actions variables (optional) | No | Pins a Gemini model. Without it, the newest stable Flash model is used. |
| `GITHUB_DISPATCH_TOKEN` | Supabase function secrets (optional) | **Yes** | Lets the dashboard's Run now start the Question checker Action (step 8). A fine-grained token for this repository with **Actions: Read and write** and nothing else. |
| `GITHUB_REPO` | Supabase function secrets (optional) | No | The repository whose Action Run now starts, as `owner/name`. |
| `DAILY_APP_PRIVATE_KEY` | GitHub environment `daily-publish` (its secrets; not the repository's) | **Yes** | The daily app's private key: lets the Daily questions Action open and merge its pull request of day files. The environment lets only `main` use it, with no administrator bypass ([operations.md](operations.md#publishing-the-daily-files), step 5). |
| `DAILY_APP_CLIENT_ID` | GitHub environment `daily-publish` (its variables), or the repository's variables | No | The daily app's Client ID. |

Set server secrets with `npx supabase secrets set NAME=value`, or in the dashboard under **Edge Functions → Secrets**. GitHub secrets go in the repository under **Settings → Secrets and variables → Actions**.

## Running the tests

Install Deno (https://deno.com), then:

```bash
deno task test
```

Each test starts a fresh in-memory Postgres (PGlite) and applies the real migrations, so no database server or Docker is needed. [testing.md](testing.md) lists what they cover, and `deno task bench` runs the load test.

## Backups

The **Question bank backup** Action saves the question bank every Sunday, encrypted, once `SUPABASE_DB_URL` is set and the `BACKUP_AGE_RECIPIENT` secret holds an age public key, and the Action is turned on. Until then it backs nothing up. Player data needs a private `pg_dump`. Both, and how to restore, are in [operations.md](operations.md#backups).
