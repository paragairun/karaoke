import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.89.0";
const json=(body:unknown,status=200)=>new Response(JSON.stringify(body),{status,headers:{"Content-Type":"application/json"}});
serve(async(req)=>{
 if(req.method!=="POST")return json({error:"Method not allowed"},405);
 const key=Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
 if(!key||req.headers.get("authorization")!==`Bearer ${key}`)return json({error:"Forbidden"},403);
 const url=Deno.env.get("SUPABASE_URL")!,admin=createClient(url,key);
 try{
  const body=await req.json().catch(()=>({}));let queued=0;
  if(body.action==="reengagement"){const r=await admin.rpc("enqueue_reengagement_notifications");if(r.error)throw r.error;queued=Number(r.data??0);}
  const q=await admin.from("android_notification_outbox").select("id,user_id,kind,title,body,route")
   .is("sent_at",null).order("created_at",{ascending:true}).limit(100);
  if(q.error)throw q.error;let sent=0,failed=0,skipped=0;
  for(const item of q.data??[]){
   const pref=item.kind==="party_joined"?"party_updates":item.kind==="achievement"?"achievement_alerts":"reengagement";
   const p=await admin.from("android_notification_preferences").select(pref).eq("user_id",item.user_id).maybeSingle();
   const enabled=p.data?p.data[pref]===true:item.kind!=="reengagement";
   if(!enabled){await admin.from("android_notification_outbox").update({sent_at:new Date().toISOString(),last_error:"disabled by preference"}).eq("id",item.id);skipped++;continue;}
   const response=await fetch(url+"/functions/v1/send-android-push",{method:"POST",
    headers:{Authorization:`Bearer ${key}`,"Content-Type":"application/json"},
    body:JSON.stringify({user_id:item.user_id,title:item.title,body:item.body,route:item.route})});
   if(response.ok){const result=await response.json();
    if(Number(result.sent??0)>0||result.reason==="No registered Android devices"){
     await admin.from("android_notification_outbox").update({sent_at:new Date().toISOString(),attempts:1}).eq("id",item.id);sent++;
    }else{await admin.from("android_notification_outbox").update({attempts:1,last_error:"FCM delivery failed"}).eq("id",item.id);failed++;}
   }else{await admin.from("android_notification_outbox").update({attempts:1,last_error:(await response.text()).slice(0,500)}).eq("id",item.id);failed++;}
  }
  return json({reengagementQueued:queued,processed:(q.data??[]).length,sent,failed,skipped});
 }catch(e){console.error("[process-android-notifications]",e);return json({error:e instanceof Error?e.message:"Processing failed"},500);}
});