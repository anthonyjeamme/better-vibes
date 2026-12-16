-- L'archivage des conversations.
--
-- À coller dans le SQL Editor de Supabase, après `extras.sql`. Rejouable.
--
-- Le poste reste la référence : il range une conversation dans
-- `.better-vibes/archived.json` (`conversations.rs`) et publie la marque ici,
-- pour que la liste soit juste même PC éteint. Le téléphone et le connecteur
-- vocal demandent d'archiver ou de désarchiver par une demande (`archive`,
-- `unarchive`) : par la porte du poste, ou déposée ici et faite à son retour.
-- Qui peut écrire peut archiver (`request_allowed` : niveau 2).

alter table public.conversations add column if not exists archived_at timestamptz;

alter table public.requests drop constraint if exists requests_kind_check;
alter table public.requests add constraint requests_kind_check
  check (kind in ('message', 'task', 'note', 'chain', 'rename', 'command', 'archive', 'unarchive'));
