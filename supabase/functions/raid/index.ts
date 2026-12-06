// Raid server function (Supabase Edge Function). Checks the player's sign-in, then hands the
// request to engine/raid-api.js. Players can sign in anonymously; they just need a user id.
//
// Deploy:  npx supabase@latest functions deploy raid --use-api --no-verify-jwt
//          (--use-api bundles on Supabase's side, which includes ../../../engine; Docker bundling doesn't)

import { serveJson } from '../_shared/serve.ts';
import { handleRaid } from '../../../engine/raid-api.js';

serveJson('raid', handleRaid);
