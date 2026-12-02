-- Delve question engine: core schema.
-- Runs on Supabase Postgres. Tests run it on PGlite with a stub for the auth schema.

-- ---------------------------------------------------------------- types
create type question_status as enum ('pending', 'reviewing', 'approved', 'published', 'rejected', 'archived');
create type content_source as enum ('manual', 'bank', 'wikidata', 'ai', 'player', 'import');
create type alias_kind as enum ('canonical', 'alias', 'spelling', 'abbreviation', 'plural', 'language');
create type submission_outcome as enum ('correct', 'incorrect', 'duplicate', 'unrecognised', 'timeout');
create type play_context as enum ('daily', 'practice', 'raid');
create type review_kind as enum ('generated_question', 'unrecognised_answer', 'reported_question');
create type review_status as enum ('open', 'accepted', 'rejected');
create type job_status as enum ('queued', 'running', 'succeeded', 'failed');

-- ---------------------------------------------------------------- helpers
create function set_updated_at() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------- people
create table profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text check (char_length(display_name) between 1 and 24),
  role text not null default 'player' check (role in ('player', 'editor', 'admin')),
  created_at timestamptz not null default now()
);

create function is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role in ('editor', 'admin'));
$$;

-- Only full admins manage people and roles; editors manage questions.
create function is_full_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from profiles where id = auth.uid() and role = 'admin');
$$;

-- ---------------------------------------------------------------- question content
create table categories (
  id smallint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  description text,
  created_at timestamptz not null default now()
);

create table questions (
  id uuid primary key default gen_random_uuid(),
  slug text unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  text text not null check (char_length(text) between 8 and 120),
  text_norm text not null,
  category_id smallint not null references categories (id),
  difficulty smallint not null default 2 check (difficulty between 1 and 3),
  status question_status not null default 'pending',
  answer_diversity integer not null default 0,
  times_used integer not null default 0,
  last_used_on date,
  notes text,
  created_by uuid,
  approved_by uuid,
  approved_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index questions_status_category_idx on questions (status, category_id);
create index questions_last_used_idx on questions (last_used_on);
create index questions_text_norm_idx on questions (text_norm);
create trigger questions_updated_at before update on questions for each row execute function set_updated_at();

-- Allowed status changes: pending → reviewing → approved → published, plus rejection,
-- archiving and sending a question back for another review.
create function check_question_transition() returns trigger language plpgsql as $$
declare
  ok boolean;
begin
  if new.status = old.status then
    return new;
  end if;
  ok := case old.status
    when 'pending'   then new.status in ('reviewing', 'rejected', 'archived')
    when 'reviewing' then new.status in ('pending', 'approved', 'rejected', 'archived')
    when 'approved'  then new.status in ('published', 'reviewing', 'archived')
    when 'published' then new.status in ('reviewing', 'archived')
    when 'rejected'  then new.status in ('pending', 'archived')
    when 'archived'  then new.status in ('reviewing')
  end;
  if not ok then
    raise exception 'invalid status change: % -> %', old.status, new.status using errcode = 'check_violation';
  end if;
  if new.status = 'approved' then new.approved_at := now(); end if;
  if new.status = 'published' and new.published_at is null then new.published_at := now(); end if;
  return new;
end $$;
create trigger questions_status_flow before update of status on questions
  for each row execute function check_question_transition();

create table question_relations (
  question_id uuid not null references questions (id) on delete cascade,
  related_id uuid not null references questions (id) on delete cascade,
  kind text not null check (kind in ('duplicate', 'variant', 'overlap')),
  similarity real check (similarity between 0 and 1),
  created_at timestamptz not null default now(),
  primary key (question_id, related_id),
  check (question_id <> related_id)
);

create table question_sources (
  id bigint generated always as identity primary key,
  question_id uuid not null references questions (id) on delete cascade,
  kind content_source not null,
  reference text,
  license text,
  attribution text,
  details jsonb not null default '{}',
  fetched_at timestamptz not null default now()
);
create index question_sources_question_idx on question_sources (question_id);

create table accepted_answers (
  id bigint generated always as identity primary key,
  question_id uuid not null references questions (id) on delete cascade,
  canonical text not null check (char_length(canonical) between 1 and 80),
  canonical_norm text not null,
  entity_id text,
  source_kind content_source not null default 'manual',
  source_id bigint references question_sources (id) on delete set null,
  provisional_tier smallint check (provisional_tier between 0 and 3),
  prior_score real,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (question_id, canonical_norm),
  unique (id, question_id)
);
create index accepted_answers_question_idx on accepted_answers (question_id) where active;
create unique index accepted_answers_entity_idx on accepted_answers (question_id, entity_id) where entity_id is not null;

-- Every written form a player may type, the canonical name included. One typed form maps to
-- exactly one answer per question, so validation is a single indexed lookup.
create table answer_aliases (
  id bigint generated always as identity primary key,
  answer_id bigint not null,
  question_id uuid not null references questions (id) on delete cascade,
  alias text not null check (char_length(alias) between 1 and 80),
  alias_norm text not null,
  kind alias_kind not null,
  created_at timestamptz not null default now(),
  unique (question_id, alias_norm),
  -- The alias and its answer must belong to the same question.
  foreign key (answer_id, question_id) references accepted_answers (id, question_id) on delete cascade
);
create index answer_aliases_answer_idx on answer_aliases (answer_id);

create function refresh_answer_diversity() returns trigger language plpgsql as $$
declare
  qid uuid := coalesce(new.question_id, old.question_id);
begin
  update questions
     set answer_diversity = (select count(*) from accepted_answers where question_id = qid and active)
   where id = qid;
  return null;
end $$;
create trigger accepted_answers_diversity after insert or update of active or delete on accepted_answers
  for each row execute function refresh_answer_diversity();

-- ---------------------------------------------------------------- configuration
create table scoring_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
create trigger scoring_config_updated_at before update on scoring_config for each row execute function set_updated_at();

insert into scoring_config (key, value) values
  ('tiers',  '{"names": ["copper", "silver", "gold", "relic"], "points": [10, 30, 60, 100], "share_at_least": [0.10, 0.03, 0.01]}'),
  ('rarity', '{"window_days": 90, "min_players": 40, "prior_strength": 25}'),
  ('daily',  '{"questions": 7, "cooldown_days": 30, "reset_utc_hour": 0, "days_ahead": 3}'),
  ('raid',   '{"seconds": 25, "min_players": 2, "max_players": 8, "lone_find_bonus": 15}');

-- ---------------------------------------------------------------- play data
create table daily_challenges (
  id bigint generated always as identity primary key,
  day date not null unique,
  status text not null default 'scheduled' check (status in ('scheduled', 'locked', 'closed')),
  created_at timestamptz not null default now(),
  locked_at timestamptz
);

create table daily_challenge_questions (
  challenge_id bigint not null references daily_challenges (id) on delete cascade,
  -- How many questions a challenge has comes from scoring_config ('daily'.questions).
  position smallint not null check (position >= 1),
  question_id uuid not null references questions (id),
  scoring jsonb not null,
  primary key (challenge_id, position),
  unique (challenge_id, question_id)
);

create table question_usage (
  id bigint generated always as identity primary key,
  question_id uuid not null references questions (id) on delete cascade,
  used_on date not null,
  context play_context not null,
  challenge_id bigint references daily_challenges (id) on delete set null,
  created_at timestamptz not null default now()
);
create index question_usage_question_idx on question_usage (question_id, used_on desc);

create table raid_rooms (
  id uuid primary key default gen_random_uuid(),
  code text not null check (code ~ '^[A-Z]{4}$'),
  host_id uuid not null,
  status text not null default 'lobby' check (status in ('lobby', 'playing', 'finished', 'abandoned')),
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create unique index raid_rooms_open_code_idx on raid_rooms (code) where status in ('lobby', 'playing');

create table raid_participants (
  room_id uuid not null references raid_rooms (id) on delete cascade,
  player_id uuid not null,
  display_name text not null check (char_length(display_name) between 1 and 24),
  hero text not null default 'knight',
  connected boolean not null default true,
  total_points integer not null default 0,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  primary key (room_id, player_id)
);

create table raid_rounds (
  id bigint generated always as identity primary key,
  room_id uuid not null references raid_rooms (id) on delete cascade,
  position smallint not null check (position >= 1),
  question_id uuid not null references questions (id),
  scoring jsonb not null,
  started_at timestamptz not null,
  ends_at timestamptz not null,
  revealed_at timestamptz,
  unique (room_id, position)
);

create table player_submissions (
  id bigint generated always as identity primary key,
  question_id uuid not null references questions (id) on delete cascade,
  player_id uuid not null,
  context play_context not null,
  -- A challenge with scored answers can't be deleted; that would erase players' history.
  challenge_id bigint references daily_challenges (id),
  raid_round_id bigint references raid_rounds (id) on delete cascade,
  raw_text text not null check (char_length(raw_text) <= 80),
  normalized text not null,
  answer_id bigint references accepted_answers (id) on delete set null,
  outcome submission_outcome not null,
  tier smallint check (tier between 0 and 3),
  points smallint not null default 0 check (points between 0 and 100),
  bonus_points smallint not null default 0 check (bonus_points >= 0),
  submitted_at timestamptz not null default now(),
  -- Daily answers always name their challenge and raid answers their round, so the
  -- one-answer-per-prompt indexes below can't be skipped with a null.
  check ((context = 'daily') = (challenge_id is not null)),
  check ((context = 'raid') = (raid_round_id is not null))
);
-- One scored answer per player per prompt.
create unique index player_submissions_daily_once on player_submissions (challenge_id, question_id, player_id) where context = 'daily';
create unique index player_submissions_raid_once on player_submissions (raid_round_id, player_id) where context = 'raid';
create index player_submissions_stats_idx on player_submissions (question_id, answer_id, submitted_at) where outcome = 'correct';
create index player_submissions_player_idx on player_submissions (player_id, submitted_at desc);

create table answer_statistics (
  question_id uuid not null references questions (id) on delete cascade,
  answer_id bigint not null references accepted_answers (id) on delete cascade,
  distinct_players integer not null default 0,
  window_days integer not null,
  updated_at timestamptz not null default now(),
  primary key (question_id, answer_id)
);

create table rarity_snapshots (
  id bigint generated always as identity primary key,
  question_id uuid not null references questions (id) on delete cascade,
  method text not null,
  total_players integer not null,
  distribution jsonb not null,
  computed_at timestamptz not null default now()
);
create index rarity_snapshots_question_idx on rarity_snapshots (question_id, computed_at desc);

-- ---------------------------------------------------------------- review, jobs, audit
create table question_review_queue (
  id bigint generated always as identity primary key,
  kind review_kind not null,
  question_id uuid references questions (id) on delete cascade,
  normalized text,
  sample_text text,
  occurrences integer not null default 1,
  payload jsonb not null default '{}',
  status review_status not null default 'open',
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid
);
create unique index review_queue_unrecognised_idx on question_review_queue (question_id, normalized)
  where kind = 'unrecognised_answer' and status = 'open';
create index review_queue_open_idx on question_review_queue (kind, status, created_at);

create table ai_content_jobs (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('generate_questions', 'expand_answers')),
  status job_status not null default 'queued',
  category_id smallint references categories (id),
  params jsonb not null default '{}',
  model text,
  result jsonb,
  error text,
  created_by uuid,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create table admin_actions (
  id bigint generated always as identity primary key,
  actor_id uuid,
  action text not null,
  target_type text not null,
  target_id text,
  details jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index admin_actions_target_idx on admin_actions (target_type, target_id);

-- ---------------------------------------------------------------- row-level security
-- Edge Functions use the service role, which bypasses these policies.
alter table profiles enable row level security;
alter table categories enable row level security;
alter table questions enable row level security;
alter table question_relations enable row level security;
alter table question_sources enable row level security;
alter table accepted_answers enable row level security;
alter table answer_aliases enable row level security;
alter table scoring_config enable row level security;
alter table daily_challenges enable row level security;
alter table daily_challenge_questions enable row level security;
alter table question_usage enable row level security;
alter table raid_rooms enable row level security;
alter table raid_participants enable row level security;
alter table raid_rounds enable row level security;
alter table player_submissions enable row level security;
alter table answer_statistics enable row level security;
alter table rarity_snapshots enable row level security;
alter table question_review_queue enable row level security;
alter table ai_content_jobs enable row level security;
alter table admin_actions enable row level security;

create policy "read own profile" on profiles for select to authenticated using (id = auth.uid() or is_admin());
create policy "admins manage profiles" on profiles for all to authenticated using (is_full_admin()) with check (is_full_admin());

create policy "anyone reads categories" on categories for select to anon, authenticated using (true);
create policy "anyone reads published question text" on questions for select to anon, authenticated
  using (status = 'published' or is_admin());
create policy "players read own submissions" on player_submissions for select to authenticated using (player_id = auth.uid());

do $$
declare t text;
begin
  foreach t in array array['categories', 'questions', 'question_relations', 'question_sources', 'accepted_answers',
    'answer_aliases', 'scoring_config', 'daily_challenges', 'daily_challenge_questions', 'question_usage',
    'raid_rooms', 'raid_participants', 'raid_rounds', 'player_submissions', 'answer_statistics',
    'rarity_snapshots', 'question_review_queue', 'ai_content_jobs', 'admin_actions']
  loop
    execute format('create policy "admins manage %1$s" on %1$I for all to authenticated using (is_admin()) with check (is_admin())', t);
  end loop;
end $$;

-- Answers must never reach anonymous clients: column grants on top of the policies above.
revoke all on accepted_answers, answer_aliases, player_submissions, answer_statistics from anon;
