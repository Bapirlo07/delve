// Rules the database enforces on its own, whatever code talks to it.
import { assertEquals, assertRejects } from '@std/assert';
import { createTestDb, asRole, makeUser } from './helpers/db.js';
import { createQuestion } from '../engine/question-bank.js';

const ANSWERS = ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'];

async function setup() {
  const db = await createTestDb();
  const q = await createQuestion(db, { text: 'Name a planet in our solar system', category: 'science', answers: ANSWERS });
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ('2027-01-01') returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, q.id]);
  return { db, questionId: q.id, challengeId: c.id };
}

function submit(db, fields) {
  const f = { context: 'daily', challenge: null, round: null, player: crypto.randomUUID(), ...fields };
  return db.query(
    `insert into player_submissions (question_id, player_id, context, challenge_id, raid_round_id, raw_text, normalized, outcome)
     values ($1, $2, $3, $4, $5, 'Mars', 'mars', 'correct')`,
    [f.question, f.player, f.context, f.challenge, f.round]);
}

Deno.test('editors cannot change anyone\'s role, including their own; admins can', async () => {
  const db = await createTestDb();
  const editor = await makeUser(db, 'editor');
  const player = await makeUser(db, 'player');
  const admin = await makeUser(db, 'admin');
  await asRole(db, 'authenticated', editor, async () => {
    await assertRejects(() => db.query(`update profiles set role = 'admin' where id = $1`, [editor]), Error, 'only admins');
    // The profiles policy hides other people's rows from editors, so this changes nothing.
    const r = await db.query(`update profiles set role = 'admin' where id = $1`, [player]);
    assertEquals(r.affectedRows ?? 0, 0);
  });
  await asRole(db, 'authenticated', admin, async () => {
    await db.query(`update profiles set role = 'editor' where id = $1`, [player]);
  });
  const roles = (await db.query('select id, role from profiles')).rows;
  assertEquals(roles.find(r => r.id === editor).role, 'editor');
  assertEquals(roles.find(r => r.id === player).role, 'editor');
});

Deno.test('daily answers must name their challenge, raid answers their round', async () => {
  const { db, questionId, challengeId } = await setup();
  await assertRejects(() => submit(db, { question: questionId, context: 'daily' }), Error, 'check constraint');
  await assertRejects(() => submit(db, { question: questionId, context: 'raid' }), Error, 'check constraint');
  await assertRejects(() => submit(db, { question: questionId, context: 'practice', challenge: challengeId }), Error, 'check constraint');
  await submit(db, { question: questionId, context: 'practice' });
  await submit(db, { question: questionId, context: 'daily', challenge: challengeId });
});

Deno.test('a player can only answer a daily prompt once', async () => {
  const { db, questionId, challengeId } = await setup();
  const player = crypto.randomUUID();
  await submit(db, { question: questionId, challenge: challengeId, player });
  await assertRejects(() => submit(db, { question: questionId, challenge: challengeId, player }), Error, 'duplicate key');
});

Deno.test('a daily challenge with answers cannot be deleted', async () => {
  const { db, questionId, challengeId } = await setup();
  await submit(db, { question: questionId, challenge: challengeId });
  await assertRejects(() => db.query('delete from daily_challenges where id = $1', [challengeId]), Error, 'foreign key');
});

Deno.test('an alias cannot point at another question\'s answer', async () => {
  const { db, questionId } = await setup();
  const other = await createQuestion(db, { text: 'Name a primary colour', category: 'general-knowledge', answers: ['Red', 'Blue', 'Yellow'] });
  const { rows: [ans] } = await db.query(`select id from accepted_answers where question_id = $1 limit 1`, [other.id]);
  await assertRejects(
    () => db.query(`insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind) values ($1, $2, 'Rouge', 'rouge', 'language')`, [ans.id, questionId]),
    Error, 'foreign key');
});

Deno.test('challenges can hold more than seven questions if the setting changes', async () => {
  const { db, questionId } = await setup();
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ('2027-02-01') returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 8, $2, '{}')`, [c.id, questionId]);
  await assertRejects(() => db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 0, $2, '{}')`, [c.id, questionId]), Error, 'check constraint');
});

Deno.test('loading seed.sql twice adds nothing the second time', async () => {
  const db = await createTestDb();
  const sql = await Deno.readTextFile(new URL('../supabase/seed.sql', import.meta.url));
  await db.exec(sql);
  const count = async () => (await db.query('select (select count(*) from questions)::int q, (select count(*) from answer_aliases)::int a')).rows[0];
  const first = await count();
  await db.exec(sql);
  assertEquals(await count(), first);
});
