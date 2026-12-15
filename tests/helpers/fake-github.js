// A small stand-in for the parts of GitHub's REST API that tools/daily-pr.mjs uses: refs, commits,
// trees, file contents, comparisons, pull requests and their merges, check runs, workflow runs and
// GitHub Pages builds. Ids are real git blob ids, so the tool's own checks of them hold.
//
// It records every write, and how main changed, so the tests can show nothing pushes to main: the
// only way main moves is a pull request merge (or `pushToMain`, a person's own push in a test).

import { blobSha, CHECK_NAME, CHECK_WORKFLOW } from '../../tools/daily-pr.mjs';

export const REPO = 'owner/delve';
export const APP = 'delve-daily[bot]';
export const TOKEN = 'test-token-not-a-real-one';

async function sha1(text) {
  const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}
const HEX = /^[0-9a-f]{40}$/;

export class FakeGitHub {
  // files: { path: text } on main to start with.
  static async create(files = {}) {
    const g = new FakeGitHub();
    const tree = await g.#tree(new Map(await Promise.all(Object.entries(files).map(async ([p, t]) => [p, await g.#blob(t)]))));
    g.refs.set('main', await g.#commit(tree, [], 'start'));
    return g;
  }

  blobs = new Map(); // id -> text
  trees = new Map(); // id -> Map(path -> blob id)
  commits = new Map(); // id -> { tree, parents, message }
  refs = new Map(); // branch -> commit id
  pulls = [];
  checkRuns = [];
  workflowRuns = [];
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
    return Object.fromEntries([...tree].map(([p, b]) => [p, this.blobs.get(b)]));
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
  #diff(t1, t2) {
    const a = this.trees.get(t1), b = this.trees.get(t2);
    const out = [];
    for (const p of [...new Set([...a.keys(), ...b.keys()])].sort()) {
      if (!a.has(p)) out.push({ filename: p, status: 'added', sha: b.get(p) });
      else if (!b.has(p)) out.push({ filename: p, status: 'removed', sha: null });
      else if (a.get(p) !== b.get(p)) out.push({ filename: p, status: 'modified', sha: b.get(p) });
    }
    return out;
  }
  #treeOf = sha => this.commits.get(sha).tree;
  #commitJson = sha => ({ sha, parents: this.commits.get(sha).parents.map(p => ({ sha: p })) });

  // The Backup safety checks running for a pull request's new commit.
  #runChecks(sha) {
    if (this.checks === 'none') return;
    const suite = ++this.#n;
    const done = this.checks !== 'pending';
    this.checkRuns.push({ id: ++this.#n, name: CHECK_NAME, head_sha: sha, status: done ? 'completed' : 'in_progress', conclusion: done ? this.checks : null, app: { slug: 'github-actions' }, check_suite: { id: suite } });
    this.workflowRuns.push({ id: ++this.#n, path: CHECK_WORKFLOW, event: 'pull_request', head_sha: sha, check_suite_id: suite });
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
    for (const [p, t] of Object.entries(files)) t === null ? tree.delete(p) : tree.set(p, await this.#blob(t));
    const sha = await this.#commit(await this.#tree(tree), [main], message);
    this.refs.set('main', sha);
    this.mainMoves.push({ how: 'push', sha });
    this.#pagesBuild(sha);
    return sha;
  }
  // Someone else's commit on a branch (with `parent`, on top of that commit instead); null deletes.
  async pushToBranch(branch, files, { parent } = {}) {
    const base = parent ?? this.refs.get(branch) ?? this.refs.get('main');
    const tree = new Map(this.trees.get(this.#treeOf(base)));
    for (const [p, t] of Object.entries(files)) t === null ? tree.delete(p) : tree.set(p, await this.#blob(t));
    const sha = await this.#commit(await this.#tree(tree), [base], 'someone else');
    this.refs.set(branch, sha);
    if (this.pulls.some(p => p.state === 'open' && p.head.ref === branch)) this.#runChecks(sha);
    return sha;
  }
  // A pull request opened by `actor` (default: whoever `actor` is now).
  openPull(branch, actor = this.actor) {
    const number = this.pulls.length + 1;
    this.pulls.push({ number, state: 'open', merged: false, merge_commit_sha: null, user: { login: actor }, head: { ref: branch, repo: { full_name: REPO } }, base: { ref: 'main' }, title: 'by hand', body: '' });
    this.#runChecks(this.refs.get(branch));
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
      if (this.pulls.some(p => p.state === 'open' && p.head.ref === m[1])) this.#runChecks(body.sha);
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
    if (method === 'POST' && path === '/git/trees') {
      const tree = new Map(this.trees.get(body.base_tree));
      for (const e of body.tree) tree.set(e.path, await this.#blob(e.content));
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
      if (this.pulls.some(p => p.state === 'open' && p.head.ref === body.head)) return reply(422, { message: 'A pull request already exists' });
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
      const theirs = this.#diff(this.#treeOf(base), this.#treeOf(head));
      const ours = new Set(this.#diff(this.#treeOf(base), this.#treeOf(main)).map(f => f.filename));
      if (theirs.some(f => ours.has(f.filename))) return reply(405, { message: 'Merge conflict' });
      const tree = new Map(this.trees.get(this.#treeOf(main)));
      for (const f of theirs) f.sha ? tree.set(f.filename, f.sha) : tree.delete(f.filename);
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
      return reply(200, { status, ahead_by: ahead.length, behind_by: behind.length, merge_base_commit: { sha: base }, commits: ahead.map(this.#commitJson), files: this.#diff(this.#treeOf(base), this.#treeOf(b)) });
    }
    if (method === 'GET' && (m = path.match(/^\/contents\/(.+)$/))) {
      const sha = this.resolve(q.get('ref') || 'main');
      const blob = sha && this.trees.get(this.#treeOf(sha)).get(m[1]);
      if (!blob) return reply(404, { message: 'Not Found' });
      return raw ? reply(200, this.blobs.get(blob), true) : reply(200, { type: 'file', path: m[1], sha: blob });
    }
    if (method === 'GET' && (m = path.match(/^\/commits\/([0-9a-f]{40})\/check-runs$/))) {
      const runs = this.checkRuns.filter(r => r.head_sha === m[1] && (!q.get('check_name') || r.name === q.get('check_name')));
      return reply(200, { total_count: runs.length, check_runs: runs });
    }
    if (method === 'GET' && path === '/actions/runs') {
      return reply(200, { workflow_runs: this.workflowRuns.filter(r => (!q.get('head_sha') || r.head_sha === q.get('head_sha')) && (!q.get('event') || r.event === q.get('event'))) });
    }
    if (method === 'GET' && (m = path.match(/^\/commits\/([0-9a-f]{40})$/))) {
      const c = this.commits.get(m[1]);
      if (!c) return reply(404, { message: 'Not Found' });
      return reply(200, { ...this.#commitJson(m[1]), files: c.parents.length ? this.#diff(this.#treeOf(c.parents[0]), c.tree) : [] });
    }
    if (method === 'GET' && path === '/pages/builds') return reply(200, this.pagesBuilds.slice(0, Number(q.get('per_page') || 30)));
    return reply(404, { message: `The stand-in has no ${method} ${path}` });
  };
}
