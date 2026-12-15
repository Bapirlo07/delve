// A small stand-in for the parts of GitHub's REST API that tools/daily-pr.mjs uses: refs, commits,
// trees (with git modes, and the `truncated` flag), file contents, comparisons (whose file list
// GitHub cuts at 300 without saying so), pull requests and their merges, workflow runs with their
// jobs and checks, environments and GitHub Pages builds. Ids are real git blob ids, so the tool's
// own checks of them hold.
//
// It records every write, and how main changed, so the tests can show nothing pushes to main: the
// only way main moves is a pull request merge (or `pushToMain`, a person's own push in a test).

import { blobSha, CHECK_NAME, CHECK_WORKFLOW, ENVIRONMENT } from '../../tools/daily-pr.mjs';

export const REPO = 'owner/delve';
export const APP = 'delve-daily[bot]';
export const TOKEN = 'test-token-not-a-real-one';

async function sha1(text) {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}
const HEX = /^[0-9a-f]{40}$/;
const PLAIN = '100644';
const same = (a, b) => a?.blob === b?.blob && a?.mode === b?.mode;

export class FakeGitHub {
  // files: { path: text } on main to start with.
  static async create(files = {}) {
    const g = new FakeGitHub();
    const tree = new Map();
    for (const [p, t] of Object.entries(files)) tree.set(p, { blob: await g.#blob(t), mode: PLAIN });
    g.refs.set('main', await g.#commit(await g.#tree(tree), [], 'start'));
    return g;
  }

  blobs = new Map(); // id -> text
  trees = new Map(); // id -> Map(path -> { blob, mode })
  commits = new Map(); // id -> { tree, parents, message }
  refs = new Map(); // branch -> commit id
  pulls = [];
  runs = []; // workflow runs: { id, path, event, head_sha, check_suite_id, head_repository, pull_requests, jobs }
  checkRuns = []; // every check, each the same object as its job when it has one
  pagesBuilds = []; // newest first
  writes = []; // [{ method, path, body }]
  mainMoves = []; // [{ how, sha }]: 'merge' (a pull request) or 'push' (a person, in a test)
  // What the Backup safety checks do on each new commit of a pull request:
  // 'success' | 'failure' | 'pending' (never finish) | 'none' (never start).
  checks = 'success';
  // What GitHub Pages does after main moves: 'built' | 'errored' | 'none'.
  pages = 'built';
  mergeable = true;
  actor = APP; // who opens pull requests
  truncateTrees = false; // GitHub cutting a tree's file list short
  compareFileLimit = 300; // GitHub lists at most this many files in a comparison, silently
  hideRuns = false; // GitHub listing fewer workflow runs than it counts
  filterEvents = true; // GitHub keeping only runs of the asked-for event (false: a filter that slipped)
  rawText = null; // (path, text) => text: GitHub serving a file's text other than the commit's
  // The environment holding the daily app's key, as GitHub reports it (null: there is none).
  environment = { can_admins_bypass: false, deployment_branch_policy: { protected_branches: false, custom_branch_policies: true }, policies: [{ name: 'main', type: 'branch' }] };
  #n = 0;

  async #blob(text) {
    const id = await blobSha(text);
    this.blobs.set(id, text);
    return id;
  }
  async #tree(map) {
    const id = await sha1(JSON.stringify(['tree', ...[...map].sort(([a], [b]) => a.localeCompare(b))]));
    this.trees.set(id, new Map(map));
    return id;
  }
  async #commit(tree, parents, message) {
    const id = await sha1(JSON.stringify(['commit', tree, parents, message, ++this.#n]));
    this.commits.set(id, { tree, parents, message });
    return id;
  }

  resolve(ref) {
    if (HEX.test(ref) && this.commits.has(ref)) return ref;
    return this.refs.get(ref) ?? null;
  }
  filesAt(ref) {
    const tree = this.trees.get(this.commits.get(this.resolve(ref)).tree);
    return Object.fromEntries([...tree].map(([p, e]) => [p, this.blobs.get(e.blob)]));
  }
  #ancestors(sha) {
    const seen = new Set();
    const todo = [sha];
    while (todo.length) {
      const s = todo.pop();
      if (seen.has(s)) continue;
      seen.add(s);
      todo.push(...this.commits.get(s).parents);
    }
    return seen;
  }
  #mergeBase(a, b) {
    const ofA = this.#ancestors(a);
    const todo = [b];
    const seen = new Set();
    while (todo.length) {
      const s = todo.shift();
      if (ofA.has(s)) return s;
      if (seen.has(s)) continue;
      seen.add(s);
      todo.push(...this.commits.get(s).parents);
    }
    return null;
  }
  #chain(from, to) { // first-parent commits after `to`, up to `from`, oldest first
    const out = [];
    for (let s = from; s && s !== to; s = this.commits.get(s).parents[0]) out.unshift(s);
    return out;
  }
  #diff(t1, t2) { // as GitHub's comparison lists files
    const a = this.trees.get(t1), b = this.trees.get(t2);
    const out = [];
    for (const p of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      if (!a.has(p)) out.push({ filename: p, status: 'added', sha: b.get(p).blob });
      else if (!b.has(p)) out.push({ filename: p, status: 'removed', sha: null });
      else if (a.get(p).mode !== b.get(p).mode) out.push({ filename: p, status: 'changed', sha: b.get(p).blob });
      else if (a.get(p).blob !== b.get(p).blob) out.push({ filename: p, status: 'modified', sha: b.get(p).blob });
    }
    return out;
  }
  #treeOf = sha => this.commits.get(sha).tree;
  #commitJson = sha => ({ sha, parents: this.commits.get(sha).parents.map(p => ({ sha: p })) });
  #openPullFor = branch => this.pulls.find(p => p.state === 'open' && p.head.ref === branch);

  // A workflow run with one job (and that job's check). Defaults: the real Backup safety checks
  // for pull request `pr` into main, from this repository.
  addRun({ sha, pr, conclusion = 'success', path = CHECK_WORKFLOW, event = 'pull_request', repo = REPO, base = 'main', jobName = CHECK_NAME }) {
    const suite = ++this.#n;
    const done = conclusion !== 'pending';
    const job = { id: ++this.#n, name: jobName, head_sha: sha, status: done ? 'completed' : 'in_progress', conclusion: done ? conclusion : null, app: { slug: 'github-actions' }, check_suite: { id: suite } };
    this.checkRuns.push(job);
    const run = { id: ++this.#n, path, event, head_sha: sha, check_suite_id: suite, head_repository: { full_name: repo }, pull_requests: pr ? [{ number: pr, base: { ref: base } }] : [], jobs: [job] };
    this.runs.push(run);
    return run;
  }
  // A check made through the API (by a token that may write checks): no workflow job behind it.
  addCheckOnly({ sha, suite, conclusion = 'success', name = CHECK_NAME }) {
    const check = { id: ++this.#n, name, head_sha: sha, status: 'completed', conclusion, app: { slug: 'github-actions' }, check_suite: { id: suite } };
    this.checkRuns.push(check);
    return check;
  }
  // The Backup safety checks running for a pull request's new commit.
  #runChecks(sha, pr) {
    if (this.checks !== 'none') this.addRun({ sha, pr, conclusion: this.checks });
  }
  #runJson(run) {
    const done = run.jobs.every(j => j.status === 'completed');
    const conclusion = !done ? null : run.jobs.every(j => j.conclusion === 'success') ? 'success' : 'failure';
    const { jobs: _, ...rest } = run;
    return { ...rest, status: done ? 'completed' : 'in_progress', conclusion };
  }
  #pagesBuild(sha) {
    if (this.pages === 'none') return;
    this.pagesBuilds.unshift({ commit: sha, status: this.pages, error: { message: this.pages === 'errored' ? 'Page build failed.' : null } });
  }
  #pull(p) {
    const head = p.state === 'open' ? this.refs.get(p.head.ref) : p.head.sha;
    return { ...p, head: { ...p.head, sha: head } };
  }

  // A person's own commit straight to main (what the ruleset will stop; here only to set a scene).
  async pushToMain(files, message = 'by hand') {
    const main = this.refs.get('main');
    const tree = new Map(this.trees.get(this.#treeOf(main)));
    for (const [p, t] of Object.entries(files)) t === null ? tree.delete(p) : tree.set(p, { blob: await this.#blob(t), mode: PLAIN });
    const sha = await this.#commit(await this.#tree(tree), [main], message);
    this.refs.set('main', sha);
    this.mainMoves.push({ how: 'push', sha });
    this.#pagesBuild(sha);
    return sha;
  }
  // Someone else's commit on a branch (with `parent`, on top of that commit instead). A value is
  // the file's text, null to delete it, or { text, mode } for another git mode (120000: a link).
  async pushToBranch(branch, files, { parent } = {}) {
    const base = parent ?? this.refs.get(branch) ?? this.refs.get('main');
    const tree = new Map(this.trees.get(this.#treeOf(base)));
    for (const [p, v] of Object.entries(files)) {
      if (v === null) tree.delete(p);
      else tree.set(p, typeof v === 'string' ? { blob: await this.#blob(v), mode: PLAIN } : { blob: await this.#blob(v.text), mode: v.mode });
    }
    const sha = await this.#commit(await this.#tree(tree), [base], 'someone else');
    this.refs.set(branch, sha);
    const open = this.#openPullFor(branch);
    if (open) this.#runChecks(sha, open.number);
    return sha;
  }
  // A pull request opened by `actor` (default: whoever `actor` is now).
  openPull(branch, actor = this.actor, base = 'main') {
    const number = this.pulls.length + 1;
    this.pulls.push({ number, state: 'open', merged: false, merge_commit_sha: null, user: { login: actor }, head: { ref: branch, repo: { full_name: REPO } }, base: { ref: base }, title: 'by hand', body: '' });
    this.#runChecks(this.refs.get(branch), number);
    return number;
  }
  directWritesToMain() {
    return this.writes.filter(w => /\/git\/refs\/heads\/main$/.test(w.path) || (w.path === '/git/refs' && w.body?.ref === 'refs/heads/main'));
  }

  fetch = async (url, init = {}) => {
    const u = new URL(url);
    const reply = (status, body, raw = false) =>
      new Response(body === null ? null : raw ? body : JSON.stringify(body), { status, headers: { 'content-type': raw ? 'text/plain' : 'application/json' } });
    if (init.headers?.authorization !== `Bearer ${TOKEN}`) return reply(401, { message: 'Bad credentials' });
    const prefix = `/repos/${REPO}`;
    if (!u.pathname.startsWith(prefix)) return reply(404, { message: 'Not Found' });
    const path = decodeURIComponent(u.pathname.slice(prefix.length));
    const q = u.searchParams;
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    const raw = init.headers?.accept === 'application/vnd.github.raw+json';
    if (method !== 'GET') this.writes.push({ method, path, body });
    let m;

    if (method === 'GET' && (m = path.match(/^\/git\/ref\/heads\/(.+)$/))) {
      return this.refs.has(m[1]) ? reply(200, { object: { sha: this.refs.get(m[1]) } }) : reply(404, { message: 'Not Found' });
    }
    if (method === 'PATCH' && (m = path.match(/^\/git\/refs\/heads\/(.+)$/))) {
      if (!this.refs.has(m[1])) return reply(422, { message: 'Reference does not exist' });
      if (!this.commits.has(body.sha)) return reply(422, { message: 'Object does not exist' });
      if (!body.force && !this.#ancestors(body.sha).has(this.refs.get(m[1]))) return reply(422, { message: 'Update is not a fast forward' });
      this.refs.set(m[1], body.sha);
      const open = this.#openPullFor(m[1]);
      if (open) this.#runChecks(body.sha, open.number);
      return reply(200, { object: { sha: body.sha } });
    }
    if (method === 'POST' && path === '/git/refs') {
      const branch = String(body.ref).replace(/^refs\/heads\//, '');
      if (this.refs.has(branch)) return reply(422, { message: 'Reference already exists' });
      this.refs.set(branch, body.sha);
      return reply(201, { object: { sha: body.sha } });
    }
    if (method === 'GET' && (m = path.match(/^\/git\/commits\/([0-9a-f]{40})$/))) {
      const c = this.commits.get(m[1]);
      return c ? reply(200, { sha: m[1], tree: { sha: c.tree }, parents: c.parents.map(sha => ({ sha })) }) : reply(404, { message: 'Not Found' });
    }
    if (method === 'GET' && (m = path.match(/^\/git\/trees\/([0-9a-f]{40})$/))) {
      const t = this.trees.get(m[1]);
      if (!t) return reply(404, { message: 'Not Found' });
      if (!q.has('recursive')) return reply(422, { message: 'The stand-in only serves recursive trees' });
      const entries = [];
      for (const p of [...t.keys()].sort()) {
        const parts = p.split('/');
        for (let i = 1; i < parts.length; i++) {
          const dir = parts.slice(0, i).join('/');
          if (!entries.some(e => e.path === dir)) entries.push({ path: dir, mode: '040000', type: 'tree', sha: '0'.repeat(40) });
        }
        entries.push({ path: p, mode: t.get(p).mode, type: 'blob', sha: t.get(p).blob });
      }
      return reply(200, { sha: m[1], tree: this.truncateTrees ? entries.slice(0, 1) : entries, truncated: this.truncateTrees });
    }
    if (method === 'POST' && path === '/git/trees') {
      const tree = new Map(this.trees.get(body.base_tree));
      for (const e of body.tree) tree.set(e.path, { blob: await this.#blob(e.content), mode: e.mode });
      return reply(201, { sha: await this.#tree(tree) });
    }
    if (method === 'POST' && path === '/git/commits') {
      return reply(201, { sha: await this.#commit(body.tree, body.parents, body.message) });
    }
    if (method === 'GET' && path === '/pulls') {
      const [owner, branch] = (q.get('head') || ':').split(':');
      const list = this.pulls.filter(p => (q.get('state') === 'all' || p.state === (q.get('state') || 'open')) && (!q.get('base') || p.base.ref === q.get('base')) &&
        (!q.get('head') || (owner === REPO.split('/')[0] && p.head.ref === branch)));
      return reply(200, list.map(p => this.#pull(p)));
    }
    if ((m = path.match(/^\/pulls\/(\d+)$/))) {
      const p = this.pulls[Number(m[1]) - 1];
      if (!p) return reply(404, { message: 'Not Found' });
      if (method === 'GET') return reply(200, this.#pull(p));
      if (method === 'PATCH') {
        for (const k of ['title', 'body']) if (k in body) p[k] = body[k];
        if (body.state === 'closed' && p.state === 'open') Object.assign(p, { state: 'closed', head: { ...p.head, sha: this.refs.get(p.head.ref) } });
        return reply(200, this.#pull(p));
      }
    }
    if (method === 'POST' && path === '/pulls') {
      if (!this.refs.has(body.head)) return reply(422, { message: 'Validation Failed' });
      if (this.#openPullFor(body.head)) return reply(422, { message: 'A pull request already exists' });
      const number = this.openPull(body.head);
      Object.assign(this.pulls[number - 1], { title: body.title, body: body.body });
      return reply(201, this.#pull(this.pulls[number - 1]));
    }
    if (method === 'PUT' && (m = path.match(/^\/pulls\/(\d+)\/merge$/))) {
      const p = this.pulls[Number(m[1]) - 1];
      if (!p || p.state !== 'open') return reply(405, { message: 'Pull Request is not mergeable' });
      const head = this.refs.get(p.head.ref);
      if (body.sha && body.sha !== head) return reply(409, { message: 'Head branch was modified. Review and try the merge again.' });
      if (!this.mergeable) return reply(405, { message: 'Repository rule violations found' });
      const main = this.refs.get('main');
      const base = this.#mergeBase(main, head);
      const bt = this.trees.get(this.#treeOf(base)), ht = this.trees.get(this.#treeOf(head)), mt = this.trees.get(this.#treeOf(main));
      const theirs = [...new Set([...bt.keys(), ...ht.keys()])].filter(k => !same(bt.get(k), ht.get(k)));
      if (theirs.some(k => !same(bt.get(k), mt.get(k)))) return reply(405, { message: 'Merge conflict' });
      const tree = new Map(mt);
      for (const k of theirs) ht.has(k) ? tree.set(k, ht.get(k)) : tree.delete(k);
      const sha = await this.#commit(await this.#tree(tree), [main], body.commit_title || p.title);
      this.refs.set('main', sha);
      this.mainMoves.push({ how: 'merge', sha });
      Object.assign(p, { state: 'closed', merged: true, merge_commit_sha: sha, head: { ...p.head, sha: head } });
      this.#pagesBuild(sha);
      return reply(200, { sha, merged: true, message: 'Pull Request successfully merged' });
    }
    if (method === 'GET' && (m = path.match(/^\/compare\/([^.]+)\.\.\.(.+)$/))) {
      const a = this.resolve(m[1]), b = this.resolve(m[2]);
      if (!a || !b) return reply(404, { message: 'Not Found' });
      const base = this.#mergeBase(a, b);
      const ahead = this.#chain(b, base), behind = this.#chain(a, base);
      const status = ahead.length && behind.length ? 'diverged' : ahead.length ? 'ahead' : behind.length ? 'behind' : 'identical';
      const files = this.#diff(this.#treeOf(base), this.#treeOf(b)).slice(0, this.compareFileLimit);
      return reply(200, { status, ahead_by: ahead.length, behind_by: behind.length, merge_base_commit: { sha: base }, commits: ahead.map(this.#commitJson), files });
    }
    if (method === 'GET' && (m = path.match(/^\/contents\/(.+)$/))) {
      const sha = this.resolve(q.get('ref') || 'main');
      const entry = sha && this.trees.get(this.#treeOf(sha)).get(m[1]);
      if (!entry) return reply(404, { message: 'Not Found' });
      const text = this.blobs.get(entry.blob);
      return raw ? reply(200, this.rawText ? this.rawText(m[1], text) : text, true) : reply(200, { type: 'file', path: m[1], sha: entry.blob });
    }
    if (method === 'GET' && path === '/actions/runs') {
      const runs = this.runs.filter(r => (!q.get('head_sha') || r.head_sha === q.get('head_sha')) && (!q.get('event') || !this.filterEvents || r.event === q.get('event')));
      return reply(200, { total_count: runs.length, workflow_runs: (this.hideRuns ? runs.slice(1) : runs).map(r => this.#runJson(r)) });
    }
    if (method === 'GET' && (m = path.match(/^\/actions\/runs\/(\d+)\/jobs$/))) {
      const run = this.runs.find(r => r.id === Number(m[1]));
      if (!run) return reply(404, { message: 'Not Found' });
      return reply(200, { total_count: run.jobs.length, jobs: run.jobs.map(({ app: _a, check_suite: _s, ...j }) => j) });
    }
    if (method === 'GET' && (m = path.match(/^\/check-runs\/(\d+)$/))) {
      const c = this.checkRuns.find(r => r.id === Number(m[1]));
      return c ? reply(200, c) : reply(404, { message: 'Not Found' });
    }
    if (method === 'GET' && (m = path.match(/^\/environments\/([^/]+)(\/deployment-branch-policies)?$/))) {
      if (m[1] !== ENVIRONMENT || !this.environment) return reply(404, { message: 'Not Found' });
      const { policies, ...env } = this.environment;
      if (m[2]) return reply(200, { total_count: policies.length, branch_policies: policies });
      return reply(200, { name: m[1], ...env });
    }
    if (method === 'GET' && path === '/pages/builds') return reply(200, this.pagesBuilds.slice(0, Number(q.get('per_page') || 30)));
    return reply(404, { message: `The stand-in has no ${method} ${path}` });
  };
}
