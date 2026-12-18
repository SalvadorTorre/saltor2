-- Los totales de órdenes de venta y facturas se calculan en la base de datos
-- con las líneas de detalle (ya no se confía en el total enviado por la pantalla).
-- Motivo: orden 20260500424 / factura 20260500430 quedaron con total 10,600
-- y solo 4,400 en productos.

CREATE OR REPLACE FUNCTION myappdb.crear_orden_venta(p_orden jsonb, p_detalles jsonb)
 RETURNS TABLE(id bigint, numero_orden text)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_empresa integer := private.current_empresa_id();
  v_sucursal smallint := private.current_sucursal_id();
  v_usuario integer;
  v_usuario_nombre text;
  v_orden_id bigint;
  v_numero text;
begin
  if v_empresa is null or v_sucursal is null then
    raise exception 'No se encontró una empresa y sucursal activas.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_detalles) <> 'array' or jsonb_array_length(p_detalles) = 0 then
    raise exception 'Agrega al menos un producto a la orden de venta.' using errcode = '22023';
  end if;

  select u.codusuario, u.nombre_completo into v_usuario, v_usuario_nombre
  from myappdb.usuarios u
  where u.auth_usuario_id = (select auth.uid()) and u.empresa_id = v_empresa and u.estado = 'Activo';

  v_numero := private.siguiente_numero_orden_venta_usuario();

  insert into myappdb.ordenventa (
    numero_orden, cliente_id, cliente_nombre, cliente_rnc, cliente_telefono,
    cliente_correo, cliente_direccion, cliente_ciudad, fecha_orden,
    condicion_pago, forma_pago_codigo, notas, subtotal, itbis, total,
    idempres, idsucursal, usuario_id, usuario_nombre
  ) values (
    v_numero, nullif(p_orden ->> 'customerId', '')::integer,
    coalesce(nullif(trim(p_orden ->> 'customerName'), ''), 'Cliente contado'),
    nullif(trim(p_orden ->> 'rnc'), ''), nullif(trim(p_orden ->> 'customerPhone'), ''),
    nullif(trim(p_orden ->> 'customerEmail'), ''), nullif(trim(p_orden ->> 'customerAddress'), ''),
    nullif(trim(p_orden ->> 'customerCity'), ''),
    coalesce(nullif(p_orden ->> 'invoiceDate', '')::date, current_date),
    case when p_orden ->> 'paymentMethod' = 'Credito' then 'Credito' else 'Contado' end,
    nullif(p_orden ->> 'paymentMethodCode', '')::smallint, nullif(trim(p_orden ->> 'notes'), ''),
    (round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2) - round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2)), round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2),
    round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2), v_empresa, v_sucursal, v_usuario, v_usuario_nombre
  ) returning ordenventa.id into v_orden_id;

  insert into myappdb.ordenventa_detalle (
    ordenventa_id, producto_id, codigo_producto, descripcion, cantidad,
    precio_unitario, tasa_itbis, monto_itbis, total_linea,
    descuento_porcentaje, descuento_monto, precio_original
  )
  select v_orden_id, nullif(item ->> 'productId', '')::integer,
    nullif(trim(item ->> 'productCode'), ''), coalesce(nullif(trim(item ->> 'description'), ''), 'Producto'),
    coalesce((item ->> 'quantity')::numeric, 0), coalesce((item ->> 'unitPrice')::numeric, 0),
    coalesce((item ->> 'taxRate')::numeric, 0), coalesce((item ->> 'taxAmount')::numeric, 0),
    coalesce((item ->> 'lineTotal')::numeric, 0),
    coalesce(nullif(item ->> 'discountPercent', '')::numeric, 0),
    coalesce(nullif(item ->> 'discountAmount', '')::numeric, 0),
    coalesce(nullif(item ->> 'originalPrice', '')::numeric, (item ->> 'unitPrice')::numeric)
  from jsonb_array_elements(p_detalles) as item;

  return query select v_orden_id, v_numero;
end;
$function$;

CREATE OR REPLACE FUNCTION myappdb.crear_factura(p_factura jsonb, p_detalles jsonb)
 RETURNS TABLE(id bigint, numero_factura text)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  nueva_factura_id bigint;
  nuevo_numero_factura text;
  empresa_usuario_id integer;
  sucursal_usuario_id bigint;
  detalle jsonb;
  producto_id_linea integer;
  producto_inventario_linea integer;
  productos_inventario integer[] := '{}';
  costos_inventario numeric[] := '{}';
  costo_inventario_linea numeric;
  usuario_factura_id integer;
  usuario_factura_nombre text;
  cantidad_linea numeric;
  precio_linea numeric;
  costo_producto numeric;
  precio_minimo_producto numeric;
  precio_mayor_producto numeric;
  cantidad_minima_venta_producto numeric;
  cantidad_minima_mayor_producto numeric;
  venta_mayor_producto text;
  estado_producto text;
  exento_itbis_producto boolean;
  tasa_itbis_producto numeric;
  es_regimen_especial boolean := left(ltrim(coalesce(p_factura ->> 'ncfType', '')), 2) = '44';
begin
  perform set_config('saltor.mov_tipo', 'Venta', true);
  -- Empresas con Facturación solo de consulta: las facturas solo se crean desde una orden de venta (Caja).
  if exists (select 1 from myappdb.empresas e where e.id = private.current_empresa_id() and e.facturacion_solo_consulta)
     and not private.factura_desde_orden(p_factura) then
    raise exception 'En esta empresa Facturación es solo de consulta. Las facturas se crean desde Caja → Facturar órdenes.' using errcode = '42501';
  end if;

  if jsonb_array_length(coalesce(p_detalles, '[]'::jsonb)) = 0 then
    raise exception 'La factura debe incluir al menos un producto.';
  end if;

  select u.empresa_id, u.sucursal_id, u.codusuario, u.nombre_completo
  into empresa_usuario_id, sucursal_usuario_id, usuario_factura_id, usuario_factura_nombre
  from myappdb.usuarios as u
  where u.auth_usuario_id = (select auth.uid()) and u.estado = 'Activo';

  if not found then
    raise exception 'No se encontró un usuario activo para asignar empresa y sucursal a la factura.' using errcode = '42501';
  end if;

  if not exists (
    select 1 from myappdb.sucursales as s
    where s.idsucursal = sucursal_usuario_id and s.idempresa = empresa_usuario_id and s.estado = 'Activa'
  ) then
    raise exception 'La sucursal asignada al usuario no está activa o no pertenece a su empresa.' using errcode = '23503';
  end if;

  for detalle in select value from jsonb_array_elements(p_detalles)
  loop
    producto_id_linea := nullif(detalle ->> 'productId', '')::integer;
    cantidad_linea := coalesce((detalle ->> 'quantity')::numeric, 0);
    precio_linea := coalesce((detalle ->> 'unitPrice')::numeric, 0);
    if producto_id_linea is null or cantidad_linea <= 0 then
      raise exception 'Cada línea debe tener un producto y una cantidad mayor que cero.' using errcode = '22023';
    end if;

    select p.costo, p.precio_minimo, p.precio_mayor, p.cantidadminventa,
      p.cantidadxmayor, upper(trim(coalesce(p.ventaxmayor, ''))), p.estado, p.exento_itbis, p.valor_impuesto
    into costo_producto, precio_minimo_producto, precio_mayor_producto, cantidad_minima_venta_producto,
      cantidad_minima_mayor_producto, venta_mayor_producto, estado_producto, exento_itbis_producto, tasa_itbis_producto
    from myappdb.products as p where p.id = producto_id_linea for update;

    if not found or estado_producto = 'Inactivo' then
      raise exception 'El producto seleccionado no está disponible para venta.' using errcode = '23503';
    end if;
    if cantidad_linea < cantidad_minima_venta_producto then
      raise exception 'La cantidad para este producto es menor que la cantidad mínima de venta (%).', cantidad_minima_venta_producto using errcode = '22023';
    end if;

    if es_regimen_especial and not coalesce(exento_itbis_producto, false) and coalesce(tasa_itbis_producto, 0) > 0 then
      costo_producto := costo_producto / (1 + tasa_itbis_producto / 100);
      precio_minimo_producto := precio_minimo_producto / (1 + tasa_itbis_producto / 100);
      precio_mayor_producto := precio_mayor_producto / (1 + tasa_itbis_producto / 100);
    end if;

    if precio_linea <= costo_producto then
      raise exception 'El precio de venta debe ser mayor que el costo del producto.' using errcode = '22023';
    end if;
    if venta_mayor_producto = 'S' and cantidad_minima_mayor_producto > 0 and precio_mayor_producto > 0
      and cantidad_linea >= cantidad_minima_mayor_producto then
      if precio_linea < precio_mayor_producto then
        raise exception 'La cantidad aplica para venta al por mayor y requiere el precio mayor configurado.' using errcode = '22023';
      end if;
    elsif private.factura_desde_orden(p_factura) then
      null; -- orden de venta: el precio ya se validó al crear la orden
    elsif coalesce(p_factura ->> 'ncfType', '') ~ '(^|\D)31(\D|$)' then
      if precio_linea < precio_minimo_producto - 0.005 then
        raise exception 'El precio de venta no puede ser menor que el precio mínimo configurado (crédito fiscal E31).' using errcode = '22023';
      end if;
    elsif precio_linea < precio_minimo_producto * coalesce((select coalesce(nullif(px.precioespecial, 0), px.precio_minimo) / nullif(px.precio_minimo, 0)
                                                         from myappdb.products px where px.id = producto_id_linea), 1) - 0.005 then
      raise exception 'El precio de venta no puede ser menor que el precio especial configurado.' using errcode = '22023';
    end if;

    producto_inventario_linea := private.producto_para_inventario(producto_id_linea);
    productos_inventario := productos_inventario || producto_inventario_linea;
    select coalesce(p.costo, 0) into costo_inventario_linea from myappdb.products as p where p.id = producto_inventario_linea;
    costos_inventario := costos_inventario || coalesce(costo_inventario_linea, 0);

    update myappdb.products as p
    set existencia = p.existencia - cantidad_linea,
        estado = case when p.existencia - cantidad_linea <= 0 then 'Agotado' else p.estado end
    where p.id = producto_inventario_linea;
  end loop;

  nuevo_numero_factura := private.siguiente_numero_factura_usuario();

  insert into myappdb.facturas (
    numero_factura, idempres, idsucursal, cliente_id, cliente_nombre,
    cliente_rnc, cliente_telefono, cliente_correo, cliente_direccion, cliente_ciudad,
    fecha_factura, tipo_ncf, ncf, condicion_pago, notas, subtotal, itbis, total,
    usuario_id, usuario_nombre
  ) values (
    nuevo_numero_factura, empresa_usuario_id, sucursal_usuario_id,
    nullif(p_factura ->> 'customerId', '')::integer, p_factura ->> 'customerName',
    nullif(p_factura ->> 'rnc', ''), nullif(p_factura ->> 'customerPhone', ''),
    nullif(p_factura ->> 'customerEmail', ''), nullif(p_factura ->> 'customerAddress', ''),
    nullif(p_factura ->> 'customerCity', ''), (p_factura ->> 'invoiceDate')::date,
    nullif(p_factura ->> 'ncfType', ''), nullif(p_factura ->> 'ncf', ''),
    coalesce(nullif(p_factura ->> 'paymentMethod', ''), 'Contado'), nullif(p_factura ->> 'notes', ''),
    (round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2) - round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2)), round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2),
    round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2),
    usuario_factura_id, usuario_factura_nombre
  ) returning facturas.id, facturas.numero_factura into nueva_factura_id, nuevo_numero_factura;

  insert into myappdb.factura_detalles (
    factura_id, producto_id, producto_inventario_id, costo_unitario, codigo_producto, descripcion, cantidad,
    precio_unitario, tasa_itbis, monto_itbis, total_linea
  ) select
    nueva_factura_id, nullif(linea.valor ->> 'productId', '')::integer, productos_inventario[linea.n], costos_inventario[linea.n],
    nullif(linea.valor ->> 'productCode', ''), linea.valor ->> 'description',
    (linea.valor ->> 'quantity')::numeric, (linea.valor ->> 'unitPrice')::numeric,
    coalesce((linea.valor ->> 'taxRate')::numeric, 0), coalesce((linea.valor ->> 'taxAmount')::numeric, 0),
    (linea.valor ->> 'lineTotal')::numeric
  from jsonb_array_elements(p_detalles) with ordinality as linea(valor, n);

  perform private.etiquetar_movimientos_factura(nueva_factura_id, nuevo_numero_factura);
  return query select nueva_factura_id, nuevo_numero_factura;
end;
$function$;

CREATE OR REPLACE FUNCTION myappdb.actualizar_factura(p_factura_id bigint, p_factura jsonb, p_detalles jsonb)
 RETURNS TABLE(id bigint, numero_factura text)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  empresa_usuario_id integer;
  sucursal_usuario_id bigint;
  factura_estado text;
  factura_dgii_estado text;
  detalle_anterior record;
  detalle jsonb;
  producto_id_linea integer;
  producto_inventario_linea integer;
  productos_inventario integer[] := '{}';
  costos_inventario numeric[] := '{}';
  costo_inventario_linea numeric;
  cantidad_linea numeric;
  precio_linea numeric;
  existencia_producto numeric;
  costo_producto numeric;
  precio_minimo_producto numeric;
  precio_mayor_producto numeric;
  cantidad_minima_venta_producto numeric;
  cantidad_minima_mayor_producto numeric;
  venta_mayor_producto text;
  estado_producto text;
  numero_existente text;
begin
  perform set_config('saltor.mov_tipo', 'Edición de factura', true);
  perform set_config('saltor.mov_ref', p_factura_id::text, true);

  if jsonb_array_length(coalesce(p_detalles, '[]'::jsonb)) = 0 then
    raise exception 'La factura debe incluir al menos un producto.' using errcode = '22023';
  end if;

  select empresa_id, sucursal_id into empresa_usuario_id, sucursal_usuario_id
  from myappdb.usuarios
  where auth_usuario_id = (select auth.uid()) and estado = 'Activo';

  select f.estado, f.dgii_estado, f.numero_factura
  into factura_estado, factura_dgii_estado, numero_existente
  from myappdb.facturas as f
  where f.id = p_factura_id and f.idempres = empresa_usuario_id and f.idsucursal = sucursal_usuario_id
  for update;

  if not found then
    raise exception 'No se encontró la factura para la empresa y sucursal del usuario.' using errcode = '42501';
  end if;
  if factura_estado = 'Anulada' then
    raise exception 'No se puede editar una factura anulada.' using errcode = '22023';
  end if;
  if factura_dgii_estado in ('Enviado', 'Aceptado') then
    raise exception 'No se puede editar una factura ya enviada o aceptada por DGII.' using errcode = '22023';
  end if;

  -- Repone el inventario en el mismo producto del que se rebajó.
  for detalle_anterior in
    select coalesce(d.producto_inventario_id, d.producto_id) as producto_id, d.cantidad
    from myappdb.factura_detalles as d where d.factura_id = p_factura_id
  loop
    update myappdb.products as p
    set existencia = p.existencia + detalle_anterior.cantidad,
        estado = case when p.estado = 'Agotado' then 'Activo' else p.estado end
    where p.id = detalle_anterior.producto_id;
  end loop;

  for detalle in select value from jsonb_array_elements(p_detalles)
  loop
    producto_id_linea := nullif(detalle ->> 'productId', '')::integer;
    cantidad_linea := coalesce((detalle ->> 'quantity')::numeric, 0);
    precio_linea := coalesce((detalle ->> 'unitPrice')::numeric, 0);
    if producto_id_linea is null or cantidad_linea <= 0 then
      raise exception 'Cada línea debe tener un producto y una cantidad mayor que cero.' using errcode = '22023';
    end if;

    select p.existencia, p.costo, p.precio_minimo, p.precio_mayor,
      p.cantidadminventa, p.cantidadxmayor, upper(trim(coalesce(p.ventaxmayor, ''))), p.estado
    into existencia_producto, costo_producto, precio_minimo_producto, precio_mayor_producto,
      cantidad_minima_venta_producto, cantidad_minima_mayor_producto, venta_mayor_producto, estado_producto
    from myappdb.products as p where p.id = producto_id_linea for update;

    if not found or estado_producto = 'Inactivo' then
      raise exception 'El producto seleccionado no está disponible para venta.' using errcode = '23503';
    end if;
    if cantidad_linea < cantidad_minima_venta_producto or precio_linea <= costo_producto then
      raise exception 'La línea no cumple con la cantidad mínima o el precio de venta permitido.' using errcode = '22023';
    end if;
    if venta_mayor_producto = 'S' and cantidad_minima_mayor_producto > 0 and precio_mayor_producto > 0
      and cantidad_linea >= cantidad_minima_mayor_producto then
      if precio_linea < precio_mayor_producto then
        raise exception 'La venta al por mayor requiere el precio mayor configurado.' using errcode = '22023';
      end if;
    elsif coalesce(p_factura ->> 'ncfType', '') ~ '(^|\D)31(\D|$)' then
      if precio_linea < precio_minimo_producto - 0.005 then
        raise exception 'El precio de venta no puede ser menor que el precio mínimo configurado (crédito fiscal E31).' using errcode = '22023';
      end if;
    elsif precio_linea < precio_minimo_producto * coalesce((select coalesce(nullif(px.precioespecial, 0), px.precio_minimo) / nullif(px.precio_minimo, 0)
                                                         from myappdb.products px where px.id = producto_id_linea), 1) - 0.005 then
      raise exception 'El precio de venta no puede ser menor que el precio especial configurado.' using errcode = '22023';
    end if;

    producto_inventario_linea := private.producto_para_inventario(producto_id_linea);
    productos_inventario := productos_inventario || producto_inventario_linea;
    select coalesce(p.costo, 0) into costo_inventario_linea from myappdb.products as p where p.id = producto_inventario_linea;
    costos_inventario := costos_inventario || coalesce(costo_inventario_linea, 0);

    update myappdb.products as p
    set existencia = p.existencia - cantidad_linea,
        estado = case when p.existencia - cantidad_linea <= 0 then 'Agotado' else p.estado end
    where p.id = producto_inventario_linea;
  end loop;

  update myappdb.facturas as f
  set cliente_id = nullif(p_factura ->> 'customerId', '')::integer,
      cliente_nombre = p_factura ->> 'customerName', cliente_rnc = nullif(p_factura ->> 'rnc', ''),
      cliente_telefono = nullif(p_factura ->> 'customerPhone', ''), cliente_correo = nullif(p_factura ->> 'customerEmail', ''),
      cliente_direccion = nullif(p_factura ->> 'customerAddress', ''), cliente_ciudad = nullif(p_factura ->> 'customerCity', ''),
      fecha_factura = (p_factura ->> 'invoiceDate')::date, tipo_ncf = nullif(p_factura ->> 'ncfType', ''),
      ncf = nullif(p_factura ->> 'ncf', ''), condicion_pago = coalesce(nullif(p_factura ->> 'paymentMethod', ''), 'Contado'),
      notas = nullif(p_factura ->> 'notes', ''), subtotal = (round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2) - round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2)),
      itbis = round((select coalesce(sum(coalesce((x ->> 'taxAmount')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2), total = round((select coalesce(sum(coalesce((x ->> 'lineTotal')::numeric, 0)), 0) from jsonb_array_elements(p_detalles) x), 2),
      actualizado_en = now()
  where f.id = p_factura_id;

  delete from myappdb.factura_detalles where factura_id = p_factura_id;
  insert into myappdb.factura_detalles (factura_id, producto_id, producto_inventario_id, costo_unitario, codigo_producto, descripcion, cantidad, precio_unitario, tasa_itbis, monto_itbis, total_linea)
  select p_factura_id, nullif(linea.valor ->> 'productId', '')::integer, productos_inventario[linea.n], costos_inventario[linea.n],
    nullif(linea.valor ->> 'productCode', ''), linea.valor ->> 'description',
    (linea.valor ->> 'quantity')::numeric, (linea.valor ->> 'unitPrice')::numeric,
    coalesce((linea.valor ->> 'taxRate')::numeric, 0), coalesce((linea.valor ->> 'taxAmount')::numeric, 0),
    (linea.valor ->> 'lineTotal')::numeric
  from jsonb_array_elements(p_detalles) with ordinality as linea(valor, n);

  return query select p_factura_id, numero_existente;
end;
$function$;

-- Si cambia el detalle de una orden (agregar, editar o borrar una línea),
-- el encabezado se recalcula: subtotal, ITBIS, total y descuento.
CREATE OR REPLACE FUNCTION private.tg_ordenventa_total_descuento()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_id bigint := coalesce(new.ordenventa_id, old.ordenventa_id);
        v_total numeric; v_itbis numeric; v_desc numeric;
begin
  select round(coalesce(sum(d.total_linea), 0), 2), round(coalesce(sum(d.monto_itbis), 0), 2), coalesce(sum(d.descuento_monto), 0)
    into v_total, v_itbis, v_desc
    from myappdb.ordenventa_detalle d where d.ordenventa_id = v_id;
  update myappdb.ordenventa o
     set total_descuento = v_desc, total = v_total, itbis = v_itbis, subtotal = v_total - v_itbis
   where o.id = v_id
     and (o.total, o.itbis, o.subtotal, o.total_descuento) is distinct from (v_total, v_itbis, v_total - v_itbis, v_desc);
  return null;
end; $function$;
