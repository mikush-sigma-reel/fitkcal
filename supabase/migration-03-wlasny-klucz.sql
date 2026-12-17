-- FitKcal — migracja 03: własny klucz AI dla każdej osoby
-- Uruchom raz w Supabase → SQL Editor (po migracjach 01 i 02).
-- Każdy użytkownik może wpisać w Profilu własny darmowy klucz Gemini z aistudio.google.com.
-- Wtedy jego zapytania AI idą z jego własnej puli Google i nie zjadają limitu drugiej osoby.

create table if not exists public.user_secrets (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  gemini_key text,
  updated_at timestamptz not null default now()
);

grant select, insert, update, delete on public.user_secrets to authenticated;
grant all on public.user_secrets to service_role;

alter table public.user_secrets enable row level security;

-- Każdy widzi i zmienia wyłącznie swój klucz; druga osoba nie ma do niego dostępu
drop policy if exists "own secrets" on public.user_secrets;
create policy "own secrets" on public.user_secrets
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
