-- At most one open "imported_answers" review item per question; imports update it instead of
-- adding another. (Separate from the migration that adds the enum value, because Postgres won't
-- use a new enum value in the same transaction that creates it.)
create unique index review_queue_one_open_import_idx on question_review_queue (question_id)
  where kind = 'imported_answers' and status = 'open';
