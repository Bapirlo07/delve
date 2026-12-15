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
cd /tmp/delve-rollback && npx supabase@latest functions deploy daily --use-api --no-verify-jwt
cd - && git worktree remove /tmp/delve-rollback
```

The same works for `raid` and `admin`. Check the migrations first: an earlier function must still work with the tables as they are now, or the migrations that came with the change must be undone by hand. To return, deploy the current version again from your checkout.

For example, the daily's rarest answers are held until the day is over (`engine/daily-api.js`). Deploying the version before that change makes `submit` send three of the day's rarest answers with every answer again; it needs no change to the database. Games that already have "Yesterday's rarest answers" then show the answers in the reveal again, and the dialog says they couldn't be fetched, because the earlier function has no `rarest` action.

## Backups

**Question bank (automatic).** The **Question bank backup** Action runs every Sunday and keeps a JSON file of the bank as a workflow artifact for 90 days. It covers categories, settings, questions, related-question links, sources, answers, spellings, past daily challenges and their usage history.

It leaves out player data, who created and approved each question, editors' notes, and challenges that haven't happened yet (they would show upcoming prompts and answers). On a public repository, workflow artifacts can be downloaded by anyone signed in to GitHub. That's why the backup leaves both of those out. It does include questions still waiting for review.

```bash
deno task backup                          # back up now (needs SUPABASE_DB_URL)
deno task backup --restore delve-content.json
deno task backup --local                  # a dry run on the starting questions
```

To restore, create a fresh project, run `npx supabase db push`, then `deno task backup --restore <file>`. Restoring twice adds nothing; settings take the backed-up values. If the project's categories are numbered differently from the backup's, the restore stops without changing anything, so questions can't end up in the wrong category.

**Everything else (by hand, kept private).** Player profiles, answers, statistics, Raids, review items and the admin log aren't in that backup. On a paid Supabase plan the daily backups cover them. On the free plan, take a full dump now and then and keep it somewhere private, never in the repository:

```bash
pg_dump "<connection string>" --format=custom --no-owner --file delve-full-$(date +%F).dump
pg_restore --no-owner --dbname "<new connection string>" delve-full-<date>.dump
```

## Scheduled jobs

| Action | When | What |
|---|---|---|
| Daily questions | every day | schedules and locks upcoming days, writes the daily files (or uses Wikidata and Gemini directly without a database) |
| Rarity refresh | every night | in this order: brings stored answer forms and question text in line with the current normalisation (`refreshStoredForms`; a form that would now read like another answer's is left alone and listed in the run's log for an editor); cleans up old player data: answer text after 90 days, endless answers altogether after 90 days, Raid names a day after the Raid, Supabase Auth's sign-in log after 30 days (`engine/privacy.js`); clears old rate-limit counters; recomputes rarity from players' answers; and works out every question's related questions again (`refreshRelations`), for at most 15 minutes, leaving the rest for the next night. Each part runs even if another fails; any failure fails the run |
| Wikidata import | every Monday | adds new Wikidata lists as questions waiting for review and refreshes the others; changes to live questions wait for review. Lists never tried go first, then the one tried longest ago; after 90 minutes it starts no new list, and those left go first the next time. A list that can't be imported, for example one that has lost a well-known answer, is skipped: the run shows a warning saying which and why, and the dashboard lists it under **Activity**. A list whose question was deleted is left out |
| AI question batches | Wednesdays; every day at 04:30 UTC when the bank is falling behind the daily; hourly for batches queued from the dashboard | asks Gemini for new questions, which wait for review. The daily run only asks when the questions in play and those waiting can't cover 40 days of dailies (`ai.top_up_days`), and for no more than are missing (`engine/ai-generation.js`, `topUpBank`) |
| Question checker | every day at 05:30 UTC, hourly for a run asked for from the dashboard, and at once when **Run now** starts it | leaves a verdict on unrecognised answers, waiting questions and live questions (`engine/checker.js`); compares tiers with Wikipedia page views; asks Gemini which questions players would take for repeats, so the daily keeps them apart (`engine/repeats.js`). The daily run, and a run that Run now started, wait for a run that is going, up to ten minutes; the hourly look doesn't wait. A run that Run now started only does the run that was asked for (`--queued-only --wait`) |
| Question bank backup | every Sunday | the backup above |

Each does nothing until its secrets are set, and can be started by hand from the **Actions** tab.
