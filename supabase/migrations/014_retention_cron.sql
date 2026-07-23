-- ════════════════════════════════════════════════════════════════════
-- 014 — Schedule the daily retention sweep (Spec §6.5, §12.4).
--
-- Invokes the `retention-sweep` edge function once a day via pg_net. The
-- function URL and service key are operator-provided settings (do NOT embed
-- secrets in migrations). Set them once on the project, e.g.:
--
--   ALTER DATABASE postgres SET app.functions_base_url = 'https://<ref>.supabase.co/functions/v1';
--   -- store the service key in Vault and read it in the job, or set a GUC.
--
-- This whole migration is wrapped in a guarded DO block: on a database without
-- pg_cron / pg_net (e.g. the local validate-migrations.sh harness) it emits a
-- NOTICE and is a no-op, so the chain still applies cleanly.
-- ════════════════════════════════════════════════════════════════════

DO $$
DECLARE
  v_base TEXT := current_setting('app.functions_base_url', true);
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_cron;
  CREATE EXTENSION IF NOT EXISTS pg_net;

  -- Idempotent: drop any prior schedule before recreating.
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'murph-retention-sweep') THEN
    PERFORM cron.unschedule('murph-retention-sweep');
  END IF;

  IF v_base IS NULL THEN
    RAISE NOTICE 'app.functions_base_url not set — schedule retention-sweep manually (see migration header / DEPLOY).';
    RETURN;
  END IF;

  -- Daily at 04:00 UTC. The job reads the service key from Vault at call time.
  PERFORM cron.schedule(
    'murph-retention-sweep', '0 4 * * *',
    format($job$
      SELECT net.http_post(
        url := %L,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'service_role_key')
        ),
        body := '{}'::jsonb
      );
    $job$, v_base || '/retention-sweep')
  );
  RAISE NOTICE 'Scheduled murph-retention-sweep (daily 04:00 UTC).';
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Skipping pg_cron schedule (%) — set up retention-sweep manually (see DEPLOY).', SQLERRM;
END $$;
