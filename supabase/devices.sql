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
-- ceux qui ont accès à ses projets (`machine_trust`), avec leurs droits, et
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

-- **Ce que le poste doit savoir pour décider seul.** Pour chacun de ses
-- projets : qui y a accès, à quel niveau, s'il lance les commandes, et ses
-- clés en cours. Seul le compte qui fait tourner la machine le demande, et
-- seulement pour elle.
--
-- Les candidats : le compte de la machine lui-même, et les membres des
-- organisations à qui un projet est ouvert ou à qui la machine appartient.
-- `access_level` tranche ensuite, exactement comme pour les demandes passées
-- par la base : une seule règle, deux chemins.
create or replace function public.machine_trust(m uuid)
returns table (
  device_id  uuid,
  user_id    uuid,
  user_name  text,
  public_key text,
  project_id uuid,
  level      int,
  commands   boolean
)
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
    select ps.pid, auth.uid() as uid from ps
    union
    select ps.pid, om.user_id from ps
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
    from who
  )
  select d.id, d.user_id,
         coalesce((select nullif(pf.name, '') from profiles pf where pf.id = d.user_id),
                  (select pf.email from profiles pf where pf.id = d.user_id), ''),
         d.public_key, r.pid,
         -- Le compte de la machine a tout : c'est lui qui la tient.
         case when r.uid = auth.uid() then 4 else r.lvl end,
         case when r.uid = auth.uid() then true else r.cmd end
  from rights r
    join device_keys d on d.user_id = r.uid and d.revoked_at is null
  where r.uid = auth.uid() or r.lvl >= 1;
end $$;

revoke execute on function public.machine_trust(uuid) from public, anon;
grant  execute on function public.machine_trust(uuid) to authenticated;
