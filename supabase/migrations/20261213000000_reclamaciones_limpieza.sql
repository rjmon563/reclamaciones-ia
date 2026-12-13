-- Borrado automático a los 3 meses (aviso legal, «Conservación»).
-- Crea el secreto que protege la función reclamaciones-limpieza y la tarea diaria que la llama.

-- 1) Secreto aleatorio en el Vault (no está en el código).
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'reclamaciones_limpieza_token',
  'Token de la función reclamaciones-limpieza')
where not exists (select 1 from vault.secrets where name = 'reclamaciones_limpieza_token');

-- 2) Lectura del secreto, solo para la función (service_role).
create or replace function public.reclamaciones_limpieza_token()
returns text language sql security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'reclamaciones_limpieza_token' limit 1;
$$;
revoke all on function public.reclamaciones_limpieza_token() from public, anon, authenticated;
grant execute on function public.reclamaciones_limpieza_token() to service_role;

-- 3) Tarea diaria a las 03:30 UTC (04:30 en Madrid en invierno, 05:30 en verano).
select cron.unschedule('reclamaciones-limpieza-diaria')
where exists (select 1 from cron.job where jobname = 'reclamaciones-limpieza-diaria');

select cron.schedule('reclamaciones-limpieza-diaria', '30 3 * * *', $$
  select net.http_post(
    url := 'https://ndmabpncdembjnzfeisq.supabase.co/functions/v1/reclamaciones-limpieza',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-limpieza-token', (select decrypted_secret from vault.decrypted_secrets where name = 'reclamaciones_limpieza_token' limit 1)
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);
