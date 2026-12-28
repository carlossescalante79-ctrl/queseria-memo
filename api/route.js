import { neon } from '@neondatabase/serverless';
import { createHash, timingSafeEqual } from 'node:crypto';

const connectionString=process.env.STORAGE_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL;
const sql=connectionString?neon(connectionString):null;
const hash=v=>createHash('sha256').update(v,'utf8').digest('hex');
const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const tokenFormat=/^[0-9a-f]{64}$/;
const MAX_CAPTURE=18*3600000;
const MAX_SYNC=7*24*3600000;
const MARGIN=5*60000;
function authorized(key){
  const secret=process.env.MEMO_ADMIN_KEY||'';
  if(secret.length<12)return null;
  if(typeof key!=='string'||key.length>1024)return false;
  return timingSafeEqual(Buffer.from(hash(secret),'hex'),Buffer.from(hash(key),'hex'));
}
function timestamp(value){
  if(typeof value!=='string'||value.length>40)throw new Error('Fecha inválida.');
  const time=Date.parse(value);
  if(!Number.isFinite(time))throw new Error('Fecha inválida.');
  return time;
}
function validDate(value){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;
  const d=new Date(value+'T12:00:00Z');
  return Number.isFinite(d.valueOf())&&d.toISOString().slice(0,10)===value;
}
function credentials(b){
  if(typeof b.routeId!=='string'||!uuid.test(b.routeId)||typeof b.token!=='string'||!tokenFormat.test(b.token))throw Error('Sesión GPS inválida.');
  return {id:b.routeId,tokenHash:hash(b.token)};
}
function validatePoints(list,startedAt,endedAt,now){
  if(!Array.isArray(list)||list.length>200)throw Error('Lote de puntos inválido.');
  const seen=new Set();
  return list.map(p=>{
    if(!p||typeof p!=='object'||!Number.isInteger(p.seq)||p.seq<1||p.seq>20000||seen.has(p.seq))throw Error('Punto GPS inválido.');
    seen.add(p.seq);
    const time=timestamp(p.at);
    if(time<startedAt-MARGIN||time>startedAt+MAX_CAPTURE+MARGIN||time>now+MARGIN||(endedAt!==null&&time>endedAt+MARGIN))throw Error('Hora GPS fuera del recorrido.');
    if(typeof p.lat!=='number'||!Number.isFinite(p.lat)||Math.abs(p.lat)>90||typeof p.lng!=='number'||!Number.isFinite(p.lng)||Math.abs(p.lng)>180||typeof p.accuracy!=='number'||!Number.isFinite(p.accuracy)||p.accuracy<0||p.accuracy>150)throw Error('Coordenada GPS inválida.');
    if(typeof p.label!=='string'||p.label.length>160)throw Error('Etiqueta GPS inválida.');
    return {seq:p.seq,at:new Date(time).toISOString(),lat:p.lat,lng:p.lng,accuracy:p.accuracy,label:p.label};
  });
}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store, private');
  res.setHeader('X-Content-Type-Options','nosniff');
  if(req.method!=='POST')return res.status(405).json({ok:false,error:'Método no permitido.'});
  if(!sql)return res.status(503).json({ok:false,error:'Conexión de Neon no configurada.'});
  try{
    const b=typeof req.body==='string'?JSON.parse(req.body||'{}'):(req.body||{});
    const action=b.action;
    if(action==='start'||action==='list'){
      const auth=authorized(b.adminKey);
      if(auth===null)return res.status(503).json({ok:false,error:'Configura MEMO_ADMIN_KEY en Vercel (mínimo 12 caracteres).'});
      if(!auth)return res.status(403).json({ok:false,error:'Clave de administrador incorrecta.'});
    }
    if(action==='start'){
      let cred;
      try{cred=credentials(b)}catch(e){return res.status(400).json({ok:false,error:e.message});}
      const rows=await sql`INSERT INTO joya_gps_routes(id,token_hash) VALUES(${cred.id}::uuid,${cred.tokenHash})
        ON CONFLICT(id) DO UPDATE SET id=EXCLUDED.id WHERE joya_gps_routes.token_hash=EXCLUDED.token_hash
        RETURNING started_at,ended_at`;
      if(!rows.length||rows[0].ended_at)return res.status(409).json({ok:false,error:'Esta ruta ya no está disponible.'});
      return res.status(200).json({ok:true,startedAt:rows[0].started_at});
    }
    if(action==='sync'){
      let cred;
      try{cred=credentials(b)}catch(e){return res.status(400).json({ok:false,error:e.message});}
      const rows=await sql`SELECT started_at,ended_at FROM joya_gps_routes WHERE id=${cred.id}::uuid AND token_hash=${cred.tokenHash}`;
      if(!rows.length)return res.status(403).json({ok:false,error:'La sesión de GPS no está autorizada.'});
      const startedAt=Date.parse(rows[0].started_at);
      const currentEnd=rows[0].ended_at?Date.parse(rows[0].ended_at):null;
      const now=Date.now();
      if(now>startedAt+MAX_SYNC)return res.status(410).json({ok:false,error:'El plazo de sincronización de esta ruta terminó.'});
      let end=null,points;
      try{
        if(b.finishedAt!=null){
          end=timestamp(b.finishedAt);
          if(end<startedAt-MARGIN||end>startedAt+MAX_CAPTURE+MARGIN||end>now+MARGIN)throw Error('Hora de cierre inválida.');
        }
        points=validatePoints(b.points,startedAt,currentEnd===null?end:currentEnd,now);
      }catch(e){return res.status(400).json({ok:false,error:e.message});}
      if(points.length){
        await sql`INSERT INTO joya_gps_points(route_id,seq,captured_at,lat,lng,accuracy,label)
          SELECT ${cred.id}::uuid,p.seq,p."at",p.lat,p.lng,p.accuracy,p.label
          FROM jsonb_to_recordset(${JSON.stringify(points)}::jsonb)
          AS p(seq integer,"at" timestamptz,lat double precision,lng double precision,accuracy double precision,label text)
          ON CONFLICT(route_id,seq) DO NOTHING`;
      }
      await sql`UPDATE joya_gps_routes SET last_sync_at=NOW(), ended_at=COALESCE(ended_at,${end===null?null:new Date(end).toISOString()}::timestamptz)
        WHERE id=${cred.id}::uuid AND token_hash=${cred.tokenHash}`;
      return res.status(200).json({ok:true,accepted:points.length,finished:currentEnd!==null||end!==null});
    }
    if(action==='list'){
      const date=b.date;
      if(!validDate(date))return res.status(400).json({ok:false,error:'Selecciona una fecha válida.'});
      const rows=await sql`WITH bounds AS (SELECT ${date}::date::timestamp AT TIME ZONE 'America/Mexico_City' AS day_start,
          (${date}::date+1)::timestamp AT TIME ZONE 'America/Mexico_City' AS day_end)
        SELECT r.id,r.started_at,r.ended_at,r.last_sync_at,p.seq,p.captured_at,p.lat,p.lng,p.accuracy,p.label
        FROM joya_gps_routes r CROSS JOIN bounds b
        LEFT JOIN joya_gps_points p ON p.route_id=r.id AND p.captured_at>=b.day_start AND p.captured_at<b.day_end
        WHERE r.started_at<b.day_end AND COALESCE(r.ended_at,r.started_at+interval '18 hours')>=b.day_start
        ORDER BY r.started_at,p.captured_at,p.seq LIMIT 15001`;
      const sessions=new Map();
      for(const r of rows.slice(0,15000)){
        if(!sessions.has(r.id))sessions.set(r.id,{id:r.id,startedAt:r.started_at,endedAt:r.ended_at,lastSyncAt:r.last_sync_at,points:[]});
        if(r.seq!=null)sessions.get(r.id).points.push({seq:Number(r.seq),at:r.captured_at,lat:Number(r.lat),lng:Number(r.lng),accuracy:Number(r.accuracy),label:r.label||''});
      }
      return res.status(200).json({ok:true,sessions:Array.from(sessions.values()),truncated:rows.length>15000});
    }
    return res.status(400).json({ok:false,error:'Acción GPS desconocida.'});
  }catch(e){
    // Nunca devolver tokens, coordenadas, claves ni mensajes SQL al visitante.
    console.error('JoYa GPS:',e.code||e.name||'error');
    return res.status(500).json({ok:false,error:'No se pudo completar la operación GPS. Verifica que el SQL de rutas se ejecutó en Neon.'});
  }
}
