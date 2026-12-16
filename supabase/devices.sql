-- Les clés des appareils : ce qui permet à un poste de reconnaître, seul, qui
-- lui parle en direct (`src-tauri/src/gate.rs`).
--
-- À coller dans le SQL Editor de Supabase, une fois, après `access.sql`.
-- Rejouable.
--
-- **Pourquoi des clés.** Jusqu'ici, rien n'allait d'un téléphone à un poste
-- sans passer par la base : elle vérifiait les droits, tamponnait la demande,
-- et le poste la lisait. Le direct (la porte du poste, plus tard derrière un
-- tunnel) se passe de la base pour chaque demande. Le poste doit donc savoir,
-- par lui-même, que la demande vient bien de quelqu'un qui a le droit.
--
-- **Comment.** Chaque appareil (un téléphone, un navigateur) tire une paire de
-- clés ECDSA P-256 et ne garde la clé privée que chez lui — non exportable.
-- Il dépose ici la clé publique, sous son compte. Le poste lit les clés de
-- ceux qui ont accès à ses projets (`machine_keys`), avec leurs droits
-- (`machine_rights`), et
-- vérifie la signature de chaque demande. La base reste le lieu des comptes et
-- des droits ; elle n'est plus sur le chemin de chaque demande.
--
-- **Révoquer**, c'est effacer la ligne (ou la marquer révoquée) : le poste
-- l'apprend à sa relecture suivante, une minute au plus (`TRUST_EVERY_MS`,
-- `src/store/gate.ts`).

create table if not exists public.device_keys (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users on delete cascade,
  name        text not null default '' check (char_length(name) <= 80),
  -- Le point public P-256 non compressé (65 octets), en base64url sans
  -- remplissage : 87 caractères, ce que rend `exportKey("raw")`.
  public_key  text not null unique check (public_key ~ '^[A-Za-z0-9_-]{87}$'),
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);

create index if not exists device_keys_user_idx on public.device_keys (user_id);

alter table public.device_keys enable row level security;
drop policy if exists "device_keys: select" on public.device_keys;
drop policy if exists "device_keys: insert" on public.device_keys;
drop policy if exists "device_keys: delete" on public.device_keys;
-- Chacun ne voit et ne dépose que ses clés. Un compte de machine révoqué non
-- plus : il ne parle plus à personne.
create policy "device_keys: select" on public.device_keys for select to authenticated
  using (user_id = (select auth.uid()));
create policy "device_keys: insert" on public.device_keys for insert to authenticated
  with check (user_id = (select auth.uid()) and revoked_at is null and not public.is_revoked());
create policy "device_keys: delete" on public.device_keys for delete to authenticated
  using (user_id = (select auth.uid()));

-- Révoquer sans effacer : la ligne reste pour savoir ce qui a existé. Pas de
-- règle de mise à jour : seule la révocation se modifie, et par ici.
create or replace function public.revoke_device(device uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  update device_keys set revoked_at = now()
  where id = device and user_id = auth.uid() and revoked_at is null;
  if not found then raise exception 'no such device'; end if;
end $$;

grant execute on function public.revoke_device(uuid) to authenticated;

-- **Les relais** : un service qui parle au nom de quelqu'un qu'il a lui-même
-- authentifié — le connecteur vocal (`functions/voice`), qui vérifie le jeton
-- OAuth de la personne. Sa clé privée est un secret de la fonction ; sa clé
-- publique est ici. Il nomme l'auteur dans la requête signée, et le poste
-- applique les droits **de cet auteur** : un relais n'a aucun droit à lui.
-- Personne ne lit ni n'écrit cette table depuis un compte : on la remplit avec
-- la clé de service.
create table if not exists public.relay_keys (
  id          uuid primary key default gen_random_uuid(),
  name        text not null default '',
  public_key  text not null unique check (public_key ~ '^[A-Za-z0-9_-]{87}$'),
  created_at  timestamptz not null default now(),
  revoked_at  timestamptz
);
alter table public.relay_keys enable row level security;

-- L'ancienne forme (une ligne par clé et par projet) : remplacée par deux
-- lectures, les droits d'un côté, les clés de l'autre — un relais a besoin
-- des droits de gens qui n'ont pas de clé.
drop function if exists public.machine_trust(uuid);

-- **Ce que le poste doit savoir pour décider seul : qui peut quoi.** Pour
-- chacun de ses projets, chaque compte qui y a accès, son niveau et son droit
-- aux commandes. Seul le compte qui fait tourner la machine le demande, et
-- seulement pour elle.
--
-- Les candidats : le compte de la machine lui-même, et les membres des
-- organisations à qui un projet est ouvert ou à qui la machine appartient.
-- `access_level` tranche ensuite, exactement comme pour les demandes passées
-- par la base : une seule règle, deux chemins.
create or replace function public.machine_rights(m uuid)
returns table (user_id uuid, user_name text, project_id uuid, level int, commands boolean)
language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_revoked() or not exists (
    select 1 from machines x where x.id = m and x.user_id = auth.uid()
  ) then
    return;
  end if;
  return query
  with ps as (
    select pr.id as pid, mc.org_id as morg from projects pr
      join machines mc on mc.id = pr.machine_id
    where pr.machine_id = m
  ),
  who as (
    select ps.pid, om.user_id as uid from ps
      join project_shares s on s.project_id = ps.pid
      join org_members om on om.org_id = s.org_id
    where om.user_id is not null
    union
    select ps.pid, om.user_id from ps
      join org_members om on om.org_id = ps.morg
    where om.user_id is not null
  ),
  rights as (
    select who.pid, who.uid,
           public.access_level(who.uid, who.pid) as lvl,
           public.access_commands(who.uid, who.pid) as cmd
    from who where who.uid <> auth.uid()
  )
  -- Le compte de la machine a tout : c'est lui qui la tient.
  select auth.uid(), '', ps.pid, 4, true from ps
  union all
  select r.uid,
         coalesce((select coalesce(nullif(pf.name, ''), pf.email) from profiles pf where pf.id = r.uid), ''),
         r.pid, r.lvl, r.cmd
  from rights r
  where r.lvl >= 1;
end $$;

-- **Et les clés à reconnaître** : celles, en cours, des comptes qui ont un
-- droit ici, et celles des relais (`user_id` vide).
create or replace function public.machine_keys(m uuid)
returns table (device_id uuid, user_id uuid, public_key text)
language plpgsql stable security definer set search_path = public as $$
begin
  if public.is_revoked() or not exists (
    select 1 from machines x where x.id = m and x.user_id = auth.uid()
  ) then
    return;
  end if;
  return query
  select d.id, d.user_id, d.public_key from device_keys d
  where d.revoked_at is null
    and d.user_id in (select r.user_id from public.machine_rights(m) r)
  union all
  select k.id, null::uuid, k.public_key from relay_keys k
  where k.revoked_at is null;
end $$;

revoke execute on function public.machine_rights(uuid) from public, anon;
revoke execute on function public.machine_keys(uuid)   from public, anon;
grant  execute on function public.machine_rights(uuid) to authenticated;
grant  execute on function public.machine_keys(uuid)   to authenticated;
