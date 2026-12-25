// The admin server function's request handling, kept apart from HTTP so it runs in tests.
// supabase/functions/admin/index.ts checks who is signed in and passes their user id; the role
// comes from the database here, never from the request.
//
// Roles (profiles.role):
//   player  no access to anything here
//   editor  browse, edit and review questions, read stats and logs, export, see the daily schedule
//           and swap questions on days not yet locked, and see play and Raid totals (never who
//           played)
//   admin   everything an editor can, plus delete questions, import datasets, start AI batches and
//           question checker runs, and change the checker's and the game's settings
//
// Requests are JSON objects with an "action" (listed in ACTIONS below) and its fields.
// Answers are { status, body }; errors are { error: { code, message } } with a 4xx status.
//
// deps (optional) is what the function itself brings: startChecker, which starts the Question
// checker Action on GitHub (engine/github.js), when the function has a token for it; and session,
// the sign-in behind the request: { signedInAt, hours, end }. A sign-in older than its hours is
// refused and ended, however often the page has renewed its tokens.

import {
  QuestionBankError, STATUSES, listQuestions, getQuestion, createQuestion, updateQuestion, setStatus,
  deleteQuestion, addAnswers, addAlias, setAnswerActive, exportQuestions,
} from './question-bank.js';
import { listReviewItems, acceptAsAlias, acceptAsNewAnswer, rejectItem } from './review.js';
import { queueBatch } from './ai-generation.js';
import {
  overview, questionStats, repetitive, lowQuality, resolveGenerated, resolveImported, resolveReported, importDataset, listJobs, listActions,
} from './admin.js';
import { botChecks, checkerOverview, setCheckerConfig, queueCheckerRun, undoCheckerAction, applyCheckerFixes, CheckerError } from './checker.js';
import { checkRateLimit, RateLimitError } from './rate-limit.js';
import { SchedulerError, swapChoices, swapDailyQuestion } from './scheduler.js';
import {
  GameAdminError, isDay, dailySchedule, dailyPreview, playStats, dayAnswers, raidActivity, gameSettings, setGameSettings,
} from './admin-game.js';

export class AdminError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'AdminError';
    this.code = code;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v, what = 'question') => {
  if (!UUID.test(String(v || ''))) throw new AdminError('bad_request', `A valid ${what} id is required`);
  return String(v).toLowerCase();
};
const num = (v, what) => {
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 1) throw new AdminError('bad_request', `A valid ${what} id is required`);
  return n;
};
const ids = (v, what) => (Array.isArray(v) ? v : []).slice(0, 1000).map(x => num(x, what));
const text = (v, max = 200) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const day = v => {
  if (!isDay(v)) throw new AdminError('bad_request', 'A day (YYYY-MM-DD) is required');
  return String(v);
};
const position = v => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 20) throw new AdminError('bad_request', 'A valid question position is required');
  return n;
};

// Each action: the role it needs and what it does. `actor` is the signed-in user's id.
const ACTIONS = {
  me: ['editor', (db, b, ctx) => ({ id: ctx.actor, role: ctx.role, name: ctx.name, sessionEndsAt: ctx.sessionEndsAt })],
  overview: ['editor', db => overview(db)],
  categories: ['editor', async db => (await db.query('select slug, name from categories order by name')).rows],

  listQuestions: ['editor', (db, b) => listQuestions(db, {
    search: text(b.search, 120), category: text(b.category, 60),
    difficulty: [1, 2, 3].includes(Number(b.difficulty)) ? Number(b.difficulty) : undefined,
    status: STATUSES.includes(b.status) ? b.status : undefined, limit: b.limit, offset: b.offset,
  })],
  getQuestion: ['editor', async (db, b) => {
    const q = await getQuestion(db, uuid(b.id));
    if (!q) throw new AdminError('not_found', 'Question not found');
    // The question checker's latest verdicts: its fact-check, and how the live question is doing.
    const [check, health] = await Promise.all([botChecks(db, 'question', [q.id]), botChecks(db, 'health', [q.id])]);
    return { ...q, bot: { check: check[q.id] || null, health: health[q.id] || null } };
  }],
  questionStats: ['editor', (db, b) => questionStats(db, uuid(b.id), { days: b.days })],
  questionHistory: ['editor', (db, b) => listActions(db, { targetType: 'question', targetId: uuid(b.id), limit: 50 })],
  createQuestion: ['editor', (db, b, { actor }) => createQuestion(db, {
    text: b.text, category: b.category, difficulty: b.difficulty == null ? undefined : Number(b.difficulty),
    answers: Array.isArray(b.answers) ? b.answers.slice(0, 2000) : [], notes: text(b.notes, 1000),
    source: text(b.sourceReference, 500)?.trim() ? { kind: 'manual', reference: text(b.sourceReference, 500).trim() } : undefined,
  }, { actor })],
  updateQuestion: ['editor', (db, b, { actor }) => updateQuestion(db, uuid(b.id), {
    text: b.text, category: b.category, difficulty: b.difficulty == null ? undefined : Number(b.difficulty),
    notes: b.notes === undefined ? undefined : text(b.notes, 1000) ?? null,
  }, { actor })],
  setStatus: ['editor', (db, b, { actor }) => setStatus(db, uuid(b.id), b.status, { actor, note: text(b.note, 500), from: text(b.from, 20) })],
  deleteQuestion: ['admin', (db, b, { actor }) => deleteQuestion(db, uuid(b.id), { actor })],
  addAnswers: ['editor', (db, b, { actor }) => addAnswers(db, uuid(b.id), Array.isArray(b.answers) ? b.answers.slice(0, 2000) : [], { actor })],
  addAlias: ['editor', (db, b, { actor }) => addAlias(db, num(b.answerId, 'answer'), { text: b.text, kind: b.kind || 'alias' }, { actor })],
  setAnswerActive: ['editor', (db, b, { actor }) => setAnswerActive(db, num(b.answerId, 'answer'), !!b.active, { actor })],

  listReview: ['editor', (db, b) => listReviewItems(db, {
    kind: ['generated_question', 'unrecognised_answer', 'imported_answers', 'reported_question'].includes(b.kind) ? b.kind : null,
    status: ['open', 'accepted', 'rejected'].includes(b.status) ? b.status : 'open', limit: b.limit, offset: b.offset,
  })],
  acceptAsAlias: ['editor', (db, b, { actor }) => acceptAsAlias(db, num(b.itemId, 'review item'), num(b.answerId, 'answer'), { actor })],
  acceptAsNewAnswer: ['editor', (db, b, { actor }) => acceptAsNewAnswer(db, num(b.itemId, 'review item'), {
    canonical: text(b.canonical, 80), tier: b.tier == null ? 3 : Number(b.tier), actor,
  })],
  rejectAnswer: ['editor', (db, b, { actor }) => rejectItem(db, num(b.itemId, 'review item'), { actor, note: text(b.note, 500) })],
  resolveGenerated: ['editor', (db, b, { actor }) => resolveGenerated(db, num(b.itemId, 'review item'), b.decision, { actor, note: text(b.note, 500) })],
  resolveReported: ['editor', (db, b, { actor }) => resolveReported(db, num(b.itemId, 'review item'), b.decision, { actor, note: text(b.note, 500) })],
  resolveImported: ['editor', (db, b, { actor }) => resolveImported(db, num(b.itemId, 'review item'), {
    activate: ids(b.activate, 'answer'), aliases: (Array.isArray(b.aliases) ? b.aliases : []).slice(0, 1000).map(Number).filter(Number.isInteger),
    tiers: (Array.isArray(b.tiers) ? b.tiers : []).slice(0, 1000)
      .map(t => ({ answerId: num(t?.answerId, 'answer'), to: Number(t?.to) })).filter(t => [0, 1, 2, 3].includes(t.to)), actor,
  })],

  repetitive: ['editor', (db, b) => repetitive(db, { days: b.days })],
  lowQuality: ['editor', (db, b) => lowQuality(db, { minSubmissions: b.minSubmissions })],

  listJobs: ['editor', db => listJobs(db)],
  queueBatch: ['admin', async (db, b, { actor }) => {
    const count = b.count == null || b.count === '' ? null : Number(b.count);
    if (count != null && (!Number.isInteger(count) || count < 1 || count > 20)) throw new AdminError('bad_request', 'Ask for 1 to 20 questions');
    const category = b.category ? text(b.category, 60) : null;
    if (category && !(await db.query('select 1 from categories where slug = $1', [category])).rows.length) throw new AdminError('bad_request', 'Unknown category');
    const jobId = await queueBatch(db, { category, count, actor });
    await db.query(
      `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, 'queue_ai_batch', 'ai_job', $2, $3)`,
      [actor, String(jobId), JSON.stringify({ category, count })]);
    return { jobId };
  }],

  importDataset: ['admin', (db, b, { actor }) => importDataset(db, b.questions, {
    source: { reference: text(b.reference, 500), license: text(b.license), attribution: text(b.attribution, 500) }, actor,
  })],
  exportQuestions: ['editor', (db, b) => exportQuestions(db, b.status && STATUSES.includes(b.status) ? { status: [b.status] } : {})],
  listActions: ['editor', (db, b) => listActions(db, { limit: b.limit })],

  dailySchedule: ['editor', db => dailySchedule(db)],
  dailyPreview: ['editor', (db, b) => dailyPreview(db, day(b.day))],
  swapChoices: ['editor', (db, b) => swapChoices(db, day(b.day), position(b.position))],
  swapDailyQuestion: ['editor', (db, b, { actor }) => swapDailyQuestion(db, day(b.day), position(b.position), {
    questionId: b.questionId == null || b.questionId === '' ? null : uuid(b.questionId), actor,
  })],
  playStats: ['editor', (db, b) => playStats(db, { days: b.days })],
  dayAnswers: ['editor', (db, b) => dayAnswers(db, day(b.day))],
  raidActivity: ['editor', db => raidActivity(db)],
  gameSettings: ['editor', db => gameSettings(db)],
  setGameSettings: ['admin', (db, b, { actor }) => setGameSettings(db, { daily: b.daily, raid: b.raid, answers: b.answers }, { actor })],

  checkerOverview: ['editor', (db, b, { deps }) => checkerOverview(db, { instant: !!deps.startChecker })],
  setCheckerConfig: ['admin', (db, b, { actor }) => setCheckerConfig(db, b.config && typeof b.config === 'object' ? b.config : {}, { actor })],
  queueCheckerRun: ['admin', (db, b, { actor, deps }) => queueCheckerRun(db, { actor, start: deps.startChecker || null })],
  applyCheckerFixes: ['editor', (db, b, { actor }) => applyCheckerFixes(db, uuid(b.id), {
    switchOff: Array.isArray(b.switchOff) ? b.switchOff.slice(0, 500) : [],
    add: Array.isArray(b.add) ? b.add.slice(0, 50) : [],
    tiers: Array.isArray(b.tiers) ? b.tiers.slice(0, 500) : [],
  }, { actor })],
  undoChecker: ['editor', (db, b, { actor }) => undoCheckerAction(db, {
    type: b.type, id: b.type === 'question' ? uuid(b.id) : num(b.id, 'review item'),
  }, { actor })],
};

const STATUS = {
  forbidden: 403, admin_only: 403, signed_out: 401, session_expired: 401, not_found: 404, already_live: 409, not_waiting: 409,
  invalid_transition: 409, status_changed: 409, not_swappable: 409, not_eligible: 409, not_enough_questions: 409, scheduled: 409, cannot_undo: 409, duplicate: 409, already_resolved: 409, alias_conflict: 409, answer_exists: 409, slug_taken: 409, in_use: 409,
};

// When the sign-in runs out, as an ISO time (null for local tools, which have no sign-in).
async function checkSession(session) {
  if (!session) return null;
  const endsAt = session.signedInAt == null ? 0 : session.signedInAt + session.hours * 3600e3;
  if (endsAt > Date.now()) return new Date(endsAt).toISOString();
  await session.end?.().catch(() => {});
  throw new AdminError('session_expired', 'Your session has ended. Sign in again.');
}

export async function handleAdmin(db, userId, body, deps = {}) {
  try {
    if (!UUID.test(String(userId || ''))) throw new AdminError('signed_out', 'Sign in first');
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AdminError('bad_request', 'Send a JSON object');
    const action = ACTIONS[body.action];
    if (!action || !Object.hasOwn(ACTIONS, body.action)) throw new AdminError('unknown_action', 'Unknown action');
    const actor = String(userId).toLowerCase();
    await checkRateLimit(db, 'admin', actor);
    const { rows: [p] } = await db.query('select role, display_name from profiles where id = $1', [actor]);
    const role = p?.role || 'player';
    // Players get the same answer for every action, so the dashboard reveals nothing to them.
    if (role === 'player') throw new AdminError('forbidden', 'This account has no access to the admin dashboard');
    const sessionEndsAt = await checkSession(deps?.session);
    if (action[0] === 'admin' && role !== 'admin') throw new AdminError('admin_only', 'Only full admins can do this');
    const result = await action[1](db, body, { actor, role, name: p?.display_name || null, sessionEndsAt, deps: deps || {} });
    return { status: 200, body: { result: result ?? null } };
  } catch (e) {
    if (e instanceof RateLimitError) {
      return { status: 429, body: { error: { code: e.code, message: e.message, retryAfter: e.retryAfter } } };
    }
    if (e instanceof AdminError || e instanceof QuestionBankError || e instanceof CheckerError || e instanceof SchedulerError || e instanceof GameAdminError) {
      return { status: STATUS[e.code] || 400, body: { error: { code: e.code, message: e.message } } };
    }
    throw e;
  }
}
