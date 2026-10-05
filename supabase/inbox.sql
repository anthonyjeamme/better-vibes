-- L'inbox : ce qu'un outil extérieur envoie à un projet.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql`.
-- Rejouable. La fonction `functions/inbox` est la seule à écrire une demande :
-- elle passe par la clé de service, et aucune règle RLS n'ouvre l'insertion.
--
-- Un expéditeur, c'est un jeton pour un projet d'un poste : coq-trotteur en a
-- un, un collègue un autre. Le jeton dit qui envoie — l'appelant n'a pas à le
-- dire, et ne peut donc pas se faire passer pour un autre. On n'en garde que
-- l'empreinte : la base ne sait pas le rejouer.
--
-- Le projet est désigné par `(machine_id, local_id)` et non par sa ligne dans
-- `projects` : celle-ci disparaît quand on coupe l'accès, et les jetons
-- survivent à un aller-retour du réglage. La fonction refuse simplement tant
-- que la ligne n'existe pas.


-- ════════════════════════════════════════════════════════════════════════════
-- Tables
-- ════════════════════════════════════════════════════════════════════════════

create table if not exists public.inbox_senders (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null default auth.uid(),
  machine_id uuid not null,
  local_id   text not null,
  name       text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (machine_id, user_id) references public.machines (id, user_id) on delete cascade
);

-- Une demande reçue. `external_id` est celui de l'expéditeur : c'est par lui
-- qu'il la relit, et renvoyer le même ne crée pas de doublon.
--
-- pending  : dans l'inbox, personne n'y a touché.
-- accepted : devenue une tâche (`task_id`), en route.
-- rejected : refusée, ou sa tâche abandonnée.
-- done     : sa tâche close, et `message` dit à l'expéditeur ce qui a été fait.
create table if not exists public.inbox (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null,
  sender_id   uuid not null,
  machine_id  uuid not null,
  local_id    text not null,
  sender      text not null,
  external_id text not null,
  kind        text not null default 'task' check (kind in ('task', 'capture')),
  title       text not null,
  body        text not null default '',
  status      text not null default 'pending' check (status in ('pending', 'accepted', 'rejected', 'done')),
  message     text not null default '',
  task_id     text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (sender_id, external_id),
  -- Révoquer un expéditeur emporte ce qu'il a envoyé.
  foreign key (sender_id, user_id) references public.inbox_senders (id, user_id) on delete cascade
);

create index if not exists inbox_senders_user_idx on public.inbox_senders (user_id);
create index if not exists inbox_user_idx         on public.inbox (user_id);
create index if not exists inbox_project_idx      on public.inbox (machine_id, local_id, status);


-- ════════════════════════════════════════════════════════════════════════════
-- RLS — le poste lit, trie et répond ; il n'écrit jamais une demande
-- ════════════════════════════════════════════════════════════════════════════

alter table public.inbox_senders enable row level security;
drop policy if exists "inbox_senders: select own" on public.inbox_senders;
drop policy if exists "inbox_senders: insert own" on public.inbox_senders;
drop policy if exists "inbox_senders: delete own" on public.inbox_senders;
create policy "inbox_senders: select own" on public.inbox_senders for select to authenticated
  using (user_id = (select auth.uid()));
create policy "inbox_senders: insert own" on public.inbox_senders for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "inbox_senders: delete own" on public.inbox_senders for delete to authenticated
  using (user_id = (select auth.uid()));

alter table public.inbox enable row level security;
drop policy if exists "inbox: select own" on public.inbox;
drop policy if exists "inbox: update own" on public.inbox;
drop policy if exists "inbox: delete own" on public.inbox;
create policy "inbox: select own" on public.inbox for select to authenticated
  using (user_id = (select auth.uid()));
create policy "inbox: update own" on public.inbox for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "inbox: delete own" on public.inbox for delete to authenticated
  using (user_id = (select auth.uid()));


-- ════════════════════════════════════════════════════════════════════════════
-- Direct — une demande arrive sans qu'on la cherche
-- ════════════════════════════════════════════════════════════════════════════

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'inbox'
  ) then
    alter publication supabase_realtime add table public.inbox;
  end if;
end $$;
