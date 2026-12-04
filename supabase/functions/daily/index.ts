// Daily server function (Supabase Edge Function) for the game's daily delve. Checks the
// player's sign-in (an anonymous account is enough), then hands the request to
// engine/daily-api.js.
//
// Deploy:  npx supabase@latest functions deploy daily --use-api --no-verify-jwt

import { serveJson } from '../_shared/serve.ts';
import { handleDaily } from '../../../engine/daily-api.js';

serveJson('daily', handleDaily);
