-- Le ménage planifié : ce qui a fini de servir ne reste pas dans la base.
--
-- À coller dans le SQL Editor de Supabase. Rejouable.
--
-- `requests` et `asks` sont des boîtes aux lettres : le poste efface ce qu'il a
-- traité, mais une demande échouée, une réponse arrivée pendant une coupure ou
-- un poste disparu laissent des lignes derrière eux. Une fois par jour, à 3 h
-- UTC, on retire :
--
--   - les demandes finies (`done`, `failed`) de plus de 7 jours ;
--   - les demandes encore en attente de plus de 30 jours : leur poste ne
--     reviendra pas les chercher ;
--   - les questions **répondues** de plus de 7 jours.
--
-- Une question sans réponse n'est jamais effacée ici : un plan peut attendre
-- l'humain sans limite de durée.
--
-- `pg_cron` garde lui-même une ligne par exécution (`cron.job_run_details`) :
-- elle est purgée du même geste, sans quoi le ménage remplirait sa propre table.

create extension if not exists pg_cron;

create or replace function public.purge_mailboxes()
returns void
language sql
security definer
set search_path = ''
as $$
  delete from public.requests
   where (status <> 'pending' and created_at < now() - interval '7 days')
      or (status = 'pending' and created_at < now() - interval '30 days');
  delete from public.asks
   where answer is not null and created_at < now() - interval '7 days';
  delete from cron.job_run_details
   where end_time < now() - interval '7 days';
$$;

revoke all on function public.purge_mailboxes() from public, anon, authenticated;

select cron.unschedule(jobid) from cron.job where jobname = 'better-vibes-purge';
select cron.schedule('better-vibes-purge', '0 3 * * *', 'select public.purge_mailboxes()');
