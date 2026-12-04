create or replace function public.listar_call_center_jornada(p_jornada uuid)
returns table (
  agendamiento_id uuid,
  paciente_id uuid,
  jornada_id uuid,
  brigada_id uuid,
  numero_volante text,
  valor_consulta numeric,
  abono numeric,
  saldo_pendiente numeric,
  estado text,
  observaciones text,
  created_at timestamptz,
  paciente_nombre text,
  paciente_identificacion text,
  paciente_celular text,
  jornada_nombre text,
  jornada_fecha date,
  jornada_lugar text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not public.tiene_permiso('call_center.ver') then
    raise exception 'No autorizado para consultar Call Center' using errcode = '42501';
  end if;

  return query
  select
    a.id,
    a.paciente_id,
    a.jornada_id,
    a.brigada_id,
    a.numero_volante,
    a.valor_consulta,
    a.abono,
    a.saldo_pendiente,
    a.estado,
    a.observaciones,
    a.created_at,
    p.nombre_completo,
    p.numero_identificacion,
    p.celular_principal,
    j.nombre,
    j.fecha_brigada,
    j.lugar
  from public.agendamientos a
  join public.pacientes p on p.id = a.paciente_id
  join public.jornadas j on j.id = a.jornada_id
  where a.jornada_id = p_jornada
    and a.activo = true
    and a.estado <> 'cumplida'
    and p.activo = true
    and p.eliminado = false
    and j.activo = true
    and j.eliminado = false
    and j.estado in ('abierta', 'inactiva')
  order by a.created_at;
end;
$$;

revoke all on function public.listar_call_center_jornada(uuid) from public;
revoke all on function public.listar_call_center_jornada(uuid) from anon;
grant execute on function public.listar_call_center_jornada(uuid) to authenticated;

comment on function public.listar_call_center_jornada(uuid) is
  'Entrega al Call Center únicamente los datos mínimos del paciente de una jornada abierta o inactiva.';
