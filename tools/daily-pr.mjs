#!/usr/bin/env -S deno run
// Publishes the Daily questions job's files through a pull request, never by pushing to main.
// Each command is one step of .github/workflows/daily-questions.yml:
//
//   collect --out DIR        after generation: check what changed under data/ (only day files,
//                            added or updated, every one valid, no answers before their day is
//                            over) and copy those files to DIR for the publish job
//   check --files DIR        before the publish job gets a token: the same checks, on what arrived
//   publish [--files DIR]    with the daily app's token: put the files (and any still waiting in
//                            an open daily pull request) in one commit on top of main, on the
//                            automation/daily-questions branch, and open or update its one pull
//                            request; or close that pull request if main already has everything
//   verify --pr N --sha S    with the read-only workflow token: check that pull request N is the
//                            daily app's, still at commit S, which is one commit on main changing
//                            only valid day files (so the checks that ran on it are main's own),
//                            and wait for the Backup safety checks to pass on exactly S
//   merge --pr N --sha S     with the daily app's token: squash-merge N only if its head is still S
//   confirm --pr N --merge-sha M
//                            with the read-only token: check the merge commit changed only day
//                            files and is on main, and wait for GitHub Pages to publish it
//
// Every check fails closed: a problem stops the step with an error, and nothing after it runs.
// The token is read from GH_TOKEN and never printed; messages name files and rules, not contents.

import { changeProblems, dayFileProblems, DAY_FILE, fromGitHub, MAX_FILES, parsePorcelain, utcDay } from './daily-files.js';

export const BASE = 'main';
export const BRANCH = 'automation/daily-questions';
export const CHECK_NAME = 'Backup safety checks';
export const CHECK_WORKFLOW = '.github/workflows/backup-checks.yml';

// ---------------------------------------------------------------- GitHub's REST API
export function github({ token, repo, api = 'https://api.github.com', fetch: send = fetch }) {
  if (!token) throw new Error('GH_TOKEN is not set');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo || '')) throw new Error('GITHUB_REPOSITORY is not set');
  async function call(method, path, body, { raw = false, missing = false } = {}) {
    const res = await send(`${api}/repos/${repo}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (missing && res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status < 200 || res.status > 299) {
      let why = '';
      try {
        why = String((await res.json()).message || '').slice(0, 160);
      } catch { /* no message */ }
      const e = new Error(`GitHub answered ${res.status} to ${method} ${path.split('?')[0]}${why ? `: ${why}` : ''}`);
      e.status = res.status;
      throw e;
    }
    if (res.status === 204) return null;
    return raw ? res.text() : res.json();
  }
  return {
    repo,
    owner: repo.split('/')[0],
    get: (path, opts) => call('GET', path, null, opts),
    post: (path, body) => call('POST', path, body),
    patch: (path, body) => call('PATCH', path, body),
    put: (path, body) => call('PUT', path, body),
  };
}

const enc = encodeURIComponent;
const filePath = path => path.split('/').map(enc).join('/');
const SHA = /^[0-9a-f]{40}$/;

// git's id for a file's contents, to compare with what GitHub reports.
export async function blobSha(text) {
  const bytes = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', all)), b => b.toString(16).padStart(2, '0')).join('');
}

function fail(problems, what) {
  const list = Array.isArray(problems) ? problems : [problems];
  const e = new Error(`${what}:\n  - ${list.join('\n  - ')}`);
  e.problems = list;
  throw e;
}

// ---------------------------------------------------------------- collect
// changes: from `git status`; read(path) gives a file's text; write(path, text) copies it out.
export async function collect({ changes, read, write, today, log = console.log }) {
  if (!changes.length) {
    log('No day files changed.');
    return { files: [] };
  }
  const problems = changeProblems(changes);
  if (problems.length) fail(problems, 'The generated changes can\'t be published');
  const files = [];
  for (const { path } of changes) {
    const text = await read(path);
    problems.push(...dayFileProblems(path, text, today));
    files.push({ path, text });
  }
  if (problems.length) fail(problems, 'The generated day files can\'t be published');
  for (const f of files) await write(f.path, f.text);
  log(`Ready to publish: ${files.map(f => f.path).join(', ')}`);
  return { files: files.map(f => f.path) };
}

// ---------------------------------------------------------------- publish
// files: [{ path, text }] from this run (may be empty). appBot: the app's login ("<slug>[bot]").
export async function publish({ gh, files, today, appBot, log = console.log }) {
  if (BRANCH === BASE) throw new Error('the daily branch must not be main');
  if (!appBot) throw new Error('APP_SLUG is not set');
  checkFiles(files, today);

  const main = (await gh.get(`/git/ref/heads/${BASE}`)).object.sha;
  const mainTree = (await gh.get(`/git/commits/${main}`)).tree.sha;
  const open = await gh.get(`/pulls?state=open&base=${BASE}&head=${enc(`${gh.owner}:${BRANCH}`)}&per_page=10`);
  if (open.length > 1) fail(`pull requests ${open.map(p => `#${p.number}`).join(', ')} are all open from ${BRANCH}`, 'There is more than one daily pull request; close the extra ones by hand');
  const pr = open[0] || null;
  if (pr) {
    const whose = [];
    if (pr.user?.login !== appBot) whose.push(`#${pr.number} was opened by ${pr.user?.login}, not ${appBot}`);
    if (pr.head?.repo?.full_name !== gh.repo || pr.head?.ref !== BRANCH) whose.push(`#${pr.number} doesn't come from ${gh.repo}:${BRANCH}`);
    if (whose.length) fail(whose, 'The open daily pull request isn\'t the daily app\'s own; close it by hand');
  }

  // Files waiting in the open pull request that this run didn't make again stay, unless main has
  // changed them since (then main's copy wins).
  const wanted = new Map(files.map(f => [f.path, f.text]));
  if (pr) {
    const cmp = await gh.get(`/compare/${BASE}...${pr.head.sha}`);
    const waiting = cmp.files || [];
    const odd = changeProblems(waiting.map(fromGitHub));
    if (cmp.ahead_by !== 1) odd.push(`#${pr.number} is ${cmp.ahead_by} commits on top of main, not one`);
    if (odd.length) fail(odd, `The open daily pull request #${pr.number} has changes the daily job doesn't make; close it by hand`);
    for (const f of waiting) {
      if (wanted.has(f.filename)) continue;
      const atBase = await gh.get(`/contents/${filePath(f.filename)}?ref=${cmp.merge_base_commit.sha}`, { missing: true });
      const onMain = await gh.get(`/contents/${filePath(f.filename)}?ref=${main}`, { missing: true });
      if ((atBase?.sha || null) !== (onMain?.sha || null)) {
        log(`${f.filename}: main has changed it since #${pr.number} was made, so main's copy stays.`);
        continue;
      }
      const text = await gh.get(`/contents/${filePath(f.filename)}?ref=${pr.head.sha}`, { raw: true });
      const p = dayFileProblems(f.filename, text, today);
      if (p.length) fail(p, `A file waiting in #${pr.number} can't be published`);
      wanted.set(f.filename, text);
      log(`${f.filename}: still waiting in #${pr.number}, kept.`);
    }
  }

  // Only what differs from main goes in.
  const changes = [];
  for (const [path, text] of [...wanted].sort(([a], [b]) => a.localeCompare(b))) {
    const onMain = await gh.get(`/contents/${filePath(path)}?ref=${main}`, { missing: true });
    if (onMain?.sha !== await blobSha(text)) changes.push({ path, text });
  }
  if (changes.length > MAX_FILES) fail(`${changes.length} files`, 'Too many day files for one update');

  if (!changes.length) {
    if (pr) {
      await gh.patch(`/pulls/${pr.number}`, { state: 'closed', body: `${pr.body || ''}\n\nClosed by the daily job: main already has these files.` });
      log(`Nothing to publish; closed #${pr.number}, whose files main already has.`);
      return { closed: pr.number };
    }
    log('Nothing to publish: main already has every day file.');
    return {};
  }

  const tree = (await gh.post('/git/trees', {
    base_tree: mainTree,
    tree: changes.map(c => ({ path: c.path, mode: '100644', type: 'blob', content: c.text })),
  })).sha;
  let sha;
  if (pr) {
    const head = await gh.get(`/git/commits/${pr.head.sha}`);
    if (head.tree.sha === tree && head.parents.length === 1 && head.parents[0].sha === main) sha = pr.head.sha;
  }
  if (sha) {
    log(`#${pr.number} already holds exactly these files on top of main; nothing pushed.`);
  } else {
    const title = `Daily questions for ${today}`;
    sha = (await gh.post('/git/commits', { message: `${title}\n\n${changes.map(c => c.path).join('\n')}\n`, tree, parents: [main] })).sha;
    const branch = await gh.get(`/git/ref/heads/${BRANCH}`, { missing: true });
    if (branch) await gh.patch(`/git/refs/heads/${BRANCH}`, { sha, force: true });
    else await gh.post('/git/refs', { ref: `refs/heads/${BRANCH}`, sha });
    log(`${BRANCH} now holds ${changes.length} day file${changes.length === 1 ? '' : 's'} on top of main (${sha.slice(0, 7)}).`);
  }

  const title = `Daily questions for ${today}`;
  const body = [
    'Made by the Daily questions job. It changes only these day files:',
    '',
    ...changes.map(c => `- \`${c.path}\``),
    '',
    'Today\'s and later days list prompts only; a day\'s answers are added once it is over.',
    'The job merges this itself once the Backup safety checks pass on this exact commit.',
  ].join('\n');
  let number;
  if (pr) {
    await gh.patch(`/pulls/${pr.number}`, { title, body });
    number = pr.number;
    log(`Updated #${number}.`);
  } else {
    number = (await gh.post('/pulls', { title, head: BRANCH, base: BASE, body })).number;
    log(`Opened #${number}.`);
  }
  return { pr: number, sha };
}

// ---------------------------------------------------------------- verify
// Everything about pull request `pr` at commit `sha`, worked out here from GitHub rather than
// taken from the publish job, then the Backup safety checks on exactly that commit.
export async function verify({ gh, pr, sha, today, appBot, timeoutMs = 25 * 60_000, everyMs = 15_000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console.log }) {
  if (!SHA.test(sha)) fail(`"${String(sha).slice(0, 50)}"`, 'Not a commit id');
  if (!appBot) throw new Error('APP_SLUG is not set');
  const p = await gh.get(`/pulls/${pr}`);
  const wrong = [];
  if (p.state !== 'open' || p.merged) wrong.push(`#${pr} isn't open`);
  if (p.base?.ref !== BASE) wrong.push(`#${pr} doesn't merge into ${BASE}`);
  if (p.head?.ref !== BRANCH || p.head?.repo?.full_name !== gh.repo) wrong.push(`#${pr} doesn't come from ${gh.repo}:${BRANCH}`);
  if (p.user?.login !== appBot) wrong.push(`#${pr} was opened by ${p.user?.login}, not ${appBot}`);
  if (p.head?.sha !== sha) wrong.push(`#${pr} is now at ${String(p.head?.sha).slice(0, 7)}, not ${sha.slice(0, 7)}`);
  if (wrong.length) fail(wrong, 'Not merging');

  const cmp = await gh.get(`/compare/${BASE}...${sha}`);
  const c = cmp.commits || [];
  if (cmp.ahead_by !== 1 || c.length !== 1 || c[0].sha !== sha || c[0].parents?.length !== 1 || c[0].parents[0].sha !== cmp.merge_base_commit?.sha) {
    fail(`${sha.slice(0, 7)} is ${cmp.ahead_by} commits on top of main`, 'Not merging: the daily update must be exactly one commit on main');
  }
  const files = cmp.files || [];
  const problems = files.length ? changeProblems(files.map(fromGitHub)) : ['it changes nothing'];
  if (problems.length) fail(problems, 'Not merging: the pull request changes more than day files');
  for (const f of files) {
    const text = await gh.get(`/contents/${filePath(f.filename)}?ref=${sha}`, { raw: true });
    if (f.sha && await blobSha(text) !== f.sha) problems.push(`${f.filename}: its contents don't match the commit`);
    problems.push(...dayFileProblems(f.filename, text, today));
  }
  if (problems.length) fail(problems, 'Not merging: a day file breaks the rules');
  // Nothing outside data/daily changes, so the checks that run on this commit are main's own:
  // the pull request can't have changed the check, its tests or the tools they run.
  log(`${sha.slice(0, 7)} is one commit on main changing only ${files.length} day file${files.length === 1 ? '' : 's'}; all pass.`);

  const start = now();
  for (;;) {
    const runs = (await gh.get(`/commits/${sha}/check-runs?check_name=${enc(CHECK_NAME)}&filter=all&per_page=100`)).check_runs || [];
    const wf = (await gh.get(`/actions/runs?head_sha=${sha}&event=pull_request&per_page=100`)).workflow_runs || [];
    // Only the check from main's Backup safety checks workflow, run for this pull request.
    const trusted = runs.filter(r => r.name === CHECK_NAME && r.app?.slug === 'github-actions' && r.head_sha === sha &&
      wf.some(w => w.check_suite_id === r.check_suite?.id && w.path === CHECK_WORKFLOW && w.event === 'pull_request' && w.head_sha === sha));
    const latest = trusted.sort((a, b) => b.id - a.id)[0];
    if (latest?.status === 'completed') {
      if (latest.conclusion === 'success') {
        log(`The Backup safety checks passed on ${sha.slice(0, 7)}.`);
        return true;
      }
      fail(`they ended "${latest.conclusion}"`, `Not merging: the Backup safety checks didn't pass on ${sha.slice(0, 7)}`);
    }
    if (now() - start >= timeoutMs) fail(latest ? `still ${latest.status}` : 'none has started', `Not merging: the Backup safety checks didn't finish on ${sha.slice(0, 7)} in time`);
    await sleep(everyMs);
  }
}

// ---------------------------------------------------------------- merge
export async function merge({ gh, pr, sha, today, log = console.log }) {
  if (!SHA.test(sha)) fail(`"${String(sha).slice(0, 50)}"`, 'Not a commit id');
  // GitHub merges only if the head is still `sha`, and only as the branch's rules allow.
  const r = await gh.put(`/pulls/${pr}/merge`, { sha, merge_method: 'squash', commit_title: `Daily questions for ${today} (#${pr})` });
  if (!r?.merged || !SHA.test(r.sha || '')) fail(String(r?.message || 'no merge commit'), `#${pr} wasn't merged`);
  log(`Merged #${pr} at ${sha.slice(0, 7)} as ${r.sha.slice(0, 7)}.`);
  return r.sha;
}

// ---------------------------------------------------------------- confirm
export async function confirm({ gh, pr, mergeSha, timeoutMs = 10 * 60_000, everyMs = 10_000, now = Date.now, sleep = ms => new Promise(r => setTimeout(r, ms)), log = console.log }) {
  if (!SHA.test(mergeSha)) fail(`"${String(mergeSha).slice(0, 50)}"`, 'Not a commit id');
  const p = await gh.get(`/pulls/${pr}`);
  if (!p.merged || p.merge_commit_sha !== mergeSha) fail(`#${pr} ${p.merged ? `was merged as ${String(p.merge_commit_sha).slice(0, 7)}` : 'isn\'t merged'}`, 'The merge isn\'t the one expected');
  const c = await gh.get(`/commits/${mergeSha}`);
  const problems = c.parents?.length === 1 ? changeProblems((c.files || []).map(fromGitHub)) : ['it isn\'t a single-parent commit'];
  if (!(c.files || []).length) problems.push('it changes nothing');
  if (problems.length) fail(problems, `The merge commit ${mergeSha.slice(0, 7)} changes more than day files`);
  const onMain = await gh.get(`/compare/${mergeSha}...${BASE}`);
  if (!['identical', 'ahead'].includes(onMain.status)) fail(`main is ${onMain.status} of it`, `The merge commit ${mergeSha.slice(0, 7)} isn't on main`);
  log(`Main has ${mergeSha.slice(0, 7)}, which changes only day files.`);

  // GitHub Pages builds main after each push; a later push may build past the merge, which counts.
  // Each build's commit is compared once (the read-only token has 1,000 requests an hour).
  const covers = new Map([[mergeSha, true]]);
  const start = now();
  for (;;) {
    const builds = (await gh.get('/pages/builds?per_page=20')).filter(b => SHA.test(b.commit || ''));
    const including = [];
    for (const b of builds) {
      if (!covers.has(b.commit)) covers.set(b.commit, (await gh.get(`/compare/${mergeSha}...${b.commit}`)).status === 'ahead');
      if (covers.get(b.commit)) including.push(b);
    }
    const built = including.find(b => b.status === 'built');
    if (built) {
      log(`GitHub Pages published ${built.commit.slice(0, 7)}${built.commit === mergeSha ? '' : `, which includes ${mergeSha.slice(0, 7)}`}.`);
      return built;
    }
    if (including[0]?.status === 'errored') {
      fail(String(including[0].error?.message || 'errored').slice(0, 160), `GitHub Pages failed to build ${including[0].commit.slice(0, 7)}`);
    }
    if (now() - start >= timeoutMs) fail(`no finished build includes ${mergeSha.slice(0, 7)}`, 'GitHub Pages didn\'t publish the merge in time');
    await sleep(everyMs);
  }
}

// ---------------------------------------------------------------- the command line
async function output(pairs) {
  const file = Deno.env.get('GITHUB_OUTPUT');
  const text = Object.entries(pairs).map(([k, v]) => `${k}=${v}\n`).join('');
  if (file) await Deno.writeTextFile(file, text, { append: true });
  else console.log(text.trim());
}

// The files the generate job handed on (none if it changed nothing). Only plain day files, no links.
export async function readFiles(dir) {
  const files = [];
  async function walk(rel) {
    for await (const e of Deno.readDir(rel ? `${dir}/${rel}` : dir)) {
      const path = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory && !e.isSymlink) await walk(path);
      else if (!e.isFile || e.isSymlink || !DAY_FILE.test(path)) fail(path, 'The files handed to the publish job include something other than day files');
      else files.push({ path, text: await Deno.readTextFile(`${dir}/${path}`) });
    }
  }
  try {
    await walk('');
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

// The same rules as publish(), before any token exists.
export function checkFiles(files, today) {
  const problems = changeProblems(files.map(f => ({ status: 'M', path: f.path })));
  for (const f of files) problems.push(...dayFileProblems(f.path, f.text, today));
  if (problems.length) fail(problems, 'These day files can\'t be published');
}

async function main(args) {
  const [cmd, ...rest] = args;
  const opt = name => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const today = utcDay();
  const number = () => {
    const n = opt('--pr');
    if (!/^[1-9]\d{0,8}$/.test(n || '')) fail(`"${String(n).slice(0, 20)}"`, 'Not a pull request number');
    return Number(n);
  };
  const appBot = () => Deno.env.get('APP_SLUG') ? `${Deno.env.get('APP_SLUG')}[bot]` : '';
  const connect = () => github({ token: Deno.env.get('GH_TOKEN'), repo: Deno.env.get('GITHUB_REPOSITORY'), api: Deno.env.get('GITHUB_API_URL') || undefined });

  if (cmd === 'collect') {
    const out = opt('--out');
    if (!out) throw new Error('collect needs --out DIR');
    // data/ is what the job used to commit; nothing outside it (deno.lock, caches) is published.
    const st = await new Deno.Command('git', { args: ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'data'], stdout: 'piped', stderr: 'piped' }).output();
    if (!st.success) throw new Error('git status failed');
    const { files } = await collect({
      changes: parsePorcelain(new TextDecoder().decode(st.stdout)),
      read: path => Deno.readTextFile(path),
      write: async (path, text) => {
        await Deno.mkdir(`${out}/${path.slice(0, path.lastIndexOf('/'))}`, { recursive: true });
        await Deno.writeTextFile(`${out}/${path}`, text);
      },
      today,
    });
    await output({ changed: files.length ? 'true' : 'false' });
  } else if (cmd === 'check') {
    const dir = opt('--files');
    if (!dir) throw new Error('check needs --files DIR');
    const files = await readFiles(dir);
    checkFiles(files, today);
    console.log(files.length ? `Checked again: ${files.map(f => f.path).join(', ')}` : 'No new day files; looking only for a daily pull request still open.');
  } else if (cmd === 'publish') {
    const dir = opt('--files');
    const r = await publish({ gh: connect(), files: dir ? await readFiles(dir) : [], today, appBot: appBot() });
    await output({ pr: r.pr ?? '', sha: r.sha ?? '' });
  } else if (cmd === 'verify') {
    await verify({ gh: connect(), pr: number(), sha: opt('--sha'), today, appBot: appBot() });
  } else if (cmd === 'merge') {
    await output({ merged: await merge({ gh: connect(), pr: number(), sha: opt('--sha'), today }) });
  } else if (cmd === 'confirm') {
    await confirm({ gh: connect(), pr: number(), mergeSha: opt('--merge-sha') });
  } else {
    throw new Error('usage: daily-pr.mjs collect|check|publish|verify|merge|confirm …');
  }
}

if (import.meta.main) {
  try {
    await main(Deno.args);
  } catch (e) {
    console.log(`::error::${String(e.message).split('\n')[0]}`);
    console.error(e.message);
    Deno.exit(1);
  }
}
