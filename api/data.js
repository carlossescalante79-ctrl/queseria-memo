import { neon } from '@neondatabase/serverless';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

const connectionString=process.env.STORAGE_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL;
if(!connectionString) throw new Error('No se encontró la conexión de Neon.');
const sql=neon(connectionString);
const num=v=>Number(v??0);
const validSupplierCost=v=>v===null||(Number.isFinite(v)&&v>=0&&v<=9999999999.99&&Math.abs(v*100-Math.round(v*100))<0.0001);

function businessToday(instant=new Date()){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Mexico_City',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(instant);
  const pick=type=>parts.find(p=>p.type===type).value;
  return pick('year')+'-'+pick('month')+'-'+pick('day');
}

function dateOnly(value){
  if(!value) return '';
  if(value instanceof Date && !Number.isNaN(value.getTime())){
    const y=value.getFullYear();
    const m=String(value.getMonth()+1).padStart(2,'0');
    const d=String(value.getDate()).padStart(2,'0');
    return `${y}-${m}-${d}`;
  }

  const raw=String(value).trim();
  const iso=raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if(iso) return iso[1];

  const parsed=new Date(value);
  if(!Number.isNaN(parsed.getTime())){
    const y=parsed.getFullYear();
    const m=String(parsed.getMonth()+1).padStart(2,'0');
    const d=String(parsed.getDate()).padStart(2,'0');
    return `${y}-${m}-${d}`;
  }

  return '';
}

async function getProviderPricing(){
  try{
    const prices=await sql`SELECT pp.provider_id,pp.product_id,pp.unit_cost
      FROM memo_provider_prices pp JOIN products p ON p.id=pp.product_id WHERE p.active=TRUE`;
    return {providerPricingReady:true,providerPrices:prices.map(p=>({
      providerId:Number(p.provider_id),productId:Number(p.product_id),cost:p.unit_cost===null?null:num(p.unit_cost)
    }))};
  }catch(e){
    // La migración pendiente no debe impedir cargar clientes, productos o ventas.
    if(e.code==='42P01')return {providerPricingReady:false,providerPrices:[]};
    throw e;
  }
}
async function correctionRevisions(){
  try{
    const rows=await sql`SELECT sale_id,COUNT(*) AS revision FROM memo_sale_correction_archive GROUP BY sale_id`;
    return new Map(rows.map(r=>[Number(r.sale_id),Number(r.revision)]));
  }catch(e){if(e.code==='42P01')return new Map();throw e;}
}
async function getData(){
  const [clients,products,providers,orders,orderItems,sales,saleItems,payments,providerPricing,revisions]=await Promise.all([
    sql`SELECT c.id,c.name,c.phone,c.route,COALESCE(to_jsonb(c)->>'address','') AS address FROM clients c ORDER BY c.name`,
    sql`SELECT p.id,p.code,p.name,p.sale_price,p.active,COALESCE(to_jsonb(p)->>'unit','KG') AS unit FROM products p WHERE p.active=TRUE ORDER BY p.name`,
    sql`SELECT id,name,phone FROM providers ORDER BY name`,
    sql`SELECT id,order_date,provider_id,provider_name,notes,total FROM orders ORDER BY order_date DESC,id DESC`,
    sql`SELECT i.id,i.order_id,i.product_id,i.product_name,i.quantity_kg,i.unit_cost,i.subtotal,COALESCE(to_jsonb(i)->>'unit','KG') AS unit,p.name AS catalog_name FROM order_items i LEFT JOIN products p ON p.id=i.product_id ORDER BY i.id`,
    sql`SELECT s.id,s.sale_date,s.client_id,s.client_name,s.payment_status,s.total,s.paid_amount,s.pending_amount,s.notes,COALESCE((to_jsonb(s)->>'is_opening_balance')::boolean,FALSE) AS is_opening_balance FROM sales s ORDER BY s.sale_date DESC,s.id DESC`,
    sql`SELECT i.id,i.sale_id,i.product_id,i.product_name,i.quantity,i.unit_price,i.subtotal,COALESCE(to_jsonb(i)->>'unit','KG') AS unit,p.name AS catalog_name FROM sale_items i LEFT JOIN products p ON p.id=i.product_id ORDER BY i.id`,
    sql`SELECT id,client_id,sale_id,payment_date,amount,notes FROM payments ORDER BY payment_date DESC,id DESC`,
    getProviderPricing(),correctionRevisions()
  ]);

  const oi=new Map(),si=new Map();
  orderItems.forEach(i=>{const k=Number(i.order_id);if(!oi.has(k))oi.set(k,[]);oi.get(k).push({id:Number(i.id),productId:i.product_id?Number(i.product_id):null,product:i.product_name,catalogName:i.catalog_name||null,unit:i.unit==='PZA'?'PZA':'KG',qty:num(i.quantity_kg),cost:num(i.unit_cost),subtotal:num(i.subtotal)})});
  saleItems.forEach(i=>{const k=Number(i.sale_id);if(!si.has(k))si.set(k,[]);si.get(k).push({id:Number(i.id),productId:i.product_id?Number(i.product_id):null,product:i.product_name,catalogName:i.catalog_name||null,unit:i.unit==='PZA'?'PZA':'KG',qty:num(i.quantity),price:num(i.unit_price),subtotal:num(i.subtotal)})});

  return {
    ok:true,
    ...providerPricing,
    clients:clients.map(c=>({id:Number(c.id),name:c.name,phone:c.phone||'',route:c.route||'',address:c.address||''})),
    products:products.map(p=>({id:Number(p.id),code:Number(p.code),name:p.name,price:num(p.sale_price),unit:p.unit==='PZA'?'PZA':'KG'})),
    providers:providers.map(p=>({id:Number(p.id),name:p.name,phone:p.phone||''})),
    orders:orders.map(o=>({id:Number(o.id),date:dateOnly(o.order_date),providerId:o.provider_id?Number(o.provider_id):null,provider:o.provider_name||'Sin proveedor',notes:o.notes||'',total:num(o.total),items:oi.get(Number(o.id))||[]})),
    sales:sales.map(s=>({id:Number(s.id),revision:revisions.get(Number(s.id))||0,date:dateOnly(s.sale_date),clientId:s.client_id?Number(s.client_id):null,client:s.client_name,concept:s.client_name,paymentStatus:s.payment_status,openingBalance:s.is_opening_balance===true,amount:num(s.total),paidAmount:num(s.paid_amount),pendingAmount:num(s.pending_amount),note:s.notes||'',items:si.get(Number(s.id))||[]})),
    payments:payments.map(p=>({id:Number(p.id),clientId:p.client_id?Number(p.client_id):null,saleId:p.sale_id?Number(p.sale_id):null,date:dateOnly(p.payment_date),amount:num(p.amount),note:p.notes||''}))
  };
}

async function findProductId(name){const r=await sql`SELECT id FROM products WHERE lower(name)=lower(${name}) LIMIT 1`;return r[0]?Number(r[0].id):null}
async function findProvider(name){const r=await sql`SELECT id FROM providers WHERE lower(name)=lower(${name}) LIMIT 1`;return r[0]?Number(r[0].id):null}
async function ensureClient(name,route=''){
  let r=await sql`SELECT id FROM clients WHERE lower(name)=lower(${name}) LIMIT 1`;
  if(r[0]) return Number(r[0].id);
  const valid=['monday','tuesday','general'].includes(route)?route:null;
  r=await sql`INSERT INTO clients(name,route) VALUES(${name},${valid}) RETURNING id`;
  return Number(r[0].id);
}

function validateVisitRequest(b){
  const id=String(b.requestId||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw new Error('Identificador del movimiento inválido.');
  const clientId=b.clientId==null||b.clientId===''?null:Number(b.clientId);
  if(clientId!==null&&(!Number.isSafeInteger(clientId)||clientId<1))throw new Error('Cliente inválido.');
  const date=String(b.date||'');
  const parsedDate=new Date(date+'T12:00:00Z');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(parsedDate.getTime())||parsedDate.toISOString().slice(0,10)!==date)throw new Error('Fecha inválida.');
  if(b.received==null||String(b.received).trim()==='')throw new Error('Escribe el monto recibido, incluso si es 0.');
  const received=Number(b.received);
  if(!Number.isFinite(received)||received<0||received>999999999999.99||Math.abs(received*100-Math.round(received*100))>0.0001)throw new Error('Monto recibido inválido.');
  if(!Array.isArray(b.items)||b.items.length>200)throw new Error('Lista de productos inválida.');
  const items=b.items.map(i=>{
    const product=String(i?.product||'').trim(),qty=Number(i?.qty),price=Number(i?.price);
    if(!product||!Number.isFinite(qty)||qty<=0||qty>999999999.999||Math.abs(qty*1000-Math.round(qty*1000))>0.0001||
      i?.price==null||String(i.price).trim()===''||!Number.isFinite(price)||price<0||price>9999999999.99||Math.abs(price*100-Math.round(price*100))>0.0001)throw new Error('Revisa la cantidad y el precio de los productos.');
    return {product,qty,price};
  });
  if(!items.length&&received===0)throw new Error('Agrega mercancía o escribe un monto recibido.');
  return {id,clientId,date,received,items,name:String(b.client||b.newClientName||'').trim(),route:String(b.newClientRoute||''),note:String(b.note||'')};
}
async function registerVisit(v,capOverpay=false){
  // Una sola llamada SQL: PostgreSQL confirma o revierte todas las operaciones juntas.
  const rows=await sql`SELECT memo_register_visit(
    ${v.id}::uuid,${v.clientId}::bigint,${v.name}::text,${v.route}::text,
    ${v.date}::date,${v.received}::numeric,${JSON.stringify(v.items)}::jsonb,
    ${v.note}::text,${capOverpay}::boolean
  ) AS result`;
  const result=rows[0]?.result;
  if(!result)throw new Error('No se pudo confirmar el movimiento.');
  return typeof result==='string'?JSON.parse(result):result;
}

function cleanupKeyMatches(input){
  const secret=process.env.MEMO_ADMIN_KEY||'';
  if(secret.length<12)return null;
  if(typeof input!=='string'||input.length>1024)return false;
  const digest=value=>createHash('sha256').update(value,'utf8').digest();
  return timingSafeEqual(digest(input),digest(secret));
}
function validateCleanupRequest(b){
  const id=String(b.requestId||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw Error('Identificador inválido.');
  const scope=String(b.scope||'');
  if(!['sale','client','all'].includes(scope))throw Error('Tipo de limpieza inválido.');
  const parseId=v=>{if(v==null||v==='')return null;const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw Error('Identificador inválido.');return n;};
  const clientId=parseId(b.clientId),saleId=parseId(b.saleId);
  if(scope==='sale'&&saleId===null||scope==='client'&&(clientId===null||saleId!==null)||scope==='all'&&(clientId!==null||saleId!==null))throw Error('Selecciona qué créditos eliminar.');
  const required=scope==='all'?'REINICIAR COBRANZA':'ELIMINAR';
  if(b.confirmation!==required)throw Error('Escribe la confirmación indicada.');
  if(!Array.isArray(b.snapshot)||!b.snapshot.length)throw Error('No hay créditos seleccionados.');
  const snapshot=b.snapshot.map(x=>{
    const id=parseId(x?.id);
    const pending=Number(x?.pending),paid=Number(x?.paid),total=Number(x?.total),date=String(x?.date||'');
    if(id==null||!Number.isFinite(pending)||pending<=0||!Number.isFinite(paid)||paid<0||
      !Number.isFinite(total)||total<0||!/^\d{4}-\d{2}-\d{2}$/.test(date))throw Error('La lista de saldos es inválida. Actualiza la página.');
    return {id,pending,paid,total,date};
  }).sort((a,b)=>a.id-b.id);
  if(new Set(snapshot.map(x=>x.id)).size!==snapshot.length)throw Error('Hay créditos repetidos.');
  return {id,scope,clientId,saleId,snapshot};
}

function validateDayCleanup(b){
  const id=String(b.requestId||''),scope=String(b.scope||''),date=String(b.date||'');
  const parseId=v=>{if(v==null)return null;const n=Number(v);if(!Number.isSafeInteger(n)||n<1)throw Error('Identificador inválido.');return n;};
  const parsed=new Date(date+'T12:00:00Z');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)||
    !['day','sale','payment'].includes(scope)||!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==date)throw Error('Solicitud inválida.');
  const targetId=parseId(b.targetId);
  if((scope==='day')!==(targetId===null))throw Error('Selecciona correctamente el movimiento.');
  if(b.confirmation!==(scope==='day'?'REINICIAR DIA':'ELIMINAR'))throw Error('Escribe la confirmación indicada.');
  const snapshot=b.snapshot;
  if(!snapshot||!Array.isArray(snapshot.sales)||!Array.isArray(snapshot.payments)||(!snapshot.sales.length&&!snapshot.payments.length))throw Error('No hay movimientos seleccionados.');
  for(const x of [...snapshot.sales,...snapshot.payments]){
    if(!x||parseId(x.id)==null||!/^\d{4}-\d{2}-\d{2}$/.test(String(x.date)))throw Error('Movimientos inválidos.');
  }
  return {id,scope,date,targetId,snapshot};
}

// Conteos administrativos independientes de ventas, pedidos y créditos.
const CASH_BILLS=[20,50,100,200,500,1000];
function cashCountDate(value){
  const date=String(value||'');
  const d=new Date(date+'T12:00:00Z');
  if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||Number.isNaN(d.getTime())||d.toISOString().slice(0,10)!==date||
    date<'2000-01-01'||date>businessToday())throw Error('Selecciona una fecha de conteo válida, no posterior a hoy.');
  return date;
}
function cashCountInput(b){
  const date=cashCountDate(b.date);
  const requestId=String(b.requestId||'');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId))throw Error('Identificador de conteo inválido.');
  const revision=b.expectedRevision;
  if(!Number.isSafeInteger(revision)||revision<0||revision>=2147483647)throw Error('Actualiza el historial y vuelve a intentar.');
  if(!b.counts||typeof b.counts!=='object'||Array.isArray(b.counts)||Object.keys(b.counts).length!==CASH_BILLS.length)throw Error('Captura las cantidades de billetes.');
  const counts={};
  for(const bill of CASH_BILLS){
    const n=b.counts[bill];
    if(!Number.isSafeInteger(n)||n<0||n>1000000)throw Error('Usa cantidades enteras de billetes, sin valores negativos.');
    counts[bill]=n;
  }
  const note=String(b.note||'').trim();
  if(note.length>500)throw Error('La nota admite hasta 500 caracteres.');
  return {date,requestId,revision,counts,note};
}
function cashCountRow(r){
  return {date:String(r.count_date),revision:Number(r.revision),counts:Object.fromEntries(CASH_BILLS.map(b=>[b,Number(r['bill_'+b])])),
    total:Number(r.total),note:r.note||'',createdAt:r.created_at};
}
async function readCashCounts(date){
  const rows=await sql`WITH bounds AS (SELECT date_trunc('month',${date}::date::timestamp)::date AS month_start,
      (date_trunc('month',${date}::date::timestamp)+interval '1 month')::date AS month_end,
      date_trunc('week',${date}::date::timestamp)::date AS week_start)
    SELECT DISTINCT ON(c.count_date) c.count_date::text AS count_date,c.revision,c.bill_20,c.bill_50,c.bill_100,c.bill_200,c.bill_500,c.bill_1000,c.total,c.note,c.created_at
    FROM public.memo_cash_counts c CROSS JOIN bounds b
    WHERE c.count_date>=LEAST(b.month_start,b.week_start) AND c.count_date<GREATEST(b.month_end,b.week_start+2)
    ORDER BY c.count_date DESC,c.revision DESC`;
  return rows.map(cashCountRow);
}
async function saveCashCount(v){
  const c=v.counts;
  // Un solo conteo vigente por fecha. Las revisiones anteriores permanecen en Neon.
  // Dos dispositivos no pueden confirmar la misma revisión, ni un reintento duplicarla.
  const inserted=await sql`INSERT INTO public.memo_cash_counts
    (count_date,revision,request_id,bill_20,bill_50,bill_100,bill_200,bill_500,bill_1000,note)
    SELECT ${v.date}::date,${v.revision+1}::integer,${v.requestId}::uuid,${c[20]}::int,${c[50]}::int,${c[100]}::int,${c[200]}::int,${c[500]}::int,${c[1000]}::int,${v.note}
    WHERE COALESCE((SELECT MAX(revision) FROM public.memo_cash_counts WHERE count_date=${v.date}::date),0)=${v.revision}::int
    ON CONFLICT DO NOTHING
    RETURNING count_date::text AS count_date,revision,bill_20,bill_50,bill_100,bill_200,bill_500,bill_1000,total,note,created_at`;
  if(inserted.length)return cashCountRow(inserted[0]);
  // Si el servidor confirmó pero no llegó la respuesta, reconocer la misma solicitud.
  const previous=await sql`SELECT count_date::text AS count_date,revision,bill_20,bill_50,bill_100,bill_200,bill_500,bill_1000,total,note,created_at
    FROM public.memo_cash_counts WHERE request_id=${v.requestId}::uuid`;
  if(previous.length){
    const r=cashCountRow(previous[0]);
    if(r.date===v.date&&r.revision===v.revision+1&&r.note===v.note&&CASH_BILLS.every(b=>r.counts[b]===c[b]))return r;
  }
  const e=Error('El conteo de esta fecha cambió en otro dispositivo. Actualiza antes de guardar.');e.conflict=true;throw e;
}

export default async function handler(req,res){
  try{
    if(req.method==='GET'){res.setHeader('Cache-Control','no-store');return res.status(200).json(await getData())}
    if(req.method!=='POST') return res.status(405).json({ok:false,error:'Método no permitido'});
    const b=typeof req.body==='string'?JSON.parse(req.body||'{}'):(req.body||{});
    const a=b.action;

    if(a==='listCashCounts'||a==='saveCashCount'){
      res.setHeader('Cache-Control','no-store, private');
      const auth=cleanupKeyMatches(b.adminKey);
      if(auth===null)return res.status(503).json({ok:false,rejected:true,error:'Configura MEMO_ADMIN_KEY en Vercel para consultar los conteos.'});
      if(!auth)return res.status(403).json({ok:false,rejected:true,error:'Clave de administrador incorrecta.'});
      let date,visit;
      try{if(a==='listCashCounts')date=cashCountDate(b.date);else visit=cashCountInput(b);}
      catch(e){return res.status(400).json({ok:false,rejected:true,error:e.message});}
      try{
        if(a==='listCashCounts')return res.status(200).json({ok:true,counts:await readCashCounts(date)});
        return res.status(200).json({ok:true,count:await saveCashCount(visit)});
      }catch(e){
        if(e.conflict)return res.status(409).json({ok:false,rejected:true,conflict:true,error:e.message});
        if(['42P01','42703'].includes(e.code))return res.status(503).json({ok:false,rejected:true,error:'Ejecuta tabulador-efectivo.sql en la base de Neon.'});
        throw e;
      }
    }

    if(a==='getSaleReceipt'){
      res.setHeader('Cache-Control','no-store');
      const saleId=Number(b.saleId);
      if(!Number.isSafeInteger(saleId)||saleId<1)return res.status(400).json({ok:false,error:'Venta inválida.'});
      const sale=await sql`SELECT s.id,s.client_id,s.client_name,s.sale_date,s.total,
        COALESCE((to_jsonb(s)->>'is_opening_balance')::boolean,FALSE) AS opening_balance
        FROM sales s WHERE s.id=${saleId}`;
      if(!sale.length||sale[0].opening_balance)return res.status(404).json({ok:false,error:'Esta venta ya no existe.'});
      const revision=(await correctionRevisions()).get(saleId)||0;
      if(revision)return res.status(200).json({ok:true,receipt:null,corrected:true,revision});
      // El comprobante original es la confirmación atómica de Neon, no un cálculo
      // retroactivo con saldos que pudieron cambiar por otras visitas.
      try{
        const rows=await sql`SELECT r.payload,r.result FROM memo_visit_receipts r
          WHERE r.result->>'saleId'=${String(saleId)}
          ORDER BY r.created_at DESC LIMIT 1`;
        if(!rows.length)return res.status(200).json({ok:true,receipt:null});
        const result=typeof rows[0].result==='string'?JSON.parse(rows[0].result):rows[0].result;
        const payload=typeof rows[0].payload==='string'?JSON.parse(rows[0].payload):rows[0].payload;
        const amounts=['oldBalance','saleTotal','received','balance'];
        if(!result||result.ok!==true||amounts.some(k=>result[k]==null||String(result[k]).trim()===''||!Number.isFinite(Number(result[k]))||Number(result[k])<0)||
          Math.round(Number(result.oldBalance)*100)+Math.round(Number(result.saleTotal)*100)-Math.round(Number(result.received)*100)!==Math.round(Number(result.balance)*100)||
          Number(result.saleTotal)!==Number(sale[0].total)||Number(result.clientId)!==Number(sale[0].client_id))
          return res.status(200).json({ok:true,receipt:null});
        // Solo devolver los campos usados en el ticket, sin notas internas.
        return res.status(200).json({ok:true,receipt:{
          clientId:Number(result.clientId),saleId,date:String(payload?.date||dateOnly(sale[0].sale_date)),
          oldBalance:Number(result.oldBalance),saleTotal:Number(result.saleTotal),
          received:Number(result.received),balance:Number(result.balance),
          appliedToOld:Number(result.appliedToOld),paidOnSale:Number(result.paidOnSale)
        }});
      }catch(e){
        if(e.code==='42P01')return res.status(200).json({ok:true,receipt:null});
        throw e;
      }
    }

    if(a==='correctSale'){
      res.setHeader('Cache-Control','no-store');
      const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v);
      const saleId=Number(b.saleId),operation=b.operation;
      const authorized=cleanupKeyMatches(b.adminKey)===true;
      const proof=uuid(b.visitProof)?b.visitProof:null;
      if(!authorized&&!proof)return res.status(403).json({ok:false,rejected:true,error:'Se necesita la clave de administrador para esta venta.'});
      if(!uuid(b.requestId)||!Number.isSafeInteger(saleId)||saleId<1||!['edit','delete'].includes(operation)
        ||!b.snapshot||!b.snapshot.sale||!Array.isArray(b.snapshot.items)||!Array.isArray(b.snapshot.payments)
        ||!Array.isArray(b.items)||b.items.length>200||!Number.isFinite(b.directPaid)||b.directPaid<0
        ||typeof b.note!=='string'||b.note.length>5000)
        return res.status(400).json({ok:false,rejected:true,error:'Revisa los datos de la corrección.'});
      try{
        const rows=await sql`SELECT memo_correct_sale(${b.requestId}::uuid,${operation}::text,${saleId}::bigint,
          ${JSON.stringify(b.snapshot)}::jsonb,${JSON.stringify(b.items)}::jsonb,${b.directPaid}::numeric,
          ${b.note}::text,${authorized}::boolean,${proof}::uuid) AS result`;
        const result=rows[0]?.result;
        if(!result)throw Error('No se pudo confirmar la corrección.');
        return res.status(200).json(typeof result==='string'?JSON.parse(result):result);
      }catch(e){
        if(e.code==='P0001')return res.status(409).json({ok:false,rejected:true,error:e.message});
        if(['42P01','42703','42883'].includes(e.code))return res.status(503).json({ok:false,rejected:true,error:'Falta ejecutar la actualización SQL de corrección de ventas en Neon.'});
        if(['22P02','22003','23514'].includes(e.code))return res.status(400).json({ok:false,rejected:true,error:'Revisa las cantidades y los importes.'});
        throw e;
      }
    }

    if(a==='cleanupDay'){
      res.setHeader('Cache-Control','no-store');
      const authorized=cleanupKeyMatches(b.adminKey);
      if(authorized===null)return res.status(503).json({ok:false,rejected:true,error:'Falta configurar MEMO_ADMIN_KEY en Vercel y desplegar de nuevo.'});
      if(!authorized)return res.status(403).json({ok:false,rejected:true,error:'Clave de limpieza incorrecta.'});
      let v;
      try{v=validateDayCleanup(b)}catch(e){return res.status(400).json({ok:false,rejected:true,error:e.message})}
      try{
        const rows=await sql`SELECT memo_cleanup_day(${v.id}::uuid,${v.scope}::text,${v.date}::date,${v.targetId}::bigint,${JSON.stringify(v.snapshot)}::jsonb) AS result`;
        const result=rows[0]?.result;
        if(!result)throw Error('No se pudo confirmar la limpieza.');
        return res.status(200).json(typeof result==='string'?JSON.parse(result):result);
      }catch(e){
        if(e.code==='P0001')return res.status(409).json({ok:false,rejected:true,error:e.message});
        throw e;
      }
    }

    if(a==='cleanupCredits'){
      res.setHeader('Cache-Control','no-store');
      const authorized=cleanupKeyMatches(b.adminKey);
      if(authorized===null)return res.status(503).json({ok:false,rejected:true,error:'Falta configurar MEMO_ADMIN_KEY en Vercel (mínimo 12 caracteres) y desplegar de nuevo.'});
      if(!authorized)return res.status(403).json({ok:false,rejected:true,error:'Clave de limpieza incorrecta.'});
      let v;
      try{v=validateCleanupRequest(b)}catch(e){return res.status(400).json({ok:false,rejected:true,error:e.message})}
      try{
        const rows=await sql`SELECT memo_cleanup_credits(${v.id}::uuid,${v.scope}::text,${v.clientId}::bigint,${v.saleId}::bigint,${JSON.stringify(v.snapshot)}::jsonb) AS result`;
        const result=rows[0]?.result;
        if(!result)throw Error('No se pudo confirmar la limpieza.');
        return res.status(200).json(typeof result==='string'?JSON.parse(result):result);
      }catch(e){
        if(e.code==='P0001')return res.status(409).json({ok:false,rejected:true,error:e.message});
        throw e;
      }
    }

    if(a==='createClient'){
      const name=String(b.name||'').trim(); if(!name) throw new Error('El nombre es obligatorio.');
      const route=['monday','tuesday','general'].includes(b.route)?b.route:null;
      const e=await sql`SELECT id FROM clients WHERE lower(name)=lower(${name}) LIMIT 1`;
      if(e[0]) throw new Error('Ese cliente ya está registrado.');
      const r=await sql`INSERT INTO clients(name,phone,route,address) VALUES(${name},${String(b.phone||'')},${route},${String(b.address||'').trim().slice(0,1000)}) RETURNING id`;
      return res.status(200).json({ok:true,id:Number(r[0].id)});
    }
    if(a==='updateClient'){await sql`UPDATE clients SET phone=${String(b.phone||'')},updated_at=NOW() WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}
    if(a==='updateClientRoute'){const route=['monday','tuesday','general'].includes(b.route)?b.route:null;await sql`UPDATE clients SET route=${route},updated_at=NOW() WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}
    if(a==='updateClientProfile'){
      const id=Number(b.id),name=String(b.name||'').trim(),phone=String(b.phone||''),route=['monday','tuesday','general'].includes(b.route)?b.route:null;
      if(!id||!name) throw new Error('Datos de cliente inválidos.');
      const old=await sql`SELECT name FROM clients WHERE id=${id} LIMIT 1`;
      if(!old[0]) throw new Error('Cliente no encontrado.');
      const duplicate=await sql`SELECT id FROM clients WHERE lower(name)=lower(${name}) AND id<>${id} LIMIT 1`;
      if(duplicate[0]) throw new Error('Ya existe otro cliente con ese nombre.');
      await sql`UPDATE clients SET name=${name},phone=${phone},route=${route},address=CASE WHEN ${b.address===undefined} THEN address ELSE ${String(b.address||'').trim().slice(0,1000)} END,updated_at=NOW() WHERE id=${id}`;
      await sql`UPDATE sales SET client_name=${name},updated_at=NOW() WHERE client_id=${id}`;
      return res.status(200).json({ok:true});
    }
    if(a==='deleteClient'){await sql`DELETE FROM clients WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}

    if(a==='createProduct'){
      const name=String(b.name||'').trim(),price=num(b.price);
      if(!name || !Number.isFinite(price) || price<0 || price>9999999999.99) throw new Error('Escribe un nombre y un precio válido.');
      const unit=b.unit==='PZA'?'PZA':'KG';
      const providerId=b.providerId==null||b.providerId===''?null:Number(b.providerId);
      const cost=b.supplierCost==null?null:Number(b.supplierCost);
      if(providerId!==null&&(!Number.isSafeInteger(providerId)||providerId<1))throw Error('Selecciona un proveedor válido.');
      if(!validSupplierCost(cost)||(!providerId&&cost!==null))throw Error('Revisa el costo y el proveedor.');
      let r;
      if(providerId!==null){
        r=await sql`WITH supplier AS (
          SELECT id FROM providers WHERE id=${providerId}
        ), saved AS (
          INSERT INTO products(name,sale_price,active,unit)
          SELECT ${name},${price},TRUE,${unit} FROM supplier WHERE TRUE
          ON CONFLICT(name) DO UPDATE SET sale_price=EXCLUDED.sale_price,active=TRUE,updated_at=NOW(),unit=EXCLUDED.unit RETURNING id,code
        ), linked AS (
          INSERT INTO memo_provider_prices(provider_id,product_id,unit_cost)
          SELECT supplier.id,saved.id,${cost}::numeric FROM supplier CROSS JOIN saved WHERE TRUE
          ON CONFLICT(provider_id,product_id) DO UPDATE SET unit_cost=COALESCE(EXCLUDED.unit_cost,memo_provider_prices.unit_cost),updated_at=NOW()
          RETURNING product_id
        ) SELECT saved.id,saved.code FROM saved JOIN linked ON linked.product_id=saved.id`;
        if(!r.length)return res.status(409).json({ok:false,error:'El proveedor ya no existe.'});
      }else{
        r=await sql`INSERT INTO products(name,sale_price,active,unit) VALUES(${name},${price},TRUE,${unit}) ON CONFLICT(name) DO UPDATE SET sale_price=EXCLUDED.sale_price,active=TRUE,updated_at=NOW(),unit=EXCLUDED.unit RETURNING id,code`;
      }
      return res.status(200).json({ok:true,id:Number(r[0].id),code:Number(r[0].code)});
    }
    if(a==='linkProductProvider'||a==='unlinkProductProvider'){
      const providerId=Number(b.providerId),productId=Number(b.productId);
      if(!Number.isSafeInteger(providerId)||providerId<1||!Number.isSafeInteger(productId)||productId<1)return res.status(400).json({ok:false,error:'Proveedor o producto inválido.'});
      if(a==='unlinkProductProvider'){
        await sql`DELETE FROM memo_provider_prices WHERE provider_id=${providerId} AND product_id=${productId}`;
      }else{
        const r=await sql`WITH valid AS (
          SELECT pv.id AS provider_id,p.id AS product_id FROM providers pv CROSS JOIN products p
          WHERE pv.id=${providerId} AND p.id=${productId} AND p.active=TRUE
        ), linked AS (
          INSERT INTO memo_provider_prices(provider_id,product_id,unit_cost)
          SELECT provider_id,product_id,NULL FROM valid WHERE TRUE ON CONFLICT(provider_id,product_id) DO NOTHING
          RETURNING product_id
        ) SELECT EXISTS(SELECT 1 FROM valid) AS ok`;
        if(!r[0]?.ok)return res.status(409).json({ok:false,error:'Proveedor o producto no disponible.'});
      }
      return res.status(200).json({ok:true});
    }
    if(a==='saveCatalogCosts'){
      if(!Array.isArray(b.prices)||!b.prices.length||b.prices.length>1000)return res.status(400).json({ok:false,error:'No hay precios válidos para guardar.'});
      const rows=[],seen=new Set();
      for(const x of b.prices){
        const providerId=Number(x?.providerId),productId=Number(x?.productId),cost=x?.cost===null?null:Number(x?.cost);
        const key=providerId+':'+productId;
        if(!Number.isSafeInteger(providerId)||providerId<1||!Number.isSafeInteger(productId)||productId<1||seen.has(key)||!x||!Object.hasOwn(x,'cost')||!validSupplierCost(cost))
          return res.status(400).json({ok:false,error:'Revisa los productos, proveedores y costos.'});
        seen.add(key);rows.push({provider_id:providerId,product_id:productId,unit_cost:cost});
      }
      const result=await sql`WITH incoming AS (
        SELECT * FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(provider_id BIGINT,product_id BIGINT,unit_cost NUMERIC)
      ), existing AS (
        SELECT pp.provider_id,pp.product_id FROM memo_provider_prices pp JOIN incoming i USING(provider_id,product_id)
        JOIN products p ON p.id=pp.product_id AND p.active=TRUE FOR UPDATE OF pp
      ), valid AS (
        SELECT (SELECT COUNT(*) FROM existing)=(SELECT COUNT(*) FROM incoming) AS ok
      ), saved AS (
        UPDATE memo_provider_prices pp SET unit_cost=i.unit_cost,updated_at=NOW()
        FROM incoming i,valid v WHERE v.ok AND pp.provider_id=i.provider_id AND pp.product_id=i.product_id RETURNING pp.product_id
      ) SELECT (SELECT ok FROM valid) AS ok,(SELECT COUNT(*) FROM saved) AS changed`;
      if(!result[0]?.ok)return res.status(409).json({ok:false,error:'Un vínculo ya no existe. Actualiza la página antes de guardar.'});
      return res.status(200).json({ok:true,changed:Number(result[0].changed)});
    }
    if(a==='updateProduct'){await sql`UPDATE products SET sale_price=${num(b.price)},updated_at=NOW() WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}
    if(a==='updateProductUnit'){
      const id=Number(b.id),unit=String(b.unit||'');
      if(!Number.isSafeInteger(id)||id<1||!['KG','PZA'].includes(unit))return res.status(400).json({ok:false,error:'Unidad inválida.'});
      const rows=await sql`UPDATE products SET unit=${unit},updated_at=NOW() WHERE id=${id} AND active=TRUE RETURNING id`;
      if(!rows.length)return res.status(404).json({ok:false,error:'Producto no encontrado.'});
      return res.status(200).json({ok:true});
    }
    if(a==='renameProduct'){
      const id=Number(b.id),name=typeof b.name==='string'?b.name.trim():'';
      if(!Number.isSafeInteger(id)||id<1||!name||name.length>180)
        return res.status(400).json({ok:false,error:'Escribe un nombre válido (máximo 180 caracteres).'});
      // Se cambia únicamente el nombre, nunca el código, el precio ni el ID.
      // Para partidas antiguas sin ID, enlazar solo si el nombre anterior
      // coincide inequívocamente con este producto. El texto original se conserva.
      try{
        const rows=await sql`WITH original AS (
          SELECT id,name FROM products WHERE id=${id} AND active=TRUE FOR UPDATE
        ), renamed AS (
          UPDATE products p SET name=${name},updated_at=NOW()
          FROM original o
          WHERE p.id=o.id AND NOT EXISTS (
            SELECT 1 FROM products d WHERE d.id<>p.id AND LOWER(BTRIM(d.name))=LOWER(BTRIM(${name}))
          )
          RETURNING p.id,p.code,p.name,o.name AS previous_name
        ), linked_orders AS (
          UPDATE order_items i SET product_id=r.id FROM renamed r
          WHERE i.product_id IS NULL AND LOWER(BTRIM(i.product_name))=LOWER(BTRIM(r.previous_name))
          AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id<>r.id AND LOWER(BTRIM(p.name))=LOWER(BTRIM(r.previous_name)))
          RETURNING i.id
        ), linked_sales AS (
          UPDATE sale_items i SET product_id=r.id FROM renamed r
          WHERE i.product_id IS NULL AND LOWER(BTRIM(i.product_name))=LOWER(BTRIM(r.previous_name))
          AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id<>r.id AND LOWER(BTRIM(p.name))=LOWER(BTRIM(r.previous_name)))
          RETURNING i.id
        )
        SELECT r.id,r.code,r.name FROM renamed r`;
        if(!rows[0])return res.status(409).json({ok:false,error:'El producto no existe, está inactivo o ya hay otro producto con ese nombre.'});
        return res.status(200).json({ok:true,id:Number(rows[0].id),code:Number(rows[0].code),name:rows[0].name});
      }catch(e){
        if(e.code==='23505')return res.status(409).json({ok:false,error:'Ya existe otro producto con ese nombre.'});
        throw e;
      }
    }
    if(a==='deleteProduct'){await sql`UPDATE products SET active=FALSE,updated_at=NOW() WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}
    if(a==='createProvider'){const r=await sql`INSERT INTO providers(name,phone) VALUES(${String(b.name||'')},${String(b.phone||'')}) RETURNING id`;return res.status(200).json({ok:true,id:Number(r[0].id)})}

    if(a==='deleteProvider'){
      const id=Number(b.id);
      if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({ok:false,error:'Proveedor inválido.'});
      // Desvincular primero los pedidos, conservando el nombre histórico.
      // Ambas operaciones pertenecen a una sola transacción.
      const [,removed]=await sql.transaction([
        sql`UPDATE orders o SET provider_id=NULL,
          provider_name=CASE WHEN COALESCE(BTRIM(o.provider_name),'')='' THEN p.name ELSE o.provider_name END
          FROM providers p WHERE p.id=${id} AND o.provider_id=p.id`,
        sql`DELETE FROM providers WHERE id=${id} RETURNING id`
      ]);
      if(!removed[0])return res.status(404).json({ok:false,error:'El proveedor ya no existe. Actualiza la página.'});
      return res.status(200).json({ok:true,id:Number(removed[0].id)});
    }

    if(a==='saveProviderPrices'){
      const providerId=Number(b.providerId);
      if(!Number.isSafeInteger(providerId)||providerId<1||!Array.isArray(b.prices)||!b.prices.length||b.prices.length>1000)
        return res.status(400).json({ok:false,error:'Selecciona un proveedor y precios válidos.'});
      const prices=[],seen=new Set();
      for(const row of b.prices){
        const productId=Number(row?.productId);
        if(!Number.isSafeInteger(productId)||productId<1||seen.has(productId)||!row||!Object.hasOwn(row,'cost'))
          return res.status(400).json({ok:false,error:'Producto inválido o repetido.'});
        const cost=row.cost===null?null:Number(row.cost);
        if(cost!==null&&(String(row.cost).trim()===''||!Number.isFinite(cost)||cost<0||cost>9999999999.99||Math.abs(cost*100-Math.round(cost*100))>0.0001))
          return res.status(400).json({ok:false,error:'Escribe costos no negativos de máximo dos decimales.'});
        seen.add(productId);prices.push({product_id:productId,unit_cost:cost});
      }
      try{
        const rows=await sql`WITH incoming AS (
          SELECT * FROM jsonb_to_recordset(${JSON.stringify(prices)}::jsonb) AS x(product_id BIGINT,unit_cost NUMERIC)
        ), valid AS (
          SELECT p.id FROM providers p WHERE p.id=${providerId}
            AND NOT EXISTS(SELECT 1 FROM incoming i LEFT JOIN products pr ON pr.id=i.product_id AND pr.active=TRUE WHERE pr.id IS NULL)
        ), saved AS (
          INSERT INTO memo_provider_prices(provider_id,product_id,unit_cost)
          SELECT v.id,i.product_id,i.unit_cost FROM incoming i CROSS JOIN valid v WHERE TRUE
          ON CONFLICT(provider_id,product_id) DO UPDATE SET unit_cost=EXCLUDED.unit_cost,updated_at=NOW()
          RETURNING product_id
        )
        SELECT EXISTS(SELECT 1 FROM valid) AS ok,(SELECT COUNT(*) FROM saved) AS changed`;
        if(!rows[0]?.ok)return res.status(409).json({ok:false,error:'El proveedor o un producto ya no está disponible. Actualiza la página.'});
        return res.status(200).json({ok:true,changed:Number(rows[0].changed)});
      }catch(e){
        if(e.code==='42P01')return res.status(503).json({ok:false,error:'Primero ejecuta precios-proveedor.sql en Neon.'});
        throw e;
      }
    }

    if(a==='createOrder'||a==='updateOrder'){
      const id=a==='updateOrder'?Number(b.id):null;
      if(a==='updateOrder'&&(!Number.isSafeInteger(id)||id<1))return res.status(400).json({ok:false,error:'Pedido inválido.'});
      let providerId=b.providerId==null||b.providerId===''?null:Number(b.providerId);
      if(b.providerId===undefined&&b.provider)providerId=await findProvider(String(b.provider));
      if(providerId!==null&&(!Number.isSafeInteger(providerId)||providerId<1))return res.status(400).json({ok:false,error:'Proveedor inválido.'});
      const items=Array.isArray(b.items)?b.items:[];
      try{
        const rows=await sql`SELECT memo_save_order_v2(${id}::bigint,${String(b.date||'')}::date,${providerId}::bigint,${String(b.provider||'Sin proveedor')}::text,${String(b.notes||'')}::text,${JSON.stringify(items)}::jsonb) AS result`;
        const result=rows[0]?.result;
        if(!result)throw Error('No se confirmó el pedido.');
        return res.status(200).json(typeof result==='string'?JSON.parse(result):result);
      }catch(e){
        if(e.code==='P0001')return res.status(400).json({ok:false,rejected:true,error:e.message});
        if(['42883','42703','42P01'].includes(e.code))return res.status(503).json({ok:false,rejected:true,error:'Ejecuta primero organizar-memo.sql en Neon.'});
        throw e;
      }
    }
    if(a==='updateSaleDate'){
      const id=Number(b.id),date=String(b.date||'');
      if(!id||!date) throw new Error('Fecha inválida.');
      await sql`UPDATE sales SET sale_date=${date},updated_at=NOW() WHERE id=${id}`;
      return res.status(200).json({ok:true});
    }
    if(a==='updateSaleAmount'){
      const id=Number(b.id);
      const rawAmount=Number(b.amount);
      if(!id||!Number.isFinite(rawAmount)||rawAmount<0) throw new Error('Monto inválido.');

      const sale=await sql`SELECT paid_amount FROM sales WHERE id=${id} LIMIT 1`;
      if(!sale[0]) throw new Error('Crédito no encontrado.');

      const total=Math.round(rawAmount*100)/100;
      const paid=Math.round(num(sale[0].paid_amount)*100)/100;
      if(total<paid) throw new Error(`El total no puede ser menor a lo que ya se pagó: $${paid.toFixed(2)}.`);

      const pending=Math.max(0,Math.round((total-paid)*100)/100);
      const status=pending<=0?'paid':paid>0?'partial':'pending';
      await sql`UPDATE sales SET total=${total},pending_amount=${pending},payment_status=${status},updated_at=NOW() WHERE id=${id}`;
      return res.status(200).json({ok:true,total,paidAmount:paid,pendingAmount:pending});
    }

    if(a==='deleteOrder'){await sql`DELETE FROM orders WHERE id=${Number(b.id)}`;return res.status(200).json({ok:true})}

    if(a==='createVisit'){
      let visit;
      try{visit=validateVisitRequest(b)}catch(e){return res.status(400).json({ok:false,rejected:true,error:e.message})}
      try{
        return res.status(200).json(await registerVisit(visit));
      }catch(e){
        // Una excepción de validación de la función revierte la transacción.
        if(e.code==='P0001')return res.status(400).json({ok:false,rejected:true,error:e.message});
        throw e;
      }
    }

    if(a==='createSale'){
      const items=Array.isArray(b.items)?b.items:[];let clientId=b.clientId?Number(b.clientId):null;const client=String(b.client||b.newClientName||'').trim();
      if(!clientId) clientId=await ensureClient(client,String(b.newClientRoute||''));
      const total=items.reduce((s,i)=>s+num(i.qty)*num(i.price),0);
      let status=['paid','partial','pending'].includes(b.paymentStatus)?b.paymentStatus:'paid',paid=num(b.paidAmount);
      if(status==='paid')paid=total;if(status==='pending')paid=0;paid=Math.max(0,Math.min(total,paid));status=paid>=total?'paid':paid>0?'partial':'pending';const pending=Math.max(0,total-paid);
      const r=await sql`INSERT INTO sales(sale_date,client_id,client_name,payment_status,total,paid_amount,pending_amount,notes) VALUES(${String(b.date||'')},${clientId},${client},${status},${total},${paid},${pending},${String(b.note||'')}) RETURNING id`;
      const id=Number(r[0].id);
      for(const i of items){const productId=await findProductId(i.product);await sql`INSERT INTO sale_items(sale_id,product_id,product_name,quantity,unit_price,subtotal) VALUES(${id},${productId},${String(i.product)},${num(i.qty)},${num(i.price)},${num(i.qty)*num(i.price)})`}
      return res.status(200).json({ok:true,id,clientId});
    }

    if(a==='createOpeningBalance'){
      res.setHeader('Cache-Control','no-store');
      const authorized=cleanupKeyMatches(b.adminKey);
      if(authorized===null)return res.status(503).json({ok:false,rejected:true,error:'Falta configurar MEMO_ADMIN_KEY en Vercel.'});
      if(!authorized)return res.status(403).json({ok:false,rejected:true,error:'Clave de administrador incorrecta.'});
      const requestId=String(b.requestId||''),clientId=Number(b.clientId),date=String(b.date||'');
      const amount=Number(b.amount),note=typeof b.note==='string'?b.note.trim():'';
      const parsed=new Date(date+'T12:00:00Z');
      if(!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)||
        !Number.isSafeInteger(clientId)||clientId<1||!/^\d{4}-\d{2}-\d{2}$/.test(date)||
        Number.isNaN(parsed.getTime())||parsed.toISOString().slice(0,10)!==date||
        b.amount==null||String(b.amount).trim()===''||!Number.isFinite(amount)||amount<=0||amount>999999999999.99||
        Math.abs(amount*100-Math.round(amount*100))>0.0001||note.length>1000)
        return res.status(400).json({ok:false,rejected:true,error:'Selecciona un cliente, fecha y monto válido (máximo dos decimales).'});
      try{
        const rows=await sql`SELECT memo_register_opening_balance(${requestId}::uuid,${clientId}::bigint,${date}::date,${amount}::numeric,${note}::text) AS result`;
        if(!rows[0]?.result)throw Error('No se pudo confirmar el saldo inicial.');
        return res.status(200).json(typeof rows[0].result==='string'?JSON.parse(rows[0].result):rows[0].result);
      }catch(e){
        if(e.code==='P0001')return res.status(400).json({ok:false,rejected:true,error:e.message});
        if(e.code==='42883'||e.code==='42703'||e.code==='42P01')return res.status(503).json({ok:false,rejected:true,error:'Ejecuta primero saldo-inicial.sql en Neon.'});
        throw e;
      }
    }

    if(a==='createPayment'){
      // Conserva el flujo del administrador y su tope al saldo, pero utiliza
      // la misma operación atómica para evitar competir con los abonos de ruta.
      let visit;
      try{
        visit=validateVisitRequest({requestId:randomUUID(),clientId:b.clientId,
          date:b.date||businessToday(),received:b.amount,
          items:[],note:b.note||''});
        if(!visit.clientId||visit.received<=0)throw new Error('Selecciona un cliente y un monto de abono válido.');
      }catch(e){return res.status(400).json({ok:false,rejected:true,error:e.message})}
      try{return res.status(200).json(await registerVisit(visit,true))}
      catch(e){if(e.code==='P0001')return res.status(400).json({ok:false,rejected:true,error:e.message});throw e;}
    }

    return res.status(400).json({ok:false,error:'Acción no reconocida.'});
  }catch(e){console.error(e);return res.status(500).json({ok:false,error:e.message||'Error interno'})}
}
