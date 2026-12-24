// What the admin sign-in page and the dashboard share: the Supabase client, and requests to the
// admin server function. Neither page decides who gets in: the function checks every request.

export const CFG = window.DELVE_CONFIG || {};
const BASE = String(CFG.supabaseUrl || '').replace(/\/$/, '');
export const configured = !!(BASE && CFG.supabaseAnonKey);

// Another site showing these pages in a frame could trick an admin into clicking. (GitHub Pages
// can't send the header that forbids framing.)
export const framed = window.top !== window.self;

// js/vendor/supabase-js, a copy kept with the site so no other server's code runs on these pages.
export const connect = () => window.supabase.createClient(BASE, CFG.supabaseAnonKey, { auth: { persistSession: true, detectSessionInUrl: true } });

// Ends the sign-in: on the server, everywhere it's used, and on this device even when the server
// can't be reached. (The key is the one supabase-js keeps the session under.)
export async function signOut(client, scope = 'global') {
  try { await client?.auth.signOut({ scope }); } catch { /* the device's copy still goes */ }
  try { localStorage.removeItem(`sb-${new URL(BASE).hostname.split('.')[0]}-auth-token`); } catch { /* nothing kept */ }
}

// Asks the admin function for an action. Errors carry its code and status.
export async function callAdmin(action, fields = {}, token = null) {
  const headers = { 'Content-Type': 'application/json', apikey: CFG.supabaseAnonKey || '' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(`${BASE}/functions/v1/admin`, { method: 'POST', headers, body: JSON.stringify({ action, ...fields }) });
  } catch {
    throw new Error('Could not reach the server. Check your connection.');
  }
  const body = await res.json().catch(() => ({}));
  if (res.ok) return body.result;
  const err = new Error(body?.error?.message || `Request failed (${res.status})`);
  err.code = body?.error?.code;
  err.status = res.status;
  throw err;
}
