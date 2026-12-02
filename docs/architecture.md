# Delve question engine: architecture

## What exists today

| Part | Where | Notes |
|---|---|---|
| Game client | `index.html`, `js/`, `css/` | Static site on GitHub Pages. Game flow, answer matching and scoring all run in the browser. |
| Question bank | `js/questions.js` | 28 hand-ranked prompts. Used offline and as fallback. |
| Daily files | `data/daily/*.json`, `data/pool.json` | Built once a day by `.github/workflows/daily-questions.yml` from Wikidata (rarity from Wikipedia page views) and optionally Gemini. |
| Backend | none | No database, no player data, no multiplayer. |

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
3. Answer validation: normalisation, exact and alias matching, outcomes (correct, incorrect, duplicate, unrecognised), review queue. No automatic fuzzy acceptance.
4. Rarity: distinct-player counts, rolling window, Bayesian smoothing toward the provisional tier, minimum samples, snapshots.
5. Daily scheduler: 7 approved questions per UTC day, 30-day cooldown, category rotation, difficulty balance, answer-overlap checks, generated ahead and locked.
6. Gemini batches through a server function: JSON schema, validation, duplicate checks, review queue.
7. Raid Mode: rooms, synchronised rounds, server timer, Lone Find bonus on canonical answers, reconnects.
8. Admin dashboard (`admin.html`): browse, edit, approve, review unrecognised answers, trigger jobs, import and export.
9. Load tests, backups, rate limits and full documentation.

## Testing

`deno task test` runs every test against a fresh in-memory Postgres (PGlite) with the real migrations applied. A small stub stands in for Supabase's `auth` schema.
