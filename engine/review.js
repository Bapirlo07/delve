// Admin review of answers players typed that the bank didn't recognise.
//
// An open "unrecognised_answer" item can be:
//   - accepted as another way to write an existing answer (an alias)
//   - accepted as a new answer, with a tier
//   - rejected: the same text for that question is not raised again
// Accepting re-labels past submissions of that text as correct for that answer, so rarity
// statistics include them. Points already awarded are not changed; scoring stays as it was
// when those players played.
// An item can also be a spelling the game counted (payload.reason 'accepted_as_spelling'):
// those players already have their points. Accepting it as a spelling of that answer keeps it;
// accepting it as another answer, or a new one, moves their finds to that answer; rejecting
// it stops it counting.

import { addAnswersTx, QuestionBankError } from './question-bank.js';

async function logAction(q, actor, action, id, details) {
  await q.query(
    `insert into admin_actions (actor_id, action, target_type, target_id, details) values ($1, $2, 'review_item', $3, $4)`,
    [actor || null, action, String(id), JSON.stringify(details)]);
}

export async function listReviewItems(db, { kind = null, status = 'open', questionId = null, limit = 50, offset = 0 } = {}) {
  const where = [];
  const params = [];
  const add = v => { params.push(v); return `$${params.length}`; };
  if (kind) where.push(`r.kind = ${add(kind)}`);
  if (status) where.push(`r.status = ${add(status)}`);
  if (questionId) where.push(`r.question_id = ${add(questionId)}`);
  const lim = Math.min(200, Math.max(1, Math.trunc(Number(limit)) || 50));
  const off = Math.max(0, Math.trunc(Number(offset)) || 0);
  const { rows } = await db.query(
    `select r.id, r.kind, r.status, r.question_id, q.text as question, r.normalized, r.sample_text, r.occurrences, r.payload, r.created_at,
            case when b.verdict is null then null else
              json_build_object('verdict', b.verdict, 'confidence', b.confidence, 'summary', b.summary, 'details', b.details,
                                'acted', b.acted, 'model', b.model, 'checked_at', b.checked_at) end as bot
       from question_review_queue r left join questions q on q.id = r.question_id
       left join bot_checks b on (r.kind = 'unrecognised_answer' and b.target_type = 'answer' and b.target_id = r.id::text)
                              or (r.kind = 'generated_question' and b.target_type = 'question' and b.target_id = r.question_id::text)
                              or (r.kind = 'reported_question' and b.target_type = 'health' and b.target_id = r.question_id::text)
      ${where.length ? 'where ' + where.join(' and ') : ''}
      order by coalesce(r.payload->>'reason', '') = 'accepted_as_spelling', r.occurrences desc, r.created_at, r.id
      limit ${add(lim)} offset ${add(off)}`, params);
  return rows;
}

async function openItem(tx, id) {
  const { rows: [item] } = await tx.query(`select * from question_review_queue where id = $1 for update`, [id]);
  if (!item) throw new QuestionBankError('not_found', `Review item ${id} not found`);
  if (item.kind !== 'unrecognised_answer') throw new QuestionBankError('wrong_kind', `Review item ${id} is not an unrecognised answer`);
  if (item.status !== 'open') throw new QuestionBankError('already_resolved', `Review item ${id} was already ${item.status}`);
  return item;
}

async function close(tx, item, status, actor) {
  await tx.query(`update question_review_queue set status = $2, resolved_at = now(), resolved_by = $3 where id = $1`, [item.id, status, actor || null]);
}

// Re-labels earlier submissions of this text as correct for the answer: the unmatched ones,
// and ones the game counted as a close spelling of a different answer, which move to this one
// with the points they scored. In a Raid a player answers many times a round: if they also gave
// that answer in the same round, this one becomes their repeat (a duplicate), so the find isn't
// counted twice. Returns how many now count for the answer that didn't before.
async function regrade(tx, item, answerId) {
  const { rows } = await tx.query(
    `update player_submissions s set answer_id = $3,
            outcome = case when s.context = 'raid' and exists (
                        select 1 from player_submissions o
                         where o.raid_round_id = s.raid_round_id and o.player_id = s.player_id and o.id <> s.id
                           and o.answer_id = $3 and o.outcome = 'correct')
                      then 'duplicate'::submission_outcome else 'correct'::submission_outcome end
      where s.question_id = $1 and s.normalized = $2
        and (s.outcome in ('incorrect', 'unrecognised') or (s.outcome = 'correct' and s.answer_id is distinct from $3))
      returning s.id`,
    [item.question_id, item.normalized, answerId]);
  return rows.length;
}

export async function acceptAsAlias(db, itemId, answerId, { actor, kind = 'spelling' } = {}) {
  return db.transaction(async tx => {
    const item = await openItem(tx, itemId);
    const { rows: [ans] } = await tx.query('select id, canonical, question_id from accepted_answers where id = $1', [answerId]);
    if (!ans || ans.question_id !== item.question_id) throw new QuestionBankError('wrong_question', 'That answer belongs to a different question');
    const report = await addAnswersTx(tx, item.question_id, [{ canonical: ans.canonical, aliases: [{ text: item.sample_text, kind }] }]);
    if (report.conflicts.length) {
      throw new QuestionBankError('alias_conflict', `"${item.sample_text}" already belongs to another answer`, { ownedBy: report.conflicts[0].ownedBy });
    }
    await close(tx, item, 'accepted', actor);
    const regraded = await regrade(tx, item, ans.id);
    await logAction(tx, actor, 'accept_as_alias', item.id, { answerId: Number(ans.id), alias: item.sample_text, regraded });
    return { answerId: Number(ans.id), regraded };
  });
}

export async function acceptAsNewAnswer(db, itemId, { canonical, tier = 3, actor } = {}) {
  if (![0, 1, 2, 3].includes(tier)) throw new QuestionBankError('invalid_answer', 'Tier must be 0 to 3');
  return db.transaction(async tx => {
    const item = await openItem(tx, itemId);
    const name = (canonical || item.sample_text).trim();
    const report = await addAnswersTx(tx, item.question_id, [{ canonical: name, provisionalTier: tier, aliases: name === item.sample_text ? [] : [{ text: item.sample_text, kind: 'spelling' }] }]);
    if (!report.added) {
      const why = report.conflicts.length ? 'is already written another way for a different answer' : 'already exists';
      throw new QuestionBankError('answer_exists', `"${name}" ${why}`);
    }
    const answerId = report.addedAnswers[0].id;
    await close(tx, item, 'accepted', actor);
    const regraded = await regrade(tx, item, answerId);
    await logAction(tx, actor, 'accept_as_answer', item.id, { answerId, canonical: name, tier, regraded });
    return { answerId, regraded };
  });
}

export async function rejectItem(db, itemId, { actor, note } = {}) {
  return db.transaction(async tx => {
    const item = await openItem(tx, itemId);
    await close(tx, item, 'rejected', actor);
    await logAction(tx, actor, 'reject_answer', item.id, { text: item.sample_text, note: note || null });
    return { rejected: true };
  });
}
