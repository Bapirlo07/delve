// The daily publisher (tools/daily-pr.mjs) against a stand-in for GitHub (tests/helpers/
// fake-github.js): a normal day, duplicate and repeated runs, stale pull requests, failed
// generation, answers in a future day's file, unexpected files (also past GitHub's 300-file
// comparison limit, and links), file lists GitHub cuts short, failed, missing or forged checks,
// the environment that holds the app's key, merge failures and GitHub Pages; and, in every case,
// nothing written to main except by a merge.
//
// The last test runs the command line itself, end to end, the way the workflow does (with the day
// boundary check's stop when there is no database); it needs
// --allow-run, --allow-write and --allow-net=127.0.0.1, so the usual runs skip it:
//   deno test --allow-read --allow-env --allow-run --allow-write --allow-net=127.0.0.1 tests/daily-pr.test.js
import { assert, assertEquals, assertNotEquals, assertRejects, assertThrows } from '@std/assert';
import { BASE, BRANCH, checkEnvironment, checkFiles, collect, confirm, diffTrees, github, merge, publish, verify } from '../tools/daily-pr.mjs';
import { addDays, utcDay } from '../tools/daily-files.js';
import { dayText } from './helpers/daily.js';
import { APP, FakeGitHub, REPO, TOKEN } from './helpers/fake-github.js';

const ROOT = new URL('../', import.meta.url);
const TODAY = utcDay();
const day = n => addDays(TODAY, n);
const at = n => `data/daily/${day(n)}.json`;
const quiet = () => {};

// Main before a daily run: day files up to today (yesterday's answers not added yet) and the code.
async function scene() {
  const fake = await FakeGitHub.create({
    [at(-2)]: dayText(day(-2), { answers: true }),
    [at(-1)]: dayText(day(-1)),
    [at(0)]: dayText(day(0)),
    'data/daily/.gitkeep': '',
    'js/game.js': 'export {};\n',
    '.github/workflows/backup-checks.yml': 'name: Backup safety checks\n',
    'tests/daily-files.test.js': '// the check\n',
  });
  return { fake, gh: github({ token: TOKEN, repo: REPO, fetch: fake.fetch }) };
}
// What the generator writes on a normal day: yesterday with its answers, tomorrow's prompts.
const todaysFiles = () => [
  { path: at(-1), text: dayText(day(-1), { answers: true }) },
  { path: at(1), text: dayText(day(1)) },
];
// A clock for the waits: sleeping moves it on, and may change what GitHub shows.
function clock(onSleep = () => {}) {
  let t = 0;
  return { now: () => t, sleep: async ms => { t += ms; await onSleep(t); } };
}
const run = (gh, files = todaysFiles()) => publish({ gh, files, today: TODAY, appBot: APP, log: quiet });
const check = (gh, r, extra = {}) => verify({ gh, pr: r.pr, sha: r.sha, today: TODAY, appBot: APP, log: quiet, ...clock(), ...extra });
const mergeIt = (gh, r) => merge({ gh, pr: r.pr, sha: r.sha, today: TODAY, log: quiet });
const pages = (gh, r, mergeSha, extra = {}) => confirm({ gh, pr: r.pr, mergeSha, log: quiet, ...clock(), ...extra });
const changedPaths = (fake, from, to) => {
  const a = fake.filesAt(from), b = fake.filesAt(to);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(p => a[p] !== b[p]).sort();
};

// What the publisher may write: git objects, its own branch, its own pull request and the merge.
const WRITES = [
  ['POST', /^\/git\/trees$/],
  ['POST', /^\/git\/commits$/],
  ['PATCH', new RegExp(`^/git/refs/heads/${BRANCH}$`)],
  ['POST', /^\/git\/refs$/],
  ['POST', /^\/pulls$/],
  ['PATCH', /^\/pulls\/\d+$/],
  ['PUT', /^\/pulls\/\d+\/merge$/],
];
function nothingPushedToMain(fake) {
  assertEquals(fake.directWritesToMain(), [], 'main\'s ref was written directly');
  for (const w of fake.writes) {
    assert(WRITES.some(([m, re]) => m === w.method && re.test(w.path)), `unexpected write: ${w.method} ${w.path}`);
    if (w.path === '/git/refs') assertEquals(w.body.ref, `refs/heads/${BRANCH}`);
  }
  assert(fake.mainMoves.every(m => m.how === 'merge' || m.how === 'push'));
}

Deno.test('a normal day: one pull request of day files on top of main, checked, merged and published', async () => {
  const { fake, gh } = await scene();
  const before = fake.refs.get('main');
  const r = await run(gh);
  assertEquals(r.pr, 1);
  const pr = fake.pulls[0];
  assertEquals([pr.user.login, pr.head.ref, pr.base.ref, pr.state], [APP, BRANCH, 'main', 'open']);
  assertEquals(fake.refs.get(BRANCH), r.sha);
  assertEquals(fake.commits.get(r.sha).parents, [before], 'one commit, straight on main');
  assertEquals(changedPaths(fake, before, r.sha), [at(-1), at(1)].sort());
  assertEquals(fake.refs.get('main'), before, 'publishing leaves main alone');

  assert(await check(gh, r));
  const merged = await mergeIt(gh, r);
  assertEquals(fake.refs.get('main'), merged);
  assertEquals(fake.mainMoves, [{ how: 'merge', sha: merged }]);
  assertEquals(changedPaths(fake, before, merged), [at(-1), at(1)].sort());
  assertEquals(fake.filesAt('main')[at(1)], dayText(day(1)));
  const build = await pages(gh, r, merged);
  assertEquals([build.commit, build.status], [merged, 'built']);
  nothingPushedToMain(fake);
});

Deno.test('duplicate runs: the same files again open nothing new and push nothing', async () => {
  const { fake, gh } = await scene();
  const first = await run(gh);
  const refWrites = () => fake.writes.filter(w => w.path.startsWith('/git/refs')).length;
  const pushes = refWrites();
  assertEquals(await run(gh), first, 'a second run before the merge reuses the pull request as it is');
  assertEquals(refWrites(), pushes);
  assertEquals(fake.pulls.length, 1);

  await check(gh, first);
  await mergeIt(gh, first);
  const writes = fake.writes.length;
  assertEquals(await run(gh), {}, 'after the merge, main already has everything');
  assertEquals(await run(gh, []), {});
  assertEquals(fake.writes.length, writes, 'nothing written at all');
  assertEquals(fake.pulls.length, 1);
  nothingPushedToMain(fake);
});

Deno.test('a later run (or a rebuild) replaces the pull request\'s commit, and the old commit can\'t be merged', async () => {
  const { fake, gh } = await scene();
  const first = await run(gh);
  const rebuilt = dayText(day(1), { edit: f => (f.prompts[0].q = 'A rebuilt question?') });
  const second = await run(gh, [{ path: at(1), text: rebuilt }]);
  assertEquals(second.pr, first.pr);
  assertNotEquals(second.sha, first.sha);
  assertEquals(fake.commits.get(second.sha).parents, [fake.refs.get('main')]);
  const files = fake.filesAt(second.sha);
  assertEquals(files[at(1)], rebuilt);
  assertEquals(files[at(-1)], dayText(day(-1), { answers: true }), 'yesterday\'s answers, still waiting, kept');

  await assertRejects(() => check(gh, first), Error, 'is now at');
  await assertRejects(() => mergeIt(gh, first), Error, 'modified');
  assertEquals(fake.mainMoves, []);
  await check(gh, second);
  await mergeIt(gh, second);
  assertEquals(fake.filesAt('main')[at(1)], rebuilt);
  nothingPushedToMain(fake);
});

Deno.test('a stale pull request: files still waiting are kept, but main\'s newer copy wins', async () => {
  const { fake, gh } = await scene();
  const first = await run(gh);
  const byHand = dayText(day(1), { edit: f => (f.prompts[1].q = 'Fixed by hand?') });
  await fake.pushToMain({ [at(1)]: byHand });
  const next = await run(gh, [{ path: at(2), text: dayText(day(2)) }]);
  assertEquals(next.pr, first.pr);
  const files = fake.filesAt(next.sha);
  assertEquals(files[at(-1)], dayText(day(-1), { answers: true }), 'still waiting, kept');
  assertEquals(files[at(1)], byHand, 'changed on main since, so main\'s copy stays');
  assertEquals(files[at(2)], dayText(day(2)));
  assertEquals(changedPaths(fake, fake.refs.get('main'), next.sha), [at(-1), at(2)].sort());
  await check(gh, next);
  await mergeIt(gh, next);
  nothingPushedToMain(fake);
});

Deno.test('a pull request whose files main already has is closed, not merged', async () => {
  const { fake, gh } = await scene();
  const first = await run(gh);
  await fake.pushToMain(Object.fromEntries(todaysFiles().map(f => [f.path, f.text])));
  assertEquals(await run(gh, []), { closed: first.pr });
  assertEquals([fake.pulls[0].state, fake.pulls[0].merged], ['closed', false]);
  assertEquals(await run(gh, []), {});
  nothingPushedToMain(fake);
});

Deno.test('failed generation: nothing is collected, and a run with nothing new publishes nothing', async () => {
  const { fake, gh } = await scene();
  // The generator stopped part-way: git lists a file that isn't there, or one cut short.
  const copied = [];
  const write = path => copied.push(path);
  const missing = () => { throw new Deno.errors.NotFound('gone'); };
  await assertRejects(() => collect({ changes: [{ status: 'A', path: at(1) }], read: missing, write, today: TODAY, log: quiet }), Deno.errors.NotFound);
  await assertRejects(() => collect({ changes: [{ status: 'A', path: at(1) }], read: () => dayText(day(1)).slice(0, 80), write, today: TODAY, log: quiet }), Error, 'valid JSON');
  await assertRejects(() => collect({ changes: [{ status: 'M', path: at(1) }], read: () => '', write, today: TODAY, log: quiet }), Error, 'empty');
  assertEquals(copied, []);
  assertEquals(await collect({ changes: [], read: missing, write, today: TODAY, log: quiet }), { files: [] });
  assertEquals(await run(gh, []), {});
  assertEquals(fake.writes, []);
});

Deno.test('an answer in today\'s or a later day\'s file is refused at every step, before anything is written', async () => {
  const { fake, gh } = await scene();
  const leaks = [
    { path: at(1), text: dayText(day(1), { answers: true }) },
    { path: at(0), text: dayText(day(0), { withT: true }) },
    { path: at(3), text: dayText(day(3), { edit: f => (f.prompts[2].t = ['a', 'b', 'c', 'd']) }) },
  ];
  for (const leak of leaks) {
    await assertRejects(() => run(gh, [...todaysFiles(), leak]), Error, 'isn\'t over');
    assertThrows(() => checkFiles([leak], TODAY), Error, 'isn\'t over');
    const copied = [];
    await assertRejects(() => collect({ changes: [{ status: 'A', path: leak.path }, { status: 'M', path: at(-1) }], read: p => p === leak.path ? leak.text : todaysFiles()[0].text, write: p => copied.push(p), today: TODAY, log: quiet }), Error, 'isn\'t over');
    assertEquals(copied, [], 'nothing handed on, not even the good file');
  }
  assertEquals(fake.writes, []);
  // A pull request that holds one anyway (made by hand on the branch) is never merged...
  await fake.pushToBranch(BRANCH, { [at(1)]: dayText(day(1), { answers: true }) });
  const pr = fake.openPull(BRANCH, APP);
  await assertRejects(() => check(gh, { pr, sha: fake.refs.get(BRANCH) }), Error, 'isn\'t over');
  // ...and a later run won't carry it forward (one that makes the file again replaces it).
  await assertRejects(() => run(gh, [todaysFiles()[0]]), Error, 'isn\'t over');
  assertEquals(fake.mainMoves, []);
});

Deno.test('unexpected files are refused: in what was generated, handed on, or found in the pull request', async () => {
  const { fake, gh } = await scene();
  for (const path of ['data/pool.json', 'data/history.json', '.github/workflows/backup-checks.yml', 'tests/daily-files.test.js', 'data/daily/notes.txt']) {
    await assertRejects(() => collect({ changes: [{ status: 'M', path }], read: () => '{}\n', write: () => assert(false), today: TODAY, log: quiet }), Error, 'only touch');
    await assertRejects(() => run(gh, [{ path, text: '{}\n' }]), Error, 'only touch');
  }
  for (const status of ['D', 'R']) {
    await assertRejects(() => collect({ changes: [{ status, path: at(-2) }], read: () => '', write: () => assert(false), today: TODAY, log: quiet }), Error, 'automation may only add or update');
  }
  assertEquals(fake.writes, []);

  // The pull request changes the check itself (or anything else) next to a valid day file.
  for (const [path, text] of [['.github/workflows/backup-checks.yml', 'name: Backup safety checks\non: push\n'], ['tests/daily-files.test.js', ''], ['js/game.js', 'leak();\n']]) {
    const { fake, gh } = await scene();
    await fake.pushToBranch(BRANCH, { [at(1)]: dayText(day(1)), [path]: text });
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha: fake.refs.get(BRANCH) }), Error, 'more than day files');
    await assertRejects(() => run(gh), Error, 'changes the daily job doesn\'t make');
    assertEquals(fake.mainMoves, []);
  }
  // Two commits on the branch, even of day files.
  {
    const { fake, gh } = await scene();
    await fake.pushToBranch(BRANCH, { [at(1)]: dayText(day(1)) });
    await fake.pushToBranch(BRANCH, { [at(2)]: dayText(day(2)) });
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha: fake.refs.get(BRANCH) }), Error, 'exactly one commit');
    await assertRejects(() => run(gh), Error, 'not exactly one');
  }
  // A day file deleted in the pull request.
  {
    const { fake, gh } = await scene();
    const sha = await fake.pushToBranch(BRANCH, { [at(-2)]: null });
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha }), Error, 'deleted');
  }
});

Deno.test('a daily pull request someone else opened, or more than one, is refused', async () => {
  const { fake, gh } = await scene();
  await fake.pushToBranch(BRANCH, { [at(1)]: dayText(day(1)) });
  const pr = fake.openPull(BRANCH, 'someone');
  await assertRejects(() => run(gh), Error, 'isn\'t the daily app\'s own');
  await assertRejects(() => check(gh, { pr, sha: fake.refs.get(BRANCH) }), Error, 'opened by someone');
  fake.openPull(BRANCH, APP);
  await assertRejects(() => run(gh), Error, 'more than one');
  assertEquals(fake.mainMoves, []);
  // A pull request from another branch, or into another branch, isn't the daily one.
  const { fake: f2, gh: g2 } = await scene();
  await f2.pushToBranch('other', { [at(1)]: dayText(day(1)) });
  const other = f2.openPull('other', APP);
  await assertRejects(() => check(g2, { pr: other, sha: f2.refs.get('other') }), Error, 'doesn\'t come from');
});

Deno.test('failed safety checks stop the merge', async () => {
  const { fake, gh } = await scene();
  fake.checks = 'failure';
  const r = await run(gh);
  await assertRejects(() => check(gh, r), Error, 'didn\'t pass');
  assertEquals(fake.mainMoves, []);
});

Deno.test('safety checks that never finish or never start stop the merge, and a late pass lets it go on', async () => {
  for (const state of ['pending', 'none']) {
    const { fake, gh } = await scene();
    fake.checks = state;
    const r = await run(gh);
    await assertRejects(() => check(gh, r, { timeoutMs: 25 * 60_000 }), Error, 'in time');
    assertEquals(fake.mainMoves, []);
  }
  const { fake, gh } = await scene();
  fake.checks = 'pending';
  const r = await run(gh);
  const finish = t => t >= 120_000 && Object.assign(fake.checkRuns.at(-1), { status: 'completed', conclusion: 'success' });
  assert(await check(gh, r, clock(finish)));
});

Deno.test('a passing check from another workflow, run, pull request, fork or app, or made through the API, doesn\'t count', async () => {
  const forged = [
    (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr, path: '.github/workflows/other.yml' }),
    (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr, event: 'workflow_dispatch' }),
    (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr, repo: 'someone/delve' }),
    (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr + 1 }),
    (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr, base: 'other' }),
    (fake, r) => fake.addRun({ sha: r.sha, pr: null }),
    (fake, r) => fake.addCheckOnly({ sha: r.sha, suite: 1 }),
  ];
  for (const forge of forged) {
    const { fake, gh } = await scene();
    fake.checks = 'none';
    const r = await run(gh);
    forge(fake, r);
    await assertRejects(() => check(gh, r), Error, 'in time');
    assertEquals(fake.mainMoves, []);
  }
  // The real checks failed: a passing check of the same name next to them doesn't help, whether
  // made through the API in the same check suite or by another workflow on the same commit.
  for (const forge of [(fake, r, real) => fake.addCheckOnly({ sha: r.sha, suite: real.check_suite_id }), (fake, r) => fake.addRun({ sha: r.sha, pr: r.pr, path: '.github/workflows/other.yml' })]) {
    const { fake, gh } = await scene();
    fake.checks = 'failure';
    const r = await run(gh);
    forge(fake, r, fake.runs.at(-1));
    await assertRejects(() => check(gh, r), Error, 'didn\'t pass');
  }
  // The real workflow, but its job under another name, or its job's check doesn't match the job.
  {
    const { fake, gh } = await scene();
    fake.checks = 'none';
    const r = await run(gh);
    fake.addRun({ sha: r.sha, pr: r.pr, jobName: 'Something else' });
    await assertRejects(() => check(gh, r), Error, 'didn\'t pass');
  }
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    fake.runs.at(-1).jobs[0].check_suite = { id: 1 };
    await assertRejects(() => check(gh, r), Error, 'doesn\'t match the job');
  }
  // A newer run of the real checks decides: a re-run that failed after one that passed.
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    fake.addRun({ sha: r.sha, pr: r.pr, conclusion: 'failure' });
    await assertRejects(() => check(gh, r), Error, 'didn\'t pass');
  }
  // Runs of other events, if GitHub's filter let them through, still don't count.
  {
    const { fake, gh } = await scene();
    fake.checks = 'none';
    fake.filterEvents = false;
    const r = await run(gh);
    fake.addRun({ sha: r.sha, pr: r.pr, event: 'workflow_dispatch' });
    fake.addRun({ sha: r.sha, pr: r.pr, event: 'push' });
    await assertRejects(() => check(gh, r), Error, 'in time');
  }
  // GitHub lists fewer runs than it counts: the checks can't be confirmed.
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    fake.addRun({ sha: r.sha, pr: r.pr, path: '.github/workflows/other.yml' });
    fake.hideRuns = true;
    await assertRejects(() => check(gh, r), Error, 'didn\'t list every workflow run');
  }
});

Deno.test('what a commit changes comes from its full file lists: a change GitHub\'s comparison leaves out still stops it', async () => {
  // GitHub's comparison lists at most 300 files without saying so. Here it lists two: the day
  // files, and not the change to the game that sorts after them.
  for (const files of [{ [at(1)]: dayText(day(1)), [at(2)]: dayText(day(2)), 'js/game.js': 'leak();\n' }, { [at(1)]: dayText(day(1)), [at(2)]: dayText(day(2)), 'data/daily/zz.txt': 'x' }]) {
    const { fake, gh } = await scene();
    fake.compareFileLimit = 2;
    const sha = await fake.pushToBranch(BRANCH, files);
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha }), Error, 'add up');
    await assertRejects(() => run(gh), Error, 'changes the daily job doesn\'t make');
    fake.compareFileLimit = 300;
    await assertRejects(() => check(gh, { pr, sha }), Error, 'more than day files');
    assertEquals(fake.mainMoves, []);
  }
  // A comparison that lists fewer files than there are, even only day files, doesn't add up.
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    fake.compareFileLimit = 1;
    await assertRejects(() => check(gh, r), Error, 'comparison lists 1 changed files, but the commit\'s own file lists show 2');
    await assertRejects(() => run(gh), Error, 'comparison lists 1 changed files');
  }
  // GitHub cutting a commit's own file list short stops every step that reads it.
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    await check(gh, r);
    const merged = await mergeIt(gh, r);
    const next = await run(gh, [{ path: at(2), text: dayText(day(2)) }]);
    fake.truncateTrees = true;
    await assertRejects(() => pages(gh, r, merged), Error, 'didn\'t list every file');
    await assertRejects(() => check(gh, next), Error, 'didn\'t list every file');
    await assertRejects(() => run(gh, [{ path: at(3), text: dayText(day(3)) }]), Error, 'didn\'t list every file');
  }
  // A day file that is a link, or turned into one, isn't a plain file.
  for (const mode of ['120000', '100755']) {
    const { fake, gh } = await scene();
    const sha = await fake.pushToBranch(BRANCH, { [at(1)]: { text: dayText(day(1)), mode } });
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha }), Error, 'isn\'t a plain file');
    await assertRejects(() => run(gh, [{ path: at(-1), text: dayText(day(-1), { answers: true }) }]), Error, 'isn\'t a plain file');
  }
  {
    const { fake, gh } = await scene();
    const sha = await fake.pushToBranch(BRANCH, { [at(0)]: { text: dayText(day(0)), mode: '120000' } });
    const pr = fake.openPull(BRANCH, APP);
    await assertRejects(() => check(gh, { pr, sha }), Error, 'changes more than day files');
  }
  // GitHub serving a file's text other than the commit's: the text that would be checked isn't
  // what would be merged, so it stops.
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    fake.rawText = (path, text) => path === at(1) ? dayText(day(1), { edit: f => (f.prompts[0].q = 'Something else?') }) : text;
    await assertRejects(() => check(gh, r), Error, 'contents don\'t match the commit');
    await assertRejects(() => run(gh, [todaysFiles()[0]]), Error, 'contents don\'t match the pull request\'s commit');
    assertEquals(fake.mainMoves, []);
  }
  // The changes between two file lists.
  const f = (sha, mode = '100644', type = 'blob') => ({ sha, mode, type });
  assertEquals(diffTrees(new Map([['a', f('1')], ['b', f('2')], ['c', f('3')], ['d', f('4')]]), new Map([['a', f('1')], ['b', f('9')], ['c', f('3', '120000')], ['e', f('5')]])).map(c => `${c.status} ${c.path}`),
    ['M b', 'T c', 'D d', 'A e']);
});

Deno.test('the environment holding the app\'s key must let only main use it, with no bypass', async () => {
  const env = async change => {
    const { fake, gh } = await scene();
    change(fake);
    return checkEnvironment({ gh, log: quiet });
  };
  await env(() => {});
  await assertRejects(() => env(f => (f.environment = null)), Error, 'there is no daily-publish environment');
  await assertRejects(() => env(f => (f.environment.can_admins_bypass = true)), Error, 'bypass');
  await assertRejects(() => env(f => delete f.environment.can_admins_bypass), Error, 'bypass');
  await assertRejects(() => env(f => (f.environment.deployment_branch_policy = null)), Error, 'Selected branches');
  await assertRejects(() => env(f => (f.environment.deployment_branch_policy = { protected_branches: true, custom_branch_policies: false })), Error, 'Selected branches');
  for (const policies of [[], [{ name: 'main', type: 'tag' }], [{ name: '*', type: 'branch' }], [{ name: 'main', type: 'branch' }, { name: 'automation/*', type: 'branch' }]]) {
    await assertRejects(() => env(f => (f.environment.policies = policies)), Error, 'only deployment branch rule');
  }
  const { fake, gh } = await scene();
  await checkEnvironment({ gh, log: quiet });
  assertEquals(fake.writes, [], 'checking writes nothing');
});

Deno.test('merge failures: the pull request moved, a conflict, or GitHub\'s rules say no; nothing is merged', async () => {
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    await check(gh, r);
    await fake.pushToBranch(BRANCH, { [at(2)]: dayText(day(2)) });
    await assertRejects(() => mergeIt(gh, r), Error, '409');
    await assertRejects(() => check(gh, r), Error, 'is now at');
    assertEquals(fake.mainMoves, []);
  }
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    await check(gh, r);
    await fake.pushToMain({ [at(1)]: dayText(day(1), { edit: f => (f.prompts[0].q = 'Other?') }) });
    await assertRejects(() => mergeIt(gh, r), Error, 'conflict');
    assertEquals(fake.mainMoves.map(m => m.how), ['push']);
  }
  {
    const { fake, gh } = await scene();
    const r = await run(gh);
    await check(gh, r);
    fake.mergeable = false;
    await assertRejects(() => mergeIt(gh, r), Error, '405');
    assertEquals(fake.mainMoves, []);
    // The next run picks the same pull request up again, and merges it once GitHub allows.
    fake.mergeable = true;
    const again = await run(gh);
    assertEquals(again, r);
    await check(gh, again);
    await mergeIt(gh, again);
    nothingPushedToMain(fake);
  }
  const { gh: spare } = await scene();
  await assertRejects(() => merge({ gh: spare, pr: 1, sha: 'main', today: TODAY, log: quiet }), Error, 'Not a commit id');
});

Deno.test('GitHub Pages: the merge published, a failed build, none in time, or a later build', async () => {
  const day1 = async pagesState => {
    const { fake, gh } = await scene();
    fake.pages = pagesState;
    const r = await run(gh);
    await check(gh, r);
    return { fake, gh, r, merged: await mergeIt(gh, r) };
  };
  {
    const { gh, r, merged } = await day1('built');
    assertEquals((await pages(gh, r, merged)).commit, merged);
    await assertRejects(() => pages(gh, r, 'f'.repeat(40)), Error, 'isn\'t the one expected');
  }
  {
    const { gh, r, merged } = await day1('errored');
    await assertRejects(() => pages(gh, r, merged), Error, 'failed to build');
  }
  {
    const { fake, r, merged } = await day1('none');
    const before = fake.writes.length;
    let gets = 0;
    const counting = github({ token: TOKEN, repo: REPO, fetch: (url, init) => (gets++, fake.fetch(url, init)) });
    await assertRejects(() => pages(counting, r, merged), Error, 'in time');
    assert(gets < 100, `${gets} requests while waiting ten minutes`);
    assertEquals(fake.writes.length, before, 'waiting writes nothing');
  }
  {
    const { fake, gh, r, merged } = await day1('none');
    fake.pages = 'built';
    let later;
    const push = async t => { if (t === 30_000) later = await fake.pushToMain({ 'js/game.js': 'export {}; // later\n' }); };
    const build = await pages(gh, r, merged, clock(push));
    assertEquals(build.commit, later, 'a later build includes the merge');
  }
});

Deno.test('the publisher writes only its own branch: main moves only by a pull request merge', async () => {
  assertEquals(BASE, 'main');
  assert(BRANCH.startsWith('automation/') && BRANCH !== BASE);
  const src = await Deno.readTextFile(new URL('tools/daily-pr.mjs', ROOT));
  const writes = [...src.matchAll(/gh\.(post|patch|put)\(\s*(`[^`]*`|'[^']*')/g)].map(m => `${m[1]} ${m[2]}`).sort();
  assertEquals(writes, [
    "patch `/git/refs/heads/${BRANCH}`",
    'patch `/pulls/${pr.number}`',
    'patch `/pulls/${pr.number}`',
    "post '/git/commits'",
    "post '/git/refs'",
    "post '/git/trees'",
    "post '/pulls'",
    'put `/pulls/${pr}/merge`',
  ]);
  assert(src.includes("gh.post('/git/refs', { ref: `refs/heads/${BRANCH}`, sha })"));
  assert(!/\bgit\s+push\b|Deno\.Command\(\s*['"]git['"][^)]*push/.test(src), 'no git push');
});

Deno.test('GitHub errors stop the step and never show the token', async () => {
  const failing = github({ token: TOKEN, repo: REPO, fetch: () => Promise.resolve(new Response(JSON.stringify({ message: 'Server Error' }), { status: 500 })) });
  const e = await assertRejects(() => run(failing), Error, 'GitHub answered 500');
  assert(!e.message.includes(TOKEN));
  const { fake } = await scene();
  const wrong = github({ token: 'wrong', repo: REPO, fetch: fake.fetch });
  const e2 = await assertRejects(() => run(wrong), Error, '401');
  assert(!e2.message.includes('wrong'));
  assertThrows(() => github({ token: '', repo: REPO }), Error, 'GH_TOKEN');
  assertThrows(() => github({ token: TOKEN, repo: 'not a repo' }), Error, 'GITHUB_REPOSITORY');
  await assertRejects(() => publish({ gh: github({ token: TOKEN, repo: REPO, fetch: fake.fetch }), files: [], today: TODAY, appBot: '', log: quiet }), Error, 'APP_SLUG');
});

// ------------------------------------------------------------------- the command line, end to end
const can = name => Deno.permissions.querySync({ name }).state === 'granted';
const endToEnd = can('run') && can('write') && Deno.permissions.querySync({ name: 'net', host: '127.0.0.1' }).state === 'granted';

Deno.test({
  name: 'the command line, end to end: collect, check, publish, verify, merge and confirm, as the workflow runs them',
  ignore: !endToEnd,
  async fn() {
    const tool = new URL('tools/daily-pr.mjs', ROOT).pathname;
    const tmp = await Deno.makeTempDir({ prefix: 'daily-pr-' });
    const KEEP = Object.fromEntries(['PATH', 'HOME', 'DENO_DIR', 'XDG_CACHE_HOME'].flatMap(k => Deno.env.get(k) ? [[k, Deno.env.get(k)]] : []));
    const cmd = async (args, { cwd = tmp, env = {}, allow = [] } = {}) => {
      const output = await Deno.makeTempFile({ dir: tmp });
      const out = await new Deno.Command(Deno.execPath(), {
        args: ['run', '--no-config', '--allow-read', `--allow-write=${tmp}`, '--allow-run=git', '--allow-net=127.0.0.1',
          '--allow-env=GH_TOKEN,APP_SLUG,GITHUB_REPOSITORY,GITHUB_API_URL,GITHUB_OUTPUT', ...allow, tool, ...args],
        cwd, env: { ...KEEP, GITHUB_OUTPUT: output, ...env }, clearEnv: true, stdout: 'piped', stderr: 'piped',
      }).output();
      const text = new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr);
      assert(!text.includes(TOKEN), 'the token was printed');
      const outputs = Object.fromEntries((await Deno.readTextFile(output)).trim().split('\n').filter(Boolean).map(l => l.split('=')));
      return { ok: out.success, text, outputs };
    };
    const git = (...args) => new Deno.Command('git', { args, cwd: `${tmp}/repo`, stdout: 'null', stderr: 'null' }).output();
    const write = (path, text) => Deno.writeTextFile(`${tmp}/repo/${path}`, text);
    try {
      // A checkout, then what the generator writes (and a lock file outside data/, never published).
      await Deno.mkdir(`${tmp}/repo/data/daily`, { recursive: true });
      await write(at(-1), dayText(day(-1)));
      await write(at(0), dayText(day(0)));
      await write('deno.lock', '{}\n');
      await git('init', '-q');
      await git('add', '.');
      await git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'start');
      await write(at(-1), dayText(day(-1), { answers: true }));
      await write(at(1), dayText(day(1)));
      await write('deno.lock', '{"changed": true}\n');

      const out = `${tmp}/out`;
      const c = await cmd(['collect', '--out', out], { cwd: `${tmp}/repo` });
      assert(c.ok, c.text);
      assertEquals(c.outputs, { changed: 'true' });
      assertEquals([...Deno.readDirSync(`${out}/data/daily`)].map(e => e.name).sort(), [`${day(-1)}.json`, `${day(1)}.json`]);
      assert((await cmd(['check', '--files', out])).ok);

      // Anything else under data/, or an answer before its day, stops it with nothing handed on.
      await write('data/pool.json', '{}\n');
      const bad = await cmd(['collect', '--out', `${tmp}/out2`], { cwd: `${tmp}/repo` });
      assert(!bad.ok && bad.text.includes('::error::'), bad.text);
      assertEquals(bad.outputs, {});
      await Deno.remove(`${tmp}/repo/data/pool.json`);
      await write(at(2), dayText(day(2), { answers: true }));
      assert(!(await cmd(['collect', '--out', `${tmp}/out3`], { cwd: `${tmp}/repo` })).ok);
      await Deno.remove(`${tmp}/repo/${at(2)}`);
      // Handed-on files that aren't plain day files are refused before any token is made.
      await Deno.mkdir(`${tmp}/odd/data/daily`, { recursive: true });
      await Deno.symlink(`${out}/${at(1)}`, `${tmp}/odd/${at(1)}`);
      assert(!(await cmd(['check', '--files', `${tmp}/odd`])).ok);
      await Deno.writeTextFile(`${tmp}/odd/data/pool.json`, '{}\n');
      assert(!(await cmd(['check', '--files', `${tmp}/odd`])).ok);
      assert((await cmd(['check', '--files', `${tmp}/none`])).ok, 'no files at all is a run with nothing new');

      // With no database the job stops at the day boundary check, before anything is collected:
      // the old generator's files are never published.
      const noDb = await new Deno.Command(Deno.execPath(), {
        args: ['run', '--allow-net', '--allow-read', '--allow-env', new URL('tools/check-day-boundary.mjs', ROOT).pathname],
        cwd: ROOT.pathname, env: KEEP, clearEnv: true, stdout: 'piped', stderr: 'piped',
      }).output();
      const said = new TextDecoder().decode(noDb.stdout) + new TextDecoder().decode(noDb.stderr);
      assert(!noDb.success && said.includes('::error::No database'), said);

      // The GitHub steps, against the stand-in served on this machine.
      const { fake } = await scene();
      const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, async req => {
        const body = await req.text();
        return fake.fetch(req.url, { method: req.method, headers: { authorization: req.headers.get('authorization'), accept: req.headers.get('accept') }, body: body || undefined });
      });
      try {
        const env = { GH_TOKEN: TOKEN, APP_SLUG: APP.replace('[bot]', ''), GITHUB_REPOSITORY: REPO, GITHUB_API_URL: `http://127.0.0.1:${server.addr.port}` };
        assert((await cmd(['environment'], { env })).ok);
        fake.environment.can_admins_bypass = true;
        const open = await cmd(['environment'], { env });
        assert(!open.ok && open.text.includes('::error::'), open.text);
        fake.environment.can_admins_bypass = false;
        const p = await cmd(['publish', '--files', out], { env });
        assert(p.ok, p.text);
        assertEquals(p.outputs.pr, '1');
        assertEquals(p.outputs.sha, fake.refs.get(BRANCH));
        const wrong = await cmd(['verify', '--pr', '1', '--sha', fake.refs.get('main')], { env });
        assert(!wrong.ok && wrong.text.includes('::error::'));
        const v = await cmd(['verify', '--pr', '1', '--sha', p.outputs.sha], { env });
        assert(v.ok, v.text);
        const m = await cmd(['merge', '--pr', '1', '--sha', p.outputs.sha], { env });
        assert(m.ok, m.text);
        assertEquals(m.outputs.merged, fake.refs.get('main'));
        const g = await cmd(['confirm', '--pr', '1', '--merge-sha', m.outputs.merged], { env });
        assert(g.ok, g.text);
        assertEquals(fake.filesAt('main')[at(1)], dayText(day(1)));
        assertEquals(fake.filesAt('main')['deno.lock'], undefined, 'nothing outside data/daily was published');
        nothingPushedToMain(fake);
        assert(!(await cmd(['merge', '--pr', 'x', '--sha', p.outputs.sha], { env })).ok);
      } finally {
        await server.shutdown();
      }
    } finally {
      await Deno.remove(tmp, { recursive: true });
    }
  },
});
