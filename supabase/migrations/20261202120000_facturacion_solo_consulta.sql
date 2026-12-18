-- Facturación solo de consulta por empresa (Configuración → Otros). Activa en Bella Real (id 6).
-- crear_factura rechaza facturas directas en esas empresas; las que vienen de una orden de venta (Caja) siguen permitidas.
alter table myappdb.empresas add column if not exists facturacion_solo_consulta boolean not null default false;
update myappdb.empresas set facturacion_solo_consulta = true where id = 6;
do $$
declare d text; o text;
begin
  d := pg_get_functiondef('myappdb.crear_factura(jsonb,jsonb)'::regprocedure);
  o := 'perform set_config(''saltor.mov_tipo'', ''Venta'', true);';
  d := replace(d, o, o || E'\n  -- Empresas con Facturación solo de consulta: las facturas solo se crean desde una orden de venta (Caja).\n'
    || E'  if exists (select 1 from myappdb.empresas e where e.id = private.current_empresa_id() and e.facturacion_solo_consulta)\n'
    || E'     and not private.factura_desde_orden(p_factura) then\n'
    || E'    raise exception ''En esta empresa Facturación es solo de consulta. Las facturas se crean desde Caja → Facturar órdenes.'' using errcode = ''42501'';\n'
    || E'  end if;');
  execute d;
end $$;
