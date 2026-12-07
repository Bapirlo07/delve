// Admin server function (Supabase Edge Function) for admin.html. Checks the sign-in, then hands
// the request to engine/admin-api.js, which looks up the user's role in the database.
//
// Deploy:  npx supabase@latest functions deploy admin --use-api --no-verify-jwt
//          (--use-api bundles on Supabase's side, which includes ../../../engine)
//
// Optional secrets, so "Run now" on the Checker page starts the run within a minute instead of
// waiting for the Action's hourly look (docs/setup.md, step 8):
//   GITHUB_DISPATCH_TOKEN  a fine-grained GitHub token for this repository only, with the
//                          "Actions: Read and write" permission
//   GITHUB_REPO            the repository, as owner/name

import { serveJson } from '../_shared/serve.ts';
import { handleAdmin } from '../../../engine/admin-api.js';
import { createWorkflowStarter } from '../../../engine/github.js';

// Read on each request, so secrets set later are used without deploying again. The workflow is
// started for the run asked for here and nothing else (its from_dashboard input).
const startChecker = () => {
  const start = createWorkflowStarter({
    token: Deno.env.get('GITHUB_DISPATCH_TOKEN'), repo: Deno.env.get('GITHUB_REPO'), workflow: 'question-checker.yml',
  });
  return start && (() => start({ from_dashboard: 'true' }));
};

// Dataset imports carry up to 500 questions, so this function accepts larger requests.
serveJson('admin', (db, user, body) => handleAdmin(db, user, body, { startChecker: startChecker() }), { maxBody: 5_000_000 });
