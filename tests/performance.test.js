// The lookups that run on every answer must use an index, so they stay fast however many
// questions, answers and submissions there are. Sequential scans are switched off for the
// check, so a plan without an index shows up as a sequential scan.
import { assert } from '@std/assert';
import { createTestDb } from './helpers/db.js';

const LOOKUPS = {
  'an answer by its written form': [`select al.answer_id from answer_aliases al where al.question_id = $1 and al.alias_norm = any($2::text[])`, ['00000000-0000-0000-0000-000000000000', '{earth}']],
  'a daily duplicate': [`select 1 from player_submissions where context = 'daily' and challenge_id = $1 and question_id = $2 and player_id = $3`, [1, '00000000-0000-0000-0000-000000000000', '00000000-0000-0000-0000-000000000000']],
  'a Raid duplicate': [`select 1 from player_submissions where context = 'raid' and raid_round_id = $1 and player_id = $2`, [1, '00000000-0000-0000-0000-000000000000']],
  'other players giving the same unknown answer': [`select count(distinct player_id) from player_submissions where question_id = $1 and normalized = $2 and outcome in ('incorrect', 'unrecognised')`, ['00000000-0000-0000-0000-000000000000', 'x']],
  'answer popularity for rarity': [`select answer_id, count(distinct player_id) from player_submissions where question_id = $1 and outcome = 'correct' and submitted_at > now() - interval '90 days' group by answer_id`, ['00000000-0000-0000-0000-000000000000']],
  'a Raid room by code': [`select id from raid_rooms where code = $1 and status in ('lobby', 'playing')`, ['ABCD']],
  "a player's Raid rooms": [`select room_id from raid_participants where player_id = $1 and left_at is null`, ['00000000-0000-0000-0000-000000000000']],
  'the next Raid question': [`select question_id from raid_room_questions where room_id = $1 and position = $2`, ['00000000-0000-0000-0000-000000000000', 2]],
  'a rate-limit counter': [`select hits from rate_limits where key = $1`, ['raid:x']],
  // Privacy (engine/privacy.js): the nightly clean-up and "Delete my data".
  'answer text due for clean-up': [`select id from player_submissions where (raw_text <> '' or normalized <> '') and submitted_at < now() - make_interval(days => $1) limit $2`, [90, 5000]],
  'Raid names due for clean-up': [`select p.room_id from raid_participants p join raid_rooms r on r.id = p.room_id
    where p.display_name <> 'Delver' and r.status in ('finished', 'abandoned') and coalesce(r.finished_at, r.updated_at) < now() - make_interval(hours => $1)`, [24]],
  '"Raid again" names due for clean-up': [`select r.id from raid_rooms r where r.settings->'next'->>'by' is not null
    and r.status in ('finished', 'abandoned') and coalesce(r.finished_at, r.updated_at) < now() - make_interval(hours => $1)`, [24]],
  'every Raid a player was in or hosted': [`select room_id from raid_participants where player_id = $1 union select id from raid_rooms where host_id = $1`, ['00000000-0000-0000-0000-000000000000']],
  "a player's rate-limit counters": [`select 1 from rate_limits where key = any($1::text[])`, ['{daily:x,raid:x}']],
  // The endless delve (engine/endless.js): what a player has been asked, for every batch, which
  // questions are played and which held back, a player's latest endless answer (a resend), and
  // the nightly deletion of old endless answers.
  "what a player has been asked": [`select question_id, count(*) filter (where context = 'practice'), max(submitted_at) from player_submissions where player_id = $1 group by question_id`, ['00000000-0000-0000-0000-000000000000']],
  'whether a daily has asked a question': [`select 1 from question_usage u where u.question_id = $1 and u.context = 'daily' and u.used_on <= $2::date limit 1`, ['00000000-0000-0000-0000-000000000000', '2026-12-10']],
  'whether a Raid has revealed a question': [`select 1 from raid_rounds rr where rr.question_id = $1 and rr.revealed_at is not null limit 1`, ['00000000-0000-0000-0000-000000000000']],
  "the prompts of today's and upcoming daily challenges": [`select dq.question_id from daily_challenge_questions dq join daily_challenges d on d.id = dq.challenge_id where d.day >= $1::date`, ['2026-12-08']],
  'the questions of every Raid in progress': [`select rq.question_id from raid_room_questions rq join raid_rooms r on r.id = rq.room_id where r.status = 'playing'`, []],
  "a player's latest endless answer": [`select question_id, raw_text from player_submissions where player_id = $1 and context = 'practice' and submitted_at > now() - make_interval(mins => $2)
    order by submitted_at desc, id desc limit 1`, ['00000000-0000-0000-0000-000000000000', 10]],
  'endless answers due for deletion': [`select id from player_submissions where context = 'practice' and submitted_at < now() - make_interval(days => $1) limit $2`, [90, 5000]],
};

for (const [name, [sql, params]] of Object.entries(LOOKUPS)) {
  Deno.test(`looking up ${name} uses an index`, async () => {
    const db = await createTestDb();
    await db.exec('set enable_seqscan = off');
    const { rows } = await db.query(`explain ${sql}`, params);
    const plan = rows.map(r => r['QUERY PLAN']).join('\n');
    assert(!/Seq Scan/.test(plan), `${name} scans the whole table:\n${plan}`);
  });
}
