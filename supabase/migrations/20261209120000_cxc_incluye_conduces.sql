-- Cuentas por cobrar: incluir los conduces a crédito (facturas.estado = 'CONDUCE'), con tipo_documento 'Conduce'.
do $$
declare v text;
begin
  v := pg_get_viewdef('myappdb.cxc_facturas'::regclass, true);
  v := replace(v, '''PROFORMA''::text]', '''PROFORMA''::text, ''CONDUCE''::text]');
  v := replace(v, '''Factura''::text AS tipo_documento', 'CASE WHEN f.estado = ''CONDUCE''::text THEN ''Conduce''::text ELSE ''Factura''::text END AS tipo_documento');
  execute 'create or replace view myappdb.cxc_facturas with (security_invoker = true) as ' || v;
end $$;
