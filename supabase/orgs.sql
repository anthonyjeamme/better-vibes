-- Les organisations : des gens qui travaillent ensemble, et peuvent s'écrire.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `inbox.sql`.
-- Rejouable.
--
-- On invite par email. L'invitation est une ligne de `org_members` sans
-- `user_id` ; la personne la récupère en se connectant avec cette adresse
-- (`claim_invites`, appelé par le poste à chaque synchronisation). Aucun mail
-- n'est envoyé : c'est à toi de lui dire de se connecter.
--
-- Un membre peut écrire dans l'inbox d'un autre membre : la demande arrive
-- sans projet (`local_id` vide), et s'affiche dans l'inbox de tous ses projets.
-- C'est ce que fait l'outil `send_to` de l'agent — « envoie ça à Boris ».
--
-- Les règles qui demandent « est-il membre ? » passent par des fonctions
-- `security definer` : une règle RLS de `org_members` qui relirait
-- `org_members` se rappellerait elle-même sans fin.


-- ════════════════════════════════════════════════════════════════════════════
-- Tables
-- ════════════════════════════════════════════════════════════════════════════

-- Ce que les autres voient de toi : ton adresse et ton nom. Écrit par le poste
-- à chaque synchronisation, le nom venant de tes préférences.
create table if not exists public.profiles (
  id         uuid primary key references auth.users on delete cascade,
  email      text not null,
  name       text not null default '',
  updated_at timestamptz not null default now()
);

create table if not exists public.orgs (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  created_by uuid not null default auth.uid() references auth.users on delete cascade,
  created_at timestamptz not null default now()
);

-- `email` est en minuscules : c'est lui qui relie une invitation au compte qui
-- la réclame.
create table if not exists public.org_members (
  org_id     uuid not null references public.orgs on delete cascade,
  email      text not null check (email = lower(email)),
  user_id    uuid references auth.users on delete cascade,
  role       text not null default 'member' check (role in ('owner', 'member')),
  invited_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  primary key (org_id, email)
);

create index if not exists org_members_user_idx on public.org_members (user_id);


-- ════════════════════════════════════════════════════════════════════════════
-- Fonctions
-- ════════════════════════════════════════════════════════════════════════════

create or replace function public.is_org_member(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from org_members where org_id = o and user_id = auth.uid());
$$;

create or replace function public.is_org_owner(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from org_members where org_id = o and user_id = auth.uid() and role = 'owner'
  );
$$;

-- Deux comptes ont-ils une organisation en commun ?
create or replace function public.shares_org(a uuid, b uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from org_members x join org_members y on x.org_id = y.org_id
    where x.user_id = a and y.user_id = b
  );
$$;

-- Créer une organisation, et en être propriétaire du même geste : sans ça, la
-- ligne créée serait invisible à son créateur, qui n'est encore membre de rien.
create or replace function public.create_org(org_name text) returns uuid
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  insert into orgs (name, created_by) values (trim(org_name), auth.uid()) returning id into o;
  insert into org_members (org_id, email, user_id, role, invited_by)
    values (o, lower(auth.jwt() ->> 'email'), auth.uid(), 'owner', auth.uid());
  return o;
end $$;

-- Les invitations faites à mon adresse deviennent les miennes.
create or replace function public.claim_invites() returns void
language sql security definer set search_path = public as $$
  update org_members set user_id = auth.uid()
  where user_id is null and email = lower(auth.jwt() ->> 'email');
$$;

grant execute on function public.is_org_member(uuid)     to authenticated;
grant execute on function public.is_org_owner(uuid)      to authenticated;
grant execute on function public.shares_org(uuid, uuid)  to authenticated;
grant execute on function public.create_org(text)        to authenticated;
grant execute on function public.claim_invites()         to authenticated;


-- ════════════════════════════════════════════════════════════════════════════
-- RLS
-- ════════════════════════════════════════════════════════════════════════════

alter table public.profiles enable row level security;
drop policy if exists "profiles: select" on public.profiles;
drop policy if exists "profiles: insert own" on public.profiles;
drop policy if exists "profiles: update own" on public.profiles;
create policy "profiles: select" on public.profiles for select to authenticated
  using (id = (select auth.uid()) or public.shares_org(id, (select auth.uid())));
create policy "profiles: insert own" on public.profiles for insert to authenticated
  with check (id = (select auth.uid()));
create policy "profiles: update own" on public.profiles for update to authenticated
  using (id = (select auth.uid())) with check (id = (select auth.uid()));

-- On crée par `create_org`, jamais en direct.
alter table public.orgs enable row level security;
drop policy if exists "orgs: select member" on public.orgs;
drop policy if exists "orgs: update owner" on public.orgs;
drop policy if exists "orgs: delete owner" on public.orgs;
create policy "orgs: select member" on public.orgs for select to authenticated
  using (public.is_org_member(id));
create policy "orgs: update owner" on public.orgs for update to authenticated
  using (public.is_org_owner(id)) with check (public.is_org_owner(id));
create policy "orgs: delete owner" on public.orgs for delete to authenticated
  using (public.is_org_owner(id));

-- Le propriétaire invite et retire ; chacun peut partir.
alter table public.org_members enable row level security;
drop policy if exists "org_members: select member" on public.org_members;
drop policy if exists "org_members: insert owner" on public.org_members;
drop policy if exists "org_members: delete owner or self" on public.org_members;
create policy "org_members: select member" on public.org_members for select to authenticated
  using (public.is_org_member(org_id));
create policy "org_members: insert owner" on public.org_members for insert to authenticated
  with check (public.is_org_owner(org_id) and user_id is null and role = 'member');
create policy "org_members: delete owner or self" on public.org_members for delete to authenticated
  using (public.is_org_owner(org_id) or user_id = (select auth.uid()));


-- ════════════════════════════════════════════════════════════════════════════
-- L'inbox reçoit aussi les messages des membres
-- ════════════════════════════════════════════════════════════════════════════
-- Une demande de personne à personne n'a ni expéditeur à jeton, ni projet.

alter table public.inbox alter column sender_id drop not null;
alter table public.inbox alter column machine_id drop not null;
alter table public.inbox alter column local_id drop not null;
alter table public.inbox add column if not exists from_user uuid references auth.users on delete set null;
alter table public.inbox add column if not exists org_id uuid references public.orgs on delete cascade;

create index if not exists inbox_from_idx on public.inbox (from_user);

drop policy if exists "inbox: send to org member" on public.inbox;
drop policy if exists "inbox: select sent" on public.inbox;
create policy "inbox: send to org member" on public.inbox for insert to authenticated
  with check (
    from_user = (select auth.uid())
    and sender_id is null and machine_id is null and local_id is null
    and org_id is not null
    and public.is_org_member(org_id)
    and exists (
      select 1 from public.org_members m
      where m.org_id = inbox.org_id and m.user_id = inbox.user_id
    )
  );
-- Ce que j'ai envoyé, pour savoir où ça en est.
create policy "inbox: select sent" on public.inbox for select to authenticated
  using (from_user = (select auth.uid()));
