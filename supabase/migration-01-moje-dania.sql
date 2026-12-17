-- FitKcal — Etap 1: moje dania + preferencje dla trenera.
-- Wklej w Supabase → SQL Editor → Run (jednorazowo, na istniejącej bazie).

-- Zapisane dania: [{name, grams, kcal, protein, fat, carbs}]
create table if not exists public.saved_meals (
  id         bigint generated always as identity primary key,
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name       text not null,
  items      jsonb not null default '[]'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index if not exists saved_meals_user on public.saved_meals (user_id, name);

alter table public.saved_meals enable row level security;
drop policy if exists "own saved meals" on public.saved_meals;
create policy "own saved meals" on public.saved_meals
  for all using (user_id = auth.uid()) with check (user_id = auth.uid());

grant select, insert, update, delete on public.saved_meals to authenticated;
grant all on public.saved_meals to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;

-- Preferencje jedzeniowe {likes, dislikes, budget, cooking, notes} i notatki dla trenera
alter table public.profiles add column if not exists food_prefs  jsonb default '{}'::jsonb;
alter table public.profiles add column if not exists coach_notes text;
