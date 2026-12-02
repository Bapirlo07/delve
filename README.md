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

1. Pulls long lists from Wikidata (elements, dog breeds, presidents, Nobel laureates, Best Picture winners and more) and ranks every answer by how often its English Wikipedia page is read. Popular answers become Copper, obscure ones become Relic. Topics most people know almost completely, like countries and capitals, stay in the hand-ranked bank, because page views there mostly reflect what's in the news.
2. Optionally asks Gemini for two creative prompts with tiered answers, then checks them.
3. Writes `data/daily/<date>.json`, adds the prompts to `data/pool.json` for practice mode, and records what was used in `data/history.json` so categories don't repeat for 45 days.

The game loads the day's file and falls back to the built-in bank in `js/questions.js` if it's missing or the player is offline.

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

A Supabase (Postgres) backend for the question bank, real-player rarity, Raid mode and an admin dashboard is being built in milestones. See [docs/architecture.md](docs/architecture.md) for the design and [docs/setup.md](docs/setup.md) to set it up. Tests run with `deno task test`.

## Project layout

```
index.html            page
css/style.css         styles
js/scene.js           pixel dungeon renderer and lighting
js/game.js            game flow, answer matching, results
js/questions.js       built-in question bank
js/audio.js           synthesized sound effects
js/pixel.js           pixel-art icons
sw.js                 offline support
tools/                daily question generator, seed builder, local database
data/                 generated question files
engine/               question engine logic shared by server, tools and tests
supabase/migrations/  database schema
supabase/seed.sql     starting questions for the database
tests/                automated tests (deno task test)
docs/                 architecture and setup
```
