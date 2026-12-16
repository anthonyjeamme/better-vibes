-- Les enchaînements, les notes et les documents, depuis le téléphone.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql` et
-- `transcript.sql`. Rejouable. Les règles RLS en place couvrent ces colonnes.

-- Ce qu'est un onglet : '' pour un fil d'agent, 'chain' pour un enchaînement,
-- 'doc' pour un document.
alter table public.conversations add column if not exists kind text not null default '';
-- Un document : son texte, en lecture.
alter table public.conversations add column if not exists doc text;
-- Un enchaînement : sa file de tâches, telle que le poste la voit —
-- `{ "queue": true, "tasks": [{ "id", "title", "state", "framing", … }] }`.
alter table public.conversations add column if not exists chain jsonb;

-- La fenêtre du projet est-elle ouverte sur le poste ? C'est elle qui fait
-- tourner la file d'un enchaînement : fermée, rien n'avance.
alter table public.projects add column if not exists live boolean not null default false;
-- Les notes du projet (`.better-vibes/notes.md`), en lecture.
alter table public.projects add column if not exists notes text;

-- Les commandes déclarées du projet (`.better-vibes/commands.json`), en
-- lecture : le connecteur vocal les liste.
alter table public.projects add column if not exists commands jsonb;

-- Quatre demandes de plus : ajouter une note, agir sur un enchaînement,
-- renommer une conversation, lancer une commande déclarée (le connecteur
-- vocal, `functions/voice`).
alter table public.requests drop constraint if exists requests_kind_check;
alter table public.requests add constraint requests_kind_check
  check (kind in ('message', 'task', 'note', 'chain', 'rename', 'command', 'archive', 'unarchive'));
