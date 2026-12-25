# Running Delve: performance, reliability and backups

## Performance

`deno task bench` fills an in-memory Postgres (PGlite) with a generated bank and times the main operations. PGlite is Postgres compiled to WebAssembly on a single thread, so a Supabase database is faster; read these as upper bounds for one connection. Measured with the defaults (500 questions × 150 answers = 75,000 answers and 150,000 written forms):

| What | Time | Notes |
|---|---|---|
| Validate a correct answer | p50 1.1 ms · p95 1.8 ms · p99 2.8 ms | 667 answers |
| Validate an alternative spelling | p50 1.1 ms · p95 1.5 ms · p99 2.5 ms | 667 answers |
| Validate a wrong answer | p50 3.2 ms · p95 5.0 ms · p99 6.8 ms | 666 answers; also checks near misses and other players' typing |
| Schedule a day | 12 ms | choosing 7 of 500 |
| Lock its scoring | 150 ms | 7 rarity snapshots |
| Refresh rarity | 1.2 s | 50 questions, 30,000 players' answers |
| Raid: create a room and seat 8 players | 14 ms | |
| Raid: start (choose 7 questions, open round 1) | 29 ms | |
| Raid: one player's check-in | p50 2.1 ms · max 3.0 ms | |
| Raid: 8 answers at once | 14 ms | |
| Raid: close the round and reveal | 7 ms | with 8 Lone Finds |

What keeps it fast:

- **One indexed lookup per answer.** Every written form of every answer is a row in `answer_aliases`, unique on `(question_id, alias_norm)`. `tests/performance.test.js` checks that this lookup and the other per-answer lookups use indexes: daily and Raid duplicates, other players' unknown answers, rarity counts, Raid rooms, players and questions, rate-limit counters, and what an endless batch and answer read (what a player has been asked, whether a past daily or a revealed Raid round has asked a question, the prompts held back for ranked play, a player's latest endless answer).
- **Nothing external during play.** Validation, scoring and Raids read only local tables. Wikidata, Wikipedia and Gemini are called by background jobs (GitHub Actions), never while a timer runs.
- **Scoring is computed ahead.** Daily challenges are scheduled and locked the day before, and Raid rounds lock their scoring as they open, so answering never waits on a rarity calculation.
- **Offline play is cached.** The game and its built-in bank are kept by the service worker. Past days' files (`data/daily/<day>.json`) include their answers; today's and upcoming files list prompts only, so offline on those days the game plays the built-in bank.

## Reliability

| Concern | How it's handled |
|---|---|
| Timeouts | Database connections 10 s and statements 15 s in the server functions (the statement limit is set inside each transaction, which Supabase's connection pooler accepts); sign-in checks 5 s; Wikidata 60 s per request; Gemini 120 s per call (60 s in the daily generator, whose AI step has a 4-minute deadline); each Action has a job time limit. |
| Retries | Wikidata and Gemini retry with back-off and honour `Retry-After`; Gemini falls back to the next model when one is overloaded. A Raid client just sends its next check-in. |
| Transactions | Every multi-row change runs in one transaction. Row locks guard what players race on: the last place in a room, the round closing while answers arrive, two check-ins moving a Raid on at once. Rooms are locked in a fixed order to avoid deadlocks. |
| Duplicates | Unique indexes make one answer per player per daily prompt and per Raid round; a second one, even at the same moment, is reported as a duplicate. One written form can never belong to two answers. Review items merge repeats. |
| Input | Every field is checked before use (ids, lengths, enums, numbers); question ids always come from the server's own records, never the request. Answers are cleaned and length-limited before they are stored. |
| Rate limits | Per user and per function, in one database statement so simultaneous requests are all counted: 240 Raid, 300 admin, 120 daily and 40 endless-delve requests a minute by default (`scoring_config` `limits`). A game over the endless limit plays on with its own questions. The nightly rarity job clears counters older than an hour. |
| Errors | Server functions return a plain message to the caller and log one JSON line per failed or slow (over 2 s) request: function, action, status, code and duration, never the body. See **Edge Functions → Logs** in Supabase. Background jobs log to their Action run and record failures on the job (`ai_content_jobs`). |
| Secrets | `GEMINI_API_KEY`, `SUPABASE_DB_URL` and the service-role key live only in GitHub Actions secrets and Supabase function secrets. The site has only the public URL and anon key; row-level security and the functions decide what that key can do. Gemini errors are redacted before they reach the public Action logs. The optional `GITHUB_DISPATCH_TOKEN` (Run now, [setup.md](setup.md) step 8) lives only in Supabase function secrets, can only start, cancel and re-run this repository's Actions, and is sent nowhere but GitHub; when GitHub refuses it, the dashboard shows a fixed message, never GitHub's reply. |
| Fairness | AI never judges a live answer; generated questions wait for an admin. A misspelling counts only as a close spelling of exactly one answer, by fixed rules ([architecture.md](architecture.md), Answer validation), and each one is saved for an admin to confirm or stop. Scoring is locked per day and per Raid round. |

## Rolling back a server function

Server functions have no switches for going back to earlier behaviour: deploy the earlier version of the function instead. A separate worktree leaves your own checkout as it is:

```bash
git log --oneline -5 -- engine/daily-api.js supabase/functions/daily   # find the last good commit
git worktree add /tmp/delve-rollback <commit>
cd /tmp/delve-rollback && npx supabase@latest functions deploy daily --use-api --no-verify-jwt --remote=<project-ref>
cd - && git worktree remove /tmp/delve-rollback
```

`<project-ref>` is the first part of the project's address, `https://<project-ref>.supabase.co`. The new worktree isn't linked to a project, so the command needs it. The same works for `raid` and `admin`. Check the migrations first: an earlier function must still work with the tables as they are now, or the migrations that came with the change must be undone by hand. To return, deploy the current version again from your checkout.

For example, the daily's rarest answers are held until the day is over (`engine/daily-api.js`). Deploying the version before that change makes `submit` send three of the day's rarest answers with every answer again; it needs no change to the database. Games that already have "Yesterday's rarest answers" then show the answers in the reveal again, and the dialog says they couldn't be fetched, because the earlier function has no `rarest` action.

## Locked out of the dashboard

"Too many attempts" on the sign-in page means this network has tried 5 passwords in 15 minutes, or everyone together 40 in the hour, which someone else can cause. A dashboard that is already open goes on working. To get in:

1. Use **Use an email link instead**: it doesn't count towards those limits. Supabase sends only a few emails an hour, so if none comes, wait for the next hour or go on to step 2.
2. Or clear the counters in Supabase's **SQL Editor**, then sign in with the password straight away. They hold no player data and are made again by the next try:

   ```sql
   delete from rate_limits where key like 'login:%';
   ```

If it keeps happening, someone is guessing. Check the password is long and used nowhere else ([setup.md](setup.md#9-set-or-change-the-admin-password), step 9). If you think a sign-in was stolen, choose **Log out**, which ends every device's, then sign in and change the password.

## Backups

**Question bank (automatic, encrypted).** The **Question bank backup** Action runs every Sunday and keeps an encrypted backup of the bank as a workflow artifact for 90 days. It covers categories, settings, questions, related-question links, sources, every answer with its tier, spellings, past daily challenges with their locked scoring, and their usage history. It leaves out player data, who created and approved each question, editors' notes, and challenges that haven't happened yet. It does include questions still waiting for review, and the day's own challenge. Every table is read from one snapshot of the database (a single read-only transaction), so a question saved while the backup runs, by the AI batches or an editor, is either in it with all its answers, spellings and links or left for the next week's; read table by table, a backup could hold answers whose question it lacks, and a restore would refuse it whole.

The repository is public, and anyone signed in to GitHub can download a public repository's workflow artifacts and read its run logs. So the backup is encrypted with [age](https://age-encryption.org) on the runner, and only the encrypted file (`delve-content.json.age`) is uploaded; the readable file is written outside the workspace and always removed. Opening the backup needs the private key, which is kept offline and never given to GitHub. Without a valid public key the Action backs nothing up and fails, so you notice.

The public key is kept in the `BACKUP_AGE_RECIPIENT` **secret**, not a variable: GitHub prints the variables a step reads in the run's public log and masks only secrets, so a private key stored there by mistake would be public. If the secret holds a private key, the Action refuses it without printing any of it, and says so: on its own, as the whole file `age-keygen` writes (comment lines and all), with Windows line endings, in small letters, or an SSH or PEM private key. A private key must never be stored in GitHub, not even as a secret; if one was, delete the secret and make a new key pair. The check masks every word of the secret long enough to be part of a key before looking at any, and its messages never repeat one. The workflow's actions are pinned to the commits of their releases, not to tags or branches that could be moved to other code.

**The safety checks.** The **Backup safety checks** Action (`.github/workflows/backup-checks.yml`) runs on every pull request, with read-only access and no secrets. It uses `pull_request`, so a fork's pull request gets neither. It runs the workflow rules (`tests/workflows.test.js`: no workflow can upload, commit, deploy or log a readable backup, no workflow can push to main, and this check can't be weakened or skipped), the day-file rules (`tests/daily-files.test.js`: no file for today or later carries answers) and the daily publisher's tests (`tests/daily-pr.test.js`), the restore's refusals (`tests/restore-target.test.js`, `tests/backup.test.js`) and `deno task backup-drill`, which installs age and runs the real encryption, decryption and restore with throwaway keys on the seed questions (see [testing.md](testing.md)). A pull request runs its own copy of the workflow and tests, so the check catches mistakes; a pull request that changes them still needs reading. The Daily questions job doesn't push to main: it merges its own pull request once this check has passed on it ([below](#publishing-the-daily-files)), so main's ruleset can require the check with no bypass for anyone.

Setting up the key, once, on your own computer (install age first: `sudo pacman -S age`, `sudo apt install age` or `brew install age`):

```bash
age-keygen -o ~/delve-backup-key.txt      # the private key: keep it outside every repository, and a copy offline
age-keygen -y ~/delve-backup-key.txt | gh secret set BACKUP_AGE_RECIPIENT --repo <owner>/<repo>
```

The second line stores only the public key (`age1…`), so the private key is never copied by hand. Or paste the public key into the repository's **Settings › Secrets and variables › Actions › New repository secret**. The secret may hold several public keys, one per line or separated by spaces (a second key kept somewhere else, for example); any of their private keys opens the backup. Losing every private key means the backups can't be opened. A private key (`AGE-SECRET-KEY-1…`) never goes into a secret, a variable or a file in the repository; if one does, delete it there and make a new key pair.

**Turning it on.** The Action is on. It was turned back on on 15 December 2026, once backups were encrypted (earlier versions uploaded them unencrypted, and those artifacts were deleted), and its scheduled run on 20 December succeeded. To turn it on in another copy of the repository, or again after disabling it:

1. Set the key as above.
2. `gh workflow enable backup.yml --repo <owner>/<repo>`, then `gh workflow run backup.yml --repo <owner>/<repo>`.
3. Check that first run before relying on it: its log shows no key, and the artifact decrypts and restores into a scratch project as below. If anything is wrong, `gh workflow disable backup.yml --repo <owner>/<repo>` and delete the run's artifact.

**Restoring.** Decrypt only with `deno task backup-decrypt`, which writes the readable backup to `backups/restore/` and nowhere else. git ignores `backups/`, so nothing there can be committed, and GitHub Pages publishes only committed files (it builds from `main`). The task refuses to write where git wouldn't ignore it, refuses a key file kept inside the checkout, and keeps nothing if decryption fails. Never decrypt by hand into the repository folder.

```bash
gh run download <run-id> --repo <owner>/<repo> --name delve-content-<run-id> --dir backups/restore
deno task backup-decrypt backups/restore/delve-content.json.age ~/delve-backup-key.txt
npx supabase db push --db-url '<scratch project database address>'
RESTORE_DB_URL='<scratch project database address>' deno task backup --restore backups/restore/delve-content.json
rm backups/restore/delve-content.json
```

Restore only into a fresh scratch project, never the live one. Create a new Supabase project and copy its database address (**Connect** › connection string, with its password). The third line applies the migrations to it without linking this checkout to it, and the fourth restores into it. Give the address on each line as shown, not by exporting it, and start those lines with a space so the shell keeps the password out of its history (fish does this always, bash with `HISTCONTROL=ignorespace`, zsh with `setopt HIST_IGNORE_SPACE`).

The restore never reads `SUPABASE_DB_URL`. It refuses to start without `RESTORE_DB_URL`, and refuses an address of the live project (the one in `js/config.js`) or the database `SUPABASE_DB_URL` names. Once connected, it refuses any database that holds more than the migrations put there: questions, challenges, players, answers, Raids, signed-up users and so on. It names only the tables in the way, and changes nothing. So it can't overwrite the live game's settings or bring back rows deleted since the backup, and running it twice is refused the second time. Everything comes back as it was, except that restored questions and settings show the restore as their last update, and the categories keep the ones the new project made. If the project's categories are numbered differently from the backup's, the restore stops without changing anything, so questions can't end up in the wrong category.

```bash
deno task backup                          # back up now, unencrypted, to backups/ (ignored by git; needs SUPABASE_DB_URL)
deno task backup --local                  # a dry run on the starting questions
```

**Everything else (by hand, kept private).** Player profiles, answers, statistics, Raids, review items and the admin log aren't in that backup. On a paid Supabase plan the daily backups cover them. On the free plan, take a full dump now and then. It is written to `backups/`, which git ignores; move it somewhere private and never commit it:

```bash
pg_dump "<connection string>" --format=custom --no-owner --file backups/delve-full-$(date +%F).dump
pg_restore --no-owner --dbname "<new project's connection string, never the live one>" backups/delve-full-<date>.dump
```

## Scheduled jobs

| Action | When | What |
|---|---|---|
| Daily questions | every day | schedules and locks upcoming days and writes the daily files, then publishes them through a pull request that it merges once it and the Backup safety checks have checked it ([below](#publishing-the-daily-files)). Without a database the original generator still runs, but the run then stops with an error and publishes nothing: that generator writes answers into upcoming days and other files under `data/` |
| Rarity refresh | every night | in this order: brings stored answer forms and question text in line with the current normalisation (`refreshStoredForms`; a form that would now read like another answer's is left alone and listed in the run's log for an editor); cleans up old player data: answer text after 90 days, endless answers altogether after 90 days, Raid names a day after the Raid, Supabase Auth's sign-in log after 30 days (`engine/privacy.js`); clears old rate-limit counters; recomputes rarity from players' answers; and works out every question's related questions again (`refreshRelations`), in an order shuffled by the date, for 20 minutes from when that part starts but never past the end of the run ([timings below](#rarity-refresh-timings)). Each question's relations are replaced in a transaction of their own, so a run stopped anywhere keeps the questions it finished and nothing of the one in hand. Each of those transactions first sets time limits for itself alone ([below](#rarity-refresh-timings)); a question that runs into one is rolled back and named in the log, and the next goes on. It starts a question only while one would end in time, taking a question to last 60 seconds (a limit the database enforces from PostgreSQL 17, and only an estimate on an older one), or as long as the slowest so far if that is longer; the questions it doesn't reach are counted in the log, as a warning on the run, and the next night goes through every question again. A question that can't be worked out is named in the log. Each part runs even if another fails; any failure fails the run |
| Wikidata import | every Monday | adds new Wikidata lists as questions waiting for review and refreshes the others; changes to live questions wait for review. Lists never tried go first, then the one tried longest ago; after 90 minutes it starts no new list, and those left go first the next time. A list that can't be imported, for example one that has lost a well-known answer, is skipped: the run shows a warning saying which and why, and the dashboard lists it under **Activity**. A list whose question was deleted is left out |
| AI question batches | Wednesdays; every day at 04:30 UTC when the bank is falling behind the daily; hourly for batches queued from the dashboard | asks Gemini for new questions, which wait for review. The daily run only asks when the questions in play and those waiting can't cover 40 days of dailies (`ai.top_up_days`), and for no more than are missing (`engine/ai-generation.js`, `topUpBank`) |
| Question checker | every day at 05:30 UTC, hourly for a run asked for from the dashboard, and at once when **Run now** starts it | leaves a verdict on unrecognised answers, waiting questions and live questions (`engine/checker.js`); compares tiers with Wikipedia page views; asks Gemini which questions players would take for repeats, so the daily keeps them apart (`engine/repeats.js`). The daily run, and a run that Run now started, wait for a run that is going, up to ten minutes; the hourly look doesn't wait. A run that Run now started only does the run that was asked for (`--queued-only --wait`) |
| Question bank backup | every Sunday | the backup above |

Each does nothing until its secrets are set, and can be started by hand from the **Actions** tab.

### Rarity refresh timings

The run (`tools/refresh-rarity.mjs`) starts no work 55 minutes after it starts (`RUN_MS`), and the Action stops the job at 60 (`timeout-minutes`, kept equal to `JOB_MINUTES` by `tests/relations-refresh.test.js`); the 5 minutes between are for the runner's set-up (under 10 seconds), a question already under way (at most 60 seconds from PostgreSQL 17, below) and closing the connection. Related questions get 20 minutes (`RELATIONS_BUDGET_MS`) from when that part starts, cut short if the run's 55 would end first. The numbers come from the runs of 7 to 21 Dec 2026:

- Everything before rarity took about 5 seconds or less, except 95 seconds on 15 Dec, when stored forms had a change to catch up on.
- Rarity took 3.3 minutes for 21 questions on 7 Dec, and 12 to 21 minutes for 53 to 63 questions on the seven nights from 15 to 21 Dec: 11 to 21 seconds a question, depending more on how quick the database was that night than on the few questions added. At 21 seconds a question, the steps before related questions pass 35 minutes (cutting related questions' 20 short) at about 100 playable questions and the run's 55 at about 155; soon after that the job would be stopped during rarity, which has no time limit of its own.
- Working out one question's relations takes 10 round trips to the database (starting its transaction, setting its limits, 7 queries and committing) and one more for each relation it stores; `tests/relations-refresh.test.js` counts them. A round trip here is one statement and its answer, which is also how it was timed: 0.19 to 0.26 seconds in the clean-up steps of 15 and 16 Dec, and 0.13 to 0.26 over the seven nights to 21 Dec. (On the network a statement with parameters takes two trips, because the driver first asks for their types, so the 10 are 17; the times above include both.) At 0.19 to 0.26 seconds, the 289 questions take about 9 to 13 minutes, and about a minute more for every relation stored per question.
- That is on the high side of the live runs so far. The 15-minute limit related questions had before left them no time on five of those seven nights; on the other two, both quick ones (0.13 to 0.15 seconds a round trip), they worked out 128 questions in 2.8 minutes (18 Dec) and 154 in 3.2 minutes (21 Dec), 1.3 seconds each. Those runs didn't set limits, which adds a round trip: the 289 would take about 7 minutes on such a night. Either way they fit in the 20 minutes. The log line says how long they took and how long each took on average; if it keeps reporting questions not reached, the 20 minutes or the run's length need another look.

Each question's transaction starts by limiting itself, with `set_config(…, true)`, the function form of `SET LOCAL`: the limits end with the transaction, and no setting of the session, the role or the database changes (`RELATIONS_TIMEOUTS` in `engine/question-bank.js`):

| Limit | Setting | Ends | PostgreSQL |
|---|---|---|---|
| 15 s a statement | `statement_timeout` | the statement (cancelled); the transaction is rolled back and the connection kept | every supported version |
| 5 s waiting for a lock | `lock_timeout` | the same | every supported version |
| 15 s paused inside the transaction (the run itself stalled) | `idle_in_transaction_session_timeout` | the connection; the server rolls the transaction back, and the driver opens a new connection for the next question | every supported version |
| 60 s in all | `transaction_timeout` | the same | 17 and later only; an older version has no such limit |

**Only PostgreSQL 17 and later enforce the 60 seconds.** The run asks the database whether it has `transaction_timeout` (an older one refuses to set a setting it doesn't know), sets it only if so, and says in the log which limits each question has. On an older version nothing ends a question for taking too long in all: each statement, lock wait and pause still has its limit, but a question with many of them can take minutes. There the 60 seconds is only the estimate the run uses to decide whether another question fits, and a question started late can run into the 5 minutes after the run's 55. Which PostgreSQL the live project runs isn't recorded here; the log line of the first run after this change says.

The 15 seconds for a pause must never end a normal run, so its pauses were measured: from the database saying it is ready to the run's next statement, everything the run does in between included, on a bank of the live size (289 questions, 19,200 answers, 43,837 spellings: `tests/helpers/live-bank.js`) and a local PostgreSQL 18:

| Conditions | Passes | Median | 95% | 99% | 99.9% | Longest |
|---|---|---|---|---|---|---|
| Machine otherwise idle | 10 | 0.2 ms | 2.0 ms | 2.8 ms | 5.2 ms | 8.2 ms |
| Run and database on one core with four busy programs | 4 | 0.3 ms | 13 ms | 82 ms | 100 ms | 202 ms |
| Run and database held to a tenth of a processor | 3 | 0.2 ms | 3 to 90 ms | 93 ms | 97 ms | 105 ms |
| A bank three times the size | 2 | 0.1 ms | 5.3 ms | 6.2 ms | 75 ms | 101 ms |

The longest pause is usually the one before the delete, where a question is compared with every other. On the live database the server also waits for the network, at most the 0.26 seconds a whole statement took on the slowest night: under half a second altogether, and 15 seconds is over 30 times that. A limit of 5 seconds would still be ten times it, but would leave less for what wasn't measured (a runner or a network that stops for a few seconds), and a stalled run holding a question's rows for 15 seconds at night harms little. `deno task relations-drill` measures one pass again and fails if ten times the longest pause and the network together is more than the limit.

The limits were tested on a local PostgreSQL 18 (`deno task relations-drill`), connecting directly; what Supabase's connection pooler does when the server ends a connection mid-transaction hasn't been tried.

### Publishing the daily files

The **Daily questions** Action never pushes to `main`. No workflow can: each sets its own read-only permissions, and `tests/workflows.test.js` fails if any asks to write, pushes with git, or makes a token that can write outside the two steps below. The daily files reach `main` through one pull request, made and merged by the repository's own **daily app** (a GitHub App installed only on this repository, allowed only contents and pull requests). Its private key is a secret of the **daily-publish** environment, which GitHub lets only `main`'s workflow runs use. The Action runs five jobs, each on its own runner with only what it needs (`tools/daily-pr.mjs` does each step):

| Job | Holds | Does |
|---|---|---|
| generate | `SUPABASE_DB_URL` (in the build step and the day boundary check), `GEMINI_API_KEY` (in the build step only); read-only token | builds the files exactly as before; checks, read-only, that the live database still starts the game's day at 00:00 UTC ([below](#the-day-boundary)); checks what changed under `data/`: only `data/daily/<day>.json`, added or updated, each valid, and no answers in today's or a later day's file; hands only those files on (a workflow artifact kept for one day; nothing in it that won't be public anyway) |
| publish | in the daily-publish environment: the daily app's token (contents and pull requests, this repository only, revoked when the job ends); no database or Gemini secret; its own workflow token reads only (contents, and Actions for the environment's rules) | checks the files again, then checks the daily-publish environment still lets only `main` use the key, with no bypass, before the token exists; puts the files, and any still waiting in an open daily pull request (unless `main` has changed them since), in one commit on top of `main` on the `automation/daily-questions` branch; opens or updates its one pull request, or closes it when `main` already has everything. Runs only from `main`'s own workflow |
| verify | read-only token | checks the exact commit itself: the pull request is the daily app's, from that branch, still at that commit, which is one commit on `main` changing only day files (plain files, every one valid); then waits up to 25 minutes for the **Backup safety checks** to pass on that commit ([how they're trusted](#how-the-checks-are-trusted)) |
| merge | in the daily-publish environment again: the environment check, then the daily app's token | squash-merges the pull request only if its head is still that commit (GitHub refuses otherwise) |
| pages | read-only token | checks the merge commit is on `main` and changes only day files, then waits up to 10 minutes for GitHub Pages to publish it |

Any failed check stops the run there; GitHub emails the failure. Nothing is ever merged on a failure or a timeout.

| What went wrong | What happens | What to do |
|---|---|---|
| Generation failed (database down, a day it couldn't fill) | nothing is handed on or published; an open daily pull request is left as it is | nothing: the next run tries again, or re-run it |
| No database (`SUPABASE_DB_URL` unset) | the original generator runs as before, then the day boundary check stops the run: "No database … nothing is published" | set the secret ([setup.md](setup.md)); the daily files come only from the database |
| The live day boundary isn't 00:00 UTC, or can't be read | the run stops after generation; nothing is published | see [the day boundary](#the-day-boundary) |
| A file breaks the rules (answers before their day is over, a file outside `data/daily`, invalid JSON, anything not written exactly as the generator writes it) | the run stops before any token is made | find out why the generator wrote it |
| The app isn't set up, or its key is wrong | the publish job stops; nothing is published | set it up (below) |
| The daily-publish environment is missing, lets another branch or tag use it, or lets administrators bypass it | publish and merge stop before any token is made | fix the environment (step 5 below) |
| The safety checks fail, or don't finish in 25 minutes | the pull request stays open, unmerged | read the check's log; the next run rebuilds the same pull request on `main` and tries again |
| GitHub lists fewer files, runs or jobs than there are (its file list cut short, a count that doesn't add up) | the step stops; nothing is merged | re-run; if it keeps happening, the change is too big to check and should be made by hand |
| Someone changed the daily branch or opened another daily pull request | publish and verify refuse it | close that pull request by hand; the next run starts the branch again from `main` |
| The merge is refused (the branch moved, a conflict, the ruleset) | nothing is merged | the next run rebuilds and retries |
| GitHub Pages fails, or doesn't publish in 10 minutes | `main` has the files; the run fails to say so | see the Pages build in the repository's **Actions** tab |
| Two runs at once | they take turns (one concurrency group); the second finds the files on `main` already, or the same pull request at the same commit, and opens nothing new | nothing |

A run is scheduled for 00:07 UTC, but GitHub starts scheduled runs late: in December 2026 they started between 06:56 and 14:36 UTC. Yesterday's answers reach the site only then, as before. Once a run starts, the files are on the site within about ten minutes: generation 2–4 minutes, the safety checks about 2, Pages under a minute. The game plays today's daily through the server, so the files matter only offline.

#### How the checks are trusted

Only one check lets the merge go on: the **Backup safety checks** job of the run of `.github/workflows/backup-checks.yml` that GitHub made for this pull request into `main`, from this repository, on exactly the commit the publish job made. Verify finds that workflow run first, then its one job of that name, then that job's own check, which must belong to the run's check suite. A check of the same name from anywhere else doesn't count: another workflow, a run by hand (`workflow_dispatch`), another pull request or base branch, a fork, or a check made through the API (it has no job behind it). If the latest such run didn't pass, nothing is merged, whatever else passed.

The pull request can't change that check. Verify works out what the commit changes from the full file lists of the commit and its parent, not from GitHub's comparison (which lists at most 300 files and doesn't say when it stops), and the two must agree; a list GitHub cuts short stops it. If anything outside `data/daily/<day>.json` changes, or a day file isn't a plain file, nothing is merged. So the workflow, its tests and the tools they run are `main`'s own. The app can't change workflows either: it has no **Workflows** permission, so GitHub refuses any push of a file under `.github/workflows`. The merge names the checked commit, so GitHub refuses it if the branch has moved since.

#### The day boundary

The rules that let a day's file carry its answers count a day as over at 00:00 UTC. The scheduler and the server's answer check start the game's day at `reset_utc_hour` in the database's `scoring_config` row `daily`. The migration sets that to 0, and the dashboard can't change it, but SQL can. With any other hour, the publisher could let a day's answers out while players can still answer it. So each run reads the hour from the live database in a read-only transaction, the same way the scheduler reads it (`tools/check-day-boundary.mjs`), and stops unless it is 0.

To look at it yourself, either:

- open the dashboard's **Game settings**: it reads the live value and says "a new day at 00:00 UTC"; or
- in the Supabase dashboard's **SQL Editor**, run this. It only reads, and the read-only transaction refuses any change:

  ```sql
  begin transaction read only;
  select value->'reset_utc_hour' as reset_utc_hour from scoring_config where key = 'daily';
  rollback;
  ```

  `0` (or no row, or no such field, which the scheduler reads as 0) is what the publisher expects.

The run logs only narrow it down: the scheduler's first line names the day it takes as today, and the earliest run that used the database, at 06:56 UTC on 6 December 2026, took that date. So the hour was then 6 or less.

**Setting up the daily app** (once, by the repository's owner):

1. On GitHub, open your account's **Settings → Developer settings → GitHub Apps → New GitHub App**. Give it a name of your own, the repository's address as its homepage, and untick **Webhook → Active**.
2. Under **Repository permissions** set **Contents** and **Pull requests** to **Read and write**, and leave everything else at **No access**, **Workflows** included (GitHub adds **Metadata: Read-only** itself). No organisation or account permissions, no events. Under **Where can this GitHub App be installed?** choose **Only on this account**. Create it, and note its **Client ID**.
3. On the app's page, **Generate a private key**; your browser downloads a `.pem` file.
4. **Install App** on your account, choosing **Only select repositories** and this repository alone.
5. Create the environment before anything uses it. If a run names an environment that doesn't exist, GitHub makes it with no rules. In the repository, **Settings → Environments → New environment**, named exactly `daily-publish`:
   - **Deployment branches and tags**: **Selected branches and tags**, then **Add deployment branch or tag rule**, ref type **Branch**, pattern `main`. Add no other rule, and no tag rule.
   - Untick **Allow administrators to bypass configured protection rules**.
   - Add no required reviewers or wait timer: the run is unattended, and would wait for them.
   - **Environment secrets → Add environment secret**: `DAILY_APP_PRIVATE_KEY`, with the whole `.pem` file.
   - **Environment variables → Add environment variable**: `DAILY_APP_CLIENT_ID`, with the Client ID. It isn't secret; a repository variable of that name works too.

   Then delete the downloaded file. The app can make a new key at any time, and old ones can be deleted on its page. Don't also add `DAILY_APP_PRIVATE_KEY` under **Settings → Secrets and variables → Actions** (the repository's own secrets): those reach every workflow on every branch. If it is there, delete it. Each run of publish and merge checks the environment (`tools/daily-pr.mjs environment`) and stops before making a token unless it is set up exactly this way.
6. Leave the app off every ruleset's bypass list. Leave **Settings → Actions → General → Allow GitHub Actions to create and approve pull requests** off; nothing here needs it.
7. Run **Daily questions** by hand from the **Actions** tab, on `main`, and check:
   - the day boundary step says 00:00 UTC;
   - both environment checks pass;
   - a pull request from the app's bot changes only `data/daily` files;
   - the Backup safety checks pass on it;
   - the merge succeeds, and the pages job finds the published build.

   Each publish and merge job also shows a deployment to daily-publish in the repository's **Environments**; that is GitHub's record of the job using the environment, and deploys nothing.
8. Then make `main`'s ruleset require it: **Require a pull request before merging** (no approvals needed), and **Require status checks to pass** with **Backup safety checks**, its source set to **GitHub Actions**. Leave nobody on the bypass list. From then on GitHub itself refuses any push to `main`, the app's included, and any merge before the check passes. Requiring branches to be up to date isn't needed for the daily pull request, which is rebuilt on `main` every run. With it on, a merge into `main` while the check runs makes that run's merge fail, and the next run retries.
