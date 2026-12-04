-- The question checker: a scheduled job that reads the review queue and the questions waiting
-- for approval, and leaves a verdict with its reasons on each. It acts on its own only in
-- clear-cut cases (see engine/checker.js); everything else still waits for an editor.

-- One verdict per thing checked, replaced when it's checked again.
--   target_type 'answer'   an unrecognised player answer (target_id = review item id)
--               'question' a question waiting for approval (target_id = question id)
--               'health'   a live question's health (target_id = question id)
-- fingerprint is what the verdict was based on; the job skips targets whose fingerprint hasn't
-- changed, so nothing is checked twice for nothing.
create table bot_checks (
  target_type text not null check (target_type in ('answer', 'question', 'health')),
  target_id text not null,
  fingerprint text not null,
  verdict text not null check (verdict in (
    'spelling', 'new_answer', 'wrong', 'nonsense',  -- answers
    'approve', 'fix', 'reject',                      -- questions
    'healthy', 'needs_work',                         -- live questions
    'unsure')),
  confidence text check (confidence in ('high', 'medium', 'low')),
  summary text not null default '',
  details jsonb not null default '{}',
  acted text,            -- what the checker did by itself, if anything
  model text,            -- the AI model asked, if any
  checked_at timestamptz not null default now(),
  primary key (target_type, target_id)
);

-- Server only: the dashboard reads verdicts through the admin function.
alter table bot_checks enable row level security;

insert into scoring_config (key, value) values
  ('checker', '{"enabled": true, "auto_spelling": true, "auto_nonsense": true, "auto_duplicates": true, "max_items": 40, "missed_answer_players": 5}')
on conflict (key) do nothing;
