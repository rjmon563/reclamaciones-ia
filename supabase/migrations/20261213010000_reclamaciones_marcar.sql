-- Clave para firmar los enlaces «Marcar como caso en trámite» de los correos internos.
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'reclamaciones_marcar_clave',
  'Clave HMAC de los enlaces de reclamaciones-marcar')
where not exists (select 1 from vault.secrets where name = 'reclamaciones_marcar_clave');

create or replace function public.reclamaciones_marcar_clave()
returns text language sql security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'reclamaciones_marcar_clave' limit 1;
$$;
revoke all on function public.reclamaciones_marcar_clave() from public, anon, authenticated;
grant execute on function public.reclamaciones_marcar_clave() to service_role;
