#!/usr/bin/env -S deno run --allow-net=127.0.0.1 --allow-read --allow-env
// The admin dashboard on your own computer, with no Supabase project: an in-memory copy of the
// starting questions, and you signed in as an admin. Nothing is saved when it stops.
//
//   deno task admin-dev            then open http://127.0.0.1:8787/admin.html
//   deno task admin-dev --editor   the same, signed in as an editor instead
//   deno task admin-dev --checker  also run the question checker first, with stand-ins for the AI
//                                  and Wikipedia (made-up verdicts and page views, nothing fetched),
//                                  and make Run now run it here a few seconds later, the way a
//                                  GitHub token makes it start live
//   deno task admin-dev --signin   start signed out and sign in like the real page, with the password
//                                  "local preview password", or any email and the code 123456
//   deno task admin-dev --quiet-game  skip the game activity it adds by default (scheduled days,
//                                  a few daily plays, a Raid lobby), so every approved question stays
//                                  approved
//
// It only listens on 127.0.0.1, so nobody else on the network can reach it. tools/admin-visual.mjs
// starts it too.

import { createLocalDb, makeUser } from './local-db.js';
import { createLocalAuth } from './local-auth.js';
import { handleAdmin } from '../engine/admin-api.js';
import { callerAddress, createAuth, handleSignIn, sessionHours, signedInAt } from '../engine/admin-login.js';
import { submitAnswer } from '../engine/validate.js';
import { processCheckerRuns, runChecker } from '../engine/checker.js';
import { SIMILAR_SCHEMA } from '../engine/repeats.js';
import { createQuestion } from '../engine/question-bank.js';
import { scheduleAhead, lockDue } from '../engine/scheduler.js';
import { createRoom, joinRoom } from '../engine/raid.js';

const ROOT = new URL('../', import.meta.url);
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webmanifest: 'application/manifest+json' };
// Only the files the dashboard needs.
const SERVED = /^\/(admin\.html|admin\.webmanifest|admin\/(login\/)?index\.html|js\/admin(-\w+)?\.js|js\/vendor\/[\w.-]+\.js|css\/admin(-\w+)?\.css|icons\/[\w.-]+\.(svg|png))$/;

// Some of the game going on, for the Daily schedule and Players & Raids pages: today and the next
// days scheduled (today and tomorrow locked, as the daily job leaves them), a few players' daily
// delves today, and a Raid waiting in its lobby. Scheduling publishes the questions it uses.
export async function addGameActivity(db) {
  await scheduleAhead(db);
  await lockDue(db);
  const { rows: prompts } = await db.query(
    `select dq.challenge_id, dq.question_id,
            (select canonical from accepted_answers a where a.question_id = dq.question_id and a.active order by a.id limit 1) as answer
       from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id
      where d.day = (select min(day) from daily_challenges) order by dq.position`);
  // Five players: three finish with the same first answers, one stops halfway, one answers once.
  for (const [n, upTo] of [[0, 7], [1, 7], [2, 7], [3, 4], [4, 1]]) {
    const player = crypto.randomUUID();
    for (const [i, p] of prompts.slice(0, upTo).entries()) {
      const raw = i % 2 === 0 || n < 2 ? p.answer : `guess ${n} ${i}`;
      await submitAnswer(db, { questionId: p.question_id, playerId: player, context: 'daily', challengeId: Number(p.challenge_id), raw });
    }
  }
  const { code } = await createRoom(db, { hostId: crypto.randomUUID(), displayName: 'Host' });
  await joinRoom(db, { code, playerId: crypto.randomUUID(), displayName: 'Guest' });
}

// Stand-ins for the question checker's AI and Wikipedia, so its notes and suggestions can be seen
// without either. The AI calls one answer of the made-up question below wrong, doubts another and
// names two missing ones; it disputes the last two answers of the presidents list (which came
// from Wikidata, so the note says the two disagree); everything else it finds fine. Page views are
// made up too, with Earth and Makemake filed in the wrong tiers. Asked which questions repeat each
// other, it names the pairs below.
export const DEMO_QUESTION = 'Name a planet or dwarf planet of the Solar System';
const DEMO_ANSWERS = [['Mars', 0], ['Jupiter', 0], ['Makemake', 0], ['Venus', 1], ['Saturn', 1], ['Mercury', 1], ['Uranus', 2], ['Neptune', 2], ['Pluto', 2],
  ['Earth', 3], ['Ceres', 3], ['Eris', 3], ['Vulcan', 3], ['Planet Nine', 3]];
const DEMO_VIEWS = { Earth: 1_900_000, Mars: 1_200_000, Jupiter: 900_000, Venus: 700_000, Saturn: 650_000, Mercury: 600_000, Uranus: 480_000,
  Neptune: 450_000, Pluto: 420_000, Ceres: 150_000, 'Planet Nine': 90_000, Eris: 60_000, Makemake: 45_000, Haumea: 40_000, Vulcan: 300_000 };
const DEMO_PAIRS = [
  ['Name a chemical element', 'Name an element on the periodic table', 'same', 'Both ask for chemical elements.'],
  ['Name a cat breed', 'Name a dog breed', 'close', 'Two kinds of pet breed.'],
  ['Name a president of the United States', 'Name a prime minister of the United Kingdom', 'close', 'Two lists of national leaders.'],
  ['Name a Pixar feature film', 'Name a Studio Ghibli film', 'close', 'Two animation studios\' films.'],
];
const demoPairs = prompt => {
  const at = new Map([...prompt.matchAll(/^(\d+)\. (NEW )?(".*") \([a-z-]+\)$/gm)].map(([, n, isNew, text]) => [JSON.parse(text), { n: Number(n), isNew: !!isNew }]));
  return DEMO_PAIRS.filter(([a, b]) => at.has(a) && at.has(b) && (at.get(a).isNew || at.get(b).isNew))
    .map(([a, b, kind, reason]) => ({ a: at.get(a).n, b: at.get(b).n, kind, reason }));
};
export const demoCheckerDeps = () => ({
  gemini: {
    generateJson: (prompt, schema) => {
      if (schema === SIMILAR_SCHEMA) return Promise.resolve({ model: 'stand-in AI', json: { pairs: demoPairs(prompt) } });
      const results = [...prompt.matchAll(/Key (q\d+): "(.*)" \(category: [^)]*\)\nAnswers: (.*)/g)].map(([, key, text, list]) => {
        const names = list.split('; ').map(a => a.replace(/ \[[^\]]*\]$/, ''));
        const base = { key, verdict: 'approve', confidence: 'medium', wrong_answers: [], doubtful_answers: [], missing_answers: [], tier_notes: '', wording_notes: '' };
        if (text === DEMO_QUESTION) {
          return { ...base, verdict: 'fix', confidence: 'high', wrong_answers: ['Vulcan'], doubtful_answers: ['Planet Nine'], missing_answers: ['Haumea', 'Sedna'],
            tier_notes: 'Earth is the best-known planet but is filed under Relic.', reason: 'Vulcan was a hypothetical planet that doesn\'t exist.' };
        }
        if (/president/i.test(text)) return { ...base, verdict: 'fix', confidence: 'high', wrong_answers: names.slice(-2), reason: `I know of no president called ${names.at(-1)}.` };
        return { ...base, reason: 'Nothing stands out. (A stand-in for the AI, for this preview.)' };
      });
      return Promise.resolve({ model: 'stand-in AI', json: { results } });
    },
  },
  wikipedia: {
    pageviews: names => Promise.resolve({
      views: new Map(names.filter(n => n in DEMO_VIEWS).map(n => [n, DEMO_VIEWS[n]])), resolved: new Map(), ambiguous: new Set(names.filter(n => n === 'Vulcan')),
    }),
  },
});

// Starts the dashboard's server. Returns the database (so tools can set things up or look things
// up), the signed-in user's id, the page's address and a way to stop.
// signin: start signed out, with a stand-in for Supabase Auth (tools/local-auth.js), so the sign-in
// page works as it does live: the admin's password is SIGNIN_PASSWORD, and every email gets the
// code SIGNIN_CODE.
export const SIGNIN_CODE = '123456';
export const SIGNIN_PASSWORD = 'local preview password';
export async function startAdmin({ port = 8787, editor = false, checker = false, signin = false, quiet = false } = {}) {
  const db = await createLocalDb();
  await db.exec(await Deno.readTextFile(new URL('supabase/seed.sql', ROOT)));
  const user = await makeUser(db, editor ? 'editor' : 'admin');
  await db.query(`update profiles set display_name = 'Local admin' where id = $1`, [user]);

  // A few wrong answers so the review queue has something in it.
  const { rows: [q] } = await db.query(`select id from questions where status in ('approved', 'published') order by text limit 1`);
  const { rows: [a] } = q ? await db.query('select canonical from accepted_answers where question_id = $1 and active order by id limit 1', [q.id]) : { rows: [] };
  if (a) {
    for (let i = 0; i < 3; i++) await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: a.canonical.slice(0, -1) });
    await submitAnswer(db, { questionId: q.id, playerId: crypto.randomUUID(), context: 'practice', raw: 'asdfgh' });
  }
  // The question checker, so verdicts show up in Review: its rule checks on everything, then the
  // stand-in AI's repeat pairs, then the stand-in AI and page views on the questions waiting for
  // approval, one of them made up here the way an AI batch leaves a question.
  const deps = {};
  if (checker) {
    const made = await createQuestion(db, {
      text: DEMO_QUESTION, category: 'science', answers: DEMO_ANSWERS.map(([canonical, provisionalTier]) => ({ canonical, provisionalTier })),
      source: { kind: 'ai', reference: 'local preview', attribution: 'Made up for this preview' },
    });
    await db.query(`insert into question_review_queue (kind, question_id, payload) values ('generated_question', $1, $2)`,
      [made.id, JSON.stringify({ model: 'stand-in AI', warnings: [], verification: null, related: [] })]);
    const r = await processCheckerRuns(db, {});
    await runChecker(db, demoCheckerDeps(), { only: 'similar' });
    await runChecker(db, demoCheckerDeps(), { only: 'questions' });
    if (!quiet) console.log(`Question checker: ${r.answers?.checked ?? 0} answers and ${r.questions?.checked ?? 0} questions checked`);
    // Run now, as with a GitHub token live: the run starts by itself, here after three seconds.
    deps.startChecker = () => {
      setTimeout(() => processCheckerRuns(db, demoCheckerDeps(), { queuedOnly: true }).catch(e => console.error(e)), 3000);
      return Promise.resolve();
    };
  }

  // Only this computer's own pages may use it: other sites (including ones pointed at 127.0.0.1
  // through DNS tricks) are refused.
  const HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const config = `window.DELVE_CONFIG = { supabaseUrl: 'http://127.0.0.1:${port}', supabaseAnonKey: 'local'${signin ? '' : ', dev: true'} };\n`;
  const EMAIL = 'local@example.com';
  await db.query('update auth.users set email = $2 where id = $1', [user, EMAIL]);
  const local = createLocalAuth({ user, email: EMAIL, password: SIGNIN_PASSWORD, code: SIGNIN_CODE });
  const auth = createAuth({ url: `http://127.0.0.1:${port}`, key: 'local', fetch: (url, init) => local.handle(new Request(url, init)) });

  const server = Deno.serve({
    hostname: '127.0.0.1', port,
    onListen: () => quiet || console.log(`Admin dashboard: http://127.0.0.1:${port}/admin.html (${signin ? `sign in with the password "${SIGNIN_PASSWORD}", or any email and the code ${SIGNIN_CODE}, as` : 'signed in as'} ${editor ? 'an editor' : 'an admin'})`),
  }, async req => {
    const url = new URL(req.url);
    if (!HOSTS.has(req.headers.get('host') || '')) return new Response('Forbidden', { status: 403 });
    const origin = req.headers.get('origin');
    if (origin && !HOSTS.has(origin.replace(/^https?:\/\//, ''))) return new Response('Forbidden', { status: 403 });
    if (signin && url.pathname.startsWith('/auth/v1/')) return local.handle(req);
    if (url.pathname === '/functions/v1/admin' && req.method === 'POST') {
      try {
        const body = await req.json();
        if (!signin) {
          const r = await handleAdmin(db, user, body, deps);
          return Response.json(r.body, { status: r.status });
        }
        // In sign-in mode only a signed-in page gets in, like the real admin function.
        const token = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
        const caller = local.userOf(token);
        if (!token && body.action === 'signIn') {
          const r = await handleSignIn(db, { password: body.password, address: callerAddress(req.headers) }, { auth });
          return Response.json(r.body, { status: r.status });
        }
        if (!caller) return Response.json({ error: { code: 'signed_out', message: 'Sign in first' } }, { status: 401 });
        const session = { signedInAt: signedInAt(token), hours: sessionHours(Deno.env.get('ADMIN_SESSION_HOURS')), end: () => auth.endSession(token) };
        const r = await handleAdmin(db, caller, body, { ...deps, session });
        return Response.json(r.body, { status: r.status });
      } catch (e) {
        console.error(e);
        return Response.json({ error: { code: 'server', message: e.message } }, { status: 500 });
      }
    }
    if (url.pathname === '/js/config.js') return new Response(config, { headers: { 'Content-Type': 'text/javascript' } });
    const path = url.pathname === '/' ? '/admin.html' : url.pathname.replace(/\/$/, '/index.html');
    if (!SERVED.test(path)) return new Response('Not found', { status: 404 });
    try {
      const body = await Deno.readFile(new URL('.' + path, ROOT));
      return new Response(body, { headers: { 'Content-Type': TYPES[path.split('.').pop()] || 'application/octet-stream', 'Cache-Control': 'no-store' } });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  });
  return { db, user, auth: local, url: `http://127.0.0.1:${port}/admin.html`, stop: () => server.shutdown() };
}

if (import.meta.main) {
  const admin = await startAdmin({ editor: Deno.args.includes('--editor'), checker: Deno.args.includes('--checker'), signin: Deno.args.includes('--signin') });
  if (!Deno.args.includes('--quiet-game')) await addGameActivity(admin.db);
}
