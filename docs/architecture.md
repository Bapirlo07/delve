# Delve question engine: architecture

## What exists today

| Part | Where | Notes |
|---|---|---|
| Game client | `index.html`, `js/`, `css/` | Static site on GitHub Pages. The daily delve is played through the `daily` server function (anonymous sign-in in `js/online.js`) when today's challenge is locked, and in the browser otherwise; practice always runs in the browser. |
| Question bank | `js/questions.js` | 28 hand-ranked prompts. Used offline and as fallback. |
| Daily files | `data/daily/*.json`, `data/pool.json` | Built once a day by `.github/workflows/daily-questions.yml` from Wikidata (rarity from Wikipedia page views) and optionally Gemini. |
| Backend | `supabase/`, `engine/` | Supabase Postgres (migrations), Edge Functions for Raid and the admin dashboard, shared engine modules. See below. |

Kept as they are: the dungeon renderer, game flow, offline play, the built-in bank and the daily Action. The engine adds a backend; the game keeps working without it.

## Target design

```
                 GitHub Pages (static game)
                 ├─ offline / practice: built-in bank + data/*.json   (unchanged)
                 └─ online: calls Supabase
                                   │
 Supabase ─────────────────────────┼──────────────────────────────────────────────
   Postgres  (supabase/migrations) │   Edge Functions (Deno)        Realtime
   ├─ question bank                ├─► daily      GET today's 7 prompts (no answers)
   ├─ answers + aliases            ├─► submit     validate + score with the locked scoring
   ├─ submissions + statistics     ├─► raid       create / join / start / submit
   ├─ daily challenges (locked)    ├─► admin      question management (admins only)
   ├─ raid rooms / rounds          └─► jobs       Wikidata import, Gemini batches, rarity,
   └─ review queue, AI jobs, audit                scheduler (run by cron, never during play)

 engine/   plain ES modules shared by Edge Functions, tools and tests:
   normalize · question-bank · validate · rarity · scheduler · raid
```

Principles:

- **Postgres is the source of truth.** Answers live in their own rows; one indexed lookup validates an answer.
- **Pure logic in `engine/`.** Normalisation, matching, rarity maths and scheduling are plain functions with a small database adapter, so the same code runs in Edge Functions, local tools and tests.
- **Nothing external during a round.** Wikidata, Wikipedia and Gemini are only called by background jobs. Validation and scoring read local tables.
- **AI never judges a live answer.** Gemini only proposes question ideas, which must pass checks and an admin before use.
- **Answers stay on the server for ranked play.** The daily endpoint sends prompt text only. Answers and rarest finds come back after a player submits.
- **Scoring is locked per challenge.** When a daily challenge is created, each question's answer-to-tier table is snapshotted, so everyone that day is scored identically.

## Data model (Milestone 1)

| Table | Purpose |
|---|---|
| `categories` | Extendable list (geography, science, …). New categories are rows, not code. |
| `questions` | Text, category, difficulty, status, usage counters, answer diversity. |
| `question_relations` | Duplicate / variant / overlapping-answer links between questions. |
| `question_sources` | Where answers came from: SPARQL query, dataset URL, licence, attribution. |
| `accepted_answers` | One row per distinct correct answer (canonical name, Wikidata entity ID, source, provisional tier). |
| `answer_aliases` | Every accepted written form, including the canonical one: alternative names, spellings, abbreviations, plurals. Unique per question, so one typed form can never map to two answers. |
| `scoring_config` | Tier thresholds, points, Lone Find bonus, cooldowns, minimum sample sizes. Tunable without code changes. |
| `question_usage` | Every appearance of a question (daily, raid, practice). |
| `player_submissions` | Every typed answer with its normalised form, matched answer, outcome and points. |
| `answer_statistics` | Distinct players per answer, per question, over a rolling window. |
| `rarity_snapshots` | History of computed rarity distributions. |
| `daily_challenges`, `daily_challenge_questions` | The 7 prompts per UTC day, with the locked scoring table. |
| `raid_rooms`, `raid_participants`, `raid_rounds` | Raid Mode state. Raid answers go into `player_submissions`. |
| `question_review_queue` | Generated questions awaiting approval, and unrecognised player answers. |
| `ai_content_jobs` | Gemini batches: parameters, model, result, errors. |
| `admin_actions` | Audit log of every admin change. |
| `profiles` | Player and admin roles (linked to Supabase Auth users). |

Question workflow: `pending → reviewing → approved → published`, plus `rejected` and `archived`. Only `approved` and `published` questions can be scheduled. A trigger enforces the allowed transitions.

Row-level security is on for every table. Anonymous users can read categories and the text of published questions only. Answers, submissions and statistics are read and written by Edge Functions using the service role, or by admins.

## Milestones

1. **Done.** Database schema, migrations and the question management module, seeded from the existing bank. Tests run on real Postgres (PGlite).
2. **Done.** Wikidata import into the database: entity IDs, aliases, source and licence (Wikidata is CC0), caching, retries and rate limits.
3. **Done.** Answer validation: normalisation, exact and alias matching, outcomes (correct, incorrect, duplicate, unrecognised), review queue. No automatic fuzzy acceptance.
4. **Done.** Rarity: distinct-player counts, rolling window, Bayesian smoothing toward the provisional tier, minimum samples, snapshots.
5. **Done.** Daily scheduler: 7 approved questions per UTC day, 30-day cooldown, category rotation, difficulty balance, answer-overlap checks, generated ahead and locked.
6. **Done.** Gemini batches through a server function: JSON schema, validation, duplicate checks, review queue.
7. **Done.** Raid Mode: rooms, synchronised rounds, server timer, Lone Find bonus on canonical answers, reconnects. The game's Raid screens come once a Supabase project exists.
8. **Done.** Admin dashboard (`admin.html`): browse, edit, approve, review unrecognised answers, trigger jobs, import and export.
9. **Done.** Load tests, backups, rate limits and full documentation: [api.md](api.md), [operations.md](operations.md), [testing.md](testing.md).

## Testing

`deno task test` runs every test against a fresh in-memory Postgres (PGlite) with the real migrations applied. A small stub stands in for Supabase's `auth` schema.

## Answer validation (Milestone 3)

`engine/match.js` is shared by the server and the game in the browser, so both judge answers the same way.

1. **Clean:** control characters are removed and spaces squeezed. Anything over 80 characters is refused.
2. **Normalise** (`engine/normalize.js`): case, accents, punctuation, "&" and "and", "Saint" and "St", "Mount" and "Mt", a leading "the". "+" and "#" become "plus" and "sharp", so C, C++ and C# stay different.
3. **Exact lookup** against every stored form of every answer: canonical names, alternative names, spellings, abbreviations and surnames.
4. **Singular:** a typed plural may match a stored singular ("Beagles" for "Beagle"). Never the reverse, which would let typos through ("Venu" for "Venus"). Questions can switch this off (`questions.match_plurals`).
5. **No match scores nothing.** Near misses are never accepted.

Outcomes stored in `player_submissions`:

| Outcome | When |
|---|---|
| `correct` | Matched an active answer. Points come from its tier (or the challenge's locked scoring). |
| `incorrect` | No match, and nothing suggests it might be valid. |
| `unrecognised` | No match, but it is close to a known answer, matches an answer still waiting for review, or several different players typed it. It goes to the review queue. |
| `duplicate` | The player already answered this daily prompt or Raid round. Their first answer stands. |
| `timeout` | No answer before the candle went out. |

Before any lookup, the server checks the prompt is really in play for that player: a daily answer must be for a question in today's (UTC) challenge, and a Raid answer must be for that round's question, from a player in the room, while the round is open (plus a 2-second grace for network delay, configurable). The server never trusts a question id on its own.

Answers without a tier score the configured `default_tier` (Silver). A locked scoring table overrides tiers, but only with valid tiers 0–3.

Lone Finds are counted with `raidRoundAnswers()` once a Raid round is in, per answer rather than per spelling, so the result never depends on who answered first.

Admins resolve unrecognised answers (`engine/review.js`): accept as a spelling of an existing answer, accept as a new answer with a tier, or reject. Accepting re-labels earlier submissions of that text as correct, so rarity statistics include them; points already awarded don't change. Rejected text is not raised again for that question.

## Rarity (Milestone 4)

`engine/rarity.js` turns real answers into tiers. All the numbers below live in `scoring_config` and can be tuned without code changes.

- **Who counts:** each player counts once per question, by their first correct daily or Raid answer in the last `rarity.window_days` (90) days. Practice answers are unlimited, so they never count. Answers that have been switched off are left out of the total. Spelling variants are already the same answer. Repeating an answer, or cycling through every answer in practice, can't move the numbers.
- **Smoothing:** each answer's share is blended with what its provisional tier expects (`rarity.prior_weights`, strength `rarity.prior_strength` = 25 players). Small samples lean on the provisional tiers; large ones follow the players.
- **Minimum sample:** below `rarity.min_players` (40) players, the provisional tiers stand unchanged.
- **Tiers:** a smoothed share of at least 10% is Copper, 3% Silver, 1% Gold, and anything less is Relic (`tiers.share_at_least`). Points per tier come from `tiers.points` and are capped at 100, so 7 prompts can never exceed 700 steps.
- **History:** every calculation is saved in `rarity_snapshots`, and the current per-answer counts in `answer_statistics`. `deno task refresh-rarity` (run nightly by the Rarity refresh Action) refreshes all playable questions.
- **Locked scoring:** `lockDailyScoring()` freezes the tiers and points of every prompt in a daily challenge before it starts, and daily answers are refused until it is locked. `lockRaidRoundScoring()` does the same for a Raid round using the whole player population, never just the room. Later changes to rarity or points don't affect a locked challenge or round.
- **Practice** scores against the latest snapshot, or the provisional tiers if there is none yet.

## Daily scheduler (Milestone 5)

`engine/scheduler.js` builds each day's challenge from approved questions. Settings are in `scoring_config` under `daily`.

- **Day boundary:** UTC, shifted by `reset_utc_hour` (0). Answer checking uses the same boundary.
- **Questions per day:** `questions` (7), never repeated within the day.
- **Cooldown:** a question isn't used within `cooldown_days` (30) of another day it's on. Duplicates and overlapping answer sets share that cooldown and never share a day. Close variants wait `variant_cooldown_days` (14).
- **Variety:** at most `max_per_category` (2) per category, and categories used yesterday are picked last. The day aims for `difficulty_mix` (2 easy, 3 medium, 2 hard).
- **Freshness:** never-used questions come first, then those furthest from any other day they're on, before or after. A question already scheduled for an upcoming day counts as just used. Ties are broken by the date and each question's id, so a day can always be rebuilt the same way.
- **Fallback:** when the bank can't meet every rule, the rules relax in this order: difficulty mix, category limit, variant cooldown, cooldown, Raid cooldown. Each day records what was relaxed in `daily_challenges.selection`. Unapproved questions are never used. If even that can't fill a day, nothing is created and the job reports how many more approved questions are needed.
- **Ahead of time:** `scheduleAhead` creates today and the next `days_ahead` (3) days. A day that already exists is never changed. `lockDue` locks scoring for every day up to tomorrow.
- **Same for everyone:** one row per day. `getDailyChallenge` returns prompt texts only.
- **Static game:** once `SUPABASE_DB_URL` is set, the daily Action runs `deno task schedule-daily` instead of the Wikidata generator. It writes `data/daily/<day>.json` for each locked day. These files are public, so a day's answers only go in once the day is over: today's and upcoming files list the prompts alone, and each is rewritten with its answers the day after. Online, the game plays the day through the `daily` function; offline on those days it plays the built-in bank. Files the old generator left are replaced. A day that can't be filled is reported, and the other days are still scheduled, locked and written. Ticking "rebuild" rewrites every file from the database. In this mode the daily AI prompts stop until Milestone 6 adds Gemini batches to the question bank.
- **Practice:** `practicePicks` gives a player questions they haven't answered, unseen ones first.

With the starting bank (28 approved questions, none marked hard), the difficulty mix can't be met, and the cooldown must relax from day 5. Approving the Wikidata questions waiting for review, and Milestone 6's Gemini batches, are what fix that.

## AI question batches (Milestone 6)

`engine/ai-generation.js` asks Gemini (`engine/gemini.js`, plain REST, server-side only) for new questions in batches. AI never decides whether a live answer is correct, and nothing it writes is played without an admin's approval.

1. **Category:** the one with the fewest playable questions, unless a batch names one.
2. **Prompt:** asks for open-ended "Name a ..." prompts with tiered answers as JSON matching a schema, and lists existing questions in that category so they aren't repeated.
3. **Checks:** each idea is rejected if it has fewer than `ai.min_answers` (30) answers, an empty tier, opinion wording ("best", "favourite"...), time-sensitive wording ("current", "this year", recent years), doesn't start with "Name", or duplicates an existing question or another idea in the batch (by wording or answer set). Repeated answers are removed, and an unknown category or difficulty falls back with a warning.
4. **Wikidata cross-check:** if Gemini suggests a Wikidata query (a plain `?item` pattern only), the answers are checked against it. The share confirmed is shown to the reviewer, with a warning under 50%.
5. **Review:** questions that pass are created as `pending`, with their source (`ai`, model, job) and a `generated_question` review item listing warnings and the cross-check.
6. **Jobs:** each batch is an `ai_content_jobs` row: queued, running, then succeeded or failed, with the model, created and rejected questions, and errors. `queueBatch()` lets the admin dashboard queue one.
7. **Running:** `deno task generate-questions` runs queued batches, then one new batch. The **AI question batches** Action does this weekly, or by hand with a category, a count, or a **dry run** that works without a database. `ai.enabled = false` turns it all off, and a missing key or a Gemini outage fails the job without affecting the game.

## Question checker

`engine/checker.js` is a bot that goes through what waits for review and leaves a verdict with its reasons on each item (table `bot_checks`), so an editor can decide quickly. The **Question checker** Action runs it every day (`deno task check-questions`), or by hand for one part or as a dry run. Every run is a `checker_runs` row; a run asked for from the dashboard waits there until the Action's hourly look picks it up.

1. **Unrecognised answers:** each typed answer is judged a spelling of a known answer, a missing correct answer, wrong, or nonsense. A rule finds answers one or two letters off exactly one known answer; Gemini (if `GEMINI_API_KEY` is set) judges every answer against the question and its answer list.
2. **Waiting questions:** every pending or reviewing question (AI-made, imported or typed in) gets rule checks (enough answers, all four tiers used, answers still switched off) and a Gemini fact-check: wrong, doubtful and missing answers, odd tiers, unclear or time-sensitive wording. Problems the rules find always make the verdict "needs fixing first".
3. **Live question health:** live questions where few answers are correct, many answers don't match, most players give the same answer, or an unrecognised answer typed by several different players (`checker.missed_answer_players`, 5) are reported under **Review → Live problems**. A report an editor dismissed isn't raised again unless the problems change (a different missed answer counts as a change); a report whose problems go away is closed. Sending a question back for review is refused while it's in today's or an upcoming daily challenge, or still to come in a Raid in progress (one idle for `raid.idle_minutes` doesn't count), since players would get an error when they reach it.
4. **What it does by itself** (each switchable in `scoring_config` `checker`): accepts a spelling only when the rule and a high-confidence AI point at the same answer (`auto_spelling`); rejects typed answers that are clearly no attempt: no letters or digits, one letter repeated, a run of keyboard keys (`auto_nonsense`); rejects a waiting question that duplicates a live one and has no more answers than it (`auto_duplicates`). It never approves a question and never takes a live one out of play. Everything else waits for an editor.
5. **Safety:** AI output is untrusted: verdicts about items it wasn't asked about, or naming answers that aren't on the question, are dropped. An answer or question the AI gives no verdict for still gets the rules' verdict and is asked about again on up to 3 runs, after new items, so it can't take the whole run's budget (`checker.max_items`, 40); a run where the AI can't be reached doesn't count as a try. Everything checked without an AI key gets an AI check once a key is set; an AI verdict is never replaced by a rules-only one. Items never checked are read first, so a backlog of checked items nobody has resolved can't hide new ones. Each target is only checked again when what the verdict was based on changes. Every run is logged in the activity log; without an AI key only the rule checks run. `checker.enabled = false` turns it off.

## Raid Mode (Milestone 7)

`engine/raid.js` runs Raids on the server; `supabase/functions/raid` is the function the game calls (through `engine/raid-api.js`, which the tests exercise directly). Players sign in to Supabase, anonymously if they like, and are known only by that user id.

1. **Rooms:** the host creates a room and gets a four-letter code (no I or O). Up to `raid.max_players` (8) join with a name (unique in the room) and a hero. The room row is locked while joining, so two players can't take the last place. A player is in one Raid at a time.
2. **Start:** only the host can start, with at least `raid.min_players` (2). All the Raid's questions are chosen then: approved only, never a prompt of today's or tomorrow's daily challenge (a Raid's reveal shows answers) and prompts of later scheduled days only if nothing else is left (the furthest day first), no two related (duplicate, variant or overlapping answers), at most two per category if the bank allows, the ones the room has seen least first, played easiest first. The rules (rounds, timer, bonus, grace, countdown, reveal time) are copied into the room, so changing the config never alters a Raid in progress.
3. **Rounds:** each round gets a start time `countdown_seconds` (3) ahead and an end time 25 seconds after that, both from the server clock. Every player sees the same prompt and times, plus the server's clock to correct their own. Scoring is locked from the whole player population as the round opens, never from the room's answers.
4. **Answers:** the same validation as daily play: one answer per player per round (a second one, even sent at the same moment, is a duplicate and scores nothing), only from players in the room, only while the round is open plus `grace_seconds` (2). The question comes from the round, never from the request.
5. **Reveal:** a round closes once every player still in the room has answered, or when its time plus grace runs out. Players who didn't answer get a timeout. Answers are then grouped by canonical answer, so two spellings of one answer are one answer, and an answer only one player gave earns the **Lone Find** bonus (`lone_find_bonus`, 15), stored apart from the rarity points. With only one player left in a round there is no bonus. Results show every player's answer, points and bonus; other players' wrong answers are never shown.
6. **Next round:** after `reveal_seconds` (8) the next round opens, until the last (at most 7 rounds, so never more than 700 steps). Bonus points are counted separately from depth.
7. **No server loop:** each player's game sends `tick` every second or two. Whichever arrives first moves the Raid on; row locks make it safe for all of them to try. Closing a round waits for any answer still being stored, and no answer can be stored after it.
8. **Disconnects:** a player whose game stops ticking for `stale_seconds` (15) shows as disconnected but stays in the Raid: rounds wait for their timer, and their missed rounds are timeouts. Rejoining with the code puts them back with their points. A player who leaves mid-Raid stays in the results; the host role passes on; a room everyone leaves is closed. Lobbies none of their players has checked in on for `lobby_minutes` (10) and Raids idle for `idle_minutes` (15) are closed, freeing their codes.
9. **Access:** players can read their own room and its players, and nothing else; the room table is in Supabase Realtime, so games can watch its `version` and fetch the new state when it changes. The Raid's question list is in its own table players can't read, so no prompt is seen before its round. Prompts, answers and scoring only come through the function.
10. **Daily challenges:** a question played in a Raid isn't put in a daily challenge for `daily.raid_cooldown_days` (7), since the Raid showed its answers. It is the last rule to give way if the bank can't fill a day otherwise, after the 30-day cooldown. Raids and the scheduler take the same lock while choosing, so they never pick at the same moment.


**Lives.** The host chooses 1 to 5 lives in the lobby (`raid.lives`, 3 by default); the number is fixed when the Raid starts and copied to every player (`raid_participants.lives_left`). A round in which a player scores nothing (a wrong answer or no answer) costs a life. A player with no lives left can't answer (`out_of_lives`), rounds don't wait for them and they get no timeout, and they keep the steps they have. When nobody has a life left, the Raid finishes after that round's reveal.

**The Raid screens** (`js/raid.js`) are the game's side: the entrance (name, one of four heroes, host or join with a four-letter code; a shared `?raid=CODE` link fills the code in), the lobby (code tiles, the party's eight seats, the rules, Start for the host), the round (the candle burns on the server's clock, corrected for the device's; a lit torch shows who has answered, never what), the reveal (everyone's results, Lone Finds, a countdown to the next round and the standings) and the final table (a podium and steps plus Lone Finds). While in a room the game sends `tick` every 1.2 seconds and draws whatever state comes back; the hero descends by the player's own points after each reveal. The room is remembered on the device, so a player who reloads or loses the connection can rejoin with **Back to Raid**. Every name and answer on screen comes from other players, so it is always set as text, never as HTML. `deno task game-dev` serves the raid function too: open `http://127.0.0.1:8788/` and `http://localhost:8788/` to play as two players on one computer.
## Admin dashboard (Milestone 8)

`admin.html` (with `js/admin.js` and `css/admin.css`) is a separate page on the same site; the game never links to it. It signs in with a Supabase email link and talks only to `supabase/functions/admin`, which hands each request to `engine/admin-api.js`. The role comes from `profiles.role` in the database on every request, never from the page.

| Role | Can |
|---|---|
| player | Nothing. Every request is refused the same way, so the dashboard reveals nothing. |
| editor | Browse, search and filter questions; see answers, sources, usage and answer popularity; add and edit questions, answers and spellings; move questions through pending → reviewing → approved → published (or reject, archive); review AI questions, unrecognised player answers and Wikidata changes; see insights, AI batches and the activity log; export. |
| admin | Everything an editor can, plus delete questions (only ones never played), import datasets, queue AI batches, start question checker runs and change the checker's settings. |

What each section does:

- **Overview:** questions by status and category, open review items, the next daily challenges and the latest AI batches.
- **Questions:** search by text, filter by category, difficulty and status. A question's page shows its status buttons (only the moves the database allows), usage (daily, Raid, answers typed, correct rate), every answer with its tier, spellings and how many players gave it, the commonest answers that didn't match, its sources, similar questions and its history. Editing the wording or category of a live question sends it back for review.
- **Review:** AI questions (approve or reject, with the checks' warnings and the Wikidata confirmation rate), unrecognised player answers (accept as a spelling of a close answer, as a new answer with a tier, or reject for good), Wikidata changes to live questions (tick which new answers, spellings and tier changes to apply), and live problems the question checker reported (send the question back for review or dismiss). Each item shows the question checker's verdict, and a question's page shows its verdict too.
- **Insights:** questions that need work, with reasons (few answers, answers in only one or two tiers, mostly wrong answers, many unmatched answers, most players giving the same answer, AI warnings); the most played questions; live questions that repeat each other.
- **Checker:** the question checker's page: whether it's on, its last run, the verdicts waiting in Review, everything it did by itself (with **Undo** for answers and duplicate questions it rejected; an undone item isn't touched again), its settings (on/off, each automatic action, items per run, players before a missed answer is reported) and recent runs. **Run now** queues a run; the Action looks for one every hour, since a run takes longer than the admin function may. A queued run that hasn't started after 3 hours is marked failed, and no run starts while another is going. Admins change settings and start runs; editors can look and undo.
- **AI batches:** queue a batch for a category. The **AI question batches** Action now also runs hourly for queued batches only, so a queued batch runs within the hour.
- **Import & export:** export questions as JSON (the same format imports). Import a verified dataset (up to 500 questions, with where it comes from, licence and attribution); every imported question is created in reviewing.
- **Activity:** every change made from the dashboard, with who made it (`admin_actions`).

Everything the page shows is built from text nodes, never HTML strings, since answers, players' typing and AI output are untrusted. `deno task admin-dev` runs the dashboard locally against an in-memory copy of the starting questions, signed in as an admin (or `--editor`), with no Supabase project; `--checker` runs the question checker's rule checks first.

