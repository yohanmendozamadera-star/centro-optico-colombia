begin;

-- El vencimiento mensual pasa al día 7 y el acceso se mantiene activo
-- durante todo ese día. La restricción se procesa a partir del día 8.
update public.configuracion_suscripcion
set dia_vencimiento = 7,
    dias_gracia = 0,
    estado = 'activa',
    updated_at = now()
where id = true;

-- Se conserva la referencia del enlace anterior, que expiró con el
-- calendario previo, antes de preparar un enlace con el nuevo vencimiento.
alter table public.cobros_suscripcion
  add column if not exists bold_link_anterior text,
  add column if not exists bold_referencia_anterior text;

update public.cobros_suscripcion
set fecha_vencimiento = date '2026-12-07',
    estado = 'pendiente',
    bold_link_anterior = coalesce(bold_link_anterior, bold_link),
    bold_referencia_anterior = coalesce(bold_referencia_anterior, bold_referencia),
    bold_link = null,
    bold_referencia = null,
    updated_at = now()
where referencia = 'SUB-2026-11'
  and estado <> 'pagado';

-- Continúan los recordatorios cada dos días. Si el pago no se confirma
-- hasta finalizar el día 7, el proceso diario restringirá el acceso el 8.
insert into public.notificaciones_suscripcion(cobro_id,tipo,fecha_programada)
select c.id,n.tipo,n.fecha
from public.cobros_suscripcion c
cross join (values
  ('recordatorio'::text,date '2026-12-03'),
  ('recordatorio'::text,date '2026-12-05'),
  ('recordatorio'::text,date '2026-12-07'),
  ('restriccion'::text,date '2026-12-08')
) as n(tipo,fecha)
where c.referencia = 'SUB-2026-11'
on conflict(cobro_id,tipo,fecha_programada) do nothing;

commit;
