-- Le modèle et l'effort d'une conversation, choisis depuis le téléphone.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql`.
-- Rejouable. Les règles RLS de `conversations` couvrent déjà cette colonne.
--
-- `config` : ce que l'agent propose et ce qui est en place, tel que le poste
--   le publie — `[{ "id": "model" | "effort", "name", "currentValue",
--   "options": [{ "value", "name" }] }]`. Le choix, lui, voyage avec le
--   message, dans `requests.payload.config`.

alter table public.conversations add column if not exists config jsonb;
