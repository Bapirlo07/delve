// Where `deno task backup --restore` may write. A restore goes only to the address given for it
// in RESTORE_DB_URL, never to SUPABASE_DB_URL (the live database's address, which the other tools
// and the workflows use), and never to the live project the game itself uses (js/config.js). The
// restore also refuses any database that already holds data (engine/backup.js, dataInTheWay), so
// these checks are a first line: they stop a mistyped or copied address before it connects.

// The Supabase project the game uses, from js/config.js ("https://<ref>.supabase.co").
export function liveProjectRef(configText) {
  const m = /supabaseUrl:\s*['"]https:\/\/([a-z0-9]+)\.supabase\.co\b/i.exec(configText || '');
  return m ? m[1].toLowerCase() : null;
}

// A Supabase database address names its project in the host (db.<ref>.supabase.co) or, through
// the connection pooler, in the user name (postgres.<ref>).
export function projectRefOf(url) {
  const u = parse(url);
  if (!u) return null;
  return /^db\.([a-z0-9]+)\.supabase\.co$/.exec(u.host)?.[1] ?? /^[a-z_]+\.([a-z0-9]+)$/.exec(u.user)?.[1] ?? null;
}

// Why the restore may not use this address, or null if it may.
export function restoreTargetProblem({ restoreUrl, liveUrl, liveRef }) {
  if (!restoreUrl?.trim()) {
    return 'Set RESTORE_DB_URL to the scratch project\'s database address for this one command. ' +
      'A restore never uses SUPABASE_DB_URL, which is the live database\'s address.';
  }
  const target = parse(restoreUrl);
  const live = liveUrl?.trim() ? parse(liveUrl) : null;
  if (liveUrl?.trim() && (restoreUrl.trim() === liveUrl.trim() || (target && live && target.host === live.host &&
      target.user === live.user && target.db === live.db))) {
    return 'RESTORE_DB_URL is the same database as SUPABASE_DB_URL, the live one. Restore into a fresh scratch project.';
  }
  // Everything in the address but the password, which could contain anything.
  const shown = target ? target.withoutPassword : restoreUrl.toLowerCase();
  for (const ref of [liveRef, liveUrl?.trim() && projectRefOf(liveUrl)]) {
    if (ref && shown.includes(ref.toLowerCase())) {
      return `RESTORE_DB_URL points at the live project (${ref}). Restore into a fresh scratch project.`;
    }
  }
  return null;
}

function parse(url) {
  try {
    const u = new URL(String(url).trim());
    if (!/^postgres(?:ql)?:$/.test(u.protocol)) return null;
    const user = decodeURIComponent(u.username).toLowerCase();
    u.password = '';
    return { host: u.hostname.toLowerCase(), user, db: decodeURIComponent(u.pathname).toLowerCase(), withoutPassword: decodeURIComponent(u.href).toLowerCase() };
  } catch {
    return null;
  }
}
