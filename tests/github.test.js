// Starting a GitHub Actions workflow from a server function, against a fake GitHub.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createWorkflowStarter, GithubError, GITHUB_API } from '../engine/github.js';

const TOKEN = 'github_pat_TESTSECRET';
function fakeGithub(reply) {
  const calls = [];
  return { calls, fetch: (url, init) => { calls.push({ url, init }); return Promise.resolve(reply()); } };
}

Deno.test('without a token or a repository there is nothing to start runs with', () => {
  assertEquals(createWorkflowStarter({ token: '', repo: 'owner/name', workflow: 'w.yml' }), null);
  assertEquals(createWorkflowStarter({ token: TOKEN, repo: undefined, workflow: 'w.yml' }), null);
  assertEquals(createWorkflowStarter({ token: '  ', repo: ' ', workflow: 'w.yml' }), null);
});

Deno.test('starting a workflow sends one dispatch request for the right repository, workflow and branch', async () => {
  const gh = fakeGithub(() => new Response(null, { status: 204 }));
  const start = createWorkflowStarter({ token: ` ${TOKEN}\n`, repo: 'owner/name', workflow: 'question-checker.yml', fetch: gh.fetch });
  await start();
  assertEquals(gh.calls.length, 1);
  const { url, init } = gh.calls[0];
  assertEquals(url, `${GITHUB_API}/repos/owner/name/actions/workflows/question-checker.yml/dispatches`);
  assertEquals([init.method, init.headers.Authorization, JSON.parse(init.body)], ['POST', `Bearer ${TOKEN}`, { ref: 'main', inputs: {} }]);
  assert(init.headers['User-Agent'], 'GitHub refuses requests without a User-Agent');
  // What the dashboard's Run now sends, so the Action does that run and no other.
  await start({ from_dashboard: 'true' });
  assertEquals(JSON.parse(gh.calls[1].init.body), { ref: 'main', inputs: { from_dashboard: 'true' } });
});

Deno.test('a refusal says what to fix, and never repeats the token or GitHub\'s reply', async () => {
  for (const [status, hint] of [[401, 'wrong or has expired'], [403, 'Actions: Read and write'], [404, 'can\'t find the repository'], [422, 'switched off'], [500, 'HTTP 500']]) {
    const gh = fakeGithub(() => new Response(JSON.stringify({ message: `Bad credentials for ${TOKEN}` }), { status }));
    const start = createWorkflowStarter({ token: TOKEN, repo: 'owner/name', workflow: 'w.yml', fetch: gh.fetch });
    const e = await assertRejects(() => start(), GithubError);
    assert(e.message.includes(hint), `${status}: ${e.message}`);
    assert(!e.message.includes(TOKEN) && !e.message.includes('Bad credentials'));
  }
});

Deno.test('a repository that isn\'t owner/name, or a GitHub that doesn\'t answer, fails without a request going astray', async () => {
  const gh = fakeGithub(() => new Response(null, { status: 204 }));
  const bad = createWorkflowStarter({ token: TOKEN, repo: 'https://github.com/owner/name', workflow: 'w.yml', fetch: gh.fetch });
  assertEquals((await assertRejects(() => bad(), GithubError)).code, 'config');
  assertEquals(gh.calls.length, 0);

  const down = createWorkflowStarter({ token: TOKEN, repo: 'owner/name', workflow: 'w.yml', fetch: () => Promise.reject(new TypeError(`connect failed for ${TOKEN}`)) });
  const e = await assertRejects(() => down(), GithubError);
  assertEquals([e.code, e.message], ['unreachable', 'GitHub couldn\'t be reached']);
  const slow = createWorkflowStarter({ token: TOKEN, repo: 'owner/name', workflow: 'w.yml', timeoutMs: 20,
    fetch: (_url, init) => new Promise((_ok, no) => init.signal.addEventListener('abort', () => no(init.signal.reason))) });
  assertEquals((await assertRejects(() => slow(), GithubError)).message, 'GitHub took too long to answer');
});
