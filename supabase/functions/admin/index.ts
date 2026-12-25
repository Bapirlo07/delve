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

// Optional secrets for signing in (docs/setup.md, step 9):
//   ADMIN_SESSION_HOURS    how long a sign-in lasts, 1 to 168 hours (12 without it)
//   ADMIN_LOGIN_EMAIL      which admin the password page signs in, when there is more than one

import { serveJson } from '../_shared/serve.ts';
import { handleAdmin } from '../../../engine/admin-api.js';
import { callerAddress, createAuth, handleSignIn, sessionHours, signedInAt } from '../../../engine/admin-login.js';
import { createWorkflowStarter } from '../../../engine/github.js';

// Read on each request, so secrets set later are used without deploying again. The workflow is
// started for the run asked for here and nothing else (its from_dashboard input).
const startChecker = () => {
  const start = createWorkflowStarter({
    token: Deno.env.get('GITHUB_DISPATCH_TOKEN'), repo: Deno.env.get('GITHUB_REPO'), workflow: 'question-checker.yml',
  });
  return start && (() => start({ from_dashboard: 'true' }));
};

const auth = createAuth({ url: Deno.env.get('SUPABASE_URL'), key: Deno.env.get('SUPABASE_ANON_KEY') });

serveJson('admin', (db, user, body, token) => handleAdmin(db, user, body, {
  startChecker: startChecker(),
  session: { signedInAt: signedInAt(token), hours: sessionHours(Deno.env.get('ADMIN_SESSION_HOURS')), end: () => auth.endSession(token) },
}), {
  // Dataset imports carry up to 500 questions, so this function accepts larger requests.
  maxBody: 5_000_000,
  // The dashboard signs out on a 401, so a moment's trouble at Supabase Auth mustn't look like one.
  sayAuthDown: true,
  // The one thing it does for someone not signed in yet.
  open: {
    signIn: (db, body, req) => handleSignIn(db, { password: body.password, address: callerAddress(req.headers) }, { auth, email: Deno.env.get('ADMIN_LOGIN_EMAIL') }),
  },
});
