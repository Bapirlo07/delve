// The rules for the game's daily files (data/daily/<day>.json) that the Daily questions job may
// publish. The files are public, and the game plays the current day through the server, which
// never sends answers before a prompt is answered; so a day's file carries its answers only once
// the day is over (engine/scheduler.js, syncDailyFiles). These rules check that again, outside the
// generator, before anything is published, before it is merged (tools/daily-pr.mjs) and on every
// pull request (tests/daily-files.test.js, in the required Backup safety checks).
//
// "Today" is the UTC date: the challenge day starts at reset_utc_hour, which must be 0. The
// scheduler and the server read that hour from the live database (scoring_config 'daily'), so the
// Daily questions job checks it there on every run (tools/check-day-boundary.mjs) and publishes
// nothing unless it is RESET_UTC_HOUR; tests/daily-files.test.js checks the scheduler's default
// and the migration's value.
export const RESET_UTC_HOUR = 0;

export const DAY_FILE = /^data\/daily\/(\d{4}-\d{2}-\d{2})\.json$/;
// A day file is under a kilobyte without answers and up to about 40 KB with them; a rebuild
// rewrites a few. Anything far bigger is a mistake.
export const MAX_FILE_BYTES = 512 * 1024;
export const MAX_FILES = 40;
const TOP_KEYS = ['date', 'generated', 'prompts', 'answers'];
const PROMPT_KEYS = ['id', 'q', 't', 'src'];
// A question's slug or id (a uuid), as the database allows them.
const PROMPT_ID = /^[a-z0-9][a-z0-9-]{0,199}$/;
// The generation time as the generator writes it (Date.prototype.toISOString).
const GENERATED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const utcDay = (now = new Date()) => now.toISOString().slice(0, 10);

export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return utcDay(d);
}

const realDate = day => /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(`${day}T00:00:00Z`)) &&
  utcDay(new Date(`${day}T00:00:00Z`)) === day;

// Why this text may not be published as this file today, or [] if it may. Problems name the file
// and the rule, never the file's contents.
export function dayFileProblems(path, text, today) {
  const m = DAY_FILE.exec(path);
  if (!m) return [`${path}: only data/daily/<YYYY-MM-DD>.json files may be published`];
  const day = m[1];
  if (!realDate(day)) return [`${path}: ${day} isn't a real date`];
  if (!realDate(today)) throw new Error(`not a day: ${today}`);
  if (typeof text !== 'string' || !text.trim()) return [`${path}: is empty`];
  const problems = [];
  const bad = message => problems.push(`${path}: ${message}`);
  if (new TextEncoder().encode(text).length > MAX_FILE_BYTES) bad(`is larger than ${MAX_FILE_BYTES} bytes`);
  if (!text.endsWith('\n')) bad('doesn\'t end with a newline, as the generator writes it');
  let file;
  try {
    file = JSON.parse(text);
  } catch {
    return [...problems, `${path}: isn't valid JSON`];
  }
  if (!file || typeof file !== 'object' || Array.isArray(file)) return [...problems, `${path}: isn't a JSON object`];
  // Exactly as the generator writes it (JSON.stringify, then a newline). The game is served the
  // text itself, so nothing may be in it that reading it as JSON drops: a field given twice keeps
  // only its last value, and the first could carry answers.
  if (JSON.stringify(file) + '\n' !== text) bad('isn\'t written exactly as the generator writes it (a field given twice, or other spacing or escapes)');

  if (Object.keys(file).some(k => !TOP_KEYS.includes(k))) bad('has fields the generator doesn\'t write');
  if (file.date !== day) bad('says it is for another day');
  if (typeof file.generated !== 'string' || !GENERATED.test(file.generated) || Number.isNaN(Date.parse(file.generated))) bad('has no generation time');
  if (typeof file.answers !== 'boolean') bad('must say whether it carries answers ("answers": true or false)');
  const prompts = Array.isArray(file.prompts) ? file.prompts : null;
  if (!prompts || prompts.length < 1 || prompts.length > 20) {
    bad('must list between 1 and 20 prompts');
    return problems;
  }
  for (const [i, p] of prompts.entries()) {
    const at = `prompt ${i + 1}`;
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      bad(`${at} isn't an object`);
      continue;
    }
    if (Object.keys(p).some(k => !PROMPT_KEYS.includes(k))) bad(`${at} has fields the generator doesn't write`);
    if (typeof p.id !== 'string' || !PROMPT_ID.test(p.id)) bad(`${at} has no id (a question's slug or id)`);
    if (typeof p.q !== 'string' || !p.q.trim() || p.q.length > 1000) bad(`${at} has no question`);
    if (p.src !== 'database') bad(`${at} doesn't come from the database`);
    if ('t' in p && !(Array.isArray(p.t) && p.t.length === 4 && p.t.every(x => typeof x === 'string'))) bad(`${at} has malformed answers`);
  }

  const withAnswers = prompts.filter(p => p && typeof p === 'object' && 't' in p).length;
  if (day >= today) {
    // Today's and later days: prompts only, whatever the file says about itself.
    if (file.answers !== false) bad(`says it carries answers, but ${day} isn't over (today is ${today})`);
    if (withAnswers) bad(`lists answers, but ${day} isn't over (today is ${today})`);
  } else if (file.answers === true && withAnswers !== prompts.length) {
    bad('says it carries answers, but not every prompt has them');
  } else if (file.answers === false && withAnswers) {
    bad('says it carries no answers, but lists some');
  }
  return problems;
}

// changes: [{ status, path }], status 'A' (added) or 'M' (modified) for the only allowed kinds.
// Automation may only add or update day files: nothing else, and nothing deleted or renamed.
export function changeProblems(changes) {
  const problems = [];
  if (changes.length > MAX_FILES) problems.push(`${changes.length} files change; a daily update changes at most ${MAX_FILES}`);
  for (const c of changes) {
    if (!DAY_FILE.test(c.path)) problems.push(`${c.path}: automated changes may only touch data/daily/<YYYY-MM-DD>.json`);
    else if (c.status !== 'A' && c.status !== 'M') problems.push(`${c.path}: ${KIND[c.status] || 'changed in another way'}; automation may only add or update day files`);
  }
  return problems;
}
const KIND = { D: 'deleted', R: 'renamed', C: 'copied', T: 'changed type', U: 'unmerged' };

// `git status --porcelain=v1 -z --untracked-files=all` as [{ status, path }].
export function parsePorcelain(out) {
  const parts = out.split('\0').filter(Boolean);
  const changes = [];
  for (let i = 0; i < parts.length; i++) {
    const xy = parts[i].slice(0, 2);
    const path = parts[i].slice(3);
    let status;
    if (xy === '??') status = 'A';
    else if (xy.includes('R') || xy.includes('C')) {
      status = xy.includes('R') ? 'R' : 'C';
      i++; // the old name follows
    } else if (xy.includes('D')) status = 'D';
    else if (xy.includes('U') || xy === 'AA') status = 'U';
    else if (xy.includes('T')) status = 'T';
    else if (xy.includes('A')) status = 'A';
    else if (xy.includes('M')) status = 'M';
    else status = '?';
    changes.push({ status, path });
  }
  return changes;
}

// Day files are plain files (git mode 100644), never links, submodules or anything else.
// changes: [{ status, path, type, mode }], as diffTrees() in tools/daily-pr.mjs gives them.
export const plainFileProblems = changes =>
  changes.filter(c => c.status !== 'D' && (c.type !== 'blob' || c.mode !== '100644')).map(c => `${c.path}: isn't a plain file`);

// A GitHub compare/commit file status as a change kind.
export const fromGitHub = f => ({ status: { added: 'A', modified: 'M', removed: 'D', renamed: 'R', copied: 'C', changed: 'T' }[f.status] || '?', path: f.filename });
