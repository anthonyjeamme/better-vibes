-- L'activité d'un tour en direct, sans écrire dans la base.
--
-- À coller dans le SQL Editor de Supabase. Rejouable.
--
-- Pendant un tour, le poste disait au téléphone les derniers outils de l'agent
-- en réécrivant `conversations.activity` toutes les trois secondes. Chaque
-- écriture partait en Realtime avec la ligne entière, fil compris : des
-- centaines de milliers de messages lourds par mois.
--
-- Elle passe maintenant par un Broadcast Realtime privé, un canal par projet :
-- `activity:<id du projet>`. Rien n'est écrit, et le message ne porte que les
-- étapes. Ces règles disent qui entend et qui parle :
--
--   - entendre : qui voit le projet (la règle de `projects`, `my_level`) ;
--   - parler : le compte du poste qui porte le projet.
--
-- Sans ces règles, un canal privé refuse tout le monde : le téléphone ne voit
-- simplement pas l'activité en direct, et le reste marche.

drop policy if exists "activity: listen" on realtime.messages;
create policy "activity: listen" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'activity:%'
    and exists (
      select 1 from public.projects p
       where p.id::text = split_part((select realtime.topic()), ':', 2)
    )
  );

drop policy if exists "activity: speak" on realtime.messages;
create policy "activity: speak" on realtime.messages
  for insert to authenticated
  with check (
    realtime.messages.extension = 'broadcast'
    and (select realtime.topic()) like 'activity:%'
    and exists (
      select 1 from public.projects p
       where p.id::text = split_part((select realtime.topic()), ':', 2)
         and p.user_id = (select auth.uid())
    )
  );
