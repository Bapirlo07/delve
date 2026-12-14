-- A fourth kind of related question, 'reveals': one question's wording names an answer of the
-- other ("Name a city in Burkina Faso" and "Name a country in Africa"). engine/question-bank.js
-- (findRelated) finds them; the daily keeps such a pair off the same day where it can, and a Raid
-- never asks both. Nothing else changes.
--
-- The nightly job (tools/refresh-rarity.mjs) now also works out every question's relations again,
-- so existing questions get theirs the first night after this is deployed.
alter table question_relations drop constraint if exists question_relations_kind_check;
alter table question_relations add constraint question_relations_kind_check
  check (kind in ('duplicate', 'variant', 'overlap', 'reveals'));
