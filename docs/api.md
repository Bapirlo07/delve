# Delve API

Three Supabase Edge Functions serve the game and the admin dashboard: `daily`, `raid` and `admin`. All three take a `POST` with a JSON body naming an `action`, and answer JSON. The engine modules they call are listed at the end, for tools and tests.

## Calling a function

```
POST https://<project>.supabase.co/functions/v1/<function>
Authorization: Bearer <the signed-in user's access token>
apikey: <the project's anon key>
Content-Type: application/json

{ "action": "...", ...fields }
```

- **Sign-in:** every request needs a Supabase session, except the admin function's `signIn`. Players may sign in anonymously; the user id is all the server uses. Nothing in the body can name another user.
- **Success:** `200` with the action's result. Raid answers its fields directly; admin wraps them as `{ "result": ... }`.
- **Errors:** a status from the table below with `{ "error": { "code": "...", "message": "..." } }`. The message is written for people and can be shown as it is.
- **Limits:** request bodies of at most 4 KB (daily, Raid) or 5 MB (admin, for dataset imports). Per user, at most `limits.raid_per_window` (240) Raid requests and `limits.admin_per_window` (300) admin requests per `limits.window_seconds` (60). Over the limit: `429` with code `rate_limited`, `retryAfter` (seconds) in the error, and a `Retry-After` header.

| Status | Meaning | Codes |
|---|---|---|
| 400 | The request is wrong | `bad_request`, `bad_json`, `unknown_action`, `invalid_*`, `missing_*`, `too_long`, … |
| 401 | Not signed in | `signed_out`, `session_expired` and `wrong_password` (admin function) |
| 403 | Not allowed | `forbidden` (players, admin function), `admin_only`, `not_in_room`, `not_host` |
| 404 | Not found | `room_not_found`, `unknown_round`, `not_found` |
| 405 | Not a POST | `method` |
| 409 | Conflicts with the current state | `room_full`, `name_taken`, `already_started`, `round_closed`, `invalid_transition`, `status_changed`, `not_swappable`, `not_eligible`, `not_enough_questions`, `duplicate`, `already_resolved`, `already_live`, `not_waiting`, `alias_conflict`, `answer_exists`, `slug_taken`, `in_use`, `not_in_play`, `not_playable` |
| 413 | Body too large | `too_large` |
| 429 | Too many requests | `rate_limited` |
| 500 | Server error (logged; no details returned) | `server` |
| 503 | Supabase Auth couldn't be asked; try again (admin function) | `auth_unavailable`, `no_password_account` |

## Daily function (`daily`)

Code: `supabase/functions/daily` → `engine/daily-api.js`, `engine/endless.js`. The game signs each device in anonymously (`js/online.js`) and plays the daily through this function whenever today's challenge is scheduled and locked; otherwise it plays its offline daily. An endless delve takes its questions from the bank through the same function, and from the game's own files when it can't.

| Action | Fields | Returns |
|---|---|---|
| `today` | – | `available` (false when there is no locked challenge for today), `day`, `number` (the day's number, as in "Delve #338"), `challengeId`, `prompts` (`position`, `questionId`, `text`; never answers), `answered` (this player's answers so far today, to resume a run) |
| `submit` | `challengeId`, `questionId`, `answer` (empty when the time ran out) | `result` (`outcome`, `tier`, `points`, `display`, `repeated`), `finds` (empty: the day's rarest answers wait until the day is over), `findsLater: true` |
| `rarest` | `day` (optional, `YYYY-MM-DD`; yesterday if left out) | `day`, `number`, `prompts` in order: `position`, `text`, `finds` (up to three of the day's rarest answers, the same for everyone: three Relics when it has that many, otherwise drawn from its Relics and Golds; each `answer`, `tier`, `mine`), `yours` (this player's answer that day: `display`, `outcome`, `tier`, `points`; `null` when they didn't answer) |
| `deleteMyData` | `confirm: true` | `deleted: true`, `account`: `deleted`; `unlinked` when the database user may not delete accounts (the profile goes, an empty anonymous account stays); `kept` for a dashboard account. "Delete my data" in the game's Settings; see `engine/privacy.js` |
| `endlessQuestions` | all optional: `count` (1 to 20, 12 if left out), `holding` (ids of questions the run was handed and hasn't asked yet, at most 40), `seen` (`{ slug: time in ms }`: questions the device asked from its own files, and when; the most recent 80 are used) | `questions` in the order to ask them (`questionId`, `slug`, `text`; never answers), `bank` (how many questions this player's bank holds right now) |
| `endlessSubmit` | `questionId`, `answer` (empty when the time ran out) | `result` (`outcome`, `tier`, `points`, `display`, `repeated`), `finds` (the day's three rarest answers of the question, without the player's own) |

- A second answer to the same prompt changes nothing: the first one comes back, marked `repeated`.
- Only today's challenge can be answered, and only its own prompts.
- **The rarest answers wait until the day is over.** While a challenge can still be answered, nothing the function sends names any of its accepted answers other than the player's own. A day is over when the server's clock passes the next reset (`daily.reset_utc_hour`, midnight UTC by default): the same moment `submit` starts refusing it with `challenge_closed`. Nothing in a request moves it: the device's clock and time zone play no part, and fields a request adds are ignored. `rarest` for that day or a later one is refused with `not_over` (409); for a day with no locked challenge, `not_found` (404); a `day` that isn't a real date written `YYYY-MM-DD`, `bad_request` (400). The finds are the same three for everyone, from the day's locked scoring; `mine` marks the one the player gave, if any. Only the asking player's own answers are sent, never anyone else's.
- No setting sends them sooner: holding them until the day is over is the function's only behaviour. To go back to the earlier one, where `submit` sent three of the day's rarest answers with every answer, deploy the previous version of the function ([operations.md](operations.md#rolling-back-a-server-function)).
- `deleteMyData` leaves any Raid the player is in, deletes their daily and endless answers, rate-limit counters and anonymous account (with its entries in Supabase Auth's sign-in log), and keeps their part in past Raids for the other players under a new random id per Raid, named Delver, with no answer text. Without `confirm: true` nothing is deleted. Safe to repeat.
- `endlessQuestions` deals from the questions ranked play has already asked and revealed (a daily challenge on or before today, or a Raid round played through to its reveal) that are live, have answers and aren't held back (below): each once before any comes back, those the player has never seen first, the rest at random with the most recently seen half last (the rules are in [architecture.md](architecture.md), The endless delve). A question in `holding` is never handed out again and counts as asked. Nothing is stored by this action; `seen` is used for the one request.
- Held back from both endless actions: the prompts of today's daily challenge and of every day already scheduled, the questions of every Raid in progress, and duplicates of those. `endlessSubmit` for a question `endlessQuestions` could not hand out (not played yet, held back, or not live) is refused with `not_in_play` (409) and stores nothing; for one that doesn't exist, `not_found` (404).
- An endless answer is stored as a practice answer: scored from the latest rarity snapshot (the provisional tiers when there is none), never counted for rarity, and deleted after 90 days. The same question can be answered again when it comes round. An answer that repeats the player's latest endless answer (the same question and text, within 10 minutes) is a resend after a lost reply: the first result comes back with `repeated: true`, and nothing is stored. The depth and record of a run are kept on the device only.
- A game newer than the function gets `unknown_action` (400) for the endless actions and plays the run from its own files.
- Limits: `limits.daily_per_window` (120) requests per minute per player for `today`, `submit`, `rarest` and `deleteMyData`; `limits.endless_per_window` (40) for the two endless actions, counted apart.

## Raid function (`raid`)

Code: `supabase/functions/raid` → `engine/raid-api.js` → `engine/raid.js`. How Raids work: [architecture.md](architecture.md#raid-mode-milestone-7).

| Action | Fields | Returns |
|---|---|---|
| `create` | `name` (1–24 characters), `hero` (optional, e.g. `knight`) | `roomId`, `code` (four letters), `state` |
| `join` | `code`, `name`, `hero` | `roomId`, `code`, `rejoined` (true when coming back to a room), `state` |
| `leave` | `roomId` | `left` |
| `start` | `roomId` (host only) | `state` |
| `tick` | `roomId` | `state`. Send every second or two while in a Raid: it moves the Raid on and keeps the player connected. |
| `submit` | `roomId`, `roundId`, `answer` | `result` (`outcome`, `tier`, `points`, `answer`), `state` |

`state` is what one player sees:

```json
{
  "roomId": "…", "code": "KQTR", "status": "lobby | playing | finished | abandoned", "version": 12,
  "hostId": "…", "you": "…", "serverNow": "2026-12-04T18:00:00.000Z",
  "rules": { "rounds": 7, "seconds": 25, "loneFindBonus": 15, "revealSeconds": 8 },
  "players": [{ "playerId": "…", "name": "Ann", "hero": "knight", "connected": true, "left": false, "points": 90, "bonus": 15, "host": true }],
  "round": {
    "roundId": 41, "position": 2, "of": 7, "questionId": "…", "text": "Name a gemstone",
    "startsAt": "…", "endsAt": "…", "revealedAt": null, "phase": "countdown | open | closed | revealed",
    "answered": ["<player ids>"], "yourAnswer": { "answer": "Sapphire", "outcome": "correct", "tier": 2, "points": 60, "bonus": 0 }
  },
  "results": [{ "playerId": "…", "name": "Ann", "answer": "Sapphire", "outcome": "correct", "tier": 2, "points": 60, "bonus": 15, "loneFind": true, "sharedWith": 0 }]
}
```

- Times are the server's. Use `serverNow` to correct the device clock before counting down to `startsAt` and `endsAt`.
- `results` is filled once the round is revealed. Other players' wrong answers come back as `answer: null`.
- Answers are never sent before a round is revealed.

## Admin function (`admin`)

Code: `supabase/functions/admin` → `engine/admin-api.js` → `engine/admin.js`, `engine/admin-game.js`, `engine/question-bank.js`, `engine/review.js`, `engine/scheduler.js`, `engine/checker.js`. The role comes from `profiles.role` on every request: players get `403 forbidden` for everything; actions marked *admin* need the admin role (`403 admin_only` for editors). Every change is written to `admin_actions` with the user who made it.

| Action | Role | Fields | Returns |
|---|---|---|---|
| `signIn` | none (sent without an `Authorization` header; at most 4 KB) | `password` | `access_token`, `refresh_token`. Errors: `password_required` (400), `wrong_password` (401), `rate_limited` (429), `no_password_account` and `auth_unavailable` (503) |
| `me` | editor | – | `id`, `role`, `name`, `sessionEndsAt` (when the sign-in runs out) |
| `overview` | editor | – | counts by status and category, open review items, upcoming days, recent AI jobs, and `repeats`: when the daily would first have to repeat a question (`repeatsFrom`, null if not within a year) and how far short the bank is (`short`) |
| `categories` | editor | – | `[{ slug, name }]` |
| `listQuestions` | editor | `search`, `category`, `difficulty` (1–3), `status`, `limit` (≤200), `offset` | `{ total, questions }` |
| `getQuestion` | editor | `id` | the question with `answers` (tiers, spellings, active), `sources`, `related` |
| `questionStats` | editor | `id`, `days` (default 90) | usage, outcomes, `answered`, `correctRate`, answer popularity, common unmatched answers |
| `questionHistory` | editor | `id` | the question's change log |
| `createQuestion` | editor | `text`, `category`, `difficulty`, `answers`, `notes`, `sourceReference` | `id`, added and merged answer counts, `related` (similar questions) |
| `updateQuestion` | editor | `id`, `text`, `category`, `difficulty`, `notes` | `changed`, `status` (wording or category changes on a live question send it back to `reviewing`) |
| `setStatus` | editor | `id`, `status`, `note`, `from` (the status the editor saw: refused with `status_changed` if it has moved since) | `{ from, to }` |
| `deleteQuestion` | admin | `id` | `deleted` (refused with `in_use` once played or scheduled) |
| `addAnswers` | editor | `id`, `answers` | added, merged, conflicts |
| `addAlias` | editor | `answerId`, `text`, `kind` | `added` |
| `setAnswerActive` | editor | `answerId`, `active` | – |
| `listReview` | editor | `kind` (`generated_question`, `unrecognised_answer`, `imported_answers`), `status`, `limit`, `offset` | review items |
| `acceptAsAlias` | editor | `itemId`, `answerId` | `answerId`, `regraded` (earlier answers now counted) |
| `acceptAsNewAnswer` | editor | `itemId`, `canonical`, `tier` | `answerId`, `regraded` |
| `rejectAnswer` | editor | `itemId`, `note` | `rejected` |
| `resolveGenerated` | editor | `itemId`, `decision` (`approve` or `reject`) | `questionId`, `decision` |
| `resolveImported` | editor | `itemId`, `activate` (answer ids), `aliases` (indexes), `tiers` (`[{ answerId, to }]`) | counts, `conflicts`, `changedMeanwhile` |
| `repetitive` | editor | `days` | most used questions, live related pairs |
| `lowQuality` | editor | `minSubmissions` | questions with `reasons` |
| `listJobs` | editor | – | AI batches |
| `queueBatch` | admin | `category`, `count` (1–20) | `jobId` |
| `importDataset` | admin | `questions`, `reference` (required), `license`, `attribution` | `created`, `failed` (per question, with reasons) |
| `exportQuestions` | editor | `status` (default: approved and published) | questions in the dataset format |
| `listActions` | editor | `limit` | the activity log |
| `dailySchedule` | editor | – | `today`, and the days from 3 days ago on: `status`, `canSwap`, `relaxed`, `swaps`, `players`, `questions` |
| `dailyPreview` | editor | `day` | the day's prompts with every active answer and the tier it scores (frozen once locked) |
| `swapChoices` | editor | `day`, `position` | `current`, and `choices` that meet every rule (the difficulty mix aside), any already taken off the day last and marked `takenOff`; refused with `not_swappable` once the day is locked or is today |
| `swapDailyQuestion` | editor | `day`, `position`, `questionId` (optional: without it the scheduler picks) | `from`, `to`, `relaxed`; `not_eligible` if the chosen question breaks a rule. The scheduler never picks a question already taken off the day |
| `playStats` | editor | `days` (default 28) | daily players per day (`players`, `finished`, `newPlayers`, `returning`, `avgSteps`) and `totals`; never a player id |
| `dayAnswers` | editor | `day` | each prompt's players and finds, and answers at least 3 different players gave |
| `raidActivity` | editor | – | rooms open now and lately (players, rounds, best score), never a code or a name |
| `gameSettings` | editor | – | the daily's rules, Raid's settings, the fixed ones and each one's range |
| `setGameSettings` | admin | `daily`, `raid` (only what changes) | the settings as they now are |
| `checkerOverview` | editor | – | the checker's `config`, recent `runs` (with `dispatched_at`: when GitHub was asked to start one), `queued`, `running`, verdicts `waiting`, what it `acted` on by itself, and `instant`: whether **Run now** starts a run at once |
| `setCheckerConfig` | admin | `config` (only what changes) | the settings as they now are |
| `queueCheckerRun` | admin | – | `runId`, `already` (a run was waiting), `instant`, `started` (GitHub accepted the request, or was asked in the last 2 minutes), `startError` (why it didn't, in plain words; the run then waits for the hourly look) |
| `applyCheckerFixes` | editor | `id` (a pending or reviewing question), `switchOff` (answer names), `add` (`[{ name, tier }]`), `tiers` (`[{ answerId, to }]`) | `off`, `added`, `merged`, `conflicts`, `tiers`. Only what the question's verdict suggested is done, the rest is ignored. `tier` and `to` are whole numbers 0 to 3: a new answer without one is `bad_request`, a move without one is ignored. `already_live` for a live question, `not_waiting` for a rejected or archived one, `not_found` without a verdict |
| `undoChecker` | editor | `type` (`answer` or `question`), `id` | puts back what the checker rejected by itself; it isn't touched again |

Answers in `createQuestion`, `addAnswers` and datasets are either a string or `{ "canonical": "Sapphire", "tier": 2, "aliases": ["Saphire"] }` (`tier` 0 Copper, 1 Silver, 2 Gold, 3 Relic; `createQuestion` and `addAnswers` call it `provisionalTier`). [examples/approved-questions.json](../examples/approved-questions.json) is a full dataset in this format.

## Engine modules

Plain ES modules in `engine/`, used by the functions, the tools in `tools/` and the tests. Each takes a database object with `query(sql, params)` and `transaction(fn)`: PGlite has that shape, and `engine/db.js` adapts postgres.js.

| Module | What it does |
|---|---|
| `normalize.js` | `normalizeAnswer`, `displayName`, question-text tokens and similarity |
| `match.js` | Answer matching shared by the server and the game in the browser: exact forms, plurals and close spellings |
| `question-bank.js` | Create, edit, status workflow, answers and spellings, duplicate detection, list, export |
| `validate.js` | `submitAnswer` (daily, practice, Raid), `raidRoundAnswers` |
| `endless.js` | The endless delve on the server: which questions it may ask (`ELIGIBLE`: played, and not held back for ranked play), the batches a run is handed (`endlessPicks`), and its answer check (`endlessAnswer`) |
| `review.js` | Accept or reject unrecognised player answers |
| `rarity.js` | Rarity from distinct players, smoothing, snapshots, locked scoring for days and Raid rounds |
| `scheduler.js` | Daily challenges: selection, scheduling ahead, swapping a question on a day not yet locked, locking, daily files |
| `wikidata.js`, `wikidata-categories.js`, `wikidata-import.js` | Wikidata client, category list and import into the bank |
| `gemini.js`, `ai-generation.js` | Gemini client and AI batches |
| `checker.js` | The question checker: verdicts on typed answers, waiting questions and live questions, tier proposals from page views, applying its suggestions, runs asked for from the dashboard |
| `github.js` | Starts a GitHub Actions workflow (`createWorkflowStarter`), for the dashboard's Run now |
| `raid.js`, `raid-api.js` | Raid rooms and rounds, and the Raid function's request handling |
| `admin.js`, `admin-game.js`, `admin-api.js` | Dashboard reads and review decisions, the game pages (schedule, play and Raid totals, settings), and the admin function's request handling |
| `daily-api.js` | The daily function's request handling |
| `admin-login.js` | Signing in to the dashboard with a password, its limits on guessing, and how long a sign-in lasts |
| `rate-limit.js` | Per-user request limits |
| `privacy.js` | "Delete my data" (`deletePlayerData`) and the nightly clean-up of old player data (`cleanUpPlayerData`): answer text, endless answers, Raid names, the sign-in log |
| `backup.js` | Back up and restore the question bank |
