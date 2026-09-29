-- Le fil d'une conversation, lisible depuis le téléphone.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql`.
-- Rejouable. Les règles RLS de `conversations` couvrent déjà ces colonnes.
--
-- `transcript` : les derniers messages échangés, l'humain et l'agent, sans les
--   outils — `[{ "k": "user" | "agent", "t": "…", "phone"?: true }]`.
-- `activity`   : pendant un tour, les derniers outils de l'agent —
--   `[{ "title": "…", "done": false }]`, vide entre deux tours.

alter table public.conversations add column if not exists transcript jsonb;
alter table public.conversations add column if not exists activity jsonb;
