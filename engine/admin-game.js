// Admin dashboard: the game itself, beyond the question bank.
//
//   dailySchedule    the days around today: each day's questions, status and number of players
//   dailyPreview     one day as players get it, with every answer and its tier
//   playStats        daily plays per day (players, finished, new, average steps) and totals
//   dayAnswers       a day's most common answers per prompt
//   raidActivity     Raid rooms open now and lately
//   gameSettings     the daily's rules and Raid's settings, with the range each may take
//   setGameSettings  change them (admins); logged in admin_actions
//
// Players are anonymous, and the dashboard keeps them that way: only counts and totals leave
// here. No player id, no name typed in a Raid, no room code, and an answer only shows once
// several different players gave it.

import { currentDay, dailyConfig } from './scheduler.js';
import { raidConfig, MAX_LIVES } from './raid.js';
import { dayNumber } from './daily-api.js';

export class GameAdminError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GameAdminError';
    this.code = code;
  }
}

// An answer is shown on the dashboard only once this many different players gave it.
export const MIN_PLAYERS_SHOWN = 3;
// A real calendar day as YYYY-MM-DD. Date.parse alone isn't enough: it rolls 2026-02-30 over to
// 2 March, and takes year 0, which Postgres refuses.
export function isDay(v) {
  const s = String(v ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || s < '0001-01-01') return false;
  const t = Date.parse(`${s}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === s;
}

function checkDay(day) {
  if (!isDay(day)) throw new GameAdminError('bad_request', 'A day (YYYY-MM-DD) is required');
  return String(day);
}

// ---------------------------------------------------------------- daily schedule
export async function dailySchedule(db, { past = 3 } = {}) {
  const today = await currentDay(db);
  const { rows: days } = await db.query(
    `select id, to_char(day, 'YYYY-MM-DD') as day, status, selection
       from daily_challenges where day >= $1::date - $2::int order by day`, [today, past]);
  if (!days.length) return { today, days: [] };
  const ids = `{${days.map(d => d.id).join(',')}}`;
  const { rows: qs } = await db.query(
    `select dq.challenge_id, dq.position, q.id, q.text, q.difficulty, q.status, c.slug as category
       from daily_challenge_questions dq join questions q on q.id = dq.question_id join categories c on c.id = q.category_id
      where dq.challenge_id = any($1::bigint[]) order by dq.challenge_id, dq.position`, [ids]);
  const { rows: plays } = await db.query(
    `select challenge_id, count(distinct player_id)::int as players from player_submissions
      where context = 'daily' and challenge_id = any($1::bigint[]) group by challenge_id`, [ids]);
  const players = new Map(plays.map(p => [Number(p.challenge_id), p.players]));
  return {
    today,
    days: days.map(d => ({
      day: d.day, number: dayNumber(d.day), status: d.status,
      relaxed: d.selection?.relaxed || [], swaps: (d.selection?.swaps || []).length,
      players: players.get(Number(d.id)) || 0,
      canSwap: d.status === 'scheduled' && d.day > today,
      questions: qs.filter(q => Number(q.challenge_id) === Number(d.id)).map(q => ({
        position: q.position, id: q.id, text: q.text, category: q.category, difficulty: q.difficulty, status: q.status,
      })),
    })),
  };
}

// The day as players get it: the prompts in order, and each answer with the tier it scores. A
// locked day's tiers are the frozen ones; an upcoming day's are today's provisional tiers, which
// can still change before it locks.
export async function dailyPreview(db, day) {
  day = checkDay(day);
  const today = await currentDay(db);
  const { rows: [c] } = await db.query('select id, status from daily_challenges where day = $1', [day]);
  if (!c) throw new GameAdminError('not_found', `There's no daily challenge for ${day}`);
  const { rows: prompts } = await db.query(
    `select dq.position, dq.scoring, q.id, q.text, q.difficulty, c.slug as category
       from daily_challenge_questions dq join questions q on q.id = dq.question_id join categories c on c.id = q.category_id
      where dq.challenge_id = $1 order by dq.position`, [c.id]);
  const { rows: answers } = await db.query(
    `select a.id, a.question_id, a.canonical, a.provisional_tier,
            coalesce(array_agg(al.alias order by al.id) filter (where al.kind <> 'canonical'), '{}') as aliases
       from accepted_answers a left join answer_aliases al on al.answer_id = a.id
      where a.question_id = any($1::uuid[]) and a.active group by a.id order by a.id`, [`{${prompts.map(p => p.id).join(',')}}`]);
  const locked = c.status !== 'scheduled';
  return {
    day, number: dayNumber(day), status: c.status, locked, canSwap: !locked && day > today,
    prompts: prompts.map(p => ({
      position: p.position, questionId: p.id, text: p.text, category: p.category, difficulty: p.difficulty,
      answers: answers.filter(a => a.question_id === p.id).map(a => {
        const frozen = p.scoring?.tiers?.[String(a.id)];
        const tier = Number.isInteger(frozen) ? frozen : Number.isInteger(a.provisional_tier) ? a.provisional_tier : 1;
        return { text: a.canonical, aliases: a.aliases, tier };
      }).sort((x, y) => y.tier - x.tier || x.text.localeCompare(y.text)),
    })),
  };
}

// ---------------------------------------------------------------- players
// Each day's daily delve over the last `days` days: how many played, how many answered every
// prompt, how many played for the first time, and the average steps of those who finished.
// Steps are the points of a day's answers added up (0 to 700 with 7 prompts), as in the game.
// Each query reads only what it needs (the days shown, the last week, one index step per player)
// rather than every answer ever given, so the page stays quick however much has been played.
export async function playStats(db, { days = 28 } = {}) {
  const span = Math.min(90, Math.max(1, Math.trunc(Number(days)) || 28));
  const today = await currentDay(db);
  const { rows } = await db.query(
    `with win as (select id, day from daily_challenges where day between $1::date - $2::int and $1::date),
     plays as (
       select s.challenge_id, w.day, s.player_id, count(*)::int as answered, sum(s.points)::int as steps
         from win w join player_submissions s on s.challenge_id = w.id and s.context = 'daily'
        group by s.challenge_id, w.day, s.player_id),
     -- Each player's first daily delve, looked up once per player: their oldest answer, read from
     -- the player index (a daily answer is only taken on its own day, so it names the first day).
     firsts as (
       select w.player_id, f.day as first_day
         from (select distinct player_id from plays) w
         cross join lateral (
           select ed.day from player_submissions e join daily_challenges ed on ed.id = e.challenge_id
            where e.player_id = w.player_id and e.context = 'daily' order by e.submitted_at limit 1) f),
     marked as (
       select p.*, f.first_day = p.day as is_new from plays p join firsts f on f.player_id = p.player_id),
     sizes as (
       select dq.challenge_id, count(*)::int as n from win w join daily_challenge_questions dq on dq.challenge_id = w.id group by dq.challenge_id)
     select to_char(w.day, 'YYYY-MM-DD') as day, count(m.player_id)::int as players,
            count(m.player_id) filter (where m.answered >= sz.n)::int as finished,
            count(m.player_id) filter (where m.is_new)::int as new_players,
            round(avg(m.steps) filter (where m.answered >= sz.n))::int as avg_steps
       from win w
       join sizes sz on sz.challenge_id = w.id
       left join marked m on m.challenge_id = w.id
      group by w.day order by w.day desc`, [today, span - 1]);
  // The last 7 days: daily players by the day they played, Raid players by the Raids started.
  const { rows: [t] } = await db.query(
    `select (select count(distinct s.player_id) from daily_challenges d
               join player_submissions s on s.challenge_id = d.id and s.context = 'daily'
              where d.day between $1::date - 6 and $1::date)::int as daily_week,
            (select count(distinct p.player_id) from raid_rooms r join raid_participants p on p.room_id = r.id
              where r.started_at >= now() - interval '7 days')::int as raid_week`, [today]);
  // Everyone who ever answered: one index step per player (a loose index scan), rather than a
  // count over every answer.
  const { rows: [all] } = await db.query(
    `with recursive ids as (
       (select player_id from player_submissions order by player_id limit 1)
       union all
       select (select s.player_id from player_submissions s where s.player_id > ids.player_id order by s.player_id limit 1)
         from ids where ids.player_id is not null)
     select count(player_id)::int as n from ids`);
  t.all_time = all.n;
  return {
    today,
    totals: { dailyWeek: t.daily_week, raidWeek: t.raid_week, allTime: t.all_time },
    days: rows.map(r => ({
      day: r.day, number: dayNumber(r.day), players: r.players, finished: r.finished,
      newPlayers: r.new_players, returning: r.players - r.new_players, avgSteps: r.avg_steps,
    })),
  };
}

// A day's prompts with how many answered, how many found an answer, and the answers at least
// MIN_PLAYERS_SHOWN different players gave (matched answers by their name, others as typed,
// in lower case).
export async function dayAnswers(db, day, { top = 5 } = {}) {
  day = checkDay(day);
  const { rows: [c] } = await db.query('select id from daily_challenges where day = $1', [day]);
  if (!c) throw new GameAdminError('not_found', `There's no daily challenge for ${day}`);
  const { rows: prompts } = await db.query(
    `select dq.position, q.id, q.text,
            count(distinct s.player_id)::int as players,
            count(distinct s.player_id) filter (where s.outcome = 'correct')::int as found
       from daily_challenge_questions dq join questions q on q.id = dq.question_id
       left join player_submissions s on s.challenge_id = dq.challenge_id and s.question_id = dq.question_id and s.context = 'daily'
      where dq.challenge_id = $1 group by dq.position, q.id, q.text order by dq.position`, [c.id]);
  const { rows: given } = await db.query(
    `select s.question_id, coalesce(a.canonical, s.normalized) as answer, s.outcome = 'correct' as correct,
            count(distinct s.player_id)::int as players
       from player_submissions s left join accepted_answers a on a.id = s.answer_id
      where s.context = 'daily' and s.challenge_id = $1 and s.normalized <> ''
      group by s.question_id, coalesce(a.canonical, s.normalized), s.outcome = 'correct'
     having count(distinct s.player_id) >= $2
      order by players desc, answer`, [c.id, MIN_PLAYERS_SHOWN]);
  return {
    day, number: dayNumber(day), minPlayers: MIN_PLAYERS_SHOWN,
    prompts: prompts.map(p => ({
      position: p.position, questionId: p.id, text: p.text, players: p.players, found: p.found,
      common: given.filter(g => g.question_id === p.id).slice(0, top).map(g => ({ answer: g.answer, correct: g.correct, players: g.players })),
    })),
  };
}

// ---------------------------------------------------------------- Raids
// Rooms open now (in the lobby or mid-Raid) and the latest that ended: how many played, how far
// they got and the best score. Never a code or a name.
export async function raidActivity(db, { recent = 20 } = {}) {
  const shape = r => ({
    status: r.status, players: r.players, roundsPlayed: r.rounds_played, rounds: r.rounds, bestScore: r.best_score,
    createdAt: r.created_at, startedAt: r.started_at, endedAt: r.finished_at,
  });
  const select = `
    select r.status, r.created_at, r.started_at, r.finished_at, (r.settings->>'rounds')::int as rounds,
           (select count(*) from raid_participants p where p.room_id = r.id)::int as players,
           (select count(*) from raid_rounds rr where rr.room_id = r.id)::int as rounds_played,
           (select max(p.total_points + p.bonus_points) from raid_participants p where p.room_id = r.id)::int as best_score
      from raid_rooms r`;
  const { rows: live } = await db.query(`${select} where r.status in ('lobby', 'playing') order by r.created_at desc limit 50`);
  const { rows: ended } = await db.query(
    `${select} where r.status in ('finished', 'abandoned') order by coalesce(r.finished_at, r.updated_at) desc limit $1`,
    [Math.min(100, Math.max(1, Math.trunc(Number(recent)) || 20))]);
  const { rows: [w] } = await db.query(
    `select count(*) filter (where started_at >= now() - interval '7 days')::int as started,
            count(*) filter (where status = 'finished' and finished_at >= now() - interval '7 days')::int as finished
       from raid_rooms`);
  return { live: live.map(shape), recent: ended.map(shape), week: { started: w.started, finished: w.finished } };
}

// ---------------------------------------------------------------- settings
// What can be changed here, and the range each may take ([lowest, highest], whole numbers). The
// Raid ranges are the ones engine/raid.js holds any value to anyway. Days ahead starts at 1: the
// daily job runs just after midnight UTC and locks today and tomorrow, so with 0 a new day
// wouldn't exist until that run, and players would get the game's built-in questions meanwhile.
export const SETTING_LIMITS = {
  daily: {
    cooldown_days: [0, 365], variant_cooldown_days: [0, 365], raid_cooldown_days: [0, 90],
    max_per_category: [1, 7], days_ahead: [1, 14],
  },
  raid: {
    rounds: [1, 7], seconds: [10, 180], turn_seconds: [5, 60], lives: [1, MAX_LIVES],
    min_players: [2, 8], max_players: [2, 8], lone_find_bonus: [0, 100],
    countdown_seconds: [0, 30], reveal_seconds: [0, 60], lobby_minutes: [1, 1440], idle_minutes: [1, 1440],
  },
};

// Switches for how answers are checked (scoring_config 'validation'), each on unless set to false.
//   accept_spellings  a misspelt answer that is clearly one answer counts as it (engine/validate.js)
export const ANSWER_SWITCHES = ['accept_spellings'];

export async function gameSettings(db) {
  const daily = await dailyConfig(db);
  const raid = await raidConfig(db);
  const { rows: [validation] } = await db.query(`select value from scoring_config where key = 'validation'`);
  const pickKeys = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj[k]]));
  return {
    daily: { ...pickKeys(daily, Object.keys(SETTING_LIMITS.daily)), difficulty_mix: daily.difficulty_mix },
    raid: pickKeys(raid, Object.keys(SETTING_LIMITS.raid)),
    answers: Object.fromEntries(ANSWER_SWITCHES.map(k => [k, validation?.value?.[k] !== false])),
    // Shown, not changed here: the game is built around this many daily prompts, and it counts
    // days by the player's own date, so moving the reset hour would split days.
    fixed: { questions: daily.questions, reset_utc_hour: daily.reset_utc_hour },
    limits: SETTING_LIMITS,
  };
}

const LABELS = {
  cooldown_days: 'The repeat gap', variant_cooldown_days: 'The gap for close variants', raid_cooldown_days: 'The gap after a Raid',
  max_per_category: 'Questions per category', days_ahead: 'Days scheduled ahead',
  rounds: 'Rounds', seconds: 'Round time', turn_seconds: 'Turn time', lives: 'Hearts', min_players: 'Fewest players',
  max_players: 'Most players', lone_find_bonus: 'Lone find bonus', countdown_seconds: 'Countdown',
  reveal_seconds: 'Results time', lobby_minutes: 'Lobby wait', idle_minutes: 'Idle time',
  accept_spellings: 'Count close spellings',
};

function cleanGroup(patch, limits) {
  const clean = {};
  if (patch == null) return clean;
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new GameAdminError('bad_request', 'Send the settings as an object');
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(limits, k)) continue;
    const [lo, hi] = limits[k];
    const n = Number(v);
    if (v === '' || v === null || typeof v === 'boolean' || !Number.isInteger(n) || n < lo || n > hi) {
      throw new GameAdminError('bad_request', `${LABELS[k] || k} must be a whole number from ${lo} to ${hi}`);
    }
    clean[k] = n;
  }
  return clean;
}

function cleanSwitches(patch) {
  const clean = {};
  if (patch == null) return clean;
  if (typeof patch !== 'object' || Array.isArray(patch)) throw new GameAdminError('bad_request', 'Send the settings as an object');
  for (const [k, v] of Object.entries(patch)) {
    if (!ANSWER_SWITCHES.includes(k)) continue;
    if (typeof v !== 'boolean') throw new GameAdminError('bad_request', `${LABELS[k] || k} must be on or off`);
    clean[k] = v;
  }
  return clean;
}

// Changes only what's sent. Daily rules apply to days scheduled from now on (days already made
// keep their questions); Raid settings to Raids that start from now on; answer switches to
// answers given from now on.
export async function setGameSettings(db, { daily, raid, answers } = {}, { actor = null } = {}) {
  const d = cleanGroup(daily, SETTING_LIMITS.daily);
  const r = cleanGroup(raid, SETTING_LIMITS.raid);
  const a = cleanSwitches(answers);
  const current = await gameSettings(db);
  if (daily && Object.hasOwn(daily, 'difficulty_mix')) {
    const mix = daily.difficulty_mix;
    const n = current.fixed.questions;
    if (!Array.isArray(mix) || mix.length !== 3 || !mix.every(x => Number.isInteger(Number(x)) && Number(x) >= 0 && x !== '' && x !== null && typeof x !== 'boolean')
      || mix.reduce((a, x) => a + Number(x), 0) !== n) {
      throw new GameAdminError('bad_request', `The difficulty mix is three whole numbers (easy, medium, hard) that add up to ${n}`);
    }
    d.difficulty_mix = mix.map(Number);
  }
  const players = { ...current.raid, ...r };
  if (players.max_players < players.min_players) throw new GameAdminError('bad_request', 'Most players can\'t be fewer than fewest players');
  if (!Object.keys(d).length && !Object.keys(r).length && !Object.keys(a).length) throw new GameAdminError('bad_request', 'Nothing to change');
  return db.transaction(async tx => {
    for (const [key, patch] of [['daily', d], ['raid', r], ['validation', a]]) {
      if (!Object.keys(patch).length) continue;
      await tx.query(`insert into scoring_config (key, value) values ($1, '{}') on conflict (key) do nothing`, [key]);
      await tx.query('update scoring_config set value = value || $2 where key = $1', [key, JSON.stringify(patch)]);
    }
    await tx.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'set_game_settings', 'settings', null, $2)`,
      [actor, JSON.stringify({ ...(Object.keys(d).length ? { daily: d } : {}), ...(Object.keys(r).length ? { raid: r } : {}), ...(Object.keys(a).length ? { answers: a } : {}) })]);
    return gameSettings(tx);
  });
}
