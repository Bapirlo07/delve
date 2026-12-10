# Testing

```bash
deno task test     # every test, against a fresh in-memory Postgres per test
deno task bench    # load test with timings (docs/operations.md)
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
- Delete my data and the nightly clean-up (`tests/privacy.test.js`, and through postgres.js in `tests/db-driver.test.js`); `deno task privacy-visual` tries the Settings flow in headless Chrome on a phone and a desktop, online and with no connection, and opens the privacy notice, saving screenshots to `test-results/privacy-visual/`.
- Backups (`tests/backup.test.js`).
- Index use (`tests/performance.test.js`).
- The example dataset (`tests/examples.test.js`).
- Row-level security and the schema (`tests/schema.test.js`).
- The seed (`tests/seed.test.js`).
- The endless delve's questions and depths (`tests/deal.test.js`): a deal has every question once, two deals differ, each question is as likely as any other to come first, questions never shown come before the others, in a long run a question returns only after about half of the others, a question the bank and the daily lists both ask is in the pool once and accepts the answers of both, and where a depth lies below the first dungeon (0, 699, 700, 701 and 1,400 steps).
