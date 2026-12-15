# Testing

```bash
deno task test          # every test, against a fresh in-memory Postgres per test
deno task bench         # load test with timings (docs/operations.md)
deno task backup-drill  # the encrypted backup end to end, with real age (needs age installed)
```

Tests run on PGlite: real Postgres compiled to WebAssembly, with every migration applied and a small stub for Supabase's `auth` schema. No database server, Docker or network is needed. Row-level security is tested by switching to Supabase's `anon` and `authenticated` roles.

## What the spec asks for, and where it's tested

### Question management (`tests/question-bank.test.js`, `tests/admin.test.js`)

| Case | Test |
|---|---|
| Creating a question | creating a question stores answers, aliases, source and an audit entry; creating rejects bad input |
| Editing a question | editing the wording of a playable question sends it back for review |
| Approving a question | review workflow: pending → reviewing → approved → published; a question with too few answers cannot be approved |
| Rejecting a question | skipping review or reviving a rejected question directly is refused; generated questions: approve sends them live, reject removes them |
| Importing answers | importing answers again merges instead of duplicating; a list of any length takes the same few queries; answers that meet within one list are settled in the order given; datasets: each question is created for review with its source (also `tests/wikidata-import.test.js`) |
| Detecting duplicates | duplicate wording is detected and blocks approval; questions with the same answer set are flagged as overlapping |

### Answer validation (`tests/validate.test.js`, `tests/normalize.test.js`, `tests/match.test.js`)

| Case | Test |
|---|---|
| Correct answers | a correct answer scores the points of its tier |
| Incorrect answers | a wrong answer scores nothing and is stored |
| Alternative spellings, aliases | case, punctuation, accents and aliases are handled; a typed plural counts |
| Case, punctuation, accents | case, punctuation, accents and aliases are handled; the normaliser tests |
| Duplicate submissions | a second daily answer from the same player is a duplicate; two answers sent at the same moment: one counts |
| Misspelt answers | a close spelling counts as its answer and is saved for review; an admin's "Not correct" stops it; resolving it as another answer moves the finds; it can be switched off, from Game settings too; in a Raid it scores and costs no heart |
| Unrecognised valid answers | a text close to two answers is not counted, it goes to review; a wrong answer typed by several players goes to review; admin accepts it as a spelling or a new answer |
| Misleading fuzzy matches | what is not a misspelling: short words, a wrong first letter that doesn't sound alike, different numbers (digits, Roman numerals, number words), two answers equally close ("Nigera"), an answer waiting for review, an answer to another question ("Zambia" for Gambia) unless it is the same answer by another name; the question checker applies the same check |

### Rarity (`tests/rarity.test.js`)

| Case | Test |
|---|---|
| Common, uncommon, rare, legendary answers | common, uncommon, rare and legendary answers from real players |
| Small sample sizes | smoothing keeps a small sample from swinging tiers |
| Insufficient statistical data | with too few players the provisional tiers stand; a question nobody has answered keeps its provisional tiers |
| Manipulation attempts | one player repeating an answer counts once; one player cycling through many answers counts only for the first; practice answers never move rarity |
| Locked daily scoring | daily scoring is locked before play and never changes afterwards; a caller cannot replace the locked scoring |

### Daily scheduler (`tests/scheduler.test.js`)

| Case | Test |
|---|---|
| Seven unique questions, no within-round duplicates | a day has seven different questions with the configured difficulty mix and category limit |
| Thirty-day cooldown | questions used within the cooldown are skipped; days ahead respect the cooldown between each other |
| Category diversity | the category limit; categories used yesterday are picked last |
| Stable generation | the same inputs always give the same day; scheduling creates the day once |
| Identical challenge for all players | every player gets the same challenge, and it shows prompts but no answers |
| Fallback when short of approved questions | rules relax one at a time when the bank is small; too few approved questions: no day is made, with a clear reason; unapproved questions are never scheduled |

### Multiplayer (`tests/raid.test.js`)

| Case | Test |
|---|---|
| Two players | two players get the same prompt, the same timer and the same rules |
| Eight players | eight players can join (a ninth can't, even at the same moment); eight players play a round on the same prompt |
| Identical prompts, synchronised timers | the same two tests, plus: the round's clock starts once its scoring is locked |
| Lone Find bonus | only an answer nobody else gave earns the bonus, and spellings count as one answer |
| Duplicate submissions | one answer per player per round, even when sent twice at once |
| Disconnected players | a player who drops out shows as disconnected, the round waits for the timer, and they can come back |
| Concurrent submissions | eight answers at once; two answers from one player at once |

### Also covered

- Wikidata client and import (`tests/wikidata*.test.js`): a list is read in two steps (its items, then their names a hundred at a time), an item whose name is kept only under Wikidata's label for all languages still has one, a list that comes back cut off is refused, so is one that has lost an answer everyone knows, a list can keep items that have ended, an item with a name too long to show gets a shorter one, lists never tried go first and a skipped one waits its turn, a list whose question was deleted is left out, a list's difficulty is applied once, and no list asks what the built-in bank asks. Writing a list of answers in one statement is also run through postgres.js (`tests/db-driver.test.js`).
- AI batches with a fake Gemini (`tests/ai-generation.test.js`).
- Repeats (`tests/repeats.test.js`): the AI compares each question with the whole bank once, and again after a change, which replaces what it said before; its pairs keep questions apart in the daily but never stop an approval; a pair the rules already know isn't stored twice; its reply is untrusted; a run with the AI down marks nothing; the questions to compare always reach the AI; when the daily first has to repeat a question; topping the bank up in batches, never more than are missing, with waiting questions that won't be approved left out; what each schedule of the AI batches runs.
- The question checker with a fake Gemini and fake page views (`tests/checker.test.js`, and through postgres.js in `tests/db-driver.test.js`): verdicts, what it does by itself, disagreements with Wikidata and when a cross-check counts, verdicts made again after the checker changes, tier proposals and page views read on a later run, applying its suggestions, and Run now. Starting the Action on GitHub is tested against a fake GitHub (`tests/github.test.js`).
- Admin roles and actions (`tests/admin.test.js`).
- Rate limits (`tests/rate-limit.test.js`).
- Delete my data and the nightly clean-up, endless answers included (`tests/privacy.test.js`, and through postgres.js in `tests/db-driver.test.js`); `deno task privacy-visual` tries the Settings flow in headless Chrome on a phone and a desktop, online and with no connection, and opens the privacy notice, saving screenshots to `test-results/privacy-visual/`.
- Backups (`tests/backup.test.js`), and where a restore may write (`tests/restore-target.test.js`): only the address given in `RESTORE_DB_URL`, never the live project however its address is written, never `SUPABASE_DB_URL`'s database, and never a database that already holds questions, players, signed-up users or anything else the migrations don't add. A refused restore changes nothing; the tests compare every row before and after.
- The workflows (`tests/workflows.test.js`, rules in `tests/helpers/workflow-policy.js`): no workflow can push to main: every workflow sets its own permissions and none may write, none commits or pushes with git or checks out with its own credentials, and only the publish and merge steps of the Daily questions Action make the daily app's token, asking for exactly contents and pull requests, for this repository, revoked after the job. That Action keeps its generation step exactly as it was, with the database and Gemini secrets in it alone; hands on only the checked day files, kept for a day; publishes only from `main`, after checking the files again and before getting the token; and merges only after verify, only the commit verify checked, with actions pinned, no token left by checkout, no step or job allowed to fail and no step with every permission. Broken copies of it (a push back, write access, secrets moved or added, the token for more, kept or given to another step, a wider or longer hand-over, publishing from any branch, merging without verify or with `always()`, merging another commit, `gh` instead of the tool, no Pages check) must each be caught. No workflow can upload, commit, deploy or log a readable backup. Each step is read from the parsed YAML, and every path of an upload is checked. Only the backup step runs the backup tool; its workflow can't write to the repository; its one upload is the encrypted `.age` file, made only after the backup is encrypted and checked; the readable file stays outside the workspace and is touched by nothing but the backup and age; every action a workflow uses is on a reviewed list; nothing adds ignored files to git; `backups/` stays ignored; the key comes from a masked secret, every word of it masked, with no shell tracing; no workflow restores a backup or runs on `pull_request_target`; and the Backup safety checks run on every pull request, read-only, without secrets, with actions pinned to commits, every test file and the drill run in full, and nothing skipped or allowed to fail. Deliberately broken copies (uploads written as `- id:` or `- if:` steps, extra paths, folders and globs, other upload and release actions, caches, Pages, commits, the log and the run summary, variables and tracing, and checks given secrets, write access or filters, or with a test left out, skipped or allowed to fail) must each be caught. No age private key may be in the repository.
- The encrypted backup end to end (`tests/backup-encryption.test.js`, run with `deno task backup-drill`; the main suite skips it because it runs programs). With age installed and a temporary key pair, it runs the backup workflow's own steps on a backup of the seed: it encrypts it, checks that only ciphertext would be uploaded and that the log shows no key, decrypts it with `deno task backup-decrypt` into `backups/restore/`, restores it with `deno task backup --restore` into a fresh in-memory database served over a socket, given as `RESTORE_DB_URL`, and compares every table and row with the original. Against a stand-in for the live game (questions, a challenge, a player's answer, a signed-up user, changed settings), the same command is refused with only `SUPABASE_DB_URL` set, with `RESTORE_DB_URL` equal to it, with the live project's address, and for the data already there, and the stand-in is left exactly as it was. It also checks that a missing or invalid key, a private key in the secret, missing age, failed encryption, a database failing midway, a wrong key, a damaged file, a key file inside the checkout and a restore folder git doesn't ignore all fail without leaving a readable file behind. The temporary keys are shredded afterwards. The Backup safety checks Action runs it on every pull request, with age from Ubuntu's archive.
- The daily files (`tests/daily-files.test.js`, rules in `tools/daily-files.js`), on every pull request: no file in `data/daily` for today or later carries answers, and every file is its own day's; a day starts at 00:00 UTC in the scheduler and the migrations, the day the rules use. The rules refuse answers in today's or a later day's file however they are written (an answers flag, answers in any prompt, no flag), files the generator doesn't write (empty, cut short, not an object, no final newline, another day, extra fields, a question not from the database, too many or no prompts, too large), any path but `data/daily/<real date>.json`, and deletions and renames, and never quote a file's contents.
- The daily publisher (`tests/daily-pr.test.js`, against a stand-in for GitHub's API in `tests/helpers/fake-github.js`): a normal day (one commit on `main` with only the day files, checked, merged, published by Pages); duplicate runs (nothing new opened or pushed); a rebuild (the same pull request, a new commit, the old one refused); a stale pull request (waiting files kept, `main`'s newer copy winning, closed once `main` has everything); failed generation; answers in a future day's file and unexpected files refused when collected, checked, published, carried forward and verified, before anything is written; a pull request someone else opened, more than one, or one from another branch; failed checks, checks that never finish or start, and passing checks from another workflow, app or commit; merges refused when the branch moved, on a conflict or by GitHub's rules, and retried by the next run; Pages built, failed, late or built later; errors that never show the token; and, in every case, nothing written to `main` but a merge. One test runs the command line end to end, as the workflow does, with a real git checkout and the stand-in served locally; it needs more permissions, so the main suite skips it: `deno test --allow-read --allow-env --allow-run --allow-write --allow-net=127.0.0.1 tests/daily-pr.test.js`.
- Index use (`tests/performance.test.js`).
- The example dataset (`tests/examples.test.js`).
- Row-level security and the schema (`tests/schema.test.js`).
- The seed (`tests/seed.test.js`).
- The endless delve's questions and depths (`tests/deal.test.js`): a deal has every question once, two deals differ, each question is as likely as any other to come first, questions never shown come before the others, in a long run a question returns only after about half of the others, a question the bank and the daily lists both ask is in the pool once and accepts the answers of both, and where a depth lies below the first dungeon (0, 699, 700, 701 and 1,400 steps). With the server: the device tells it what it showed lately (the most recent first, within the size a request may have), a batch follows what the run has asked in the server's order, the device's own questions give way when the server answers again, and a batch never brings a question the run holds or one the device has just shown, and a question that stands for another is named under both ids.
- The endless delve on the server (`tests/endless.test.js`, and a batch through postgres.js in `tests/db-driver.test.js`):

  | Case | Test |
  |---|---|
  | Picks | a batch is prompt text only; a dozen unless asked otherwise, never more than twenty; only live questions with answers; only questions a daily (on or before today) or a revealed Raid round has asked, and the answer check refuses the others: a Raid that ends early, with everyone gone, leaves out the round it never revealed and the rounds it never opened; never-seen questions first; a long run asks every question once before any comes back, each time in a new order; a question returns only after half of the others (batches of 1, 5, 12 and 20); a question added to the bank is asked before any the player has had; what the device showed from its own files counts as seen; questions a run still holds are not handed out again |
  | Ranked play | a prompt of today's daily or of a day already scheduled is never dealt, and an endless answer to it is refused and not stored; the same for the questions of a Raid in progress, for everyone, players or not; of two live questions that ask the same thing one is asked, a double of a ranked prompt is held back, and a double not played yet keeps nothing out |
  | Answers | checked and scored on the server as practice, from the snapshot's tiers; a wrong answer and a burnt-out candle score nothing; all of it is stored as practice, which rarity never counts (`tests/rarity.test.js`) and nor do the dashboard's outcome counts (`tests/admin.test.js`); the reveal shows the same three finds all day, and typing one of them shows the other two, never a fourth; an answer sent again after a lost reply is stored once, while the same answer after another question, or ten minutes on, is a new one |
  | Limits | the endless actions have their own limit, apart from the daily's (an endless run over its limit leaves the daily playable, and the other way round); 40 a minute without the setting; bad requests and signed-out players are refused |

  `deno task endless-visual` plays endless delves in headless Chrome on a phone against the real daily code (two local servers, one with a bank of made-up questions): a run from the bank (batches, the reveal, what the server stored, a second run asking none of the first run's questions), a run with no connection, a connection that drops mid-run (Try again, Skip, the device's own questions taking over), a first batch that is slow to come (the run starts on the device's own questions without waiting, and the batch joins after the first), a server from before endless delves, and a bank smaller than the device's. It also checks that the device remembers the bank's questions apart from its own. Screenshots go to `test-results/endless-visual/`. It needs Chrome or Chromium installed, like the other visual checks.
- The game's page, stylesheet and offline worker (`tests/frontend.test.js`, no browser): every file the page loads is cached by `sw.js` under the same version, every element `js/game.js` looks up is on the page, How to play has a page for each of its dots and gives the daily's number of prompts, a page narrower than 480px keeps the upright layout even when it is wider than tall (a phone with its keyboard open), and offline the worker answers every request, with the cached copy when it has one and a plain network error when it hasn't, never with nothing.

  `deno task beta-visual [stage]` opens the game as a first-time player at 13 sizes (six phones held upright, from 320 by 568 to 430 by 932; three on their side; desktops from 1280 by 720 to 1920 by 1080), reads How to play, plays today's delve to its results (a right answer, a wrong one, an empty one) and starts an endless delve, and saves a screenshot of each screen to `test-results/beta-polish/<stage>/`. Its report lists a page wider than the screen, the top of a screen cut off above its panel, the prompt, answer box or Descend button out of sight or cut off (also with the keyboard up, played by making the page shorter as Chrome on Android does), the layout changing when the keyboard opens, buttons and links under 44 by 44 pixels, page errors and failed requests.

  `deno task offline-visual` tries the offline worker in headless Chrome, at a name the game registers it on (delve.test, which Chrome is told is this computer): a first visit caches every file `sw.js` lists, a reload comes from the worker, with the server stopped and the browser offline a reload still opens the game and both delves play on the device's own questions, a prompt left for another tab keeps its time and the page draws again on coming back, and a newer version installs in the background, is offered as a reload only between runs, shows on that reload and leaves no old cache. Screenshots go to `test-results/offline-visual/`.
