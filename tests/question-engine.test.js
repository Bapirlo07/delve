// Regression tests for the question engine's answer matching, duplicate detection, repetition,
// rarity and question checks: what each part must keep doing, in the cases most likely to break.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createTestDb } from './helpers/db.js';
import { normalizeAnswer } from '../engine/normalize.js';
import { createIndex, lookup, numberVariants, exactCandidates, closeSpellingAny } from '../engine/match.js';
import {
  createQuestion, setStatus, approveQuestion, addAnswers, findRelated, getQuestion, refreshStoredForms, refreshRelations,
  QuestionBankError,
} from '../engine/question-bank.js';
import { submitAnswer } from '../engine/validate.js';
import { rarityFrom, tierShares, computeRarity, refreshRarity, lockDailyScoring, lockRaidRoundScoring } from '../engine/rarity.js';
import { selectQuestions, dailyConfig } from '../engine/scheduler.js';
import { pickRaidQuestions } from '../engine/raid.js';
import { endlessPicks, endlessAnswer } from '../engine/endless.js';
import { lowQuality } from '../engine/admin.js';
import { spellingOf } from '../engine/checker.js';

const player = () => crypto.randomUUID();

async function approved(db, input) {
  const q = await createQuestion(db, input);
  await setStatus(db, q.id, 'reviewing');
  await approveQuestion(db, q.id);
  return q.id;
}

// ---------------------------------------------------------------- answer matching

// Answers with numbers, initials and an ʻokina, as Wikidata writes them.
const FAMOUS = [
  { canonical: 'World War I', provisionalTier: 0, aliases: ['First World War'] },
  { canonical: 'World War II', provisionalTier: 0, aliases: ['Second World War'] },
  { canonical: 'Apollo 11', provisionalTier: 1 },
  { canonical: 'Apollo 13', provisionalTier: 2 },
  { canonical: 'J. R. R. Tolkien', provisionalTier: 2 },
  { canonical: 'Oʻahu', provisionalTier: 3 },
  { canonical: 'Rocky II', provisionalTier: 3 },
  { canonical: 'Henry VIII', provisionalTier: 1 },
  { canonical: 'Henry VII', provisionalTier: 2 },
];
// What players type, and the answer each one is (null: none).
const TYPED = [
  ['World War 2', 'World War II'], ['world war two', 'World War II'], ['WORLD WAR 1', 'World War I'], ['Second World War', 'World War II'],
  ['World War Three', null], ['Apollo eleven', 'Apollo 11'], ['Apolo eleven', 'Apollo 11'], ['Apollo 12', null], ['Apollo Twelve', null],
  ['JRR Tolkien', 'J. R. R. Tolkien'], ['J R R Tolkien', 'J. R. R. Tolkien'], ['J.R.R. Tolkien', 'J. R. R. Tolkien'],
  ['Oahu', 'Oʻahu'], ['O​ahu', 'Oʻahu'], ['Rocky 2', 'Rocky II'], ['Rocky Two', 'Rocky II'], ['Rocky 3', null],
  ['Henry 8', 'Henry VIII'], ['Henry Seven', 'Henry VII'], ['Henry 9', null], ['Henry', null],
];
const famousIndex = () => createIndex(FAMOUS.map((a, i) => ({ id: i, display: a.canonical, tier: a.provisionalTier, forms: a.aliases || [] })));

Deno.test('invisible characters are dropped, not read as spaces', () => {
  assertEquals(normalizeAnswer('Pe­ru'), 'peru');
  assertEquals(normalizeAnswer('To​kyo‍'), 'tokyo');
  assertEquals(normalizeAnswer('﻿Lima⁠'), 'lima');
  // Peru is too short for a spelling slip, so before this it didn't match at all.
  assertEquals(lookup(createIndex([{ id: 1, display: 'Peru' }]), 'Pe­ru').entry?.display, 'Peru');
});

Deno.test('the ʻokina and other apostrophe-like marks join letters like an apostrophe', () => {
  for (const s of ['Oʻahu', 'Oʼahu', "O'ahu", 'O’ahu', 'Oahu']) assertEquals(normalizeAnswer(s), 'oahu', s);
  assertEquals(normalizeAnswer('Hawaiʻi'), normalizeAnswer("Hawai'i"));
});

Deno.test('thousands separators are read the same way, lists of numbers are not joined', () => {
  assertEquals(normalizeAnswer('10,000 Maniacs'), '10000 maniacs');
  assertEquals(normalizeAnswer('10.000 Maniacs'), '10000 maniacs');
  assertEquals(normalizeAnswer('1,2'), '1 2');
  assertEquals(normalizeAnswer('1,23'), '1 23');
});

Deno.test('initials written apart join up, a single letter stays a word', () => {
  for (const s of ['J. R. R. Tolkien', 'J.R.R. Tolkien', 'JRR Tolkien', 'J R R Tolkien']) assertEquals(normalizeAnswer(s), 'jrr tolkien', s);
  assertEquals(normalizeAnswer('U. S. A.'), 'usa');
  assertEquals(normalizeAnswer('R E M'), normalizeAnswer('R.E.M.'));
  assertEquals(normalizeAnswer('A. A. Milne'), normalizeAnswer('AA Milne'));
  assertEquals(normalizeAnswer('World War I'), 'world war i');
  assertEquals(normalizeAnswer('Malcolm X'), 'malcolm x');
  assertEquals(normalizeAnswer('A Clockwork Orange'), 'clockwork orange');
});

Deno.test('numbers match in digits, words or Roman numerals, and only the same number', () => {
  const index = famousIndex();
  for (const [typed, want] of TYPED) assertEquals(lookup(index, typed).entry?.display ?? null, want, typed);
  assertEquals(lookup(index, 'World War 2').matchedBy, 'number');
  assertEquals(lookup(index, 'Apolo eleven').matchedBy, 'spelling');
});

Deno.test('number spellings are only other ways to write the same text', () => {
  assertEquals(numberVariants('world war 2'), ['world war two', 'world war ii']);
  assertEquals(numberVariants('catch twenty two'), ['catch 22', 'catch xxii']);
  // A first word is never a Roman numeral, and Roman numerals above 100 are words ("di", "mix").
  assertEquals(numberVariants('xi jinping'), []);
  assertEquals(numberVariants('leonardo di caprio'), []);
  assertEquals(numberVariants('paris'), []);
  assert(numberVariants('1 2 3 4 5').length <= 16);
  assertEquals(exactCandidates('2 beagles').map(c => [c.form, c.by]),
    [['2 beagles', 'exact'], ['2 beagle', 'plural'], ['two beagles', 'number'], ['two beagle', 'number']]);
  assertEquals(exactCandidates('2 beagles', { plurals: false }).map(c => c.form), ['2 beagles', 'two beagles']);
});

Deno.test('a spelling close to two different answers through its numbers counts for neither', () => {
  const index = createIndex([{ id: 1, display: 'Henry 2' }, { id: 2, display: 'Henri II' }]);
  // "Henrx 2" is one slip from Henry 2; written "Henrx II" it is one slip from Henri II.
  assertEquals(closeSpellingAny(index, 'henrx 2'), null);
  assertEquals(lookup(index, 'Henrx 2').entry, null);
  assertEquals(lookup(index, 'Henry 2').entry.id, 1);
  assertEquals(lookup(index, 'Henri 2').entry.id, 2);
});

Deno.test('close spellings that are other real things are still refused', () => {
  const countries = createIndex(['Austria', 'Iran', 'Niger', 'Nigeria', 'Gambia', 'Slovenia'].map((d, i) => ({ id: i, display: d })));
  for (const t of ['Australia', 'Iraq', 'Nigera', 'Zambia', 'Slovakia']) assertEquals(lookup(countries, t).entry, null, t);
  assertEquals(lookup(countries, 'Austira').entry?.display, 'Austria');
});

Deno.test('a lone C is a letter, not a hundred', () => {
  assertEquals(numberVariants('vitamin c'), []);
  assertEquals(numberVariants('super bowl l'), ['super bowl 50', 'super bowl fifty']);
  assertEquals(lookup(createIndex([{ id: 1, display: 'Vitamin 100' }, { id: 2, display: 'Vitamin D' }]), 'Vitamin C').entry, null);
});

Deno.test('the acute accent typed for an apostrophe joins letters like one', () => {
  assertEquals(normalizeAnswer('O´Brien'), 'obrien');
  assertEquals(normalizeAnswer('O´Brien'), normalizeAnswer("O'Brien"));
});

Deno.test('a spelling reached through its numbers must not be an answer elsewhere as typed', () => {
  const index = createIndex([{ id: 1, display: 'Apollo 11' }]);
  assertEquals(closeSpellingAny(index, 'apolo eleven')?.entry.display, 'Apollo 11');
  assertEquals(closeSpellingAny(index, 'apolo eleven')?.text, 'apolo 11');
  const known = norm => norm === 'apolo eleven';
  assertEquals(closeSpellingAny(index, 'apolo eleven', { known }), null);
  assertEquals(lookup(index, 'Apolo eleven', { known }).entry, null);
  // The question checker goes by the same rule.
  assertEquals(spellingOf(index, 'apolo eleven')?.display, 'Apollo 11');
});

// A question with the FAMOUS answers, live, with a locked daily prompt and an open Raid round.
async function famous() {
  const db = await createTestDb();
  const questionId = await approved(db, { text: 'Name something famous with a number in it', category: 'history', answers: FAMOUS });
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, questionId]);
  await lockDailyScoring(db, Number(c.id));
  const raiders = [player(), player()];
  const { rows: [room] } = await db.query(`insert into raid_rooms (code, host_id, status) values ('NUMB', $1, 'playing') returning id`, [raiders[0]]);
  for (const id of raiders) await db.query(`insert into raid_participants (room_id, player_id, display_name) values ($1, $2, 'Raider')`, [room.id, id]);
  const { rows: [round] } = await db.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at)
     values ($1, 1, $2, '{}', now() - interval '5 seconds', now() + interval '60 seconds') returning id`, [room.id, questionId]);
  await lockRaidRoundScoring(db, Number(round.id));
  return { db, questionId, challengeId: Number(c.id), roundId: Number(round.id), raiders };
}

Deno.test('the daily, endless delves, Raids and the game itself agree on every answer', async () => {
  const s = await famous();
  const index = famousIndex();
  for (const [typed, want] of TYPED) {
    const daily = await submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'daily', challengeId: s.challengeId, raw: typed });
    const endless = await submitAnswer(s.db, { questionId: s.questionId, playerId: player(), context: 'practice', raw: typed });
    const raid = await submitAnswer(s.db, { questionId: s.questionId, playerId: s.raiders[0], context: 'raid', raidRoundId: s.roundId, raw: typed });
    const offline = lookup(index, typed).entry?.display ?? null;
    for (const [mode, r] of [['daily', daily], ['endless', endless]]) {
      assertEquals(r.outcome === 'correct' ? r.display : null, want, `${mode}: ${typed}`);
    }
    // In the Raid the same player answers every time: an answer they already gave is a repeat.
    assertEquals(raid.outcome === 'correct' || raid.outcome === 'duplicate' ? raid.display : null, want, `raid: ${typed}`);
    assertEquals(offline, want, `game: ${typed}`);
    if (want) assertEquals(daily.tier, FAMOUS.find(a => a.canonical === want).provisionalTier, typed);
  }
});

Deno.test('one answer written different ways scores once in a Raid round', async () => {
  const s = await famous();
  const p = s.raiders[1];
  const raid = raw => submitAnswer(s.db, { questionId: s.questionId, playerId: p, context: 'raid', raidRoundId: s.roundId, raw });
  const first = await raid('World War 2');
  assertEquals([first.outcome, first.display], ['correct', 'World War II']);
  for (const again of ['Second World War', 'world war ii', 'World War Two']) {
    const r = await raid(again);
    assertEquals([r.outcome, r.points], ['duplicate', 0], again);
  }
  // A different answer still counts.
  assertEquals((await raid('World War One')).outcome, 'correct');
});

Deno.test('a second daily answer to the same prompt changes nothing', async () => {
  const s = await famous();
  const p = player();
  const first = await submitAnswer(s.db, { questionId: s.questionId, playerId: p, context: 'daily', challengeId: s.challengeId, raw: 'Rocky 2' });
  const second = await submitAnswer(s.db, { questionId: s.questionId, playerId: p, context: 'daily', challengeId: s.challengeId, raw: 'Oahu' });
  assertEquals([first.outcome, first.display], ['correct', 'Rocky II']);
  assertEquals([second.outcome, second.points, second.previousOutcome], ['duplicate', 0, 'correct']);
});

// ---------------------------------------------------------------- stored forms

Deno.test('stored forms are brought in line with the current normalisation', async () => {
  const db = await createTestDb();
  const id = await approved(db, {
    text: 'Name a famous writer or place', category: 'general-knowledge',
    answers: ['J. R. R. Tolkien', 'Oʻahu', 'REM', 'Placeholder', 'Mark Twain', 'Jane Austen', 'Homer', 'Virgil'],
  });
  // As the older normalisation stored them: initials apart, the ʻokina as a space.
  await db.query(`update answer_aliases set alias_norm = 'j r r tolkien' where alias = 'J. R. R. Tolkien'`);
  await db.query(`update accepted_answers set canonical_norm = 'j r r tolkien' where canonical = 'J. R. R. Tolkien'`);
  await db.query(`update answer_aliases set alias_norm = 'o ahu' where alias = 'Oʻahu'`);
  await db.query(`update accepted_answers set canonical_norm = 'o ahu' where canonical = 'Oʻahu'`);
  const { rows: [tolkien] } = await db.query(`select id from accepted_answers where canonical = 'J. R. R. Tolkien'`);
  await db.query(`insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind) values ($1, $2, 'JRR Tolkien', 'jrr tolkien', 'alias')`, [tolkien.id, id]);
  // Another answer's form that would now read the same as "REM": left alone.
  await db.query(`update answer_aliases set alias = 'R. E. M.', alias_norm = 'r e m' where alias = 'Placeholder'`);
  await db.query(`update questions set text_norm = 'stale' where id = $1`, [id]);
  await db.query(
    `insert into question_review_queue (kind, question_id, normalized, sample_text) values ('unrecognised_answer', $1, 'j r r tolkein', 'J R R Tolkein')`, [id]);

  // Until the forms are refreshed the server still finds answers typed as written.
  for (const typed of ['Oahu', 'J. R. R. Tolkien']) {
    assertEquals((await submitAnswer(db, { questionId: id, playerId: player(), context: 'practice', raw: typed })).outcome, 'correct', typed);
  }
  assertEquals((await db.query(`select count(*)::int as n from question_review_queue where kind = 'unrecognised_answer' and normalized <> 'j r r tolkein'`)).rows[0].n, 0);
  const r = await refreshStoredForms(db);
  assertEquals([r.forms, r.merged, r.answers, r.questions, r.reviews, r.failed], [2, 1, 2, 1, 1, 0]);
  assertEquals(r.conflicts.map(c => c.form), ['R. E. M.']);

  const forms = (await db.query(`select alias, alias_norm, kind::text from answer_aliases where answer_id = $1`, [tolkien.id])).rows;
  assertEquals(forms, [{ alias: 'J. R. R. Tolkien', alias_norm: 'jrr tolkien', kind: 'canonical' }]);
  assertEquals((await db.query(`select alias_norm from answer_aliases where alias = 'R. E. M.'`)).rows[0].alias_norm, 'r e m');
  assertEquals((await db.query('select text_norm from questions where id = $1', [id])).rows[0].text_norm, 'name famous writer or place');
  assertEquals((await db.query('select normalized from question_review_queue')).rows[0].normalized, 'jrr tolkein');
  for (const typed of ['Oahu', 'JRR Tolkien', 'J R R Tolkien']) {
    assertEquals((await submitAnswer(db, { questionId: id, playerId: player(), context: 'practice', raw: typed })).outcome, 'correct', typed);
  }
  // Nothing left to change: a second run only reads.
  const again = await refreshStoredForms(db);
  assertEquals([again.forms, again.merged, again.answers, again.questions, again.reviews], [0, 0, 0, 0, 0]);
});

Deno.test('the order stored forms come in never loses one', async () => {
  const db = await createTestDb();
  const id = await approved(db, { text: 'Name a famous writer', category: 'entertainment', answers: ['Tolkien', 'Mark Twain', 'Jane Austen', 'Homer', 'Virgil', 'Dante', 'Goethe', 'Tolstoy'] });
  const { rows: [tolkien] } = await db.query(`select id from accepted_answers where canonical = 'Tolkien'`);
  const form = (alias, norm) => db.query(
    `insert into answer_aliases (answer_id, question_id, alias, alias_norm, kind) values ($1, $2, $3, $4, 'alias')`, [tolkien.id, id, alias, norm]);
  // The first wants the text the second still holds, which the second gives up.
  await form('J. R. R. Tolkien', 'j r r tolkien');
  await form('John Ronald Reuel Tolkien', 'jrr tolkien');
  // These two would swap: both are left as they are.
  await form('Ronald', 'reuel');
  await form('Reuel', 'ronald');
  const r = await refreshStoredForms(db);
  assertEquals([r.forms, r.merged, r.failed], [2, 0, 0]);
  assertEquals(r.conflicts.map(c => c.form).sort(), ['Reuel', 'Ronald']);
  const { rows } = await db.query(`select alias, alias_norm from answer_aliases where answer_id = $1 order by alias`, [tolkien.id]);
  assertEquals(rows.map(f => [f.alias, f.alias_norm]), [
    ['J. R. R. Tolkien', 'jrr tolkien'], ['John Ronald Reuel Tolkien', 'john ronald reuel tolkien'],
    ['Reuel', 'ronald'], ['Ronald', 'reuel'], ['Tolkien', 'tolkien'],
  ]);
});

// ---------------------------------------------------------------- duplicate questions

const SEA = ['Myanmar', 'Thailand', 'Vietnam', 'Laos', 'Cambodia', 'Malaysia', 'Singapore', 'Indonesia'];
const QIDS = ['Q836', 'Q869', 'Q881', 'Q819', 'Q424', 'Q833', 'Q334', 'Q252'];
const relationTo = (list, id) => list.find(r => r.id === id) || null;

Deno.test('answers under other names count as the same answers', async () => {
  const db = await createTestDb();
  const plain = await approved(db, { text: 'Name a country in Southeast Asia', category: 'geography',
    answers: SEA.map((c, i) => ({ canonical: c, entityId: QIDS[i], aliases: c === 'Myanmar' ? ['Burma'] : [] })) });
  // The same countries, by other names, with the plain ones as aliases.
  const formal = await createQuestion(db, { text: 'Which nations lie in the Indochina region?', category: 'geography',
    answers: ['Burma', 'Siam', 'Viet Nam', 'Lao PDR', 'Kampuchea', 'Federation of Malaysia', 'Republic of Singapore', 'Republic of Indonesia']
      .map((c, i) => ({ canonical: c, aliases: [SEA[i]] })) });
  // The same countries, only the Wikidata items in common.
  const items = await createQuestion(db, { text: 'Name a member of ASEAN', category: 'geography',
    answers: ['Union of Myanmar', 'Thai Kingdom', 'Socialist Republic of Vietnam', 'Lao Republic', 'Kingdom of Cambodia', 'Malaysian Federation', 'Lion City', 'Nusantara']
      .map((c, i) => ({ canonical: c, entityId: QIDS[i] })) });
  assertEquals(relationTo(await findRelated(db, formal.id), plain)?.kind, 'overlap');
  assertEquals(relationTo(await findRelated(db, items.id), plain)?.kind, 'overlap');
  // Flagged, not deleted: approving it is refused, and it stays as it was.
  await setStatus(db, formal.id, 'reviewing');
  const e = await assertRejects(() => approveQuestion(db, formal.id), QuestionBankError);
  assertEquals(e.code, 'duplicate');
  assertEquals((await getQuestion(db, formal.id)).status, 'reviewing');
});

const PLANET_NAMES = ['Mercury', 'Venus', 'Earth', 'Mars', 'Jupiter', 'Saturn', 'Uranus', 'Neptune'];
const DWARF_NAMES = ['Pluto', 'Eris', 'Ceres', 'Makemake', 'Haumea', 'Gonggong', 'Quaoar', 'Sedna'];
// As a Wikidata list names them: each with its item.
const withItems = (names, from) => names.map((canonical, i) => ({ canonical, entityId: `Q${from + i}` }));
const PLANETS = withItems(PLANET_NAMES, 100);
const DWARFS = withItems(DWARF_NAMES, 200);

Deno.test('near-identical wording with different answers is a variant, not a duplicate', async () => {
  const db = await createTestDb();
  const planets = await approved(db, { text: 'Name a planet in our solar system', category: 'science', answers: PLANETS });
  // One word apart (0.8 of the words in common), and no answer in common.
  const dwarfs = await approved(db, { text: 'Name a dwarf planet in our solar system', category: 'science', answers: DWARFS });
  assertEquals(relationTo(await findRelated(db, dwarfs), planets)?.kind, 'variant');
  // With too few answers to tell, the same wording is still flagged as a duplicate.
  const short = await createQuestion(db, { text: 'Name a dwarf planet in the solar system', category: 'science', answers: ['Pluto', 'Eris'] });
  assertEquals(relationTo(await findRelated(db, short.id), dwarfs)?.kind, 'duplicate');
  // As are lists without Wikidata items, which may be the same answers written differently.
  const written = await createQuestion(db, { text: 'Name a famous dwarf planet in our solar system', category: 'science',
    answers: ['134340 Pluto', '136199 Eris', '1 Ceres', '136472 Makemake', '136108 Haumea', '225088 Gonggong', '50000 Quaoar', '90377 Sedna'] });
  assertEquals(relationTo(await findRelated(db, written.id), dwarfs)?.kind, 'duplicate');
  await setStatus(db, written.id, 'reviewing');
  assertEquals((await assertRejects(() => approveQuestion(db, written.id), QuestionBankError)).code, 'duplicate');
  // And the very same wording always is.
  const same = await createQuestion(db, { text: 'Name a planet in our solar system!', category: 'science', answers: DWARFS });
  assertEquals(relationTo(await findRelated(db, same.id), planets)?.kind, 'duplicate');
});

Deno.test('a question whose wording names a scoring answer of another gives it away', async () => {
  const db = await createTestDb();
  const africa = await approved(db, { text: 'Name a country in Africa', category: 'geography', answers: [
    { canonical: 'Nigeria', provisionalTier: 0 }, { canonical: 'Egypt', provisionalTier: 0 }, { canonical: 'Kenya', provisionalTier: 1 },
    { canonical: 'Ghana', provisionalTier: 1 }, { canonical: 'Burkina Faso', provisionalTier: 2 }, { canonical: 'Mali', provisionalTier: 2 },
    { canonical: 'Togo', provisionalTier: 3 }, { canonical: 'Benin', provisionalTier: 3 },
  ] });
  const burkina = await createQuestion(db, { text: 'Name a city in Burkina Faso', category: 'geography',
    answers: ['Ouagadougou', 'Bobo-Dioulasso', 'Koudougou', 'Banfora', 'Ouahigouya', 'Pouytenga', 'Kaya', 'Tenkodogo'] });
  const nigeria = await createQuestion(db, { text: 'Name a city in Nigeria', category: 'geography',
    answers: ['Lagos', 'Kano', 'Ibadan', 'Abuja', 'Port Harcourt', 'Benin City', 'Kaduna', 'Enugu'] });
  const named = relationTo(await findRelated(db, burkina.id), africa);
  assertEquals([named?.kind, named?.answer], ['reveals', 'Burkina Faso']);
  // Nigeria is the commonest answer: naming it gives nothing away.
  assertEquals(relationTo(await findRelated(db, nigeria.id), africa), null);
  // Found either way round, stored with the answer it names, and it doesn't stop an approval.
  assertEquals(relationTo(await findRelated(db, africa), burkina.id)?.kind, 'reveals');
  const [stored] = (await getQuestion(db, burkina.id)).related;
  assertEquals([stored.kind, stored.note], ['reveals', 'Names “Burkina Faso”']);
  await setStatus(db, burkina.id, 'reviewing');
  await approveQuestion(db, burkina.id);
});

Deno.test('a word in a question is not an answer given away unless it is written as a name', async () => {
  const db = await createTestDb();
  const dogs = await approved(db, { text: 'Name a dog breed', category: 'nature', answers: [
    { canonical: 'Labrador', provisionalTier: 0 }, { canonical: 'Poodle', provisionalTier: 0 }, { canonical: 'Boxer', provisionalTier: 1 },
    { canonical: 'Beagle', provisionalTier: 1 }, { canonical: 'Whippet', provisionalTier: 2 }, { canonical: 'Saluki', provisionalTier: 2 },
    { canonical: 'Otterhound', provisionalTier: 3 }, { canonical: 'Komondor', provisionalTier: 3 },
  ] });
  const boxers = await createQuestion(db, { text: 'Name a famous boxer', category: 'sport',
    answers: ['Muhammad Ali', 'Mike Tyson', 'Joe Louis', 'Rocky Marciano', 'Joe Frazier', 'George Foreman', 'Floyd Mayweather', 'Manny Pacquiao'] });
  const hounds = await createQuestion(db, { text: 'Name a famous Beagle from fiction', category: 'entertainment',
    answers: ['Snoopy', 'Odie', 'Porthos', 'Shiloh', 'Copper', 'Belle', 'Spike', 'Olive'] });
  assertEquals(relationTo(await findRelated(db, boxers.id), dogs), null);
  assertEquals(relationTo(await findRelated(db, hounds.id), dogs)?.kind, 'reveals');
});

Deno.test('relations are worked out again for every question', async () => {
  const db = await createTestDb();
  const planets = await approved(db, { text: 'Name a planet in our solar system', category: 'science', answers: PLANETS });
  const dwarfs = await approved(db, { text: 'Name a dwarf planet in our solar system', category: 'science', answers: DWARFS });
  // Stored before the rules could tell them apart.
  await db.query(`update question_relations set kind = 'duplicate' where source = 'rules'`);
  assertEquals(await refreshRelations(db), { questions: 2, failed: 0, left: 0, failures: [] });
  const { rows } = await db.query(`select question_id, related_id, kind from question_relations where source = 'rules'`);
  assertEquals(rows.length, 1);
  assertEquals([new Set([rows[0].question_id, rows[0].related_id]), rows[0].kind], [new Set([planets, dwarfs]), 'variant']);
  // Out of time, it stops and says how many are left for the next run.
  assertEquals(await refreshRelations(db, { until: Date.now() - 1 }), { questions: 0, failed: 0, left: 2, failures: [] });
});

// ---------------------------------------------------------------- repetition

const day = '2027-03-10';
const cand = (id, related = [], extra = {}) => ({ id, category: id, difficulty: 2, uses: [], raidUses: [], related, ...extra });
const CFG = { questions: 2, difficulty_mix: [0, 2, 0], max_per_category: 2, cooldown_days: 30, variant_cooldown_days: 14, raid_cooldown_days: 7 };

Deno.test('a question that gives another\'s answer away is kept off its day, without a cooldown', () => {
  const candidates = [cand('a', [{ id: 'b', kind: 'reveals' }]), cand('b', [{ id: 'a', kind: 'reveals' }]), cand('c')];
  for (let d = 1; d <= 20; d++) {
    const r = selectQuestions({ day: `2027-03-${String(d).padStart(2, '0')}`, candidates, usage: new Map(), cfg: CFG });
    assert(!(r.ids.includes('a') && r.ids.includes('b')), `day ${d}`);
    assertEquals(r.relaxed, []);
  }
  // Only those two left: the day is still made, and says so.
  const tight = selectQuestions({ day, candidates: candidates.slice(0, 2), usage: new Map(), cfg: CFG });
  assertEquals([tight.ids.sort(), tight.relaxed], [['a', 'b'], ['reveals']]);
  // Relaxing the difficulty mix comes before putting them together.
  const mixed = selectQuestions({ day, candidates: [...candidates.slice(0, 2), cand('c', [], { difficulty: 1 })], usage: new Map(), cfg: CFG });
  assertEquals(mixed.relaxed, ['difficulty_mix']);
  assert(!(mixed.ids.includes('a') && mixed.ids.includes('b')));
  // Two already on the day (a swap) that give each other away: the day says so.
  const [fa, fb] = [cand('a', [{ id: 'b', kind: 'reveals' }]), cand('b', [{ id: 'a', kind: 'reveals' }])];
  const swapped = selectQuestions({ day, candidates: [fa, fb, cand('c')], usage: new Map(), fixed: [fa, fb], cfg: { ...CFG, questions: 3, difficulty_mix: [0, 3, 0] } });
  assertEquals([swapped.ids.sort(), swapped.relaxed], [['a', 'b', 'c'], ['reveals']]);
  // Played yesterday, the other one can still be on today.
  const usage = new Map([['z', ['2027-03-09']]]);
  const near = selectQuestions({ day, candidates: [cand('a', [{ id: 'z', kind: 'reveals' }]), cand('c')], usage, cfg: CFG });
  assertEquals([near.ids.sort(), near.relaxed], [['a', 'c'], []]);
});

const CATS = ['geography', 'science', 'history', 'sport', 'entertainment', 'computing', 'nature', 'general-knowledge'];
const WORDS = ['river', 'mountain', 'island', 'desert', 'planet', 'element', 'emperor', 'battle'];
async function bank(db, n) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const w = WORDS[i];
    const answers = Array.from({ length: 12 }, (_, k) => ({ canonical: `${w} ${k}`, provisionalTier: k % 4 }));
    ids.push(await approved(db, { slug: `q-${w}`, text: `Name a famous ${w}`, category: CATS[i], difficulty: 2, answers }));
    await db.query(`insert into question_usage (question_id, used_on, context) values ($1, (now() at time zone 'utc')::date - 400, 'daily')`, [ids[i]]);
  }
  return ids;
}
// A finished Raid in which `players` sat at the fire while `questionId` was asked, without answering.
async function watched(db, questionId, players, { leftBefore = [] } = {}) {
  const { rows: [room] } = await db.query(`insert into raid_rooms (code, host_id, status) values ('WTCH', $1, 'finished') returning id`, [players[0]]);
  for (const p of [...players, ...leftBefore]) {
    await db.query(`insert into raid_participants (room_id, player_id, display_name, left_at) values ($1, $2, 'R', $3)`,
      [room.id, p, leftBefore.includes(p) ? new Date(Date.now() - 3 * 864e5).toISOString() : null]);
  }
  await db.query(
    `insert into raid_rounds (room_id, position, question_id, scoring, started_at, ends_at, revealed_at)
     values ($1, 1, $2, '{}', now() - interval '2 days', now() - interval '2 days' + interval '60 seconds', now() - interval '2 days')`, [room.id, questionId]);
}

Deno.test('a Raid round sat through without answering counts as seen for the next Raid', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 8);
  const room = [player(), player()];
  await watched(db, ids[3], room);
  for (let i = 0; i < 5; i++) assert(!(await pickRaidQuestions(db, { count: 7, playerIds: room })).includes(ids[3]));
  // A player who had left that Raid before the round didn't see it: it can still be picked for them.
  const gone = player();
  await watched(db, ids[5], [player()], { leftBefore: [gone] });
  let picked = false;
  for (let i = 0; i < 12 && !picked; i++) picked = (await pickRaidQuestions(db, { count: 7, playerIds: [gone] })).includes(ids[5]);
  assert(picked);
});

Deno.test('a Raid round sat through counts as seen for endless delves, which still come round to it', async () => {
  const db = await createTestDb();
  const ids = await bank(db, 4);
  const p = player();
  await watched(db, ids[0], [p]);
  const first = await endlessPicks(db, { playerId: p, count: 4 });
  assertEquals(first.questions.at(-1).questionId, ids[0]);
  assertEquals(first.questions.at(-1).seenBefore, true);
  assertEquals((await endlessPicks(db, { playerId: p, count: 3 })).questions.some(q => q.questionId === ids[0]), false);
  // A small bank never runs dry: once every question is asked, they all come round again.
  for (const id of ids) await endlessAnswer(db, { playerId: p, questionId: id, raw: '' });
  assertEquals(new Set((await endlessPicks(db, { playerId: p, count: 4 })).questions.map(q => q.questionId)), new Set(ids));
});

// ---------------------------------------------------------------- rarity

const RCFG = { window_days: 90, min_players: 40, prior_strength: 25 };
const TCFG = { points: [10, 30, 60, 100], share_at_least: [0.10, 0.03, 0.01], default_tier: 1 };

Deno.test('each provisional tier stands for a share inside its own range', () => {
  const shares = tierShares(TCFG.share_at_least);
  assertEquals(shares.map(x => Math.round(x * 10000) / 10000), [0.15, 0.0548, 0.0173, 0.005]);
});

Deno.test('with few players, an answer nobody gave yet moves one tier at most, however many answers there are', () => {
  // 100 answers; 40 players, one on each of 40 of them.
  const answers = [{ id: 0, provisionalTier: 0 }, { id: 1, provisionalTier: 3 }, ...Array.from({ length: 98 }, (_, i) => ({ id: i + 2, provisionalTier: 1 }))];
  const few = rarityFrom(answers, new Map(Array.from({ length: 40 }, (_, i) => [i + 2, 1])), RCFG, TCFG);
  assertEquals(few.method, 'observed');
  const tier = (r, id) => r.answers.find(a => a.answerId === id).tier;
  assertEquals(tier(few, 0), 1, 'a common answer nobody happened to give is not a Relic');
  assertEquals(tier(few, 50), 2);
  assertEquals(tier(few, 1), 3);
  // With many players, an answer nobody gives is rare after all.
  const many = rarityFrom(answers, new Map([[2, 600], [3, 400]]), RCFG, TCFG);
  assertEquals(tier(many, 0), 3);
  assertEquals(tier(many, 2), 0);
});

Deno.test('common, rare, new and missing answers with no history', () => {
  const answers = [{ id: 1, provisionalTier: 1 }, { id: 2, provisionalTier: 1 }, { id: 3, provisionalTier: null }];
  // No players at all: provisional, an answer without a tier at the default.
  const none = rarityFrom(answers, new Map(), RCFG, TCFG);
  assertEquals([none.method, none.answers.map(a => a.tier)], ['provisional', [1, 1, 1]]);
  // 364 players: 360 give 1, 4 give 2 (about 1%), none give 3.
  const r = rarityFrom(answers, new Map([[1, 360], [2, 4]]), RCFG, TCFG);
  assertEquals(r.answers.map(a => a.tier), [0, 2, 3]);
});

// A question with 12 answers (Silver), played: { answer: players } each with a past daily of their own.
let dayNo = 0;
async function rarityQuestion() {
  const db = await createTestDb();
  const names = Array.from({ length: 12 }, (_, i) => `Opening ${i}`);
  const id = await approved(db, { text: 'Name a chess opening', category: 'general-knowledge', answers: names.map(n => ({ canonical: n, provisionalTier: 1 })) });
  const answerId = async name => Number((await db.query('select id from accepted_answers where question_id = $1 and canonical = $2', [id, name])).rows[0].id);
  const play = async (name, n, { at = `now() - interval '2 days'` } = {}) => {
    const aid = await answerId(name);
    for (let k = 0; k < n; k++) {
      const { rows: [c] } = await db.query(`insert into daily_challenges (day) values (date '1990-01-01' + $1::int) returning id`, [dayNo++]);
      await db.query(
        `insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, answer_id, outcome, tier, points, submitted_at)
         values ($1, $2, 'daily', $3, $4, $4, $5, 'correct', 1, 30, ${at})`, [id, player(), c.id, name, aid]);
    }
  };
  return { db, id, answerId, play };
}

Deno.test('an answer added after play is judged on the players who could have given it', async () => {
  const s = await rarityQuestion();
  await s.play('Opening 0', 150);
  await s.play('Opening 1', 50);
  await addAnswers(s.db, s.id, [{ canonical: 'Grob Opening', provisionalTier: 3 }]);
  const grobId = await s.answerId('Grob Opening');
  // Since it was added: 40 players, one of them with the new answer.
  await s.play('Opening 0', 39, { at: 'now()' });
  await s.play('Grob Opening', 1, { at: 'now()' });
  const r = await computeRarity(s.db, s.id);
  const grob = r.answers.find(a => a.answerId === grobId);
  assertEquals([r.totalPlayers, grob.players, grob.exposed], [240, 1, 40]);
  // 1 in 40 is Gold; counted against all 240 players it would have been a Relic.
  assertEquals(grob.tier, 2);
  // The answers the question was written with are judged on everyone.
  assertEquals(r.answers.find(a => a.answerId !== grob.answerId).exposed, 240);
});

Deno.test('players giving different aliases of one answer count as one answer', async () => {
  const db = await createTestDb();
  const id = await approved(db, { text: 'Name a chess opening', category: 'general-knowledge', answers: [
    { canonical: 'Sicilian Defence', provisionalTier: 0, aliases: ['Sicilian', 'Sicilian Defense'] },
    ...['Ruy Lopez', 'Italian Game', 'French Defence', 'Caro-Kann Defence', 'English Opening', 'Pirc Defence', 'Dutch Defence'],
  ] });
  const { rows: [c] } = await db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, id]);
  await lockDailyScoring(db, Number(c.id));
  for (const typed of ['Sicilian', 'sicilian defense', 'Sicilian Defence', 'Sicillian Defence']) {
    assertEquals((await submitAnswer(db, { questionId: id, playerId: player(), context: 'daily', challengeId: Number(c.id), raw: typed })).display, 'Sicilian Defence');
  }
  const r = await computeRarity(db, id);
  assertEquals(r.totalPlayers, 4);
  assertEquals(r.answers.filter(a => a.players > 0).map(a => a.players), [4]);
});

Deno.test('a locked day keeps its tiers and points whatever changes during it', async () => {
  const s = await rarityQuestion();
  const { rows: [c] } = await s.db.query(`insert into daily_challenges (day) values ((now() at time zone 'utc')::date) returning id`);
  await s.db.query(`insert into daily_challenge_questions (challenge_id, position, question_id, scoring) values ($1, 1, $2, '{}')`, [c.id, s.id]);
  await lockDailyScoring(s.db, Number(c.id));
  const answer = raw => submitAnswer(s.db, { questionId: s.id, playerId: player(), context: 'daily', challengeId: Number(c.id), raw });
  const before = await answer('Opening 3');
  // During the day: everyone gives it, rarity is refreshed, and the points per tier change.
  await s.play('Opening 3', 200, { at: 'now()' });
  await refreshRarity(s.db);
  await s.db.query(`update scoring_config set value = value || '{"points": [5, 15, 40, 80]}' where key = 'tiers'`);
  const after = await answer('Opening 3');
  assertEquals([after.tier, after.points], [before.tier, before.points]);
  assertEquals([before.tier, before.points], [1, 30]);
  // A new day would score it as common now.
  assertEquals((await computeRarity(s.db, s.id)).answers.find(a => a.answerId === (before.answerId)).tier, 0);
});

Deno.test('a question whose players have all left the window goes back to its provisional tiers', async () => {
  const s = await rarityQuestion();
  await s.db.query(
    `insert into rarity_snapshots (question_id, method, total_players, distribution, computed_at) values ($1, 'observed', 50, '{}', now() - interval '100 days')`, [s.id]);
  const done = await refreshRarity(s.db);
  assertEquals(done.map(d => [d.questionId, d.method]), [[s.id, 'provisional']]);
});

// ---------------------------------------------------------------- difficulty and quality

Deno.test('a broken difficulty mix in the settings falls back to the default', async () => {
  const db = await createTestDb();
  for (const mix of [null, [1, 2], [-1, 3, 5], [1.5, 2, 3], 'abc', ['2', 3, 2]]) {
    await db.query(`update scoring_config set value = value || jsonb_build_object('difficulty_mix', $1::jsonb) where key = 'daily'`, [JSON.stringify(mix)]);
    assertEquals((await dailyConfig(db)).difficulty_mix, [2, 3, 2], JSON.stringify(mix));
  }
  await db.query(`update scoring_config set value = value || '{"difficulty_mix": [1, 4, 2]}' where key = 'daily'`);
  assertEquals((await dailyConfig(db)).difficulty_mix, [1, 4, 2]);
});

Deno.test('invalid question metadata is refused', async () => {
  const db = await createTestDb();
  const base = { text: 'Name a famous river', category: 'geography', answers: ['Nile'] };
  for (const [patch, code] of [
    [{ difficulty: 0 }, 'invalid_difficulty'], [{ difficulty: 4 }, 'invalid_difficulty'], [{ difficulty: '2' }, 'invalid_difficulty'],
    [{ difficulty: 1.5 }, 'invalid_difficulty'], [{ text: 'River?' }, 'invalid_text'], [{ category: 'rivers' }, 'unknown_category'],
    [{ answers: [{ canonical: 'Nile', provisionalTier: 4 }] }, 'invalid_answer'], [{ answers: [{ canonical: 'Nile', provisionalTier: '1' }] }, 'invalid_answer'],
    [{ answers: [{ canonical: 'Nile', aliases: [{ text: 'Nil', kind: 'nickname' }] }] }, 'invalid_alias'],
  ]) {
    const e = await assertRejects(() => createQuestion(db, { ...base, ...patch }), QuestionBankError);
    assertEquals(e.code, code, JSON.stringify(patch));
  }
  assertEquals((await db.query('select count(*)::int as n from questions')).rows[0].n, 0);
});

Deno.test('questions players find much harder or easier than their difficulty are flagged', async () => {
  const db = await createTestDb();
  const add = async (text, difficulty, correct, wrong, repeats = 0) => {
    const id = await approved(db, { text, category: 'general-knowledge', difficulty, answers: Array.from({ length: 15 }, (_, i) => ({ canonical: `${text} ${i}`, provisionalTier: i % 4 })) });
    const aid = Number((await db.query('select id from accepted_answers where question_id = $1 limit 1', [id])).rows[0].id);
    for (let k = 0; k < correct + wrong + repeats; k++) {
      const { rows: [c] } = await db.query(`insert into daily_challenges (day) values (date '1995-01-01' + $1::int) returning id`, [dayNo++]);
      const outcome = k < correct ? 'correct' : k < correct + wrong ? 'incorrect' : 'duplicate';
      await db.query(
        `insert into player_submissions (question_id, player_id, context, challenge_id, raw_text, normalized, answer_id, outcome, points, submitted_at)
         values ($1, $2, 'daily', $3, 'x', 'x', $4, $5, 0, now() - interval '1 day')`, [id, player(), c.id, k < correct ? aid : null, outcome]);
    }
    return id;
  };
  const easy = await add('Name an easy thing', 1, 10, 10);
  const hard = await add('Name a hard thing', 3, 20, 0);
  const fine = await add('Name a fair thing', 2, 15, 5);
  // Answers given again don't count against it: 15 of 20 tried are right.
  const repeated = await add('Name a much repeated thing', 1, 15, 5, 12);
  const codes = async id => ((await lowQuality(db, { limit: 500 })).find(q => q.id === id)?.reasons || []).map(r => r.code);
  assert((await codes(easy)).includes('difficulty_off'));
  assert((await codes(hard)).includes('difficulty_off'));
  assert(!(await codes(fine)).includes('difficulty_off'));
  assert(!(await codes(repeated)).includes('difficulty_off'));
});
