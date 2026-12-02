-- Every new account (including anonymous players) gets a profile with the player role.
-- Admins are promoted by hand: update profiles set role = 'admin' where id = '<user id>';
create function handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into profiles (id) values (new.id) on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function handle_new_user();

-- Players and editors cannot change roles, their own or anyone else's: only full admins can.
create function protect_profile_role() returns trigger language plpgsql as $$
begin
  if new.role is distinct from old.role and current_user in ('anon', 'authenticated') and not is_full_admin() then
    raise exception 'only admins can change roles' using errcode = 'insufficient_privilege';
  end if;
  return new;
end $$;

create trigger profiles_protect_role before update of role on profiles
  for each row execute function protect_profile_role();

create policy "players edit own display name" on profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
