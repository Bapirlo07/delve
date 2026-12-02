-- AI question generation settings.
-- enabled:     turn AI batches off without touching anything else; the game is unaffected
-- batch_size:  questions asked for per batch (at most 20)
-- min_answers: generated questions with fewer answers are rejected
-- max_answers: and so are ones with more than this
insert into scoring_config (key, value) values
  ('ai', '{"enabled": true, "batch_size": 5, "min_answers": 30, "max_answers": 400}');

create index ai_content_jobs_queue_idx on ai_content_jobs (status, created_at) where status = 'queued';
