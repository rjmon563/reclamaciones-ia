-- Límite de envíos: la fecha de cada envío la pone siempre el servidor.
-- Sustituye a la función de 20261128000000_reclamaciones_limite_envios.sql;
-- solo añade la línea «new.created_at := now();». Los triggers no cambian.

create or replace function public.reclamaciones_limitar_envios()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  por_email int;
  total int;
begin
  new.created_at := now();
  execute format(
    'select count(*) from %I where lower(email) = lower($1) and created_at > now() - interval ''1 hour''',
    TG_TABLE_NAME) into por_email using new.email;
  if por_email >= 3 then
    raise exception 'limite_envios: demasiados envíos desde este correo' using errcode = 'P0001';
  end if;

  execute format(
    'select count(*) from %I where created_at > now() - interval ''10 minutes''',
    TG_TABLE_NAME) into total;
  if total >= 20 then
    raise exception 'limite_envios: demasiados envíos en poco tiempo' using errcode = 'P0001';
  end if;

  return new;
end;
$$;
