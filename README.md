# Delve

A daily trivia descent. Type an answer to each prompt; rarer answers take you deeper into the dungeon.

- 7 prompts a day, 25 seconds each
- Four rarity tiers: Copper (+10), Silver (+30), Gold (+60), Relic (+100)
- Five layers to reach: the Cellar, the Catacombs, the Crypt, the Magma Forge and the Deep Vault
- Works on phone and desktop, installs as an app, plays offline

## Run it locally

Any static file server works:

```bash
python3 -m http.server 8000
```

Then open http://localhost:8000.

## Publish on GitHub Pages

1. Push this folder to a GitHub repository.
2. In the repository, open **Settings → Pages** and set the source to the `main` branch, root folder.
3. The game will be live at `https://<your-user>.github.io/<repo>/`.

## Daily questions

`.github/workflows/daily-questions.yml` runs once a day (and can be run by hand from the **Actions** tab). It runs `tools/generate-daily.mjs`, which:

1. Pulls long lists from Wikidata (elements, dog breeds, presidents, Nobel laureates, Best Picture winners and more) and ranks every answer by how often its English Wikipedia page is read. Popular answers become Copper, obscure ones become Relic. Topics most people know almost completely, like countries and capitals, stay in the hand-ranked bank, because page views there mostly reflect what's in the news. It uses the lists named in `DIRECT_KEYS` in `engine/wikidata-categories.js`. The other lists there are only imported into the database (see [docs/setup.md](docs/setup.md)), where an admin approves each question before it is played.
2. Optionally asks Gemini for two creative prompts with tiered answers, then checks them.
3. Writes `data/daily/<date>.json`, adds the prompts to `data/pool.json` for the endless delve, and records what was used in `data/history.json` so categories don't repeat for 45 days.

The game loads the day's file and falls back to the built-in bank in `js/questions.js` if it's missing or the player is offline.

With the question database ([docs/setup.md](docs/setup.md)), the scheduler writes the day files instead, and a day's file lists its prompts only until the day is over. The files reach `main` only through a pull request that the Action checks and merges itself, with the repository's own GitHub App ([docs/operations.md](docs/operations.md#publishing-the-daily-files)). Only `data/daily/<date>.json` files, with no answers before their day is over, are published. Without a database the run stops with an error, so the files made without one (answers in upcoming days, `data/pool.json`, `data/history.json`) are never published.

### Turning on the AI prompts

1. Get a Gemini API key from Google AI Studio.
2. In the repository, open **Settings → Secrets and variables → Actions** and add a secret named `GEMINI_API_KEY`.
3. Optional: add a variable named `GEMINI_MODEL` to pin a model. Without it, the script picks the newest stable Gemini Flash model.

The key only lives in GitHub's secret store. It is never part of the website.

Without the key, the workflow still runs and uses Wikidata only.

### Running the generator yourself

```bash
node tools/generate-daily.mjs --dry --no-ai
```

Flags: `--days N` (how many days ahead), `--no-ai`, `--dry` (print, don't write), `--force` (rebuild existing days).

## Question engine

A Supabase (Postgres) backend holds the question bank. It can:
- validate answers on the server and score rarity from real players;
- schedule the daily challenge;
- run Raid mode for 2 to 8 players;
- check waiting questions and answers players typed with a bot that leaves its verdict and suggestions for an editor;
- run the admin dashboard (`admin.html`).

Questions come from the built-in bank, Wikidata and Gemini, and nothing goes live without an admin's approval. The game is connected to its Supabase project in `js/config.js`, so Raid mode is playable and daily answers are checked on the server. When the server can't be reached, the daily falls back to checking answers in the browser; Raid mode needs the connection.

- [docs/setup.md](docs/setup.md): setting it up, and every environment variable
- [docs/architecture.md](docs/architecture.md): how it fits together, milestone by milestone
- [docs/api.md](docs/api.md): the Raid and admin functions, and the engine modules
- [docs/operations.md](docs/operations.md): performance, reliability, backups and scheduled jobs
- [docs/testing.md](docs/testing.md): what the tests cover
- [examples/approved-questions.json](examples/approved-questions.json): the 28 approved starting questions as a dataset

```bash
deno task test        # all tests
deno task admin-dev   # the admin dashboard locally, no Supabase needed
deno task admin-visual  # every dashboard section in headless Chrome, phone to desktop
deno task privacy-visual  # Delete my data and the privacy notice in headless Chrome
deno task beta-visual  # the delves on 13 phone, sideways and desktop sizes, with a report
deno task offline-visual  # the offline worker: install, offline play, updates
deno task bench       # load test
deno task backup      # back up the question bank
```

## Project layout

```
index.html            the game
privacy.html          privacy notice: what's kept, for how long, how to delete it
admin.html            admin dashboard (js/admin.js, css/admin.css)
admin/login/          its sign-in page (js/admin-login.js, css/admin-login.css)
js/vendor/            supabase-js, unchanged, for the admin pages
css/style.css         styles
js/scene.js           pixel dungeon renderer and lighting
js/heroes.js          the five heroes and the players' colours, shared by the dungeon and the Raid
js/game.js            game flow, answer matching, results
js/questions.js       built-in question bank
js/audio.js           synthesized sound effects
js/pixel.js           pixel-art icons
js/viewport.js        keeps the game on screen when the phone keyboard opens
js/config.js          the Supabase project's public URL and anon key
sw.js                 offline support
tools/                daily generator, seed builder, imports, AI batches, backups, load test, local dashboard
data/                 generated question files
engine/               question engine logic shared by server, tools and tests
supabase/migrations/  database schema
supabase/seed.sql     starting questions for the database
supabase/functions/   Edge Functions: daily, raid, admin
examples/             example question dataset
tests/                automated tests (deno task test)
docs/                 setup, architecture, API, operations, testing
```
