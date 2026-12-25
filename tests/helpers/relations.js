// A question bank for the nightly relations refresh tests (tests/relations-refresh.test.js on
// PGlite, tests/relations-interruption.test.js and tests/relations-timeouts.test.js on a real
// PostgreSQL).

import { assertEquals } from '@std/assert';
import { createQuestion } from '../../engine/question-bank.js';

// Questions with relations of the kinds the rules find, and some with none.
export const QUESTIONS = [
  ['Name a planet in our solar system', 'science', ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']],
  ['Name a planet of our solar system', 'science', ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune']],
  ['Name a city in Burkina Faso', 'geography', ['Ouagadougou', 'Bobo-Dioulasso', 'Koudougou', 'Banfora', 'Ouahigouya', 'Kaya', 'Tenkodogo', 'Dori']],
  ['Name a country in Africa', 'geography', ['Burkina Faso', 'Ghana', 'Kenya', 'Nigeria', 'Egypt', 'Morocco', 'Ethiopia', 'Senegal']],
  ['Name a breed of cat', 'nature', ['Siamese', 'Persian', 'Maine Coon', 'Bengal', 'Sphynx', 'Ragdoll', 'Burmese', 'Manx']],
  ['Name a play by Shakespeare', 'entertainment', ['Hamlet', 'Macbeth', 'Othello', 'King Lear', 'The Tempest', 'Twelfth Night', 'Coriolanus', 'Cymbeline']],
  ['Name a programming language', 'computing', ['Python', 'JavaScript', 'Rust', 'Haskell', 'Fortran', 'COBOL', 'Kotlin', 'Erlang']],
  ['Name an Olympic sport', 'sport', ['Fencing', 'Rowing', 'Archery', 'Judo', 'Diving', 'Badminton', 'Handball', 'Triathlon']],
];

// More questions with near-identical twins, so most questions have relations of their own to
// write, wherever today's order puts them.
export const TWINS = [
  ['Name a breed of domestic cat', 'nature', ['Siamese', 'Persian', 'Maine Coon', 'Bengal', 'Sphynx', 'Ragdoll', 'Burmese', 'Manx']],
  ['Name a play written by Shakespeare', 'entertainment', ['Hamlet', 'Macbeth', 'Othello', 'King Lear', 'The Tempest', 'Twelfth Night', 'Coriolanus', 'Cymbeline']],
  ['Name a computer programming language', 'computing', ['Python', 'JavaScript', 'Rust', 'Haskell', 'Fortran', 'COBOL', 'Kotlin', 'Erlang']],
];

// The questions, and an archived one (never worked out) that a test can mark every other against
// before a run (mark): working a question out deletes its mark, so after a run a question still
// marked is one whose work wasn't committed. `more`: questions besides QUESTIONS. Returns the ids
// in the order the refresh goes today.
export async function relationsBank(db, more = []) {
  for (const [text, category, answers] of [...QUESTIONS, ...more]) await createQuestion(db, { text, category, answers });
  const anchor = (await createQuestion(db, {
    text: 'Name a kind of cloud', category: 'science',
    answers: ['Cumulus', 'Stratus', 'Cirrus', 'Nimbus', 'Altostratus', 'Cirrocumulus', 'Stratocumulus', 'Cumulonimbus'],
  })).id;
  await db.query(`update questions set status = 'archived' where id = $1`, [anchor]);
  const { rows } = await db.query(
    `select id from questions where status <> 'archived' order by md5(id::text || (now() at time zone 'utc')::date::text), id`);
  const order = rows.map(r => r.id);
  return {
    order,
    anchor,
    mark: () => db.query(`insert into question_relations (question_id, related_id, kind, similarity, note)
      select id, $1, 'overlap', 0.5, 'not worked out yet' from questions where status <> 'archived'`, [anchor]),
    marked: async () => (await db.query('select question_id from question_relations where related_id = $1', [anchor])).rows.map(r => r.question_id).sort(),
  };
}

// Every relation the rules store, as text, sorted.
export async function relations(db) {
  const { rows } = await db.query(`select question_id, related_id, kind, similarity, note from question_relations where source = 'rules'`);
  return rows.map(r => `${r.question_id} ${r.related_id} ${r.kind} ${Number(r.similarity).toFixed(3)} ${r.note ?? ''}`).sort();
}

// No pair stored twice, either way round.
export function pairsOnce(list) {
  const pairs = list.map(r => r.split(' ').slice(0, 2).sort().join(' '));
  assertEquals(new Set(pairs).size, pairs.length, 'a pair is stored twice');
}
