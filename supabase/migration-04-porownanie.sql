-- FitKcal — migracja 04: porównanie kilogramów ze znajomym (dla beki 💪)
-- Uruchom raz w Supabase → SQL Editor (po migracjach 01–03).
--
-- Zasada: porównanie działa dopiero, gdy OBIE osoby dodadzą się nawzajem (po mailu).
-- Znajomy widzi wyłącznie Twoje rekordy w ćwiczeniach — nigdy kalorii, wagi, jedzenia ani czatu.
-- Każda strona może w każdej chwili przestać udostępniać.

create table if not exists public.friends (
  user_id    uuid not null references auth.users(id) on delete cascade,  -- kto dodał
  friend_id  uuid not null references auth.users(id) on delete cascade,  -- kogo dodał
  created_at timestamptz not null default now(),
  primary key (user_id, friend_id),
  check (user_id <> friend_id)
);

grant select, delete on public.friends to authenticated;
grant all on public.friends to service_role;
alter table public.friends enable row level security;

drop policy if exists "see my friend links" on public.friends;
create policy "see my friend links" on public.friends
  for select using (user_id = auth.uid() or friend_id = auth.uid());
drop policy if exists "remove my friend links" on public.friends;
create policy "remove my friend links" on public.friends
  for delete using (user_id = auth.uid() or friend_id = auth.uid());

-- Dodanie znajomego po mailu (wyszukanie maila wymaga uprawnień serwera, stąd security definer)
create or replace function public.add_friend(p_email text)
returns text
language plpgsql
security definer
set search_path = public, auth
as $$
declare fid uuid;
begin
  if auth.uid() is null then raise exception 'Brak logowania'; end if;
  select id into fid from auth.users where lower(email) = lower(trim(p_email));
  if fid is null then return 'not_found'; end if;
  if fid = auth.uid() then return 'self'; end if;
  insert into public.friends (user_id, friend_id) values (auth.uid(), fid) on conflict do nothing;
  if exists (select 1 from public.friends where user_id = fid and friend_id = auth.uid()) then
    return 'mutual';
  end if;
  return 'pending';
end $$;

-- Akceptacja zaproszenia: działa tylko, jeśli ta osoba wcześniej dodała mnie
create or replace function public.accept_friend(p_id uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.friends where user_id = p_id and friend_id = auth.uid()) then
    return 'no_invite';
  end if;
  insert into public.friends (user_id, friend_id) values (auth.uid(), p_id) on conflict do nothing;
  return 'mutual';
end $$;

-- Moje powiązania z imionami: mutual / sent (czekam) / received (ktoś mnie dodał)
create or replace function public.my_friends()
returns table (friend_id uuid, name text, status text)
language sql
stable
security definer
set search_path = public
as $$
  with links as (
    select f.friend_id as other, 'out' as dir from public.friends f where f.user_id = auth.uid()
    union all
    select f.user_id, 'in' from public.friends f where f.friend_id = auth.uid()
  )
  select other, coalesce(nullif(p.name, ''), 'Znajomy'),
         case when count(distinct dir) = 2 then 'mutual'
              when bool_or(dir = 'out') then 'sent' else 'received' end
  from links left join public.profiles p on p.id = links.other
  group by other, p.name
$$;

-- Rekordy znajomych (tylko przy wzajemnym dodaniu): najlepsza seria w każdym ćwiczeniu
create or replace function public.friend_records()
returns table (friend_id uuid, friend_name text, exercise text, muscles text,
               best_kg numeric, best_reps int, best_day date, sets_7d int)
language sql
stable
security definer
set search_path = public
as $$
  with mutual as (
    select a.friend_id from public.friends a
    join public.friends b on b.user_id = a.friend_id and b.friend_id = a.user_id
    where a.user_id = auth.uid()
  ),
  best as (
    select distinct on (s.exercise_id) s.exercise_id, s.kg, s.reps, s.day
    from public.exercise_sets s
    where s.user_id in (select friend_id from mutual)
    order by s.exercise_id, s.kg * (1 + s.reps / 30.0) desc, s.day desc
  )
  select e.user_id, coalesce(nullif(p.name, ''), 'Znajomy'), e.name, e.muscles,
         b.kg, b.reps, b.day,
         (select count(*)::int from public.exercise_sets x where x.exercise_id = e.id and x.day >= current_date - 6)
  from public.exercises e
  join best b on b.exercise_id = e.id
  left join public.profiles p on p.id = e.user_id
$$;

revoke all on function public.add_friend(text)     from public, anon;
revoke all on function public.accept_friend(uuid)  from public, anon;
revoke all on function public.my_friends()         from public, anon;
revoke all on function public.friend_records()     from public, anon;
grant execute on function public.add_friend(text)    to authenticated;
grant execute on function public.accept_friend(uuid) to authenticated;
grant execute on function public.my_friends()        to authenticated;
grant execute on function public.friend_records()    to authenticated;
