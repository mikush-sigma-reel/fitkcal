-- FitKcal — Etap 2: biblioteka ćwiczeń, serie, plany treningowe, zdjęcia maszyn.
-- Wklej w Supabase → SQL Editor → Run (jednorazowo, po migration-01).

-- ───────── Moje ćwiczenia ─────────
create table if not exists public.exercises (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null,
  muscles    text,
  tips       text,
  location   text,          -- gdzie stoi maszyna na siłowni
  photo_path text,          -- ścieżka w Storage (bucket exercise-photos)
  kg_step    numeric(4,2) default 2.5,
  created_at timestamptz default now()
);
create index if not exists exercises_user on public.exercises (user_id, name);

-- ───────── Serie ─────────
create table if not exists public.exercise_sets (
  id          bigint generated always as identity primary key,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  exercise_id bigint not null references public.exercises(id) on delete cascade,
  day         date not null default current_date,
  reps        int not null check (reps > 0 and reps < 1000),
  kg          numeric(6,2) not null default 0,
  created_at  timestamptz default now()
);
create index if not exists exercise_sets_user_day on public.exercise_sets (user_id, day);
create index if not exists exercise_sets_ex on public.exercise_sets (exercise_id, created_at desc);

-- ───────── Plany treningowe ─────────
-- items: [{ex: <id ćwiczenia> | new: "<nazwa spoza biblioteki>", sets, reps, rest, note}]
create table if not exists public.training_plans (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null,
  items      jsonb not null default '[]'::jsonb,
  created_at timestamptz default now()
);

-- ───────── RLS + uprawnienia ─────────
alter table public.exercises      enable row level security;
alter table public.exercise_sets  enable row level security;
alter table public.training_plans enable row level security;

drop policy if exists "own exercises" on public.exercises;
create policy "own exercises" on public.exercises
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own sets" on public.exercise_sets;
create policy "own sets" on public.exercise_sets
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "own plans" on public.training_plans;
create policy "own plans" on public.training_plans
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select, insert, update, delete on public.exercises, public.exercise_sets, public.training_plans to authenticated;
grant all on public.exercises, public.exercise_sets, public.training_plans to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;

-- ───────── Cel kaloryczny zaproponowany przez AI {kcal, protein, fat, carbs, reasoning, at, weight} ─────────
alter table public.profiles add column if not exists target_override jsonb;

-- ───────── Zdjęcia maszyn (prywatny bucket, każdy widzi tylko swój folder) ─────────
insert into storage.buckets (id, name, public)
values ('exercise-photos', 'exercise-photos', false)
on conflict (id) do nothing;

drop policy if exists "own exercise photos" on storage.objects;
create policy "own exercise photos" on storage.objects
  for all to authenticated
  using (bucket_id = 'exercise-photos' and (storage.foldername(name))[1] = auth.uid()::text)
  with check (bucket_id = 'exercise-photos' and (storage.foldername(name))[1] = auth.uid()::text);
