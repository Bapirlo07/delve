// Admin server function (Supabase Edge Function) for admin.html. Checks the sign-in, then hands
// the request to engine/admin-api.js, which looks up the user's role in the database.
//
// Deploy:  npx supabase@latest functions deploy admin --use-api --no-verify-jwt
//          (--use-api bundles on Supabase's side, which includes ../../../engine)

import { serveJson } from '../_shared/serve.ts';
import { handleAdmin } from '../../../engine/admin-api.js';

// Dataset imports carry up to 500 questions, so this function accepts larger requests.
serveJson('admin', handleAdmin, { maxBody: 5_000_000 });
