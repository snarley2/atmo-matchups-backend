import {test,mock} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
const office='CANYON TUMAN';
let rows=[['repKey','repName','office','repType','team','rep_id'],['rep1','Jane Smith',office,'Trainer','Blue','n/a'],['rep2','Tom West','MADHAV MEHTA','New Rep','Red','R-1234']];
const agents=()=>rows.slice(1).map(row=>Object.fromEntries(rows[0].map((field,i)=>[field,row[i]])));
const requests=new Map();
const connection={async query(sql,args=[]){
 if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rows:[]};
 if(sql.startsWith('SELECT rows FROM public.project_tabs'))return {rows:[{rows:structuredClone(rows)}]};
 if(sql.startsWith('SELECT id,requested_rep_id'))return {rows:[...requests.values()].filter(r=>r.office===args[0]&&r.rep_key===args[1]&&r.status==='pending')};
 if(sql.startsWith('INSERT INTO public.rep_id_requests')){const [id,office,rep_key,first_name,last_name,requested_rep_id]=args;requests.set(id,{id,office,rep_key,first_name,last_name,requested_rep_id,status:'pending'});return {rows:[]}}
 if(sql.startsWith('SELECT * FROM public.rep_id_requests'))return {rows:[...requests.values()].filter(r=>r.id===args[0]&&r.status==='pending')};
 if(sql.startsWith('UPDATE public.project_tabs')){rows=JSON.parse(args[1]);return {rows:[]}}
 if(sql.startsWith('UPDATE public.rep_id_requests')){requests.get(args[0]).status=args[1];return {rows:[]}}
 if(sql.startsWith('UPDATE public.rep_accounts'))return {rowCount:0,rows:[]};
 throw new Error('Unexpected query '+sql);
},release(){}};
class Pool{
 async query(sql){if(sql.startsWith('CREATE TABLE'))return {};if(sql.startsWith('SELECT id,office,rep_key,username'))return {rows:[...requests.values()].filter(r=>r.status==='pending')};throw new Error('Unexpected query '+sql)}
 async connect(){return connection}
}
mock.module('pg',{defaultExport:{Pool}});
mock.module('../server/sheets.mjs',{namedExports:{getAgents:async()=>agents()}});
mock.module('../server/production-import.mjs',{namedExports:{refreshProductionCache:async()=>{},synchronizeRepIdentities:async()=>{}}});
process.env.SUPABASE_DB_URL='postgres://test-only';
const {registerAccountRoutes,registerAccountAdminRoutes}=await import('../server/rep-accounts.mjs');
const {resolveRepLogin}=await import('../server/rep-login.mjs');
test('three-field signup waits for admin approval and then supports existing ID login',async()=>{
 let notifications=0;
 const app=express();app.use(express.json());
 registerAccountRoutes(app,{issueSessionToken:()=>{throw new Error('Registration must not issue a session')}});
 registerAccountAdminRoutes(app,{requireAdmin:(req,res,next)=>req.get('x-admin')==='yes'?(req.admin={repKey:'coach'},next()):res.status(403).json({error:'Admin required'}),onAgentsUpdated:()=>notifications++});
 app.use((error,req,res,next)=>res.status(error.status||500).json({error:error.message}));
 const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
 const base='http://127.0.0.1:'+server.address().port;
 const send=(path,body,admin=false)=>fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json',...(admin?{'x-admin':'yes'}:{})},body:JSON.stringify(body)});
 try{
  const path='/api/auth/register',body={repId:'WXF-8470',firstName:'Jane',lastName:'Smith'};
  assert.equal((await send(path,{...body,repId:'n/a'})).status,400);
  assert.equal((await send(path,{...body,repId:'R-1234'})).status,409);
  const submitted=await send(path,body);assert.equal(submitted.status,201);assert.equal((await submitted.json()).status,'pending');
  assert.equal((await send(path,body)).status,201);assert.equal(requests.size,1);
  await assert.rejects(resolveRepLogin(body.repId,office),e=>e.status===404);
  assert.equal((await fetch(base+'/api/accounts/pending')).status,403);
  const {accounts}=await (await fetch(base+'/api/accounts/pending',{headers:{'x-admin':'yes'}})).json();
  assert.equal(accounts[0].requested_rep_id,body.repId);
  const approve='/api/accounts/'+accounts[0].id+'/approve';
  assert.equal((await send(approve,{})).status,403);
  assert.equal((await send(approve,{},true)).status,200);
  assert.equal(notifications,1);assert.equal(agents()[0].team,'Blue');
  const user=await resolveRepLogin(body.repId,office);assert.equal(user.repKey,'rep1');assert.equal(user.isAdmin,true);
  assert.equal((await send(approve,{},true)).status,409);
  assert.equal((await (await send(path,body)).json()).status,'linked');
 }finally{await new Promise(resolve=>server.close(resolve))}
});
