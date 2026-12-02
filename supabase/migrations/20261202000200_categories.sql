-- Starting categories. More can be added as rows at any time.
insert into categories (slug, name, description) values
  ('geography', 'Geography', 'Countries, cities, rivers, mountains'),
  ('science', 'Science', 'Planets, elements, the human body, discoveries'),
  ('history', 'History', 'Civilisations, rulers, historical events'),
  ('sport', 'Sport', 'Clubs, players, Olympic sports'),
  ('entertainment', 'Entertainment', 'Films, music, theatre, games, fictional characters'),
  ('computing', 'Computing', 'Programming languages, operating systems, hardware'),
  ('nature', 'Nature', 'Animals, plants, food from nature'),
  ('general-knowledge', 'General knowledge', 'Everyday things, language, art and culture');

-- Questions need at least this many accepted answers before they can be approved.
insert into scoring_config (key, value) values ('questions', '{"min_answers_to_approve": 8}');
