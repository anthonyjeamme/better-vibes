-- Les droits : qui voit quelle machine, quel projet, et ce qu'il peut y faire.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `orgs.sql`.
-- Rejouable.
--
-- Avant ce fichier, une ligne appartenait à un compte et lui seul la voyait.
-- Elle appartient toujours à un compte — `user_id` reste **le compte qui fait
-- tourner la machine** : son propriétaire, ou le compte technique d'une
-- machine d'organisation. Ce qui change : d'autres peuvent maintenant la lire,
-- et y déposer des demandes, dans la limite de ce qu'on leur a ouvert.
--
-- Trois étages, du plus large au plus fin :
--
--   1. **L'ouverture** (`project_shares`) : celui qui tient la machine ouvre un
--      projet à une organisation, avec un plafond — le niveau le plus haut
--      qu'elle pourra distribuer, et si les commandes sont permises.
--   2. **Le droit** (`project_access`) : un admin de l'organisation donne à un
--      membre un niveau sur ce projet, sous le plafond.
--   3. **La demande** (`requests`) : la base la tamponne avec qui l'a faite et
--      ses droits du moment, et la refuse si le niveau ne suffit pas.
--
-- Les niveaux : 1 lire · 2 écrire (demandes, messages, notes) · 3 décider
-- (plans, permissions, publications) · 4 le compte de la machine. Lancer une
-- commande déclarée est un droit **à part** (`commands`) : la domotique passe
-- par là, et un niveau élevé ne le donne pas.
--
-- Un nouveau projet n'est ouvert à personne.
--
-- Rien ici ne vit sur les postes : retirer un droit agit tout de suite, sans
-- qu'aucun PC ait à l'apprendre.


-- ════════════════════════════════════════════════════════════════════════════
-- Rôles : propriétaire, admins, membres
-- ════════════════════════════════════════════════════════════════════════════

alter table public.org_members drop constraint if exists org_members_role_check;
alter table public.org_members add constraint org_members_role_check
  check (role in ('owner', 'admin', 'member'));

create or replace function public.is_org_admin(o uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from org_members
    where org_id = o and user_id = auth.uid() and role in ('owner', 'admin')
  );
$$;

-- Promouvoir, ou rétrograder. Le propriétaire seul : un admin qui nommerait
-- des admins, c'est une organisation dont on ne sait plus qui la tient.
create or replace function public.set_member_role(o uuid, member_email text, new_role text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not is_org_owner(o) then raise exception 'owner only'; end if;
  if new_role not in ('admin', 'member') then raise exception 'unknown role'; end if;
  update org_members set role = new_role
  where org_id = o and email = lower(member_email) and role <> 'owner';
  if not found then raise exception 'no such member'; end if;
end $$;

grant execute on function public.is_org_admin(uuid)                 to authenticated;
grant execute on function public.set_member_role(uuid, text, text)  to authenticated;

-- Un admin invite et retire les membres ; le propriétaire retire qui il veut ;
-- chacun peut partir.
drop policy if exists "org_members: insert owner" on public.org_members;
drop policy if exists "org_members: insert admin" on public.org_members;
drop policy if exists "org_members: delete owner or self" on public.org_members;
drop policy if exists "org_members: delete" on public.org_members;
create policy "org_members: insert admin" on public.org_members for insert to authenticated
  with check (public.is_org_admin(org_id) and user_id is null and role = 'member');
create policy "org_members: delete" on public.org_members for delete to authenticated
  using (
    user_id = (select auth.uid())
    or public.is_org_owner(org_id)
    or (public.is_org_admin(org_id) and role = 'member')
  );


-- ════════════════════════════════════════════════════════════════════════════
-- Machines d'organisation
-- ════════════════════════════════════════════════════════════════════════════
-- Une machine d'organisation n'emprunte le compte de personne : l'appairage lui
-- crée un compte technique, et cette table dit à quelle organisation il
-- appartient. La révoquer coupe tout de suite (`is_revoked`), sans attendre
-- que son jeton expire.

create table if not exists public.machine_accounts (
  user_id    uuid primary key references auth.users on delete cascade,
  org_id     uuid not null references public.orgs on delete cascade,
  name       text not null default '',
  created_by uuid references auth.users on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

-- Un code d'appairage : un admin le tire, on le tape une fois sur la machine.
-- On n'en garde que l'empreinte.
create table if not exists public.machine_pairings (
  id         uuid primary key default gen_random_uuid(),
  org_id     uuid not null references public.orgs on delete cascade,
  code_hash  text not null unique,
  created_by uuid not null default auth.uid() references auth.users on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '15 minutes',
  used_at    timestamptz
);

-- L'organisation d'une machine : jamais écrite par le poste, toujours déduite
-- de son compte (`machines_org`, plus bas).
alter table public.machines add column if not exists org_id uuid references public.orgs on delete set null;

create or replace function public.pairing_hash(code text) returns text
language sql immutable as $$
  select encode(sha256(convert_to(upper(regexp_replace(code, '[^A-Za-z0-9]', '', 'g')), 'UTF8')), 'hex');
$$;

create or replace function public.create_pairing(o uuid) returns text
language plpgsql security definer set search_path = public as $$
declare code text;
begin
  if not is_org_admin(o) then raise exception 'admin only'; end if;
  code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
  insert into machine_pairings (org_id, code_hash, created_by)
    values (o, pairing_hash(code), auth.uid());
  return substr(code, 1, 5) || '-' || substr(code, 6, 5);
end $$;

-- Le code contre un compte : appelé par la fonction `pair`, qui vient de créer
-- le compte technique. Un code sert une fois.
create or replace function public.redeem_pairing(code text, account uuid, machine_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare p machine_pairings;
begin
  update machine_pairings set used_at = now()
  where code_hash = pairing_hash(code) and used_at is null and expires_at > now()
  returning * into p;
  if p.id is null then raise exception 'invalid or expired code'; end if;
  insert into machine_accounts (user_id, org_id, name, created_by)
    values (account, p.org_id, coalesce(machine_name, ''), p.created_by);
  return p.org_id;
end $$;

-- Le code tient-il encore ? Demandé par `pair` avant de créer un compte.
create or replace function public.pairing_valid(code text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from machine_pairings
    where code_hash = pairing_hash(code) and used_at is null and expires_at > now()
  );
$$;
revoke execute on function public.pairing_valid(text) from public, anon, authenticated;
grant  execute on function public.pairing_valid(text) to service_role;

-- Révoquer : le compte ne peut plus rien, et ce qu'il publiait disparaît.
create or replace function public.revoke_machine(account uuid) returns void
language plpgsql security definer set search_path = public as $$
declare o uuid;
begin
  select org_id into o from machine_accounts where user_id = account;
  if o is null or not is_org_admin(o) then raise exception 'admin only'; end if;
  update machine_accounts set revoked_at = now() where user_id = account;
  delete from machines where user_id = account;
end $$;

create or replace function public.is_revoked() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from machine_accounts where user_id = auth.uid() and revoked_at is not null
  );
$$;

revoke execute on function public.redeem_pairing(text, uuid, text) from public, anon, authenticated;
grant  execute on function public.redeem_pairing(text, uuid, text) to service_role;
grant  execute on function public.create_pairing(uuid)  to authenticated;
grant  execute on function public.revoke_machine(uuid)  to authenticated;
grant  execute on function public.is_revoked()          to authenticated;

create or replace function public.machines_org() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.org_id := (
    select org_id from machine_accounts where user_id = new.user_id and revoked_at is null
  );
  return new;
end $$;

drop trigger if exists machines_org on public.machines;
create trigger machines_org before insert or update on public.machines
  for each row execute function public.machines_org();

alter table public.machine_accounts enable row level security;
alter table public.machine_pairings enable row level security;
drop policy if exists "machine_accounts: select" on public.machine_accounts;
drop policy if exists "machine_pairings: select admin" on public.machine_pairings;
drop policy if exists "machine_pairings: delete admin" on public.machine_pairings;
create policy "machine_accounts: select" on public.machine_accounts for select to authenticated
  using (user_id = (select auth.uid()) or public.is_org_admin(org_id));
create policy "machine_pairings: select admin" on public.machine_pairings for select to authenticated
  using (public.is_org_admin(org_id));
create policy "machine_pairings: delete admin" on public.machine_pairings for delete to authenticated
  using (public.is_org_admin(org_id));


-- ════════════════════════════════════════════════════════════════════════════
-- Ouvertures et droits
-- ════════════════════════════════════════════════════════════════════════════

-- Un projet ouvert à une organisation, et jusqu'où.
create table if not exists public.project_shares (
  project_id     uuid not null references public.projects on delete cascade,
  org_id         uuid not null references public.orgs on delete cascade,
  max_level      smallint not null default 2 check (max_level between 1 and 3),
  allow_commands boolean not null default false,
  created_by     uuid default auth.uid(),
  created_at     timestamptz not null default now(),
  primary key (project_id, org_id)
);

-- Ce qu'un membre peut faire sur un projet ouvert à son organisation.
create table if not exists public.project_access (
  project_id uuid not null,
  org_id     uuid not null,
  user_id    uuid not null references auth.users on delete cascade,
  level      smallint not null default 1 check (level between 1 and 3),
  commands   boolean not null default false,
  granted_by uuid default auth.uid(),
  updated_at timestamptz not null default now(),
  primary key (project_id, org_id, user_id),
  foreign key (project_id, org_id) references public.project_shares (project_id, org_id) on delete cascade
);

create index if not exists project_access_user_idx on public.project_access (user_id);
create index if not exists project_shares_org_idx  on public.project_shares (org_id);

-- Le niveau de `u` sur le projet `p`. Le plafond de l'ouverture s'applique à
-- la lecture, pas à l'écriture du droit : le baisser agit tout de suite.
--
-- Un admin voit, et peut écrire dans, tout ce qui est ouvert à son
-- organisation — et tout ce que publie une machine de son organisation.
-- « Décider » et les commandes, eux, se donnent à la main, admin ou pas.
create or replace function public.access_level(u uuid, p uuid) returns int
language sql stable security definer set search_path = public as $$
  select greatest(
    coalesce((select 4 from projects where id = p and user_id = u), 0),
    coalesce((
      select 2 from projects pr
        join machines m on m.id = pr.machine_id
        join org_members om on om.org_id = m.org_id
      where pr.id = p and om.user_id = u and om.role in ('owner', 'admin')
      limit 1), 0),
    coalesce((
      select max(least(2, s.max_level)) from project_shares s
        join org_members om on om.org_id = s.org_id
      where s.project_id = p and om.user_id = u and om.role in ('owner', 'admin')), 0),
    coalesce((
      select max(least(a.level, s.max_level)) from project_access a
        join project_shares s on s.project_id = a.project_id and s.org_id = a.org_id
        join org_members om on om.org_id = a.org_id and om.user_id = a.user_id
      where a.project_id = p and a.user_id = u), 0)
  );
$$;

create or replace function public.access_commands(u uuid, p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from projects where id = p and user_id = u)
    or exists (
      select 1 from project_access a
        join project_shares s on s.project_id = a.project_id and s.org_id = a.org_id
        join org_members om on om.org_id = a.org_id and om.user_id = a.user_id
      where a.project_id = p and a.user_id = u and a.commands and s.allow_commands
    );
$$;

create or replace function public.my_level(p uuid) returns int
language sql stable security definer set search_path = public as $$
  select public.access_level(auth.uid(), p);
$$;

create or replace function public.my_commands(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.access_commands(auth.uid(), p);
$$;

-- Qui tient le projet : le compte de sa machine, ou un admin de l'organisation
-- à qui la machine appartient. Lui seul l'ouvre, et fixe le plafond.
create or replace function public.can_manage_project(p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from projects pr join machines m on m.id = pr.machine_id
    where pr.id = p and (
      pr.user_id = auth.uid()
      or exists (
        select 1 from org_members om
        where om.org_id = m.org_id and om.user_id = auth.uid() and om.role in ('owner', 'admin')
      )
    )
  );
$$;

create or replace function public.can_see_machine(m uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from machines x
    where x.id = m and (
      x.user_id = auth.uid()
      or exists (
        select 1 from org_members om
        where om.org_id = x.org_id and om.user_id = auth.uid() and om.role in ('owner', 'admin')
      )
      or exists (
        select 1 from projects pr
        where pr.machine_id = x.id and public.access_level(auth.uid(), pr.id) >= 1
      )
    )
  );
$$;

create or replace function public.is_member_of(o uuid, u uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from org_members where org_id = o and user_id = u);
$$;

-- Mes droits sur tout ce que je vois, d'un seul appel : le téléphone s'en sert
-- pour ne pas montrer un bouton qui serait refusé.
create or replace function public.my_rights()
returns table (project_id uuid, level int, commands boolean, manage boolean)
language sql stable security definer set search_path = public as $$
  select p.id, public.access_level(auth.uid(), p.id), public.access_commands(auth.uid(), p.id),
         public.can_manage_project(p.id)
  from projects p
  where public.access_level(auth.uid(), p.id) >= 1;
$$;
grant execute on function public.my_rights() to authenticated;

-- Le niveau d'un autre ne regarde que la base.
revoke execute on function public.access_level(uuid, uuid)    from public, anon, authenticated;
revoke execute on function public.access_commands(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.is_member_of(uuid, uuid)    from public, anon;
grant  execute on function public.access_level(uuid, uuid)    to service_role;
grant  execute on function public.access_commands(uuid, uuid) to service_role;
grant  execute on function public.is_member_of(uuid, uuid)    to authenticated;
grant  execute on function public.my_level(uuid)              to authenticated;
grant  execute on function public.my_commands(uuid)           to authenticated;
grant  execute on function public.can_manage_project(uuid)    to authenticated;
grant  execute on function public.can_see_machine(uuid)       to authenticated;

-- Quelqu'un qui quitte l'organisation n'y garde aucun droit. Le calcul du
-- niveau l'ignore déjà ; on efface pour qu'un retour ne les lui rende pas.
create or replace function public.org_members_left() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.user_id is not null then
    delete from project_access where org_id = old.org_id and user_id = old.user_id;
  end if;
  return old;
end $$;

drop trigger if exists org_members_left on public.org_members;
create trigger org_members_left after delete on public.org_members
  for each row execute function public.org_members_left();

alter table public.project_shares enable row level security;
drop policy if exists "project_shares: select" on public.project_shares;
drop policy if exists "project_shares: insert" on public.project_shares;
drop policy if exists "project_shares: update" on public.project_shares;
drop policy if exists "project_shares: delete" on public.project_shares;
create policy "project_shares: select" on public.project_shares for select to authenticated
  using (public.can_manage_project(project_id) or public.is_org_admin(org_id));
-- On n'ouvre qu'à une organisation dont on est : pas de cadeau à des inconnus.
create policy "project_shares: insert" on public.project_shares for insert to authenticated
  with check (public.can_manage_project(project_id) and public.is_org_member(org_id));
create policy "project_shares: update" on public.project_shares for update to authenticated
  using (public.can_manage_project(project_id))
  with check (public.can_manage_project(project_id) and public.is_org_member(org_id));
-- Celui qui tient le projet le referme ; l'organisation peut aussi y renoncer.
create policy "project_shares: delete" on public.project_shares for delete to authenticated
  using (public.can_manage_project(project_id) or public.is_org_admin(org_id));

alter table public.project_access enable row level security;
drop policy if exists "project_access: select" on public.project_access;
drop policy if exists "project_access: insert" on public.project_access;
drop policy if exists "project_access: update" on public.project_access;
drop policy if exists "project_access: delete" on public.project_access;
create policy "project_access: select" on public.project_access for select to authenticated
  using (
    user_id = (select auth.uid())
    or public.is_org_admin(org_id)
    or public.can_manage_project(project_id)
  );
create policy "project_access: insert" on public.project_access for insert to authenticated
  with check (public.is_org_admin(org_id) and public.is_member_of(org_id, user_id));
create policy "project_access: update" on public.project_access for update to authenticated
  using (public.is_org_admin(org_id))
  with check (public.is_org_admin(org_id) and public.is_member_of(org_id, user_id));
create policy "project_access: delete" on public.project_access for delete to authenticated
  using (public.is_org_admin(org_id) or public.can_manage_project(project_id));


-- ════════════════════════════════════════════════════════════════════════════
-- Lire ce à quoi on a droit
-- ════════════════════════════════════════════════════════════════════════════
-- Écrire reste au compte de la machine : les règles `insert / update / delete
-- own` de `schema.sql` ne bougent pas. Seule la lecture s'élargit.

drop policy if exists "machines: select own" on public.machines;
drop policy if exists "machines: select" on public.machines;
create policy "machines: select" on public.machines for select to authenticated
  using (user_id = (select auth.uid()) or public.can_see_machine(id));

drop policy if exists "projects: select own" on public.projects;
drop policy if exists "projects: select" on public.projects;
create policy "projects: select" on public.projects for select to authenticated
  using (user_id = (select auth.uid()) or public.my_level(id) >= 1);

drop policy if exists "conversations: select own" on public.conversations;
drop policy if exists "conversations: select" on public.conversations;
create policy "conversations: select" on public.conversations for select to authenticated
  using (user_id = (select auth.uid()) or public.my_level(project_id) >= 1);

-- Une machine révoquée ne lit ni n'écrit plus rien, même avec un jeton encore
-- valable.
do $$
declare t text;
begin
  foreach t in array array['machines', 'projects', 'conversations', 'asks', 'requests'] loop
    execute format('drop policy if exists "%s: not revoked" on public.%I', t, t);
    execute format(
      'create policy "%s: not revoked" on public.%I as restrictive for all to authenticated '
      'using (not public.is_revoked()) with check (not public.is_revoked())', t, t);
  end loop;
end $$;


-- ════════════════════════════════════════════════════════════════════════════
-- Répondre à ce que l'agent attend : il faut « décider »
-- ════════════════════════════════════════════════════════════════════════════

alter table public.asks add column if not exists answered_by   uuid references auth.users on delete set null;
alter table public.asks add column if not exists answered_name text;

create or replace function public.ask_level(conversation uuid) returns int
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select public.access_level(auth.uid(), c.project_id) from conversations c where c.id = conversation),
    0);
$$;
grant execute on function public.ask_level(uuid) to authenticated;

drop policy if exists "asks: select own" on public.asks;
drop policy if exists "asks: select" on public.asks;
drop policy if exists "asks: update own" on public.asks;
drop policy if exists "asks: update" on public.asks;
create policy "asks: select" on public.asks for select to authenticated
  using (user_id = (select auth.uid()) or public.ask_level(conversation_id) >= 1);
create policy "asks: update" on public.asks for update to authenticated
  using (user_id = (select auth.uid()) or public.ask_level(conversation_id) >= 3)
  with check (user_id = (select auth.uid()) or public.ask_level(conversation_id) >= 3);

-- Qui a répondu : écrit par la base, pas par celui qui répond. Et quelqu'un
-- d'autre que le compte de la machine ne touche qu'à la réponse.
create or replace function public.asks_answered() returns trigger
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if me is not null and me <> old.user_id then
    if (to_jsonb(new) - 'answer' - 'answered_at' - 'answered_by' - 'answered_name')
       is distinct from
       (to_jsonb(old) - 'answer' - 'answered_at' - 'answered_by' - 'answered_name') then
      raise exception 'only the answer can be written';
    end if;
  end if;
  if new.answer is distinct from old.answer and me is not null then
    new.answered_by := me;
    new.answered_name := (select coalesce(nullif(name, ''), email) from profiles where id = me);
  end if;
  return new;
end $$;

drop trigger if exists asks_answered on public.asks;
create trigger asks_answered before update on public.asks
  for each row execute function public.asks_answered();


-- ════════════════════════════════════════════════════════════════════════════
-- Les demandes : tamponnées, puis vérifiées
-- ════════════════════════════════════════════════════════════════════════════
-- `user_id` reste le compte de la machine — c'est lui qui la lit et la traite.
-- `actor` est la personne qui l'a faite ; `rights`, ses droits à cet instant :
-- le poste les reçoit avec la demande, et pourra un jour les revérifier.

alter table public.requests add column if not exists actor      uuid references auth.users on delete set null;
alter table public.requests add column if not exists actor_name text;
alter table public.requests add column if not exists rights     jsonb;

create index if not exists requests_actor_idx on public.requests (actor);

-- Le tampon. Quand quelqu'un est connecté, c'est lui l'auteur, quoi qu'il ait
-- écrit ; la fonction vocale, qui agit avec la clé de service, nomme l'auteur
-- elle-même après avoir vérifié son jeton.
--
-- Une conversation d'un autre projet est refusée ici : sans ça, un droit sur
-- un projet ouvrirait toutes les conversations de la même machine.
create or replace function public.requests_stamp() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  owner uuid;
begin
  select user_id into owner from projects where id = new.project_id;
  if me is not null then
    new.actor := me;
    if owner is not null then new.user_id := owner; end if;
  else
    new.actor := coalesce(new.actor, new.user_id);
  end if;
  if new.conversation_id is not null and not exists (
    select 1 from conversations c
    where c.id = new.conversation_id and c.project_id = new.project_id
  ) then
    raise exception 'conversation does not belong to this project';
  end if;
  new.actor_name := (select coalesce(nullif(name, ''), email) from profiles where id = new.actor);
  new.rights := jsonb_build_object(
    'level', access_level(new.actor, new.project_id),
    'commands', access_commands(new.actor, new.project_id)
  );
  return new;
end $$;

drop trigger if exists requests_stamp on public.requests;
create trigger requests_stamp before insert on public.requests
  for each row execute function public.requests_stamp();

-- Ce que chaque sorte de demande exige.
create or replace function public.request_allowed(k text, payload jsonb, p uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select case
    when k = 'command' then public.access_commands(auth.uid(), p)
    when k = 'chain' and payload ->> 'action' = 'approve'
      then public.access_level(auth.uid(), p) >= 3
    else public.access_level(auth.uid(), p) >= 2
  end;
$$;
grant execute on function public.request_allowed(text, jsonb, uuid) to authenticated;

drop policy if exists "requests: select own" on public.requests;
drop policy if exists "requests: select" on public.requests;
drop policy if exists "requests: insert own" on public.requests;
drop policy if exists "requests: insert" on public.requests;
drop policy if exists "requests: delete own" on public.requests;
drop policy if exists "requests: delete" on public.requests;
-- Le poste voit tout ce qui lui est adressé ; chacun voit ce qu'il a demandé.
create policy "requests: select" on public.requests for select to authenticated
  using (user_id = (select auth.uid()) or actor = (select auth.uid()));
create policy "requests: insert" on public.requests for insert to authenticated
  with check (
    actor = (select auth.uid())
    and public.request_allowed(kind, payload, project_id)
  );
-- Retirer un échec qu'on a lu.
create policy "requests: delete" on public.requests for delete to authenticated
  using (
    user_id = (select auth.uid())
    or (actor = (select auth.uid()) and status <> 'pending')
  );


-- ════════════════════════════════════════════════════════════════════════════
-- Les images jointes d'un invité
-- ════════════════════════════════════════════════════════════════════════════
-- Chacun dépose toujours dans son dossier (`attachments.sql`), et l'app
-- mobile range ce qu'elle envoie sous `<moi>/to/<projet>/…`. Le poste qui
-- tient ce projet peut le rapatrier, puis l'effacer — et rien d'autre du
-- dossier : ce que la même personne envoie à la machine d'un autre ne le
-- regarde pas.

-- Les règles d'abord : l'ancienne forme de la fonction ne part pas tant
-- qu'elles s'en servent.
drop policy if exists "attachments: select guest" on storage.objects;
drop policy if exists "attachments: delete guest" on storage.objects;
drop function if exists public.may_fetch_from(text);
create or replace function public.may_fetch_from(path text[]) returns boolean
language sql stable security definer set search_path = public as $$
  select path[2] = 'to'
    and path[1] ~ '^[0-9a-fA-F-]{36}$'
    and path[3] ~ '^[0-9a-fA-F-]{36}$'
    and exists (
      select 1 from projects p
      where p.id = path[3]::uuid
        and p.user_id = auth.uid()
        and public.access_level(path[1]::uuid, p.id) >= 2
    );
$$;
grant execute on function public.may_fetch_from(text[]) to authenticated;

drop policy if exists "attachments: select guest" on storage.objects;
drop policy if exists "attachments: delete guest" on storage.objects;
create policy "attachments: select guest" on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and public.may_fetch_from(storage.foldername(name)));
create policy "attachments: delete guest" on storage.objects for delete to authenticated
  using (bucket_id = 'attachments' and public.may_fetch_from(storage.foldername(name)));


-- ════════════════════════════════════════════════════════════════════════════
-- Les captures d'une conversation, pour qui peut la lire
-- ════════════════════════════════════════════════════════════════════════════
-- Le poste range les images que l'agent nomme sous
-- `<compte de la machine>/out/<conversation>/…` (`src/store/thread.ts`). Qui
-- lit la conversation lit ses images ; les autres dossiers restent fermés —
-- une capture de la V3 ne se devine pas depuis Site.

create or replace function public.may_see_capture(path text[]) returns boolean
language sql stable security definer set search_path = public as $$
  select path[2] = 'out'
    and path[3] ~ '^[0-9a-fA-F-]{36}$'
    and exists (
      select 1 from conversations c
      where c.id = path[3]::uuid
        and c.user_id::text = path[1]
        and public.access_level(auth.uid(), c.project_id) >= 1
    );
$$;
grant execute on function public.may_see_capture(text[]) to authenticated;

drop policy if exists "attachments: select capture" on storage.objects;
create policy "attachments: select capture" on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and public.may_see_capture(storage.foldername(name)));


-- ════════════════════════════════════════════════════════════════════════════
-- Direct — un droit donné ou retiré se voit tout de suite
-- ════════════════════════════════════════════════════════════════════════════
-- Sans ça, celui à qui on ouvre un projet ne le voyait qu'en rouvrant l'appli.
-- Les règles valent ici aussi : chacun n'apprend que ce qui le concerne.

do $$
declare t text;
begin
  foreach t in array array['project_access', 'project_shares', 'org_members'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
