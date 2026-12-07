// Starts a GitHub Actions workflow from a server function (a "workflow_dispatch" event), so a run
// asked for from the admin dashboard begins within a minute instead of waiting for the workflow's
// own scheduled look, which GitHub often starts late.
//
// The token is a fine-grained personal access token for this one repository with the
// "Actions: Read and write" permission and nothing else. It is a secret of the server function:
// it never reaches a browser, and no error here quotes it or GitHub's reply.

export const GITHUB_API = 'https://api.github.com';

export class GithubError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GithubError';
    this.code = code;
  }
}

const REASONS = {
  401: 'the GitHub token is wrong or has expired',
  403: 'the GitHub token isn\'t allowed to start Actions; it needs "Actions: Read and write" on this repository',
  404: 'GitHub can\'t find the repository or the workflow with this token',
  422: 'GitHub refused: the workflow is switched off, or it can\'t be started by hand on that branch',
  429: 'GitHub is limiting requests; try again in a few minutes',
};

// Returns start(inputs) -> resolves once GitHub has accepted the request, or null when there is
// no token or repository to start anything with. A repository that isn't "owner/name" gives a
// starter that always fails, so a typing mistake shows up when it is used, not as a crash.
/** @param {{ token?: string, repo?: string, workflow?: string, ref?: string, fetch?: typeof globalThis.fetch, timeoutMs?: number }} [options] */
export function createWorkflowStarter({ token, repo, workflow, ref = 'main', fetch: fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const secret = String(token || '').trim();
  const name = String(repo || '').trim();
  if (!secret || !name) return null;
  return async function start(inputs = {}) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) throw new GithubError('config', 'GITHUB_REPO must look like owner/name');
    let res;
    try {
      res = await fetchImpl(`${GITHUB_API}/repos/${name}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json', 'User-Agent': 'delve-admin',
        },
        body: JSON.stringify({ ref, inputs }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new GithubError('unreachable', e?.name === 'TimeoutError' ? 'GitHub took too long to answer' : 'GitHub couldn\'t be reached');
    }
    await res.body?.cancel?.();
    if (res.ok) return;
    throw new GithubError(res.status >= 500 ? 'unavailable' : 'refused', REASONS[res.status] || `GitHub answered with an error (HTTP ${res.status})`);
  };
}
