// The game's daily files (data/daily), checked on every pull request by the Backup safety checks:
// no file for today or a later day carries answers, and the rules in tools/daily-files.js, which
// the daily job applies before it publishes and again before it merges, refuse what they should.
import { assert, assertEquals, assertMatch, assertThrows } from '@std/assert';
import { addDays, changeProblems, DAY_FILE, dayFileProblems, MAX_FILE_BYTES, MAX_FILES, parsePorcelain, RESET_UTC_HOUR, utcDay } from '../tools/daily-files.js';
import { dayBoundaryProblems } from '../tools/check-day-boundary.mjs';
import { createTestDb } from './helpers/db.js';
import { dayText } from './helpers/daily.js';

const ROOT = new URL('../', import.meta.url);
const TODAY = utcDay();
const day = n => addDays(TODAY, n);
const at = n => `data/daily/${day(n)}.json`;

Deno.test('no day file for today or later carries answers, and every day file is that day\'s', async () => {
  const problems = [];
  for await (const e of Deno.readDir(new URL('data/daily/', ROOT))) {
    if (e.name === '.gitkeep') continue;
    const path = `data/daily/${e.name}`;
    const m = DAY_FILE.exec(path);
    if (!e.isFile || !m) {
      problems.push(`${path}: isn't a day file`);
      continue;
    }
    const text = await Deno.readTextFile(new URL(path, ROOT));
    if (m[1] >= TODAY) {
      problems.push(...dayFileProblems(path, text, TODAY));
    } else {
      // Days that are over may be in the older format (answers in every prompt, no "answers" flag).
      try {
        if (JSON.parse(text).date !== m[1]) problems.push(`${path}: says it is for another day`);
      } catch {
        problems.push(`${path}: isn't valid JSON`);
      }
    }
  }
  assertEquals(problems, []);
});

// The rules use the UTC date as "today", which is the game's day only while a day starts at
// 00:00 UTC. If that ever changes, these rules must change with it.
Deno.test('a challenge day starts at 00:00 UTC, the day these rules use', async () => {
  const scheduler = await Deno.readTextFile(new URL('engine/scheduler.js', ROOT));
  assertMatch(scheduler, /const DEFAULTS = \{[^}]*\breset_utc_hour: 0\b/);
  const found = [];
  for await (const e of Deno.readDir(new URL('supabase/migrations/', ROOT))) {
    const sql = await Deno.readTextFile(new URL(`supabase/migrations/${e.name}`, ROOT));
    if (/reset_utc_hour/.test(sql)) found.push([e.name, (sql.match(/"reset_utc_hour":\s*(\d+)/) || [])[1]]);
  }
  assertEquals(found, [['20261202000100_question_engine.sql', '0']]);
  assertEquals(RESET_UTC_HOUR, 0);
});

Deno.test('the daily job reads the live day boundary read-only, and stops unless the day starts at 00:00 UTC', async () => {
  const db = await createTestDb();
  try {
    const set = value => db.query(`update scoring_config set value = jsonb_set(value, '{reset_utc_hour}', $1::jsonb) where key = 'daily'`, [JSON.stringify(value)]);
    assertEquals(await dayBoundaryProblems(db), { hour: 0, problems: [] }, 'as the migration sets it');
    for (const hour of [1, 5, 23, '6']) {
      await set(hour);
      const r = await dayBoundaryProblems(db);
      assertEquals(r.hour, Number(hour));
      assertEquals(r.problems.length, 1);
      assertMatch(r.problems[0], new RegExp(`starts the game's day at ${String(hour).padStart(2, '0')}:00 UTC`));
    }
    // Read as the scheduler and the server read it: what they would treat as 0 is 0.
    for (const hour of [0, null, 'not a number', -3]) {
      await set(hour);
      assertEquals((await dayBoundaryProblems(db)).problems, [], JSON.stringify(hour));
    }
    await set(99);
    assertEquals((await dayBoundaryProblems(db)).hour, 23, 'clamped as the scheduler clamps it');
    await db.query(`delete from scoring_config where key = 'daily'`);
    assertEquals((await dayBoundaryProblems(db)).problems, [], 'no row: the scheduler\'s default, 0');

    // The check's transaction is read-only before it reads anything, so it can't change the
    // database, even if it tried.
    const seen = [];
    const recording = { transaction: fn => db.transaction(tx => fn({ query: (sql, params) => (seen.push(sql.trim()), tx.query(sql, params)) })) };
    await dayBoundaryProblems(recording);
    assertEquals(seen[0], 'set transaction read only');
    assert(seen.slice(1).every(q => /^(?:set local|select)\b/i.test(q)), seen.join(' | '));
    const tries = db.transaction(async tx => {
      await tx.query('set transaction read only');
      await tx.query(`insert into scoring_config (key, value) values ('daily', '{}')`);
    });
    let refused = false;
    try {
      await tries;
    } catch (e) {
      refused = /read-only transaction/.test(String(e.message));
    }
    assert(refused, 'a write in a read-only transaction is refused');
  } finally {
    await db.close();
  }
});

Deno.test('today\'s and later days may list prompts only; days that are over may carry answers', () => {
  for (const n of [0, 1, 3]) assertEquals(dayFileProblems(at(n), dayText(day(n)), TODAY), [], `day +${n}`);
  assertEquals(dayFileProblems(at(-1), dayText(day(-1), { answers: true }), TODAY), []);
  assertEquals(dayFileProblems(at(-1), dayText(day(-1)), TODAY), [], 'yesterday before its answers are added');
  assertEquals(dayFileProblems(at(-30), dayText(day(-30), { answers: true }), TODAY), []);
});

const refused = (path, text, word, today = TODAY) => {
  const problems = dayFileProblems(path, text, today);
  assert(problems.length > 0, `${path} was accepted`);
  assert(problems.some(p => p.includes(word)), `refused, but not for "${word}":\n${problems.join('\n')}`);
  assert(problems.every(p => p.startsWith(`${path}: `)), 'every problem names the file');
};

Deno.test('an answer in today\'s or a later day\'s file is refused, however it is written', () => {
  refused(at(0), dayText(day(0), { answers: true }), 'isn\'t over');
  refused(at(1), dayText(day(1), { answers: true }), 'isn\'t over');
  refused(at(1), dayText(day(1), { answers: false, withT: true }), 'lists answers');
  refused(at(2), dayText(day(2), { edit: f => (f.prompts[6].t = ['x', 'y', 'z', 'w']) }), 'lists answers');
  refused(at(1), dayText(day(1), { edit: f => delete f.answers }), 'must say whether');
  refused(at(1), dayText(day(1), { edit: f => (f.answers = 'false') }), 'must say whether');
  // A day ends at 00:00 UTC: the same file is fine a day later.
  assertEquals(dayFileProblems(at(1), dayText(day(1), { answers: true }), day(2)), []);
});

Deno.test('answers can\'t hide in a field given twice, a nested field or another form of JSON', () => {
  const clean = dayText(day(1));
  const leaked = JSON.parse(dayText(day(1), { withT: true })).prompts;
  assertEquals(JSON.parse(clean.replace('{"date"', `{"prompts":${JSON.stringify(leaked)},"date"`)).prompts, JSON.parse(clean).prompts, 'read as JSON, the first copy is gone');
  // The file is served as it is, so the first copy would reach every player.
  refused(at(1), clean.replace('{"date"', `{"prompts":${JSON.stringify(leaked)},"date"`), 'exactly as the generator writes it');
  refused(at(1), clean.replace('{"date"', '{"answers":true,"date"'), 'exactly as the generator writes it');
  refused(at(1), clean.replace('"q":', '"t":["a","b","c","d"],"q":'), 'lists answers');
  refused(at(1), clean.replace('"q":', '"t":["a","b","c","d"],"t":null,"q":'), 'exactly as the generator writes it');
  refused(at(1), clean.replace('"src":"database"}', '"src":"database","src":"database"}'), 'exactly as the generator writes it');
  // Other spellings of the same JSON: spacing, escapes.
  refused(at(1), JSON.stringify(JSON.parse(clean), null, 2) + '\n', 'exactly as the generator writes it');
  refused(at(1), clean.replace('"src"', '"\\u0073rc"'), 'exactly as the generator writes it');
  refused(at(1), clean.replace('{"date"', '{\n"date"'), 'exactly as the generator writes it');
  refused(at(1), clean.replace('\n', '\r\n'), 'exactly as the generator writes it');
  // Answers nested where a plain value belongs, or under a field the generator doesn't write.
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].q = { text: 'Name a fruit?', t: ['a', 'b', 'c', 'd'] }) }), 'question');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].q = ['Name a fruit?', ['a', 'b', 'c', 'd']]) }), 'question');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].id = { slug: 'fruit', t: ['a'] }) }), 'id');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].id = 'Paris is the answer') }), 'id');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].src = { from: 'database', t: ['a'] }) }), 'database');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0] = [f.prompts[0], { t: ['a', 'b', 'c', 'd'] }]) }), 'isn\'t an object');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].answers = ['a']) }), 'fields');
  refused(at(1), dayText(day(1), { extra: { meta: { t: ['a', 'b', 'c', 'd'] } } }), 'fields');
  refused(at(1), dayText(day(1), { edit: f => (f.answers = { t: ['a'] }) }), 'must say whether');
  refused(at(1), dayText(day(1), { edit: f => (f.date = { day: day(1), t: ['a'] }) }), 'another day');
  refused(at(1), dayText(day(1), { edit: f => (f.generated = `${f.generated} answers: Paris`) }), 'generation time');
  // A date JavaScript still reads, with words in it.
  refused(at(1), dayText(day(1), { edit: f => (f.generated = 'Tue Dec 15 2026 00:00:00 GMT+0000 (the answer is Paris)') }), 'generation time');
  refused(at(1), dayText(day(1), { edit: f => (f.generated = { at: f.generated, t: ['a'] }) }), 'generation time');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].t = null) }), 'lists answers');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].t = []) }), 'lists answers');
  // A question's id may be its slug or its uuid.
  assertEquals(dayFileProblems(at(1), dayText(day(1), { edit: f => (f.prompts[0].id = crypto.randomUUID()) }), TODAY), []);
});

Deno.test('a file that isn\'t one the generator writes is refused', () => {
  refused(at(1), '', 'empty');
  refused(at(1), '{"date": ', 'valid JSON');
  refused(at(1), '[]\n', 'JSON object');
  refused(at(1), dayText(day(1)).trimEnd(), 'newline');
  refused(at(1), dayText(day(2)), 'another day');
  refused(at(1), dayText(day(1), { extra: { note: 'x' } }), 'fields');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].hint = 'x') }), 'fields');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].src = 'wikidata') }), 'database');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].q = '') }), 'question');
  refused(at(1), dayText(day(1), { edit: f => delete f.prompts[0].id }), 'id');
  refused(at(1), dayText(day(1), { edit: f => delete f.generated }), 'generation time');
  refused(at(1), dayText(day(1), { count: 0 }), 'between 1 and 20');
  refused(at(1), dayText(day(1), { count: 21 }), 'between 1 and 20');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts = 'none') }), 'between 1 and 20');
  refused(at(-1), dayText(day(-1), { answers: true, edit: f => delete f.prompts[3].t }), 'not every prompt');
  refused(at(-1), dayText(day(-1), { answers: true, edit: f => (f.prompts[3].t = ['a']) }), 'malformed');
  refused(at(-1), dayText(day(-1), { answers: false, withT: true }), 'carries no answers');
  refused(at(1), dayText(day(1), { edit: f => (f.prompts[0].q = 'x'.repeat(MAX_FILE_BYTES)) }), 'larger');
});

Deno.test('only data/daily/<real date>.json may be published', () => {
  for (const path of ['data/pool.json', 'data/history.json', 'js/game.js', '.github/workflows/backup-checks.yml', 'data/daily/../pool.json',
    'data/daily/2026-12-1.json', 'data/daily/sub/2026-12-16.json', 'data/daily/2026-12-16.json.bak', 'data/daily/.gitkeep', '/data/daily/2026-12-16.json']) {
    refused(path, dayText('2026-12-16'), 'only data/daily');
  }
  refused('data/daily/2026-02-30.json', dayText('2026-02-30'), 'real date');
  assertThrows(() => dayFileProblems(at(1), dayText(day(1)), 'today'));
});

Deno.test('problems never quote a file\'s contents', () => {
  const marker = 'MARKER-' + crypto.randomUUID();
  const texts = [
    dayText(day(1), { answers: true, edit: f => (f.prompts[0].q = marker) }),
    dayText(day(1), { extra: { [marker]: marker } }),
    dayText(day(1), { edit: f => (f.date = marker) }),
    `{"${marker}": ${JSON.stringify(marker)}`,
  ];
  for (const text of texts) {
    const problems = dayFileProblems(at(1), text, TODAY).join('\n');
    assert(problems.length > 0);
    assert(!problems.includes(marker.slice(7)), problems);
  }
});

Deno.test('automation may only add or update day files: nothing else, nothing deleted or renamed', () => {
  assertEquals(changeProblems([{ status: 'A', path: at(1) }, { status: 'M', path: at(-1) }]), []);
  const cases = [
    [{ status: 'D', path: at(-1) }, 'deleted'],
    [{ status: 'R', path: at(1) }, 'renamed'],
    [{ status: 'T', path: at(1) }, 'type'],
    [{ status: 'M', path: 'data/pool.json' }, 'only touch'],
    [{ status: 'A', path: '.github/workflows/x.yml' }, 'only touch'],
  ];
  for (const [change, word] of cases) {
    const problems = changeProblems([change]);
    assertEquals(problems.length, 1, JSON.stringify(change));
    assert(problems[0].includes(word), problems[0]);
  }
  const many = Array.from({ length: MAX_FILES + 1 }, (_, i) => ({ status: 'A', path: at(i) }));
  assert(changeProblems(many).some(p => p.includes('at most')));
});

Deno.test('git\'s list of changes is read the way the checks expect', () => {
  const out = [
    ` M ${at(-1)}`, `?? ${at(1)}`, `A  ${at(2)}`, `R  ${at(3)}`, 'data/daily/old.json', ` D ${at(-5)}`, 'UU data/pool.json', `MM ${at(4)}`, '',
  ].join('\0');
  assertEquals(parsePorcelain(out), [
    { status: 'M', path: at(-1) },
    { status: 'A', path: at(1) },
    { status: 'A', path: at(2) },
    { status: 'R', path: at(3) },
    { status: 'D', path: at(-5) },
    { status: 'U', path: 'data/pool.json' },
    { status: 'M', path: at(4) },
  ]);
});
