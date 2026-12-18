-- "Envío por confirmar" sin operationId (el servicio de firma no respondió):
-- pasados 5 minutos se puede reenviar con el mismo e-NCF.
-- Datos: 29 facturas (GABANA y Bella Real) que quedaron así desde el 30-nov se marcaron como Error para poder reenviarlas.
do $$
declare d text; o text;
begin
  select pg_get_functiondef('myappdb.reservar_operacion_ecf(text,bigint,integer,integer,text,text,text)'::regprocedure) into d;
  o := 'if v_op.status=''ERROR'' and (v_proforma or coalesce(v_op.resultado->>''dgii_track_id'','''')='''') then';
  d := replace(d, o,
    'if (v_op.status=''ERROR'' and (v_proforma or coalesce(v_op.resultado->>''dgii_track_id'','''')=''''))'
    || ' or (v_op.status=''ENVIO_INCIERTO'' and v_op.operation_id is null and v_op.actualizado_en < clock_timestamp() - interval ''5 minutes'') then');
  execute d;
end $$;

-- 2026-12-01 (2): el reintento con el mismo e-NCF solo aplica si la factura conserva su e-NCF.
-- Si el usuario usó "Eliminar e-CF" (ncf vacío), se reserva un e-NCF nuevo.
do $$
declare d text; o text;
begin
  select pg_get_functiondef('myappdb.reservar_operacion_ecf(text,bigint,integer,integer,text,text,text)'::regprocedure) into d;
  o := 'if (v_op.status=''ERROR'' and (v_proforma or coalesce(v_op.resultado->>''dgii_track_id'','''')=''''))'
    || ' or (v_op.status=''ENVIO_INCIERTO'' and v_op.operation_id is null and v_op.actualizado_en < clock_timestamp() - interval ''5 minutes'') then';
  d := replace(d, o,
    'if (v_proforma or nullif(v_doc->>v_columna,'''') is not null) and ((v_op.status=''ERROR'' and (v_proforma or coalesce(v_op.resultado->>''dgii_track_id'','''')=''''))'
    || ' or (v_op.status=''ENVIO_INCIERTO'' and v_op.operation_id is null and v_op.actualizado_en < clock_timestamp() - interval ''5 minutes'')) then');
  execute d;
end $$;
-- Datos: Bella Real 20260500269 (E320000000051) y 20260500271 (E320000000052) rechazadas por la DGII; se les quitó el e-NCF para enviarlas con uno nuevo.
