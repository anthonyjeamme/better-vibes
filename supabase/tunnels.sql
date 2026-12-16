-- Les tunnels : l'adresse publique de la porte de chaque poste.
--
-- À coller dans le SQL Editor de Supabase, après `devices.sql`. Rejouable.
--
-- Un poste a un tunnel Cloudflare à lui, créé par la fonction `tunnel` avec le
-- compte Cloudflare de better-vibes, joignable à `tunnel-<id>.bettervibes.app`.
-- `<id>` est tiré au hasard : il ne dit rien du poste ni de son nom, et ne
-- change pas tant que la machine existe.
--
-- `machines.tunnel_host` est ce que lisent le téléphone et le connecteur
-- vocal pour joindre le poste en direct. C'est le poste qui l'écrit, une fois
-- relié ; il l'efface quand le tunnel tombe. Vide : on passe par la base,
-- comme avant.

alter table public.machines add column if not exists tunnel_host text
  check (tunnel_host is null or tunnel_host ~ '^[a-z0-9.-]{4,253}$');

-- Le tunnel de chaque machine, côté Cloudflare. Seule la fonction `tunnel`
-- (clé de service) y lit et y écrit : RLS sans règle.
create table if not exists public.machine_tunnels (
  machine_id  uuid primary key references public.machines on delete cascade,
  user_id     uuid not null references auth.users on delete cascade,
  slug        text not null unique check (slug ~ '^[a-z0-9]{10}$'),
  tunnel_id   text not null,
  dns_id      text,
  created_at  timestamptz not null default now()
);
alter table public.machine_tunnels enable row level security;
