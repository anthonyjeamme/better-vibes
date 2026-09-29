-- Le pont entre un poste Better Vibes et le téléphone.
--
-- À coller dans le SQL Editor de Supabase. Rejouable : chaque règle est
-- effacée avant d'être reposée.
--
-- Sécurité : une ligne appartient à un compte (`user_id`), et seul ce compte la
-- voit ou la touche. La clé publique est dans l'appli, donc publique : ce sont
-- les règles RLS en bas de fichier, et elles seules, qui protègent.
--
-- Chaque table pointe son parent **avec** son `user_id` : on ne peut pas
-- accrocher sa ligne au poste ou au projet d'un autre, même en connaissant son
-- identifiant.


-- ════════════════════════════════════════════════════════════════════════════
-- Tables
-- ════════════════════════════════════════════════════════════════════════════

-- Un PC où Better Vibes tourne. L'identifiant est tiré par le poste et gardé
-- dans ses préférences : il se ré-annonce par un upsert, sans doublon.
-- `last_seen` est la présence : repoussé chaque minute, en ligne s'il date de
-- moins de deux.
create table if not exists public.machines (
  id         uuid primary key,
  user_id    uuid not null default auth.uid() references auth.users on delete cascade,
  name       text not null,
  last_seen  timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (id, user_id)
);

-- Les projets en remote control, et seulement eux. Désactiver un projet efface
-- sa ligne ; la cascade emporte le reste.
create table if not exists public.projects (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid(),
  machine_id uuid not null,
  local_id   text not null,
  name       text not null,
  updated_at timestamptz not null default now(),
  unique (machine_id, local_id),
  unique (id, user_id),
  foreign key (machine_id, user_id) references public.machines (id, user_id) on delete cascade
);

-- Les conversations d'un projet : leur état, et la dernière réponse.
create table if not exists public.conversations (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid(),
  project_id uuid not null,
  local_id   text not null,
  title      text not null default '',
  state      text not null default 'ready' check (state in ('running', 'ready', 'waiting')),
  last_reply text,
  updated_at timestamptz not null default now(),
  unique (project_id, local_id),
  unique (id, user_id),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade
);

-- Une permission demandée par l'agent. Le poste l'écrit, le téléphone remplit
-- `answer`, le poste l'applique puis efface la ligne.
create table if not exists public.asks (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid(),
  conversation_id uuid not null,
  question        text not null,
  options         jsonb not null default '[]',
  answer          text,
  created_at      timestamptz not null default now(),
  answered_at     timestamptz,
  foreign key (conversation_id, user_id) references public.conversations (id, user_id) on delete cascade
);

-- Ce que le téléphone demande : écrire dans une conversation, noter une tâche.
-- Le poste traite et passe `status` à done ou failed.
create table if not exists public.requests (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null default auth.uid(),
  project_id      uuid not null,
  conversation_id uuid,
  kind            text not null check (kind in ('message', 'task')),
  payload         jsonb not null default '{}',
  status          text not null default 'pending' check (status in ('pending', 'done', 'failed')),
  result          jsonb,
  created_at      timestamptz not null default now(),
  handled_at      timestamptz,
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade,
  foreign key (conversation_id, user_id) references public.conversations (id, user_id) on delete cascade
);

create index if not exists machines_user_idx      on public.machines (user_id);
create index if not exists projects_user_idx      on public.projects (user_id);
create index if not exists conversations_user_idx on public.conversations (user_id);
create index if not exists asks_user_idx          on public.asks (user_id);
create index if not exists requests_user_idx      on public.requests (user_id);


-- ════════════════════════════════════════════════════════════════════════════
-- RLS — chacun ne voit et ne touche que ses lignes
-- ════════════════════════════════════════════════════════════════════════════
-- `(select auth.uid())` plutôt que `auth.uid()` : évalué une fois par requête,
-- pas une fois par ligne.

-- La première version posait une règle unique nommée « own » par table.
drop policy if exists own on public.machines;
drop policy if exists own on public.projects;
drop policy if exists own on public.conversations;
drop policy if exists own on public.asks;
drop policy if exists own on public.requests;

-- machines
alter table public.machines enable row level security;
drop policy if exists "machines: select own" on public.machines;
drop policy if exists "machines: insert own" on public.machines;
drop policy if exists "machines: update own" on public.machines;
drop policy if exists "machines: delete own" on public.machines;
create policy "machines: select own" on public.machines for select to authenticated
  using (user_id = (select auth.uid()));
create policy "machines: insert own" on public.machines for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "machines: update own" on public.machines for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "machines: delete own" on public.machines for delete to authenticated
  using (user_id = (select auth.uid()));

-- projects
alter table public.projects enable row level security;
drop policy if exists "projects: select own" on public.projects;
drop policy if exists "projects: insert own" on public.projects;
drop policy if exists "projects: update own" on public.projects;
drop policy if exists "projects: delete own" on public.projects;
create policy "projects: select own" on public.projects for select to authenticated
  using (user_id = (select auth.uid()));
create policy "projects: insert own" on public.projects for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "projects: update own" on public.projects for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "projects: delete own" on public.projects for delete to authenticated
  using (user_id = (select auth.uid()));

-- conversations
alter table public.conversations enable row level security;
drop policy if exists "conversations: select own" on public.conversations;
drop policy if exists "conversations: insert own" on public.conversations;
drop policy if exists "conversations: update own" on public.conversations;
drop policy if exists "conversations: delete own" on public.conversations;
create policy "conversations: select own" on public.conversations for select to authenticated
  using (user_id = (select auth.uid()));
create policy "conversations: insert own" on public.conversations for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "conversations: update own" on public.conversations for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "conversations: delete own" on public.conversations for delete to authenticated
  using (user_id = (select auth.uid()));

-- asks
alter table public.asks enable row level security;
drop policy if exists "asks: select own" on public.asks;
drop policy if exists "asks: insert own" on public.asks;
drop policy if exists "asks: update own" on public.asks;
drop policy if exists "asks: delete own" on public.asks;
create policy "asks: select own" on public.asks for select to authenticated
  using (user_id = (select auth.uid()));
create policy "asks: insert own" on public.asks for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "asks: update own" on public.asks for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "asks: delete own" on public.asks for delete to authenticated
  using (user_id = (select auth.uid()));

-- requests
alter table public.requests enable row level security;
drop policy if exists "requests: select own" on public.requests;
drop policy if exists "requests: insert own" on public.requests;
drop policy if exists "requests: update own" on public.requests;
drop policy if exists "requests: delete own" on public.requests;
create policy "requests: select own" on public.requests for select to authenticated
  using (user_id = (select auth.uid()));
create policy "requests: insert own" on public.requests for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "requests: update own" on public.requests for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "requests: delete own" on public.requests for delete to authenticated
  using (user_id = (select auth.uid()));


-- ════════════════════════════════════════════════════════════════════════════
-- Direct — ce que chacun apprend sans demander
-- ════════════════════════════════════════════════════════════════════════════
-- Les règles RLS valent aussi ici : on ne reçoit que ses propres lignes.
-- Une table déjà inscrite est sautée : le fichier reste rejouable.

do $$
declare t text;
begin
  foreach t in array array['machines', 'projects', 'conversations', 'asks', 'requests'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
