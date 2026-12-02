begin;

create or replace function public.buscar_consultas_pendientes(
  p_busqueda text default null,
  p_limite integer default 25
)
returns table(
  agendamiento_id uuid,
  paciente_id uuid,
  jornada_id uuid,
  brigada_id uuid,
  paciente_nombre text,
  paciente_identificacion text,
  paciente_celular text,
  jornada_nombre text,
  jornada_fecha date,
  jornada_estado text,
  total_resultados bigint
)
language sql
stable
security invoker
set search_path = ''
as $$
  with pendientes as (
    select
      a.id as agendamiento_id,
      a.paciente_id,
      a.jornada_id,
      a.brigada_id,
      p.nombre_completo as paciente_nombre,
      p.numero_identificacion as paciente_identificacion,
      p.celular_principal as paciente_celular,
      j.nombre as jornada_nombre,
      j.fecha_brigada as jornada_fecha,
      j.estado as jornada_estado,
      a.updated_at
    from public.agendamientos a
    join public.pacientes p on p.id = a.paciente_id
    join public.jornadas j on j.id = a.jornada_id
    where a.activo = true
      and a.estado = 'cumplida'
      and p.activo = true
      and p.deleted_at is null
      and j.activo = true
      and coalesce(j.eliminado,false) = false
      and j.estado in ('abierta','inactiva')
      and not exists (
        select 1
        from public.consultas_optometricas c
        where c.agendamiento_id = a.id
      )
      and (
        nullif(btrim(p_busqueda),'') is null
        or (
          btrim(p_busqueda) ~ '^[0-9]+$'
          and (
            p.numero_identificacion = btrim(p_busqueda)
            or p.celular_principal = btrim(p_busqueda)
            or p.celular_alternativo = btrim(p_busqueda)
          )
        )
        or (
          btrim(p_busqueda) !~ '^[0-9]+$'
          and p.nombre_completo ilike '%' || btrim(p_busqueda) || '%'
        )
      )
  )
  select
    x.agendamiento_id,x.paciente_id,x.jornada_id,x.brigada_id,
    x.paciente_nombre,x.paciente_identificacion,x.paciente_celular,
    x.jornada_nombre,x.jornada_fecha,x.jornada_estado,
    count(*) over() as total_resultados
  from pendientes x
  order by x.updated_at desc
  limit least(greatest(coalesce(p_limite,25),1),25);
$$;

revoke all on function public.buscar_consultas_pendientes(text,integer) from public;
grant execute on function public.buscar_consultas_pendientes(text,integer) to authenticated;

commit;
