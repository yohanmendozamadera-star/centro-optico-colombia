import { createClient } from "npm:@supabase/supabase-js@2.76.1";

const cors={"Access-Control-Allow-Origin":"*","Access-Control-Allow-Headers":"authorization, x-client-info, apikey, content-type, x-cron-secret","Access-Control-Allow-Methods":"POST, OPTIONS"};
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{...cors,"Content-Type":"application/json"}});
const env=(name:string)=>{const value=Deno.env.get(name);if(!value)throw new Error(`Falta configurar ${name}`);return value;};
const money=(value:number)=>new Intl.NumberFormat("es-CO",{style:"currency",currency:"COP",maximumFractionDigits:0}).format(value);
const date=(value:string)=>new Intl.DateTimeFormat("es-CO",{dateStyle:"long",timeZone:"America/Bogota"}).format(new Date(`${value}T12:00:00-05:00`));
const escape=(value:unknown)=>String(value??"").replace(/[&<>'"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[c]||c));
const isoDate=(value:Date)=>value.toISOString().slice(0,10);
const calendarDate=(year:number,month:number,day:number)=>new Date(Date.UTC(year,month,day,12));
const plusDays=(value:Date,days:number)=>new Date(value.getTime()+days*86400000);

function billingPeriod(year:number,month:number,config:any){
  const startDay=Number(String(config.fecha_inicio||"2026-11-20").slice(-2))||20;
  const generationDay=Number(config.dia_generacion||17),dueDay=Number(config.dia_vencimiento||7),graceDays=Number(config.dias_gracia??0);
  const from=calendarDate(year,month,startDay),next=calendarDate(year,month+1,startDay),to=plusDays(next,-1);
  const generated=calendarDate(year,month+(generationDay>startDay?-1:0),generationDay);
  const due=calendarDate(year,month+(dueDay<startDay?1:0),dueDay);
  const restriction=plusDays(due,graceDays+1);
  return{from:isoDate(from),to:isoDate(to),generated:isoDate(generated),due:isoDate(due),restriction:isoDate(restriction),reference:`SUB-${isoDate(from).slice(0,7)}`};
}

async function ensureBillingSchedules(admin:any,config:any,today:string){
  const now=new Date(`${today}T12:00:00-05:00`),year=now.getFullYear(),month=now.getMonth();
  for(const offset of [-1,0]){
    const base=new Date(year,month+offset,1,12),period=billingPeriod(base.getFullYear(),base.getMonth(),config);
    if(today < period.generated || period.from < String(config.fecha_inicio||period.from))continue;
    const chargeRecord={referencia:period.reference,periodo_desde:period.from,periodo_hasta:period.to,fecha_generacion:period.generated,fecha_vencimiento:period.due,concepto:config.concepto,valor:config.valor_mensual,correo_cliente:config.correo_facturacion,estado:"pendiente",bold_entorno:config.ambiente};
    const {error:chargeError}=await admin.from("cobros_suscripcion").upsert(chargeRecord,{onConflict:"periodo_desde,periodo_hasta",ignoreDuplicates:true});
    if(chargeError)throw chargeError;
    const {data:charge,error:findError}=await admin.from("cobros_suscripcion").select("id").eq("periodo_desde",period.from).eq("periodo_hasta",period.to).single();
    if(findError||!charge)throw findError||new Error("No fue posible preparar el cobro mensual");
    const notifications:any[]=[{cobro_id:charge.id,tipo:"cobro_generado",fecha_programada:period.generated}];
    for(let reminder=plusDays(new Date(`${period.generated}T12:00:00Z`),2);isoDate(reminder)<=period.due;reminder=plusDays(reminder,2))notifications.push({cobro_id:charge.id,tipo:"recordatorio",fecha_programada:isoDate(reminder)});
    notifications.push({cobro_id:charge.id,tipo:"restriccion",fecha_programada:period.restriction});
    const {error:notificationError}=await admin.from("notificaciones_suscripcion").upsert(notifications,{onConflict:"cobro_id,tipo,fecha_programada",ignoreDuplicates:true});
    if(notificationError)throw notificationError;
  }
}

async function ensureBoldLink(admin:any,charge:any,config:any){
  if(charge.bold_link)return charge;
  const testMode=config.ambiente!=="produccion",identityKey=env(testMode?"BOLD_IDENTITY_KEY_TEST":"BOLD_IDENTITY_KEY");
  const expiry=new Date(`${charge.fecha_vencimiento}T23:59:59-05:00`);expiry.setDate(expiry.getDate()+Number(config.dias_gracia??0));
  const response=await fetch("https://integrations.api.bold.co/online/link/v1",{method:"POST",headers:{Authorization:`x-api-key ${identityKey}`,"Content-Type":"application/json"},body:JSON.stringify({
    amount_type:"CLOSE",amount:{currency:"COP",total_amount:Number(charge.valor),tip_amount:0},reference:String(charge.referencia).replace(/[^A-Za-z0-9_-]/g,"-").slice(0,60),description:String(charge.concepto).slice(0,100),expiration_date:expiry.getTime()*1e6,callback_url:Deno.env.get("APP_URL")||"https://centroopticodecolombia.com/",payer_email:charge.correo_cliente,
  })});
  const payload=await response.json().catch(()=>({}));
  if(!response.ok){
    const detail=Array.isArray(payload?.errors)?payload.errors.map((x:any)=>x?.message||x?.description||JSON.stringify(x)).filter(Boolean).join(" · "):payload?.errors?JSON.stringify(payload.errors):payload?.message||JSON.stringify(payload);
    throw new Error(`Bold respondió ${response.status}${detail?`: ${String(detail).slice(0,600)}`:""}`);
  }
  const paymentLink=payload?.payload?.payment_link,url=payload?.payload?.url;if(!paymentLink||!url)throw new Error("Bold no devolvió un enlace de pago válido");
  const {error}=await admin.from("cobros_suscripcion").update({bold_link:url,bold_referencia:paymentLink,bold_entorno:testMode?"pruebas":"produccion",updated_at:new Date().toISOString()}).eq("id",charge.id);if(error)throw error;
  return {...charge,bold_link:url,bold_referencia:paymentLink,bold_entorno:testMode?"pruebas":"produccion"};
}

async function refreshBoldStatus(admin:any,charge:any,config:any){
  if(!charge.bold_referencia||charge.estado==="pagado")return charge;
  const testMode=config.ambiente!=="produccion",identityKey=env(testMode?"BOLD_IDENTITY_KEY_TEST":"BOLD_IDENTITY_KEY");
  const response=await fetch(`https://integrations.api.bold.co/online/link/v1/${encodeURIComponent(charge.bold_referencia)}`,{headers:{Authorization:`x-api-key ${identityKey}`}});
  const payload=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(payload?.message||`No fue posible consultar el pago en Bold (${response.status})`);
  const result=payload?.payload||payload,status=String(result?.status||"").toUpperCase();
  const mapped=status==="PAID"?"pagado":status==="EXPIRED"?"vencido":["REJECTED","CANCELLED"].includes(status)?"fallido":charge.estado;
  if(mapped===charge.estado)return charge;
  const update:any={estado:mapped,bold_transaccion:result?.transaction_id||charge.bold_transaccion,metodo_pago:result?.payment_method||charge.metodo_pago,updated_at:new Date().toISOString()};
  if(mapped==="pagado")update.pagado_at=new Date().toISOString();
  const {error}=await admin.from("cobros_suscripcion").update(update).eq("id",charge.id);if(error)throw error;
  if(mapped==="pagado"){
    await Promise.all([
      admin.from("configuracion_suscripcion").update({estado:"activa",updated_at:new Date().toISOString()}).eq("id",true),
      admin.from("notificaciones_suscripcion").update({estado:"omitida",updated_at:new Date().toISOString()}).eq("cobro_id",charge.id).in("estado",["programada","error"]),
    ]);
  }
  return {...charge,...update};
}

async function sendEmail(notification:any,charge:any,config:any){
  const apiKey=env("RESEND_API_KEY"),fromEmail=env("RESEND_FROM_EMAIL"),fromName=env("RESEND_FROM_NAME"),replyTo=env("RESEND_REPLY_TO");
  const isGenerated=notification.tipo==="cobro_generado",isRestricted=notification.tipo==="restriccion";
  const subject=isGenerated?`Nuevo cobro de suscripción ${charge.referencia}`:isRestricted?"Acceso restringido por pago pendiente":`Recordatorio de pago ${charge.referencia}`;
  const heading=isGenerated?"Se generó su cobro mensual":isRestricted?"El pago continúa pendiente":"Recordatorio de pago pendiente";
  const message=isGenerated
    ?`Ya está disponible el detalle correspondiente al periodo del ${date(charge.periodo_desde)} al ${date(charge.periodo_hasta)}.`
    :isRestricted
      ?`La fecha límite de pago fue el ${date(charge.fecha_vencimiento)}. Los módulos de agendamiento y ventas permanecerán restringidos hasta confirmar el pago.`
      :`Aún no se registra el pago con vencimiento del ${date(charge.fecha_vencimiento)}.`;
  const button=charge.bold_link?`<p style="margin:28px 0"><a href="${escape(charge.bold_link)}" style="background:#8f1598;color:#fff;text-decoration:none;padding:14px 22px;border-radius:10px;font-weight:700">Pagar con Bold</a></p>`:"";
  const html=`<!doctype html><html><body style="margin:0;background:#f5f2f7;font-family:Arial,sans-serif;color:#21172a"><div style="max-width:620px;margin:32px auto;background:#fff;border-radius:18px;overflow:hidden"><div style="background:#430b45;color:#fff;padding:24px 30px"><strong>Centro Óptico de Colombia Group</strong></div><div style="padding:30px"><h1 style="font-size:24px">${heading}</h1><p>${message}</p><div style="background:#faf7fb;border:1px solid #eadfec;border-radius:12px;padding:18px"><p><b>Concepto:</b> ${escape(charge.concepto)}</p><p><b>Valor:</b> ${money(Number(charge.valor))}</p><p><b>Referencia:</b> ${escape(charge.referencia)}</p></div>${button}<p style="font-size:13px;color:#6d6272">Si ya realizó el pago, puede ignorar este mensaje.</p></div></div></body></html>`;
  const response=await fetch("https://api.resend.com/emails",{method:"POST",headers:{Authorization:`Bearer ${apiKey}`,"Content-Type":"application/json","Idempotency-Key":`suscripcion/${notification.id}`},body:JSON.stringify({from:`${fromName} <${fromEmail}>`,to:[charge.correo_cliente],reply_to:replyTo,subject,html})});
  const payload=await response.json().catch(()=>({}));
  if(!response.ok)throw new Error(payload?.message||`Resend respondió ${response.status}`);
  return payload?.id;
}

Deno.serve(async(req:Request)=>{
  if(req.method==="OPTIONS")return new Response("ok",{headers:cors});
  if(req.method!=="POST")return json({error:"Método no permitido"},405);
  try{
    const supplied=req.headers.get("x-cron-secret"),cronSecret=Deno.env.get("SUBSCRIPTION_CRON_SECRET");
    if(!cronSecret||supplied!==cronSecret)return json({error:"Solicitud no autorizada"},401);
    const admin=createClient(env("SUPABASE_URL"),env("SUPABASE_SERVICE_ROLE_KEY"),{auth:{persistSession:false}});
    const today=new Intl.DateTimeFormat("en-CA",{timeZone:"America/Bogota",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
    const {data:config,error:configError}=await admin.from("configuracion_suscripcion").select("*").eq("id",true).single();
    if(configError||!config)throw new Error("La configuración de suscripción está incompleta");
    await ensureBillingSchedules(admin,config,today);
    const {data:rows,error}=await admin.from("notificaciones_suscripcion").select("*,cobros_suscripcion(*)").in("estado",["programada","error"]).lte("fecha_programada",today).order("fecha_programada");
    if(error)throw error;
    const results=[];
    for(const notification of rows||[]){
      let charge=(notification as any).cobros_suscripcion;
      try{
        if(charge?.bold_referencia)charge=await refreshBoldStatus(admin,charge,config);
        if(!charge||charge.estado==="pagado"||charge.estado==="anulado"){
          await admin.from("notificaciones_suscripcion").update({estado:"omitida",updated_at:new Date().toISOString()}).eq("id",notification.id);
          results.push({id:notification.id,estado:"omitida"});continue;
        }
        charge=await ensureBoldLink(admin,charge,config);
        const emailId=await sendEmail(notification,charge,config);
        await admin.from("notificaciones_suscripcion").update({estado:"enviada",enviada_at:new Date().toISOString(),intentos:Number(notification.intentos||0)+1,ultimo_error:null,updated_at:new Date().toISOString()}).eq("id",notification.id);
        if(notification.tipo==="restriccion")await admin.from("configuracion_suscripcion").update({estado:"restringida",updated_at:new Date().toISOString()}).eq("id",true);
        results.push({id:notification.id,estado:"enviada",email_id:emailId});
      }catch(sendError){
        const message=sendError instanceof Error?sendError.message:"No se pudo enviar el correo";
        await admin.from("notificaciones_suscripcion").update({estado:"error",intentos:Number(notification.intentos||0)+1,ultimo_error:message,updated_at:new Date().toISOString()}).eq("id",notification.id);
        results.push({id:notification.id,estado:"error",error:message});
      }
    }
    return json({ok:true,fecha:today,procesadas:results.length,resultados:results});
  }catch(error){return json({error:error instanceof Error?error.message:"Error inesperado"},500);}
});
