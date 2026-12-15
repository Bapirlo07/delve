// The game's daily files (data/daily), checked on every pull request by the Backup safety checks:
// no file for today or a later day carries answers, and the rules in tools/daily-files.js, which
// the daily job applies before it publishes and again before it merges, refuse what they should.
import { assert, assertEquals, assertMatch, assertThrows } from '@std/assert';
import { addDays, changeProblems, DAY_FILE, dayFileProblems, MAX_FILE_BYTES, MAX_FILES, parsePorcelain, utcDay } from '../tools/daily-files.js';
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
