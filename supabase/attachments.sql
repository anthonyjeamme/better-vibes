-- Les images envoyées depuis le téléphone.
--
-- À coller dans le SQL Editor de Supabase, une fois, après `schema.sql`.
-- Rejouable.
--
-- Un seau privé : rien n'y est lisible par un lien. Chaque compte n'écrit et
-- ne lit que dans son dossier, qui porte son identifiant : `<user_id>/…`.
--
-- Le passage est court : le téléphone dépose l'image, le poste la télécharge
-- dans le dépôt du projet (`.better-vibes/attachments/`), puis l'efface ici.

insert into storage.buckets (id, name, public)
values ('attachments', 'attachments', false)
on conflict (id) do nothing;

drop policy if exists "attachments: select own" on storage.objects;
drop policy if exists "attachments: insert own" on storage.objects;
drop policy if exists "attachments: delete own" on storage.objects;

create policy "attachments: select own" on storage.objects for select to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "attachments: insert own" on storage.objects for insert to authenticated
  with check (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
create policy "attachments: delete own" on storage.objects for delete to authenticated
  using (bucket_id = 'attachments' and (storage.foldername(name))[1] = (select auth.uid())::text);
