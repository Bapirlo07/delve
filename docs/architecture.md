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
7. **Done.** Raid Mode: rooms, turns around one campfire on a shared server clock, hearts, Lone Find bonus on canonical answers, reconnects, and the game's Raid screens.
8. **Done.** Admin dashboard (`admin.html`): browse, edit, approve, review unrecognised answers, trigger jobs, import and export.
9. **Done.** Load tests, backups, rate limits and full documentation: [api.md](api.md), [operations.md](operations.md), [testing.md](testing.md).

## Testing

`deno task test` runs every test against a fresh in-memory Postgres (PGlite) with the real migrations applied. A small stub stands in for Supabase's `auth` schema.

## Answer validation (Milestone 3)

`engine/match.js` is shared by the server and the game in the browser, so both judge answers the same way.

1. **Clean:** control characters are removed and spaces squeezed. Anything over 80 characters is refused.
2. **Normalise** (`engine/normalize.js`): case, accents, punctuation, "&" and "and", "Saint" and "St", "Mount" and "Mt", a leading "the". "+" and "#" become "plus" and "sharp", so C, C++ and C# stay different.
3. **Exact lookup** against every stored form of every answer: canonical names, alternative names, spellings, abbreviations and surnames.
4. **Singular:** a typed plural may match a stored singular ("Beagles" for "Beagle"). Never the reverse. Questions can switch this off (`questions.match_plurals`).
5. **Close spelling:** a text that is a close spelling of exactly one answer counts as that answer, with its full points ("Neptun", "Jupitor", "Untied Kingdom", "Missisipi"). The rules, in `closeSpelling()`, are there to keep a different real thing from passing as a misspelling:
   - **Few slips for the length.** None under five letters, one up to eight, two from nine; the shorter of the typed text and the stored form decides. A slip is a wrong, missing or extra letter, or two neighbours swapped. Doubled letters got wrong are one slip however often ("Cincinatti").
   - **The first letter is right.** "Zambia" is not "Gambia".
   - **Numbers are exact.** "Henry VII" is not "Henry VIII", "Apollo 12" is not "Apollo 11".
   - **One answer only.** "Nigera" is one slip from Niger and from Nigeria, so it is neither. An answer waiting for review counts as a rival and is never the one chosen.
   - **Not an answer elsewhere.** A text that is, as typed, an answer to another question ("Ireland" for a question whose answer is Iceland) is what the player meant. The server asks the whole bank, leaving out misspellings stored for other answers; the game without a server asks the built-in questions.
   - **Not rejected.** Text an admin marked "Not correct" for that question is never counted.

   A counted spelling is saved for review like an unrecognised answer, marked as counted. Adding it as a spelling makes it an exact match from then on; "Not correct" stops it being counted. `scoring_config` `validation.accept_spellings: false` switches the whole step off.
6. **No match scores nothing.**

Outcomes stored in `player_submissions`:

| Outcome | When |
|---|---|
| `correct` | Matched an active answer, exactly, as a plural or as a close spelling. Points come from its tier (or the challenge's locked scoring). |
| `incorrect` | No match, and nothing suggests it might be valid. |
| `unrecognised` | No match, but it is close to a known answer without counting as a spelling of it, matches an answer still waiting for review, or several different players typed it. It goes to the review queue. |
| `duplicate` | The player already answered this daily prompt (their first answer stands), or already gave this answer in this Raid round. It scores nothing. |
| `timeout` | No answer before the candle went out. |

Before any lookup, the server checks the prompt is really in play for that player: a daily answer must be for a question in today's (UTC) challenge, and a Raid answer must be for that round's question, from a player in the room, while the round is open (plus a 2-second grace for network delay, configurable). The server never trusts a question id on its own.

Answers without a tier score the configured `default_tier` (Silver). A locked scoring table overrides tiers, but only with valid tiers 0–3.

Lone Finds are counted with `raidRoundAnswers()` once a Raid round is in, per answer rather than per spelling, so the result never depends on who answered first.

Admins resolve unrecognised answers (`engine/review.js`): accept as a spelling of an existing answer, accept as a new answer with a tier, or reject. Accepting re-labels earlier submissions of that text as correct, so rarity statistics include them; points already awarded don't change. Rejected text is not raised again for that question, and is not counted as a close spelling. Rejecting a spelling that was counted leaves the points already given.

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
4. **Wikidata cross-check:** if Gemini suggests a Wikidata query (a plain `?item` pattern only), the answers are checked against it. The share confirmed is shown to the reviewer, with a warning under 50%. The cross-check also records whether the query filled its row limit (`truncated`): such a query is too broad to say much about any one answer.
5. **Review:** questions that pass are created as `pending`, with their source (`ai`, model, job) and a `generated_question` review item listing warnings and the cross-check.
6. **Jobs:** each batch is an `ai_content_jobs` row: queued, running, then succeeded or failed, with the model, created and rejected questions, and errors. `queueBatch()` lets the admin dashboard queue one.
7. **Running:** `deno task generate-questions` runs queued batches, then one new batch. The **AI question batches** Action does this weekly, or by hand with a category, a count, or a **dry run** that works without a database. `ai.enabled = false` turns it all off, and a missing key or a Gemini outage fails the job without affecting the game.

## Question checker

`engine/checker.js` is a bot that goes through what waits for review and leaves a verdict with its reasons on each item (table `bot_checks`), so an editor can decide quickly. The **Question checker** Action runs it every day (`deno task check-questions`), or by hand for one part or as a dry run. Every run is a `checker_runs` row. A run asked for with the dashboard's **Run now** waits there until the Action picks it up: within a minute when the admin function has a GitHub token to start the Action with (`engine/github.js`; [setup.md](setup.md), step 8), otherwise at the Action's next hourly look. The hourly look is also the fallback when GitHub refuses the token or can't be reached, and the Checker page then says why. An Action that Run now started does the run that was asked for and nothing more. Two runs never go at once: looking for a running one and starting the next happen under one database lock.

1. **Unrecognised answers:** each typed answer is judged a spelling of a known answer, a missing correct answer, wrong, or nonsense. A rule finds answers that are a close spelling of exactly one known answer (the rule the game counts spellings by), and says when players were already given that answer; Gemini (if `GEMINI_API_KEY` is set) judges every answer against the question and its answer list. A typed answer that matches an answer waiting in a Wikidata import (switched off until an editor applies the import) is never called wrong or nonsense: the verdict is "not sure", and says that Wikidata lists it. Once that import is dealt with the answer is judged again: if the import was turned down, Wikidata no longer vouches for it.
2. **Waiting questions:** every pending or reviewing question (AI-made, imported or typed in) gets rule checks (enough answers, all four tiers used, answers still switched off) and a Gemini fact-check: wrong, doubtful and missing answers, odd tiers, unclear or time-sensitive wording. Problems the rules find always make the verdict "needs fixing first".
   - **Up to date:** the AI is told today's date and that the list may hold people and things newer than what it knows. An answer it calls wrong that Wikidata lists is reported as **the AI and Wikidata disagree**, not as wrong, and its box starts unticked. Two things count as Wikidata listing an answer. One is an answer imported from Wikidata: when that is the AI's only objection, or it called the question ready all the same, the verdict is "not sure", for an editor to look; anything else it found (other wrong, doubtful or missing answers, tier or wording notes, the rules' problems) keeps its verdict. The other is an answer confirmed by an AI-made question's own Wikidata cross-check, which counts for less because the AI wrote that query too: the disagreement is shown, the AI's verdict stays ("ready" becomes "needs fixing first"). A cross-check isn't used at all when its query filled or nearly filled its row limit, confirmed under half the answers, or didn't keep the whole list of answers it couldn't confirm.
   - **Tiers from page views** (`checker.tier_checks`): for a question whose answers mostly didn't come from Wikidata (Wikidata lists are tiered from page views when imported), the answers' English Wikipedia page views over the last 60 days are compared with their tiers, and answers that rank clearly in another tier are proposed for a move. The tiers keep the sizes the question has; an answer near a line (within a twentieth of the list) stays put; names that lead to a disambiguation page are left out; nothing is proposed unless at least 8 answers and 60% of them have a page of their own. A missing answer the AI names gets a suggested tier the same way.
   - **One-tap fixes:** an editor can apply the suggestions for a waiting question from Review or its page: switch off answers, add the missing ones with a tier each, change tiers. What the AI calls wrong or missing and the tier changes start ticked; answers it only doubts, or disputes with Wikidata, don't. `applyCheckerFixes` only does what the stored verdict suggested, only to a question still waiting for approval (not a live, rejected or archived one), and only with a tier given for each new answer; it takes what was applied off the verdict and logs it; the next run checks the changed question afresh.
3. **Live question health:** live questions where few answers are correct, many answers don't match, most players give the same answer, or an unrecognised answer typed by several different players (`checker.missed_answer_players`, 5) are reported under **Review → Live problems**. A report an editor dismissed isn't raised again unless the problems change (a different missed answer counts as a change); a report whose problems go away is closed. Sending a question back for review is refused while it's in today's or an upcoming daily challenge, or still to come in a Raid in progress (one idle for `raid.idle_minutes` doesn't count), since players would get an error when they reach it.
4. **What it does by itself** (each switchable in `scoring_config` `checker`): accepts a spelling only when the rule and a high-confidence AI point at the same answer (`auto_spelling`); rejects typed answers that are clearly no attempt: no letters or digits, one letter repeated, a run of keyboard keys (`auto_nonsense`); rejects a waiting question that duplicates a live one and has no more answers than it (`auto_duplicates`). It never approves a question and never takes a live one out of play. Everything else waits for an editor.
5. **Safety:** AI output is untrusted: verdicts about items it wasn't asked about, or naming answers that aren't on the question, are dropped. An answer or question the AI gives no verdict for still gets the rules' verdict and is asked about again on up to 3 runs, after new items, so it can't take the whole run's budget (`checker.max_items`, 40); a run where the AI can't be reached doesn't count as a try. Everything checked without an AI key gets an AI check once a key is set; an AI verdict is never replaced by a rules-only one. Items never checked are read first, so a backlog of checked items nobody has resolved can't hide new ones. Each target is only checked again when what the verdict was based on changes, or when the checker itself changes: every verdict records the checker's version (`CHECK_VERSION` in `engine/checker.js`), and raising it has older verdicts made again, once. What an editor undid is still left alone. A run where Wikipedia can't be reached still finishes, with a note: after one failed lookup the run stops asking, and the questions it didn't get to wait for the next run at no cost. Only a question whose own lookup fails 3 times goes without a tier comparison. Reading the page views later changes nothing else about the verdict: the AI isn't asked again, and it works without an AI key too. Every run is logged in the activity log; without an AI key only the rule checks and the page-view comparison run. `checker.enabled = false` turns it off.

## Raid Mode (Milestone 7)

`engine/raid.js` runs Raids on the server; `supabase/functions/raid` is the function the game calls (through `engine/raid-api.js`, which the tests exercise directly). Players sign in to Supabase, anonymously if they like, and are known only by that user id.

1. **Rooms:** the host creates a room and gets a four-letter code (no I or O). Up to `raid.max_players` (8) join with a name (unique in the room) and a hero. The room row is locked while joining, so two players can't take the last place. A player is in one Raid at a time.
2. **Start:** only the host can start, with at least `raid.min_players` (2). All the Raid's questions are chosen then: approved only, never a prompt of today's or tomorrow's daily challenge (a Raid's reveal shows answers) and prompts of later scheduled days only if nothing else is left (the furthest day first), no two related (duplicate, variant or overlapping answers), at most two per category if the bank allows, the ones the room has seen least first, played easiest first. The rules (rounds, timer, bonus, grace, countdown, reveal time) are copied into the room, so changing the config never alters a Raid in progress.
3. **Rounds and turns:** one question per round, 7 rounds. Each round gets a start time `countdown_seconds` (3) ahead and one shared clock of `seconds` (60) after that, both from the server clock; every player sees the same prompt and times, plus the server's clock to correct their own. The players take turns around the fire in a fixed order (`raid_rounds.turn_order`, rotated one seat each round so a different player goes first): only the player whose turn it is may answer (`not_your_turn` otherwise), one answer per turn, and every answer, right or wrong, passes the turn on. **Pass turn** passes it without answering and costs nothing. A turn lasts at most `turn_seconds` (20); after that, or if that player leaves or is out of hearts, the turn passes on with no heart lost. If that player disconnects, it passes at once to the next player who is still connected; with nobody connected who can take it, it stays with them until its `turn_seconds` run out. Turns go round until the clock runs out. Scoring is locked from the whole player population as the round opens, never from the room's answers.
4. **Answers:** the same validation as daily play, only from the player whose turn it is, only while the round is open plus `grace_seconds` (2). The question comes from the round, never from the request. A player can find several answers in a round, up to `round_points` (100) points; an answer they already gave this round (by name or spelling) is a repeat: no points, no heart lost, and the turn passes. Two players giving the same answer both score it. Turns are taken under row locks (the room, then the round), so two answers sent for one turn can't both count.
5. **Reveal:** when the clock runs out (or the Raid ends early) the round is revealed to everyone at once: every player's answers in the round, right and wrong, with points, tiers and hearts. Until then a player sees only their own answers. Answers are grouped by canonical answer, so two spellings of one answer are one answer, and an answer only one player gave is a **Lone Find**: each player gets the bonus (`lone_find_bonus`, 15) at most once a round, for their best Lone Find, and only if at least two players answered. It is stored apart from the rarity points.
6. **Next round:** after `reveal_seconds` (12), or sooner when the host presses **Continue**, the next round opens, until the last (at most 7 rounds of at most 100 points, so never more than 700 steps). Bonus points are counted separately from depth. The final state includes each player's finds, Lone Finds and best answer for the Deep Vault table. **Raid again** puts a finished Raid's players in a new lobby: the first to press it hosts, the others join it.
7. **No server loop:** each player's game sends `tick` every second or two. Whichever arrives first moves the Raid on; row locks make it safe for all of them to try. Closing a round waits for any answer still being stored, and no answer can be stored after it.
8. **Disconnects:** a player whose game stops ticking for `stale_seconds` (15) shows as disconnected but stays in the Raid, and their turns are skipped until they're back. Rejoining with the code puts them back with their points. A player who leaves mid-Raid stays in the results; the host role passes on; a room everyone leaves is closed. Lobbies none of their players has checked in on for `lobby_minutes` (10) and Raids idle for `idle_minutes` (15) are closed, freeing their codes.
9. **Access:** players can read their own room and its players, and nothing else; the room table is in Supabase Realtime, so games can watch its `version` and fetch the new state when it changes. The Raid's question list is in its own table players can't read, so no prompt is seen before its round. Prompts, answers and scoring only come through the function.
10. **Daily challenges:** a question played in a Raid isn't put in a daily challenge for `daily.raid_cooldown_days` (7), since the Raid showed its answers. It is the last rule to give way if the bank can't fill a day otherwise, after the 30-day cooldown. Raids and the scheduler take the same lock while choosing, so they never pick at the same moment.


**Hearts.** The host chooses 1 to 10 hearts or unlimited in the lobby (`raid.lives`, 3 by default); the number is fixed when the Raid starts and copied to every player (`raid_participants.lives_left`, null for unlimited). A wrong answer costs a heart; passing, running out of turn time, a repeat and the clock running out never do. A player with no hearts left is out (`raid_participants.eliminated_round` records when): they can't answer (`out_of_lives`), their turns are skipped, and they stay at the fire as a spectator with the steps they have. If everyone is out, or only one player has hearts left (the **last adventurer standing**), the round is revealed at once and the Raid ends after its reveal; the questions it didn't reach are given back.

**The Raid screens.** For the whole Raid the dungeon gives way to one shared scene, `js/campfire.js`: a ruined courtyard at night with every player's hero around a campfire, drawn like the dungeon (a small canvas scaled by whole pixels, the courtyard cached, the fire, embers, shadows and idle heroes drawn each frame) with HTML nameplates and hearts over it. The heroes themselves live in `js/heroes.js`, shared with the dungeon, whose delver is always the rogue, drawn from the side with a torch held out in front: on the home page it waits beside the gate, looking at it, and in daily and practice delves it turns the way the stairs ahead lead (at the end of a flight it turns to face the next one). Every hero is drawn from the front and from the back: those behind the fire face us in its light, those in front of it turn their backs, dark against the flames with a warm edge. Each player wears their own colour in the scene, on their nameplate and in the tables: their hero's, or, when someone who joined before them has it, a spare one (teal, orange, rose) while there is one. Colours follow the order players joined, so they can shift in the lobby when someone leaves and are settled once the Raid starts. Each nameplate goes above or below its hero, wherever it covers the least. On a short screen (a phone with the browser's bars showing) the ring of heroes is squeezed into the height there is and the turn badge sits beside its nameplate instead of on top of it, or is left out when there is no room for it. A spotlight glides to whoever's turn it is (YOUR TURN / THEIR TURN), a find makes that hero jump, a wrong answer shakes them and cracks a heart, a player out of hearts becomes a ghost (ELIMINATED) and one who lost the connection dozes. After the last round it becomes the Deep Vault, with the top three on a podium and everyone else in front of it, looking up. `js/raid.js` draws the panel beside or below it: the entrance (name, one of five heroes, host or join with a four-letter code; a shared `?raid=CODE` link fills the code in), the lobby (code, the hearts control for the host, the rules, Start), the round (the shared fuse timer, the question, whose turn it is and how long their turn has left, the turn order, the answer box only on your turn, your verdict, your hearts, your finds and **Pass turn**), the reveal (every player's answers as cards, Lone Finds, hearts lost, the standings and a countdown, with **Continue** for the host) and the Deep Vault table (depth, finds, best find, Lone Finds, hearts and the round each player went out, then Raid again, New Raid or home). While in a room the game sends `tick` every second and draws whatever state comes back (after the last round, every few seconds for ten minutes, so the others see when someone presses Raid again); times use the server's clock, corrected for the device's. The room is remembered on the device, so a player who reloads or loses the connection can rejoin with **Back to Raid**. Every name and answer on screen comes from other players, so it is always set as text, never as HTML. Turn changes are announced to screen readers, and reduced motion stills the scene.

`deno task game-dev` serves the raid function too: open `http://127.0.0.1:8788/` and `http://localhost:8788/` to play as two players on one computer (`--seconds=20 --turn=8 --reveal=5 --rounds=3` for shorter Raids). `deno task raid-visual` plays whole Raids with 2, 4 and 8 players in headless Chrome and saves screenshots of every screen on phone (tall and short), tablet and desktop sizes to `test-results/raid-mode-visual/`, and fails if a nameplate over the campfire is cut off, covers another, covers its own hero's head or lies over the fire.

## Admin dashboard (Milestone 8)

`admin.html` (with `js/admin.js` and `css/admin.css`) is a separate page on the same site; the game never links to it. It signs in with a Supabase email link, or the one-time code from the same email (which a home-screen install needs, since the link opens the browser; the code field stays for an hour after the email is sent, even if the page reloads), and talks only to `supabase/functions/admin`, which hands each request to `engine/admin-api.js`. The role comes from `profiles.role` in the database on every request, never from the page.

On a phone the sections move to a bar along the bottom (Overview, Questions, Review, Checker, and More for the rest: Daily schedule, Players & Raids, Insights, AI batches, Import & export, Activity and Game settings), tables show as one card per row, and buttons and ticks are big enough for a thumb. `admin.webmanifest` lets it go on a phone's home screen as its own app, **Delve admin**, apart from the game (in Chrome, **Install app**; on an iPhone, **Share → Add to Home Screen**).

| Role | Can |
|---|---|
| player | Nothing. Every request is refused the same way, so the dashboard reveals nothing. |
| editor | Browse, search and filter questions; see answers, sources, usage and answer popularity; add and edit questions, answers and spellings; move questions through pending → reviewing → approved → published (or reject, archive); review AI questions, unrecognised player answers and Wikidata changes; apply the question checker's suggestions to a waiting question; see the daily schedule and swap a question on a day not yet locked; see play and Raid totals, insights, AI batches and the activity log; see the game's settings; export. |
| admin | Everything an editor can, plus delete questions (only ones never played), import datasets, queue AI batches, start question checker runs, and change the checker's settings and the game's. |

What each section does:

- **Overview:** questions by status and category, open review items, the next daily challenges and the latest AI batches.
- **Questions:** search by text, filter by category, difficulty and status. Tick several questions to move them together (start review, approve, publish, reject, archive); each moves only where the database allows that move from its status, and the rest are reported as skipped. Every move sends the status the page showed, so a question someone else moved meanwhile is refused rather than moved from a status nobody saw. A question's page shows its status buttons (only the moves the database allows), usage (daily, Raid, answers typed, correct rate), every answer with its tier, spellings and how many players gave it, the commonest answers that didn't match, its sources, similar questions and its history. Editing the wording or category of a live question sends it back for review.
- **Review:** AI questions (approve or reject, with the checks' warnings and the Wikidata confirmation rate), unrecognised player answers (accept as a spelling of a close answer, as a new answer with a tier, or reject for good), Wikidata changes to live questions (tick which new answers, spellings and tier changes to apply), and live problems the question checker reported (send the question back for review or dismiss). AI questions, player answers and live problems can be ticked and handled several at a time: approve or reject AI questions, accept player answers as the spellings the checker picked or reject them, and send reported questions back or dismiss them. Each ticked item is still its own request, checked like a single click, so one that can't be done is reported and the rest go ahead. Each item shows the question checker's verdict, and a question's page shows its verdict too. For a question waiting for approval the verdict's suggestions are boxes to tick (answers to switch off, missing answers to add with a tier each, tier changes from page views), applied together with **Apply ticked**.
- **Daily schedule:** today, the days scheduled ahead and the last few days: each day's questions, any rule the day bends (worked out again when one of its questions is swapped), and how many played. A day's page shows it as players get it, with every answer and its tier. While a day is only scheduled (2 days out or more: the daily job locks each day's scoring and publishes its question file the day before), any of its questions can be swapped, for one the scheduler picks the way it builds a day (never one already taken off that day) or for one chosen from those meeting every rule (the repeat gaps, the category limit, nothing similar on the same day). Today and locked days never change.
- **Players & Raids:** daily players per day (finished, new, returning, average steps), players over the last week and ever, Raids open now and lately, and a day's most common answers. Players are anonymous and the page keeps them so: counts and totals only, never a player id, a name typed in a Raid or a room code, and an answer shows only once 3 different players gave it.
- **Game settings:** the daily's rules (the repeat gap, the gaps for close variants and after a Raid, questions per category, the difficulty mix, days scheduled ahead) and Raid's settings (rounds, round and turn time, hearts, player limits, the lone find bonus, countdown, results time, lobby and idle timeouts), each within its range. Admins change them; editors can look. Daily rules apply to days scheduled from then on (and to swaps). Rounds, times, hearts and the bonus apply to Raids that start from then on; player limits and the lobby and idle timeouts are read as rooms go, so they apply at once. Days ahead is at least 1: the daily job runs just after midnight UTC and locks today and tomorrow, so a new day must already exist when it starts. The number of daily questions and the reset hour are shown but fixed: the game is built around 7 prompts and counts days by the player's own date.
- **Insights:** questions that need work, with reasons (few answers, answers in only one or two tiers, mostly wrong answers, many unmatched answers, most players giving the same answer, AI warnings); the most played questions; live questions that repeat each other.
- **Checker:** the question checker's page: whether it's on, its last run, the verdicts waiting in Review, everything it did by itself (with **Undo** for answers and duplicate questions it rejected; an undone item isn't touched again), its settings (on/off, each automatic action, the page-view tier comparison, items per run, players before a missed answer is reported) and recent runs. **Run now** queues a run, since a run takes longer than the admin function may: with a GitHub token set on the function it starts the Action at once and the run begins within a minute, otherwise the Action finds it at its hourly look. While a run waits or is going the page looks again every ten seconds and shows the result by itself, except while its settings have changes that aren't saved yet. A run that hasn't begun two minutes after it was started can be started again; a queued run that hasn't started after 3 hours is marked failed, and no run starts while another is going. Admins change settings and start runs; editors can look and undo.
- **AI batches:** queue a batch for a category. The **AI question batches** Action now also runs hourly for queued batches only, so a queued batch runs within the hour.
- **Import & export:** export questions as JSON (the same format imports). Import a verified dataset (up to 500 questions, with where it comes from, licence and attribution); every imported question is created in reviewing.
- **Activity:** every change made from the dashboard, with who made it (`admin_actions`).

Everything the page shows is built from text nodes, never HTML strings, since answers, players' typing and AI output are untrusted. `deno task admin-dev` runs the dashboard locally against an in-memory copy of the starting questions, signed in as an admin (or `--editor`), with no Supabase project; `--checker` runs the question checker first, with stand-ins for the AI and for Wikipedia's page views and a made-up AI question, so its notes, the boxes to tick and **Run now** can be tried; it schedules today and the next days with a few daily plays and a Raid lobby (unless `--quiet-game`), and `--signin` starts signed out, with stand-ins for Supabase's sign-in endpoints that take the code `123456`. `deno task admin-visual` opens every section in headless Chrome on a phone, a small phone, a tablet and a desktop, checks that nothing is wider than the screen, that the bottom bar, More and the sidebar work and that buttons are big enough to tap, ticks questions and player answers and acts on them, applies the checker's suggestions, starts a run with **Run now**, checks that the Checker page keeps looking for news in one loop and never redraws over unsaved settings, swaps a day's questions and saves the game's settings, signs in with a code, and saves screenshots to `test-results/admin-visual/`.

## Privacy

`privacy.html` tells players, in plain words, what Delve keeps, who sees it, for how long and how to delete it; the game's Settings link to it. The page loads nothing from other sites.

- **No sign-up.** A device gets an anonymous Supabase account the first time it plays online: a random id with no email or name. Practice never leaves the device.
- **Delete my data** (Settings, then a confirm). The `daily` function's `deleteMyData` action (`engine/privacy.js`): the player leaves any Raid still open (as the Leave button does), their daily answers and rate-limit counters are deleted, and so is their account (its profile and sign-in sessions go with it), with its entries in Supabase Auth's sign-in log (`auth.audit_log_entries`, which records IP addresses). Where the database user may not delete accounts, the profile is deleted instead and the answer says `unlinked`, so it shows. Past Raids stay whole for the other players: in each one the player's place, rounds and answers move to a new random id, the name becomes Delver and the typed text goes, so the results still add up but lead back to nobody. A stand-in per Raid keeps their Raids from being linked to one another; the cost is that counts of distinct players across Raids (rarity, the dashboard's player totals) count a deleted player once per Raid. A dashboard account (editor or admin) keeps its sign-in. Then the game clears its own data on the device except the settings (`js/online.js`, `js/game.js`). With no connection nothing is deleted, here or there, and the player is told to try again.
- **Nightly clean-up** (`cleanUpPlayerData`, run by the Rarity refresh Action, which runs it even when the rarity refresh fails): typed answer text (`raw_text`, `normalized`) is removed 90 days after it was typed, since rarity and the dashboard's missed answers look back no further; Raid names, and the name in a Raid's "Raid again" note, a day after the Raid ends (idle Raids are closed first, so a Raid everyone walked away from ends too); Supabase Auth's sign-in log after 30 days. Outcomes, tiers and points stay, so a player's score for every day can still be added up (Guilds and streaks will need it). Accepting a missed answer re-labels earlier answers only while their text is kept.
- **What the dashboard shows** stays totals only (see Players & Raids above). Unrecognised answers copied to the review list carry no player id, and are kept after review (a rejected one is how the same answer is turned down next time); the notice says so.
