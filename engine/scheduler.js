// Daily challenge scheduler.
//
// Every UTC day (shifted by 'daily'.reset_utc_hour) gets exactly 'daily'.questions approved
// questions, chosen so that:
//   - no question repeats within a day, or within 'daily'.cooldown_days of another day it's on
//   - duplicates and overlapping answer sets never share a day or the cooldown; close variants
//     wait 'daily'.variant_cooldown_days; a question whose wording gives away another's answer
//     ('reveals') isn't on the same day as it, unless the day can't be filled otherwise (the day
//     then records 'reveals' among the rules it relaxed)
//   - at most 'daily'.max_per_category questions share a category, and categories used the day
//     before are picked last
//   - the day aims for 'daily'.difficulty_mix easy / medium / hard questions
//   - questions played in a Raid in the last 'daily'.raid_cooldown_days wait, since the Raid
//     showed their answers
//   - never-used and least recently used questions come first
// If the bank can't satisfy that, rules are relaxed one at a time (difficulty mix, category limit,
// variant cooldown, cooldown, Raid cooldown) and the day records which. Unapproved questions are never used: if
// even the most relaxed pass can't fill the day, nothing is created and an error explains why.
//
// Days are created ahead (scheduleAhead), kept exactly as created, and their scoring is locked
// the day before (lockDue). Every player gets the same challenge for a day.

import { lockDailyScoring } from './rarity.js';
import { PLAYABLE } from './question-bank.js';

const DEFAULTS = { questions: 7, cooldown_days: 30, reset_utc_hour: 0, days_ahead: 3, max_per_category: 2, difficulty_mix: [2, 3, 2], variant_cooldown_days: 14, raid_cooldown_days: 7 };

export class SchedulerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SchedulerError';
    this.code = code;
    this.details = details;
  }
}

export async function dailyConfig(q) {
  const { rows } = await q.query(`select value from scoring_config where key = 'daily'`);
  const c = { ...DEFAULTS, ...(rows[0]?.value || {}) };
  c.questions = Math.max(1, Math.trunc(Number(c.questions)) || 7);
  c.cooldown_days = Math.max(0, Math.trunc(Number(c.cooldown_days)) || 0);
  c.variant_cooldown_days = Math.max(0, Math.trunc(Number(c.variant_cooldown_days)) || 0);
  c.raid_cooldown_days = Math.max(0, Math.trunc(Number(c.raid_cooldown_days)) || 0);
  c.max_per_category = Math.max(1, Math.trunc(Number(c.max_per_category)) || 2);
  c.days_ahead = Math.max(0, Math.trunc(Number(c.days_ahead)) || 0);
  c.reset_utc_hour = Math.min(23, Math.max(0, Math.trunc(Number(c.reset_utc_hour)) || 0));
  // Easy, medium and hard: three whole numbers from 0 up. Anything else (set by hand in the
  // database) means the default mix, rather than a day that can't be made.
  const mix = c.difficulty_mix;
  c.difficulty_mix = Array.isArray(mix) && mix.length === 3 && mix.every(n => Number.isInteger(n) && n >= 0) ? mix : [...DEFAULTS.difficulty_mix];
  return c;
}

// ---------------------------------------------------------------- dates (YYYY-MM-DD, UTC)
const DAY_MS = 864e5;
export const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

// Today's challenge day: the UTC date, shifted so a day starts at reset_utc_hour.
export async function currentDay(q) {
  const cfg = await dailyConfig(q);
  const { rows: [r] } = await q.query(
    `select to_char((now() at time zone 'utc') - make_interval(hours => $1), 'YYYY-MM-DD') as day`, [cfg.reset_utc_hour]);
  return r.day;
}

// ---------------------------------------------------------------- random (seeded by date)
function seedFrom(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function rng(seed) {
  let a = typeof seed === 'string' ? seedFrom(seed) : seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// ---------------------------------------------------------------- selection (pure)
// candidates: [{ id, category, difficulty, uses: [YYYY-MM-DD...], raidUses: [YYYY-MM-DD...], related: [{ id, kind }] }]
// usage:      Map(questionId -> [days]) for every question (to check related questions' use)
// yesterday:  category slugs used on the previous day
// fixed:      questions the day already has and keeps ({ id, category, difficulty, related }), when
//             only some of its places are being filled (a swap); they count towards the category
//             limit and the difficulty mix, and nothing related to them is picked
// Returns { ids, relaxed: [rule...] } (fixed ones included) or throws
// SchedulerError('not_enough_questions').
// The Raid cooldown goes last: repeating a daily question is better than one whose answers a
// Raid has just shown.
export const RELAXATIONS = ['difficulty_mix', 'category_limit', 'variant_cooldown', 'cooldown', 'raid_cooldown'];

// Advisory lock held while choosing questions for a daily challenge or a Raid.
export const QUESTION_PICK_LOCK = 7_271_001;

export function selectQuestions({ day, candidates, usage, yesterday = [], cfg: rawCfg, fixed = [] }) {
  const cfg = { ...DEFAULTS, ...rawCfg };
  // Tie-breaks come from the date and each question's own id, so the result doesn't depend on
  // the order the database returned candidates in.
  const tie = id => rng(`delve-day-${day}-${id}`)();
  const byId = new Map(candidates.map(c => [c.id, c]));
  const nearDay = (days, window) => (days || []).some(d => Math.abs(daysBetween(d, day)) < window);
  // How far (in days) a question is from its nearest use on any other day, before or after.
  // Questions already scheduled for upcoming days are therefore treated as just used.
  const distance = c => Math.min(Infinity, ...(c.uses || []).filter(d => d !== day).map(d => Math.abs(daysBetween(d, day))));

  // Order: never used first, then the furthest from any other day they're on; ties broken by the
  // day's seed. Categories used yesterday go after the others at the same freshness.
  const yest = new Set(yesterday);
  const order = candidates.map(c => ({ c, r: tie(c.id), d: distance(c) })).sort((a, b) => {
    if (a.d !== b.d) return b.d - a.d;
    const ya = yest.has(a.c.category), yb = yest.has(b.c.category);
    if (ya !== yb) return ya ? 1 : -1;
    return a.r - b.r || (a.c.id < b.c.id ? -1 : 1);
  }).map(x => x.c);

  // Every level of relaxation is tried with questions that give each other's answers away kept
  // apart; only if none can fill the day are they allowed together ('reveals' comes last).
  for (const apart of [true, false]) {
    const tied = (a, b) => (a.related || []).some(r => r.id === b.id && (apart || r.kind !== 'reveals'));
    // Questions already fixed on the day (a swap) that give each other away can't be kept apart.
    const reveals = (a, b) => (a.related || []).some(r => r.id === b.id && r.kind === 'reveals');
    if (apart && fixed.some((a, i) => fixed.some((b, j) => j > i && (reveals(a, b) || reveals(b, a))))) continue;
    for (let level = 0; level <= RELAXATIONS.length; level++) {
      const relaxed = RELAXATIONS.slice(0, level);
      const relax = rule => relaxed.includes(rule);
      const eligible = order.filter(c => {
        if (!relax('cooldown') && nearDay(c.uses, cfg.cooldown_days)) return false;
        // A Raid's reveal shows the answers, so a question played in one recently waits too.
        if (!relax('raid_cooldown') && nearDay(c.raidUses, cfg.raid_cooldown_days)) return false;
        for (const r of c.related || []) {
          // A question that only names another's answer can be on any other day.
          if (r.kind === 'reveals') continue;
          const window = r.kind === 'variant' ? (relax('variant_cooldown') ? 0 : cfg.variant_cooldown_days) : (relax('cooldown') ? 0 : cfg.cooldown_days);
          if (window && nearDay(usage.get(r.id), window)) return false;
        }
        return true;
      });
      const picked = [];
      const perCategory = new Map();
      const conflicts = c => picked.some(p => tied(c, p) || tied(p, c));
      const fits = c => !picked.includes(c) && !conflicts(c)
        && (relax('category_limit') || (perCategory.get(c.category) || 0) < cfg.max_per_category);
      const take = c => { picked.push(c); perCategory.set(c.category, (perCategory.get(c.category) || 0) + 1); };
      for (const c of fixed) take(c);

      if (!relax('difficulty_mix')) {
        const mix = cfg.difficulty_mix;
        for (const [i, want] of mix.entries()) {
          let n = fixed.filter(c => c.difficulty === i + 1).length;
          for (const c of eligible) {
            if (picked.length >= cfg.questions || n >= want) break;
            if (c.difficulty === i + 1 && fits(c)) { take(c); n++; }
          }
        }
      }
      for (const c of eligible) {
        if (picked.length >= cfg.questions) break;
        if (fits(c)) take(c);
      }
      if (picked.length === cfg.questions && (relax('difficulty_mix') || mixMet(picked, cfg))) {
        // Shuffle the final order (seeded) so the first prompt isn't always the easiest.
        const ids = picked.map(c => ({ id: c.id, r: tie(`order-${c.id}`) })).sort((a, b) => a.r - b.r).map(x => x.id);
        return { ids, relaxed: apart ? relaxed : [...relaxed, 'reveals'] };
      }
    }
  }
  throw new SchedulerError('not_enough_questions',
    `Only ${byId.size} approved questions are available; a day needs ${cfg.questions} that don't repeat or overlap. Approve more questions.`,
    { available: byId.size, needed: cfg.questions });
}

function mixMet(picked, cfg) {
  const want = cfg.difficulty_mix;
  if (want.reduce((a, b) => a + b, 0) !== cfg.questions) return true;
  return want.every((n, i) => picked.filter(c => c.difficulty === i + 1).length >= n);
}

// ---------------------------------------------------------------- database
async function loadCandidates(q, day, cfg) {
  const { rows: qs } = await q.query(
    `select q.id, c.slug as category, q.difficulty
       from questions q join categories c on c.id = q.category_id
      where q.status = any($1::question_status[]) and q.answer_diversity > 0`, [`{${PLAYABLE.join(',')}}`]);
  const span = Math.max(cfg.cooldown_days, cfg.variant_cooldown_days) + cfg.days_ahead + 1;
  const { rows: uses } = await q.query(
    `select question_id, to_char(used_on, 'YYYY-MM-DD') as day from question_usage
      where context = 'daily' and used_on between $1::date - $2::int and $1::date + $2::int`, [day, span]);
  const usage = new Map();
  for (const u of uses) { if (!usage.has(u.question_id)) usage.set(u.question_id, []); usage.get(u.question_id).push(u.day); }
  const { rows: lastUses } = await q.query(
    `select question_id, to_char(max(used_on), 'YYYY-MM-DD') as day from question_usage where context = 'daily' and used_on < $1::date group by question_id`, [day]);
  const last = new Map(lastUses.map(r => [r.question_id, r.day]));
  const { rows: rel } = await q.query('select question_id, related_id, kind from question_relations');
  const related = new Map();
  for (const r of rel) {
    for (const [a, b] of [[r.question_id, r.related_id], [r.related_id, r.question_id]]) {
      if (!related.has(a)) related.set(a, []);
      related.get(a).push({ id: b, kind: r.kind });
    }
  }
  // Raid plays in the days before this one (a Raid never uses a day that's already scheduled).
  const { rows: raids } = await q.query(
    `select question_id, to_char(max(used_on), 'YYYY-MM-DD') as day from question_usage
      where context = 'raid' and used_on between $1::date - $2::int and $1::date group by question_id`, [day, cfg.raid_cooldown_days]);
  const raidLast = new Map(raids.map(r => [r.question_id, r.day]));
  const candidates = qs.map(x => ({
    id: x.id, category: x.category, difficulty: x.difficulty,
    uses: [...new Set([...(usage.get(x.id) || []), ...(last.get(x.id) ? [last.get(x.id)] : [])])],
    raidUses: raidLast.has(x.id) ? [raidLast.get(x.id)] : [],
    related: related.get(x.id) || [],
  }));
  return { candidates, usage, related };
}

// Creates the challenge for a day, or returns the existing one unchanged.
export async function scheduleDay(db, day) {
  return db.transaction(async tx => {
    const existing = await tx.query('select id from daily_challenges where day = $1', [day]);
    if (existing.rows.length) return { day, challengeId: Number(existing.rows[0].id), created: false };
    await tx.query('select pg_advisory_xact_lock($1)', [QUESTION_PICK_LOCK]);
    const cfg = await dailyConfig(tx);
    const { candidates, usage } = await loadCandidates(tx, day, cfg);
    const { rows: prev } = await tx.query(
      `select distinct c.slug from daily_challenges d join daily_challenge_questions dq on dq.challenge_id = d.id
         join questions q on q.id = dq.question_id join categories c on c.id = q.category_id where d.day = $1::date - 1`, [day]);
    const { ids, relaxed } = selectQuestions({ day, candidates, usage, yesterday: prev.map(r => r.slug), cfg });

    const { rows: [c] } = await tx.query(
      `insert into daily_challenges (day, selection) values ($1, $2) on conflict (day) do nothing returning id`,
      [day, JSON.stringify({ relaxed, candidates: candidates.length })]);
    if (!c) {
      // Another scheduler run created this day a moment ago: keep theirs.
      const { rows: [other] } = await tx.query('select id from daily_challenges where day = $1', [day]);
      return { day, challengeId: Number(other.id), created: false };
    }
    for (const [i, id] of ids.entries()) {
      await tx.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, $2, $3, '{}')`, [c.id, i + 1, id]);
      await tx.query(`insert into question_usage (question_id, used_on, context, challenge_id) values ($1, $2, 'daily', $3)`, [id, day, c.id]);
      await tx.query(
        `update questions set times_used = times_used + 1,
                last_used_on = greatest(coalesce(last_used_on, $2::date), $2::date),
                status = case when status = 'approved' then 'published'::question_status else status end
          where id = $1`, [id, day]);
    }
    return { day, challengeId: Number(c.id), created: true, relaxed, questions: ids };
  });
}

// ---------------------------------------------------------------- swapping one question
// A day changes only while it's just scheduled: its scoring isn't locked, its file isn't published
// and nobody has played it. Today and earlier days never change.
async function swapContext(tx, day, position) {
  const { rows: [c] } = await tx.query('select id, status, selection from daily_challenges where day = $1 for update', [day]);
  if (!c) throw new SchedulerError('not_found', `There's no daily challenge for ${day}`);
  if (c.status !== 'scheduled' || day <= await currentDay(tx)) {
    throw new SchedulerError('not_swappable', `${day} is locked: its scoring is fixed and players get it as it is`);
  }
  // Nobody else picks questions meanwhile (the scheduler, a Raid, another swap).
  await tx.query('select pg_advisory_xact_lock($1)', [QUESTION_PICK_LOCK]);
  const { rows: onDay } = await tx.query(
    `select dq.position, dq.question_id as id, c.slug as category, q.difficulty
       from daily_challenge_questions dq join questions q on q.id = dq.question_id join categories c on c.id = q.category_id
      where dq.challenge_id = $1 order by dq.position`, [c.id]);
  const out = onDay.find(r => r.position === position);
  if (!out) throw new SchedulerError('not_found', `${day} has no question ${position}`);
  const cfg = await dailyConfig(tx);
  const { candidates, usage, related } = await loadCandidates(tx, day, cfg);
  // The question going out stops counting as used that day.
  usage.set(out.id, (usage.get(out.id) || []).filter(d => d !== day));
  const ids = new Set(onDay.map(r => r.id));
  const fixed = onDay.filter(r => r !== out).map(r => ({ id: r.id, category: r.category, difficulty: r.difficulty, related: related.get(r.id) || [] }));
  const { rows: prev } = await tx.query(
    `select distinct c.slug from daily_challenges d join daily_challenge_questions dq on dq.challenge_id = d.id
       join questions q on q.id = dq.question_id join categories c on c.id = q.category_id where d.day = $1::date - 1`, [day]);
  // Fills the one free place from `list`, the day's other questions staying as they are.
  const pick = list => selectQuestions({
    day, candidates: list, usage, yesterday: prev.map(r => r.slug), fixed, cfg: { ...cfg, questions: fixed.length + 1 },
  });
  // The rules the whole day bends once `incoming` is in, for the day's own record. Its questions
  // are checked as when the day was made, against the days before it only (a later day that
  // reuses one of them says so itself), and `placeRelaxed`, the rules this swap bent to fill its
  // place, is added. Both are a run of RELAXATIONS from the start, so the longer one covers both.
  // Two questions on the day that have since been marked as alike can't be checked that way; the
  // day then counts as bending every rule.
  const byId = new Map(candidates.map(x => [x.id, x]));
  const before = days => (days || []).filter(d => d < day);
  const dayRelaxed = (incoming, placeRelaxed) => {
    const own = new Set([...fixed.map(f => f.id), incoming]);
    const earlier = new Map([...usage].map(([id, days]) => [id, before(days)]));
    const list = [...own].map(id => {
      const x = byId.get(id) || fixed.find(f => f.id === id);
      return { ...x, uses: before(x.uses || usage.get(id)) };
    });
    let whole;
    try {
      whole = selectQuestions({ day, candidates: list, usage: earlier, yesterday: prev.map(r => r.slug), cfg: { ...cfg, questions: list.length } }).relaxed;
    } catch (e) {
      if (!(e instanceof SchedulerError)) throw e;
      whole = [...RELAXATIONS];
    }
    // 'reveals' comes after the run, so it is kept from either.
    const run = list => list.filter(r => r !== 'reveals');
    const longer = run(whole).length >= run(placeRelaxed).length ? run(whole) : run(placeRelaxed);
    return whole.includes('reveals') || placeRelaxed.includes('reveals') ? [...longer, 'reveals'] : longer;
  };
  // Questions an editor has taken off this day: the scheduler never puts them back, and they're
  // offered last when choosing (see swapChoices).
  const takenOff = new Set((c.selection?.swaps || []).map(x => x.from));
  return { challengeId: Number(c.id), out, fixed, pick, dayRelaxed, takenOff, pool: candidates.filter(x => !ids.has(x.id)) };
}

// Whether a question can take the free place without bending any rule. Only the difficulty mix may
// change: that's the editor's choice to make.
function meetsRules(pick, c) {
  try {
    return pick([c]).relaxed.every(r => r === 'difficulty_mix');
  } catch (e) {
    if (e instanceof SchedulerError) return false;
    throw e;
  }
}

// The questions that could replace a day's question at `position` while meeting every rule (the
// repeat gaps, the category limit, nothing similar on the same day): the same difficulty as the
// one going out first, then the longest unused, up to `limit` of them. Questions already taken off
// this day come after those, always (there are only ever a few), marked takenOff, in case an
// editor wants one back.
export function swapChoices(db, day, position, { limit = 30 } = {}) {
  return db.transaction(async tx => {
    const s = await swapContext(tx, day, position);
    const lastBefore = c => (c.uses || []).filter(d => d < day).sort().at(-1) || null;
    const fresh = c => { const l = lastBefore(c); return l ? daysBetween(l, day) : Infinity; };
    const off = c => s.takenOff.has(c.id);
    const fits = s.pool.filter(c => meetsRules(s.pick, c))
      .sort((a, b) => (b.difficulty === s.out.difficulty) - (a.difficulty === s.out.difficulty) || fresh(b) - fresh(a) || (a.id < b.id ? -1 : 1));
    const ok = [...fits.filter(c => !off(c)).slice(0, limit), ...fits.filter(off)];
    const ids = [s.out.id, ...ok.map(c => c.id)];
    const { rows } = await tx.query('select id, text from questions where id = any($1::uuid[])', [`{${ids.join(',')}}`]);
    const text = new Map(rows.map(r => [r.id, r.text]));
    return {
      day, position,
      current: { id: s.out.id, text: text.get(s.out.id), category: s.out.category, difficulty: s.out.difficulty },
      choices: ok.map(c => ({ id: c.id, text: text.get(c.id), category: c.category, difficulty: c.difficulty, lastUsed: lastBefore(c), takenOff: off(c) })),
    };
  });
}

// Replaces the question at `position` on a day that's still only scheduled. With questionId, that
// question goes in, and it must meet every rule (see swapChoices). Without it, the scheduler picks
// one the way it builds a day, relaxing rules one at a time only if nothing fits otherwise, and
// never one already taken off this day: an editor took it off for a reason.
// The question taken out keeps its status: scheduling may have published it, and a published
// question is still one players can get.
export function swapDailyQuestion(db, day, position, { questionId = null, actor = null } = {}) {
  return db.transaction(async tx => {
    const s = await swapContext(tx, day, position);
    let incoming;
    let relaxed;
    if (questionId) {
      const c = s.pool.find(x => x.id === questionId);
      if (!c || !meetsRules(s.pick, c)) {
        throw new SchedulerError('not_eligible', 'That question can\'t go on this day: it repeats too soon, its category is full that day, or it\'s like another question there. Choose another.');
      }
      incoming = c.id;
      relaxed = s.pick([c]).relaxed;
    } else {
      let r;
      try {
        r = s.pick(s.pool.filter(x => !s.takenOff.has(x.id)));
      } catch (e) {
        if (e instanceof SchedulerError && e.code === 'not_enough_questions') {
          throw new SchedulerError('not_enough_questions', 'No approved question can go here, even with the rules relaxed. Approve more questions.');
        }
        throw e;
      }
      incoming = r.ids.find(id => !s.fixed.some(f => f.id === id));
      relaxed = r.relaxed;
    }
    const out = s.out.id;
    await tx.query('update daily_challenge_questions set question_id = $3 where challenge_id = $1 and position = $2', [s.challengeId, position, incoming]);
    await tx.query(`delete from question_usage where challenge_id = $1 and question_id = $2 and context = 'daily'`, [s.challengeId, out]);
    await tx.query(`insert into question_usage (question_id, used_on, context, challenge_id) values ($1, $2, 'daily', $3)`, [incoming, day, s.challengeId]);
    await tx.query(
      `update questions set times_used = greatest(times_used - 1, 0),
              last_used_on = (select max(used_on) from question_usage where question_id = $1 and context = 'daily')
        where id = $1`, [out]);
    await tx.query(
      `update questions set times_used = times_used + 1,
              last_used_on = greatest(coalesce(last_used_on, $2::date), $2::date),
              status = case when status = 'approved' then 'published'::question_status else status end
        where id = $1`, [incoming, day]);
    const swap = { position, from: out, to: incoming, relaxed };
    // The day's own list of bent rules is what the schedule and the overview show, so it's
    // brought up to date: a swap can mend a rule the day bent, or bend one.
    await tx.query(
      `update daily_challenges
          set selection = jsonb_set(jsonb_set(selection, '{swaps}', coalesce(selection->'swaps', '[]'::jsonb) || $2::jsonb), '{relaxed}', $3::jsonb)
        where id = $1`,
      [s.challengeId, JSON.stringify([{ ...swap, by: actor, at: new Date().toISOString() }]), JSON.stringify(s.dayRelaxed(incoming, relaxed))]);
    // The activity log names the questions as well, so it reads without looking them up.
    const { rows: texts } = await tx.query('select id, text from questions where id = any($1::uuid[])', [`{${out},${incoming}}`]);
    const text = id => texts.find(t => t.id === id)?.text || null;
    await tx.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'swap_daily_question', 'daily_challenge', $2, $3)`,
      [actor, day, JSON.stringify({ ...swap, fromText: text(out), toText: text(incoming) })]);
    return { day, ...swap };
  });
}

// Creates today's challenge and the next 'daily'.days_ahead days that don't exist yet.
// Days that can't be filled come back with an error instead of stopping the rest.
export async function scheduleAhead(db, { from = null } = {}) {
  const cfg = await dailyConfig(db);
  const start = from || await currentDay(db);
  const out = [];
  // Each day stands alone: a day that can't be filled is reported and the others still happen,
  // so a shortage three days out never stops today's challenge.
  for (let i = 0; i <= cfg.days_ahead; i++) {
    const day = addDays(start, i);
    try {
      out.push(await scheduleDay(db, day));
    } catch (e) {
      if (!(e instanceof SchedulerError)) throw e;
      out.push({ day, created: false, error: e.message, code: e.code });
    }
  }
  return out;
}

// ---------------------------------------------------------------- the bank against the daily
// When the daily would first have to ask a question again within 'daily'.cooldown_days, with the
// questions in play now. A day already made that bent the cooldown is that day. After the last
// day made, each day takes the questions that have gone longest without a daily (never-used
// first), as the scheduler does, and a question is free again cooldown_days after its last day.
// The other rules (categories, the difficulty mix, related questions, Raids) are left out, so
// the real first repeat can come a little sooner, never later.
// With n questions in play the daily goes round them every n / questions days, so it never has
// to repeat one sooner once there are questions * cooldown_days of them (`needed`).
// Returns { today, perDay, cooldownDays, playable, needed, repeatsFrom, daysLeft, scheduled }:
// repeatsFrom is null when no repeat comes within `horizon` days; scheduled says it's a day
// already made.
export async function repeatForecast(db, { today: asOf = null, horizon = 365 } = {}) {
  const cfg = await dailyConfig(db);
  const today = asOf || await currentDay(db);
  const { rows: qs } = await db.query(
    `select q.id, to_char(max(u.used_on), 'YYYY-MM-DD') as last
       from questions q left join question_usage u on u.question_id = q.id and u.context = 'daily'
      where q.status = any($1::question_status[]) and q.answer_diversity > 0 group by q.id`, [`{${PLAYABLE.join(',')}}`]);
  const { rows: made } = await db.query(
    `select to_char(day, 'YYYY-MM-DD') as day, selection->'relaxed' as relaxed from daily_challenges where day >= $1 order by day`, [today]);
  const base = { today, perDay: cfg.questions, cooldownDays: cfg.cooldown_days, playable: qs.length, needed: cfg.questions * cfg.cooldown_days };
  const bent = made.find(d => Array.isArray(d.relaxed) && d.relaxed.includes('cooldown'));
  if (bent) return { ...base, repeatsFrom: bent.day, daysLeft: daysBetween(today, bent.day), scheduled: true };
  // Each question's last daily, longest ago first and never-used before all: the daily takes from
  // the front and puts what it took at the back.
  const queue = qs.map(q => q.last).sort((a, b) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1));
  const k = cfg.questions;
  let day = made.length ? addDays(made.at(-1).day, 1) : today;
  for (let i = 0; i < horizon; i++, day = addDays(day, 1)) {
    const nth = queue[k - 1];
    if (queue.length < k || (nth !== null && daysBetween(nth, day) < cfg.cooldown_days)) {
      return { ...base, repeatsFrom: day, daysLeft: daysBetween(today, day), scheduled: false };
    }
    queue.splice(0, k);
    for (let j = 0; j < k; j++) queue.push(day);
  }
  return { ...base, repeatsFrom: null, daysLeft: null, scheduled: false };
}

// Locks the scoring of every scheduled challenge up to and including tomorrow.
export async function lockDue(db, { through = null } = {}) {
  const until = through || addDays(await currentDay(db), 1);
  const { rows } = await db.query(
    `select id, to_char(day, 'YYYY-MM-DD') as day from daily_challenges where status = 'scheduled' and day <= $1 order by day`, [until]);
  const out = [];
  for (const r of rows) {
    await lockDailyScoring(db, Number(r.id));
    out.push(r.day);
  }
  return out;
}

// What players see before answering: prompt text only, never answers.
export async function getDailyChallenge(db, day) {
  const { rows: [c] } = await db.query(`select id, status from daily_challenges where day = $1`, [day]);
  if (!c) return null;
  const { rows } = await db.query(
    `select dq.position, q.id as question_id, q.text from daily_challenge_questions dq join questions q on q.id = dq.question_id
      where dq.challenge_id = $1 order by dq.position`, [c.id]);
  return { day, challengeId: Number(c.id), status: c.status, prompts: rows.map(r => ({ position: r.position, questionId: r.question_id, text: r.text })) };
}

// The game's offline daily file format (data/daily/<day>.json), built from a locked challenge so
// the tiers are the frozen ones. Only active answers are included.
export async function challengeToDailyFile(db, day) {
  const { rows: [c] } = await db.query(`select id, status from daily_challenges where day = $1`, [day]);
  if (!c) throw new SchedulerError('not_found', `No challenge for ${day}`);
  if (c.status === 'scheduled') throw new SchedulerError('not_locked', `The challenge for ${day} isn't locked yet`);
  const { rows: prompts } = await db.query(
    `select dq.position, dq.scoring, q.id, q.slug, q.text from daily_challenge_questions dq join questions q on q.id = dq.question_id
      where dq.challenge_id = $1 order by dq.position`, [c.id]);
  const out = [];
  for (const p of prompts) {
    const { rows: answers } = await db.query(
      `select a.id, a.canonical, a.provisional_tier,
              coalesce(array_agg(al.alias order by al.id) filter (where al.kind <> 'canonical'), '{}') as aliases
         from accepted_answers a left join answer_aliases al on al.answer_id = a.id
        where a.question_id = $1 and a.active group by a.id order by a.id`, [p.id]);
    const t = [[], [], [], []];
    for (const a of answers) {
      const locked = p.scoring?.tiers?.[String(a.id)];
      const tier = Number.isInteger(locked) ? locked : Number.isInteger(a.provisional_tier) ? a.provisional_tier : 1;
      t[tier].push([a.canonical, ...a.aliases].map(n => String(n).replace(/[,|]/g, ' ').trim()).join('|'));
    }
    out.push({ id: p.slug || p.id, q: p.text, t: t.map(x => x.join(',')), src: 'database' });
  }
  return { date: day, generated: new Date().toISOString(), prompts: out };
}

// Writes the game's daily files for locked days so they always match the database's challenge.
// A day's file is rewritten unless it already came from that same locked challenge; files left by
// the old Wikidata generator are replaced. With force, every file is rewritten.
// io: { read(day) -> text | null, write(day, text) } so callers decide where files live.
//
// The files are public, and the game plays the current day through the server, which never sends
// answers before a prompt is answered. So a day's file only carries its answers once the day is
// over; today's and upcoming files list the prompts alone. (Offline, the game then plays its
// built-in bank on those days, since it can't check answers it doesn't have.) Yesterday's file is
// rewritten with its answers once the day has passed.
// `today` (YYYY-MM-DD) is for tests; normally it's the current challenge day.
export async function syncDailyFiles(db, io, { force = false, since = null, today: asOf = null } = {}) {
  const today = asOf || await currentDay(db);
  const from = since || addDays(today, -1);
  const { rows } = await db.query(
    `select to_char(day, 'YYYY-MM-DD') as day from daily_challenges where status <> 'scheduled' and day >= $1 order by day`, [from]);
  const written = [];
  for (const { day } of rows) {
    const full = await challengeToDailyFile(db, day);
    const answers = day < today;
    const file = answers
      ? { ...full, answers: true }
      : { ...full, answers: false, prompts: full.prompts.map(({ id, q, src }) => ({ id, q, src })) };
    if (!force) {
      const existing = await io.read(day);
      let same = false;
      try {
        const old = existing ? JSON.parse(existing) : null;
        same = !!old && old.answers === answers && old.prompts?.length === file.prompts.length
          && old.prompts.every((p, i) => p.src === 'database' && p.id === file.prompts[i].id);
      } catch { same = false; }
      if (same) continue;
    }
    await io.write(day, JSON.stringify(file) + '\n');
    written.push(day);
  }
  return written;
}
