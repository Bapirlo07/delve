-- Fewer repeats in the daily.
--
-- 1. The AI looks for questions that ask the same thing in other words, or that are so alike that
--    asking both within a few days feels like a repeat ("Name an NBA team", "Name an NHL team").
--    The rules (engine/question-bank.js, detectRelated) only see shared wording and shared
--    answers. What the AI finds is stored as related questions too, so the daily keeps them apart
--    the way it keeps any related questions apart (engine/repeats.js).
-- 2. The AI batches keep the bank ahead of the daily: when the playable questions and those
--    waiting for approval can't fill the coming weeks without a repeat, they ask for more
--    (engine/ai-generation.js, topUpBank).
--
-- Redeploy the admin function right after applying this: the function from before it adds the
-- rules' related questions with a key this migration replaces, so adding or editing a question
-- fails until then.

-- Who found a pair: the rules or the AI. Both can know the same pair, each in its own row, so
-- working out the rules again never drops what the AI found, nor the other way round.
--   note  the AI's reason, shown to editors
alter table question_relations add column source text not null default 'rules' check (source in ('rules', 'ai'));
alter table question_relations add column note text;
alter table question_relations drop constraint question_relations_pkey;
alter table question_relations add primary key (question_id, related_id, source);

-- The questions the AI has compared with the rest of the bank, and the text and category it
-- compared: a question changed since is compared again.
create table question_similarity_checks (
  question_id uuid primary key references questions (id) on delete cascade,
  fingerprint text not null,
  model text,
  pairs integer not null default 0,
  checked_at timestamptz not null default now()
);
-- Server only: the dashboard reads related questions through the admin function.
alter table question_similarity_checks enable row level security;

update scoring_config set value = value || '{"ai_similar": true}'
 where key = 'checker' and not value ? 'ai_similar';

-- top_up            ask for more questions when the bank falls behind the daily
-- top_up_days       days of dailies the playable and waiting questions should cover between them
-- top_up_batches    batches a run may ask for at most
-- top_up_batch_size questions asked for in each of them
update scoring_config set value = value || '{"top_up": true, "top_up_days": 40, "top_up_batches": 3, "top_up_batch_size": 10}'
 where key = 'ai' and not value ? 'top_up';
