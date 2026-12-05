-- Repairs JSON that the postgres.js driver stored as text strings.
--
-- The engine hands the database JSON already written as text. postgres.js encoded it a second
-- time for json and jsonb parameters, so a value like {"tiers": …} was stored as the JSON string
-- "{\"tiers\": …}". Reading code then found no fields in it: the daily challenge's locked scoring
-- looked unlocked (every daily answer was refused), Raid settings and round scoring were lost,
-- and checker details and rarity snapshots couldn't be read. engine/db.js now passes such text
-- through unchanged; this puts back the values already stored.
--
-- Safe to run again: it only touches values that are still JSON strings holding an object or
-- an array, and scoring_config values that a merge turned into a list.

do $$
declare
  col record;
  cfg record;
  el jsonb;
  merged jsonb;
begin
  -- A JSON string that holds an object or array: store the object or array itself.
  for col in
    select table_name, column_name from information_schema.columns
     where table_schema = 'public' and data_type = 'jsonb'
  loop
    execute format(
      $f$update public.%I set %I = (%I #>> '{}')::jsonb
          where jsonb_typeof(%I) = 'string' and left(ltrim(%I #>> '{}'), 1) in ('{', '[')$f$,
      col.table_name, col.column_name, col.column_name, col.column_name, col.column_name);
  end loop;

  -- Settings merged with || while one side was a string became a list ([{…}, "{…}"]): merge
  -- the list back into one object, later entries winning, as the merge meant.
  for cfg in select key, value from public.scoring_config where jsonb_typeof(value) = 'array' loop
    merged := '{}'::jsonb;
    for el in select x from jsonb_array_elements(cfg.value) with ordinality as e(x, n) order by n loop
      if jsonb_typeof(el) = 'string' and left(ltrim(el #>> '{}'), 1) = '{' then
        el := (el #>> '{}')::jsonb;
      end if;
      if jsonb_typeof(el) = 'object' then
        merged := merged || el;
      end if;
    end loop;
    update public.scoring_config set value = merged where key = cfg.key;
  end loop;
end $$;
