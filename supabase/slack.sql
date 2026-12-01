-- Slack : un message dans un canal ouvre une conversation sur un poste, et la
-- réponse de l'agent revient dans le fil du message.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql` et
-- `extras.sql`. Rejouable. Avec la fonction `functions/slack` :
--
--   supabase functions deploy slack --no-verify-jwt
--
-- Un lien par projet d'un poste. L'URL donnée à Slack ne porte que l'id du
-- lien : c'est la signature de Slack, vérifiée avec `signing_secret`, qui dit
-- que l'appel vient bien de lui. `bot_token` sert à répondre ; seule la
-- fonction s'en sert.
--
-- Le projet est désigné par `(machine_id, local_id)`, comme pour l'inbox : la
-- fonction refuse tant que le projet n'a pas l'accès téléphone.


create table if not exists public.slack_links (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null default auth.uid(),
  machine_id     uuid not null,
  local_id       text not null,
  signing_secret text not null,
  bot_token      text not null,
  created_at     timestamptz not null default now(),
  unique (machine_id, local_id),
  unique (id, user_id),
  foreign key (machine_id, user_id) references public.machines (id, user_id) on delete cascade
);

-- Un fil Slack ↔ une conversation du poste. `thread_ts` est l'horodatage du
-- message qui ouvre le fil : Slack s'en sert comme identifiant.
create table if not exists public.slack_threads (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null,
  link_id      uuid not null,
  machine_id   uuid not null,
  channel      text not null,
  thread_ts    text not null,
  conversation text not null,
  created_at   timestamptz not null default now(),
  unique (link_id, channel, thread_ts),
  foreign key (link_id, user_id) references public.slack_links (id, user_id) on delete cascade
);

create index if not exists slack_links_user_idx on public.slack_links (user_id);
create index if not exists slack_threads_conv_idx on public.slack_threads (machine_id, conversation);


-- RLS : le poste crée et retire ses liens, et lit ses fils pour savoir quelle
-- conversation répond dans Slack. Seule la fonction écrit un fil.

alter table public.slack_links enable row level security;
drop policy if exists "slack_links: select own" on public.slack_links;
drop policy if exists "slack_links: insert own" on public.slack_links;
drop policy if exists "slack_links: update own" on public.slack_links;
drop policy if exists "slack_links: delete own" on public.slack_links;
create policy "slack_links: select own" on public.slack_links for select to authenticated
  using (user_id = (select auth.uid()));
create policy "slack_links: insert own" on public.slack_links for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "slack_links: update own" on public.slack_links for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "slack_links: delete own" on public.slack_links for delete to authenticated
  using (user_id = (select auth.uid()));

alter table public.slack_threads enable row level security;
drop policy if exists "slack_threads: select own" on public.slack_threads;
create policy "slack_threads: select own" on public.slack_threads for select to authenticated
  using (user_id = (select auth.uid()));
