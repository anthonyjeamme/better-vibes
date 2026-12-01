-- Le lien d'une boucle : un appel de l'extérieur fait partir son tour.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql`.
-- Rejouable. La fonction `functions/loop` est la seule à lever `pending` : elle
-- passe par la clé de service, l'appelant n'a pas de compte, il a le lien.
--
-- Un lien par conversation d'un poste, qui survit aux redémarrages. Il ne
-- transporte **aucun texte** : il déclenche le message que l'humain a écrit
-- dans la boucle, rien d'autre. On ne garde que l'empreinte du jeton.
--
-- `state` est publié par le poste :
--   off  : aucune boucle ne tourne sur cette conversation — l'appel est refusé ;
--   idle : une boucle tourne, l'agent est libre — le tour part tout de suite ;
--   busy : un tour est en cours — le suivant part à sa fin.
-- Poste fermé ou planté, `state` peut mentir : la fonction regarde aussi
-- `machines.last_seen`, repoussé chaque minute tant que better-vibes est ouvert.

create table if not exists public.loop_hooks (
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null default auth.uid(),
  machine_id   uuid not null,
  conversation text not null,
  token_hash   text not null unique,
  state        text not null default 'off' check (state in ('off', 'idle', 'busy')),
  pending      boolean not null default false,
  fired_at     timestamptz,
  created_at   timestamptz not null default now(),
  unique (machine_id, conversation),
  foreign key (machine_id, user_id) references public.machines (id, user_id) on delete cascade
);

create index if not exists loop_hooks_user_idx on public.loop_hooks (user_id);

alter table public.loop_hooks enable row level security;
drop policy if exists "loop_hooks: select own" on public.loop_hooks;
drop policy if exists "loop_hooks: insert own" on public.loop_hooks;
drop policy if exists "loop_hooks: update own" on public.loop_hooks;
drop policy if exists "loop_hooks: delete own" on public.loop_hooks;
create policy "loop_hooks: select own" on public.loop_hooks for select to authenticated
  using (user_id = (select auth.uid()));
create policy "loop_hooks: insert own" on public.loop_hooks for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy "loop_hooks: update own" on public.loop_hooks for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "loop_hooks: delete own" on public.loop_hooks for delete to authenticated
  using (user_id = (select auth.uid()));

-- Direct : le poste apprend l'appel sans le chercher.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'loop_hooks'
  ) then
    alter publication supabase_realtime add table public.loop_hooks;
  end if;
end $$;
