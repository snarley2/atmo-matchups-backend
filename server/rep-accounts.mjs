import crypto from 'node:crypto';
import {promisify} from 'node:util';
import fs from 'node:fs/promises';
import pg from 'pg';
import {OFFICES,canonicalOffice} from '../offices.mjs';
import {validRepId,normalizeRepId,adminRole,nameParts} from './rep-identity.mjs';
import {getAgents} from './sheets.mjs';
import {resolveRepLogin} from './rep-login.mjs';
const scrypt=promisify(crypto.scrypt);
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const normalizedName=value=>nameParts(value).sort().join(' ');
let pool,ready;
async function db(){
 if(!process.env.SUPABASE_DB_URL)throw new Error('Missing SUPABASE_DB_URL');
 pool ||= new pg.Pool({max:2,connectionString:process.env.SUPABASE_DB_URL,ssl:process.env.SUPABASE_DB_SSL==='false'?false:{rejectUnauthorized:process.env.SUPABASE_DB_SSL_VERIFY==='true'}});
 ready ||= fs.readFile(new URL('../supabase/rep-accounts.sql',import.meta.url),'utf8').then(sql=>pool.query(sql)).catch(error=>{ready=null;throw error});
 await ready;return pool;
}
// The signup form asks for a real production ID and the first/last name only.
const registrationId=value=>normalizeRepId(value);
const idKey=value=>registrationId(value).replace(/^CYD1-/,'').replace(/-/g,'');
const agentId=agent=>normalizeRepId(agent.rep_id||(/-\d+$/.test(agent.repKey||'')&&!/^(?:prod-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(agent.repKey||'')?agent.repKey:''));
const sameAgent=(a,b)=>String(a.repKey)===String(b.repKey)&&canonicalOffice(a.office)===canonicalOffice(b.office);
const realId=value=>validRepId(value)&&/^[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-\d+$/.test(value)&&!/^PROD-/i.test(value);
const generalId=()=>idKey(process.env.GENERAL_ADMIN_REP_ID||'MXM-1324');
function ensureAvailableId(agents,agent,repId){
 if(idKey(repId)===generalId()||agents.some(other=>!sameAgent(other,agent)&&validRepId(agentId(other))&&idKey(agentId(other))===idKey(repId)))throw fail('That Rep ID is already assigned. Ask a trainer to verify it.',409);
}
export function registrationRep(agents,{firstName,lastName,repId:rawId}={}){
 const first=String(firstName??'').trim(),last=String(lastName??'').trim(),repId=registrationId(rawId);
 if(!realId(repId))throw fail('Enter your full production Rep ID (for example WXF-8470). N/A is not valid.');
 if(!first||!last||first.length>70||last.length>70||!nameParts(first).length||!nameParts(last).length)throw fail('Enter your first and last name.');
 const requested=normalizedName(first+' '+last);
 // Match two names despite a middle name or a Last, First roster format.
 const nameMatches=agent=>{
  const name=String(agent.repName||'').replace(/\([^)]*\)/g,'').trim();
  const ordered=name.includes(',')?name.split(',').slice(1).join(' ')+' '+name.split(',')[0]:name;
  const parts=nameParts(ordered),firstParts=nameParts(first),lastParts=nameParts(last);
  return normalizedName(name)===requested||(parts.length>=firstParts.length+lastParts.length&&parts.slice(0,firstParts.length).join(' ')===firstParts.join(' ')&&parts.slice(-lastParts.length).join(' ')===lastParts.join(' '));
 };
 const matches=agents.filter(a=>a.repKey&&OFFICES.some(o=>o.name===canonicalOffice(a.office))&&nameMatches(a));
 if(matches.length!==1)throw fail('Your first and last name must match exactly one rep across the four office rosters. Ask a trainer to check Attendance.');
 const agent=matches[0],existing=agentId(agent);
 ensureAvailableId(agents,agent,repId);
 if(validRepId(existing)){
  if(idKey(existing)===idKey(repId))return {agent,repId:existing,alreadyLinked:true};
  throw fail('Your roster already has a different Rep ID. Ask a trainer to verify it.',409);
 }
 return {agent,repId,alreadyLinked:false};
}
const agentsTitle=()=>process.env.AGENTS_SHEET_NAME||'Agents';
async function lockedRoster(connection){
 const record=(await connection.query('SELECT rows FROM public.project_tabs WHERE title=$1 FOR UPDATE',[agentsTitle()])).rows[0];
 const rows=record?.rows||[],headers=rows[0]||[];
 if(!headers.includes('repKey')||!headers.includes('repName')||!headers.includes('office'))throw fail('The roster is unavailable. Ask a trainer to check Attendance.',409);
 const agents=rows.slice(1).map(row=>Object.fromEntries(headers.map((field,i)=>[field,row[i]??''])));
 return {rows,agents};
}
async function accountTransaction(fn){
 const connection=await (await db()).connect();
 try{await connection.query('BEGIN');const result=await fn(connection);await connection.query('COMMIT');return result;}
 catch(error){await connection.query('ROLLBACK');throw error;}
 finally{connection.release();}
}
export function approveRegistrationRows(rows,request){
 const headers=rows[0]||[],agents=rows.slice(1).map(row=>Object.fromEntries(headers.map((field,i)=>[field,row[i]??''])));
 const target={repKey:request.rep_key,office:request.office};
 const matches=agents.map((agent,index)=>({agent,index})).filter(({agent})=>sameAgent(agent,target));
 if(matches.length!==1)throw fail('The matching roster entry is missing or duplicated. Correct Attendance before approving.',409);
 const {agent,index}=matches[0];
 const {repId,agent:matched}=registrationRep(agents,{firstName:request.first_name,lastName:request.last_name,repId:request.requested_rep_id});
 if(!sameAgent(agent,matched))throw fail('The roster has changed. Reject this request and ask the rep to register again.',409);
 const updated=structuredClone(rows);
 let idColumn=headers.indexOf('rep_id');
 if(idColumn<0){idColumn=updated[0].length;updated[0].push('rep_id')}
 const row=updated[index+1];while(row.length<=idColumn)row.push('');
 row[idColumn]=repId;
 return updated;
}
export async function hashPassword(password){
 const salt=crypto.randomBytes(16).toString('hex');
 return salt+':'+(await scrypt(password,salt,64)).toString('hex');
}
export async function checkPassword(password,hash){
 const [salt,key]=String(hash||'').split(':');
 if(!salt||!key)return false;
 const actual=await scrypt(password,salt,64),expected=Buffer.from(key,'hex');
 return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected);
}
async function accountUser(account){
 if(!account||account.status!=='approved')throw fail('Account is not approved or is no longer active.',401);
 const agent=(await getAgents()).find(r=>String(r.repKey)===account.rep_key&&canonicalOffice(r.office)===account.office);
 if(!agent)throw fail('Your roster record is no longer available. Ask a trainer.',401);
 return {accountId:account.id,repKey:agent.repKey,repName:agent.repName,repId:validRepId(agent.rep_id)?agent.rep_id:'n/a',repType:agent.repType||'New Rep',office:account.office,isAdmin:adminRole(agent.repType),generalAdmin:false};
}
export async function resolveSessionUser(session){
 if(!session.accountId)return resolveRepLogin(session.repId,session.office);
 const account=(await (await db()).query('SELECT id,office,rep_key,status FROM public.rep_accounts WHERE id=$1',[session.accountId])).rows[0];
 return accountUser(account);
}
export function registerAccountRoutes(app,{issueSessionToken}){
 const attempts=new Map();
 const wrap=fn=>async(req,res,next)=>{try{
  const key=req.ip||'unknown',now=Date.now(),recent=(attempts.get(key)||[]).filter(t=>now-t<60000);
  if(recent.length>=12)throw fail('Too many attempts. Wait a minute.',429);
  attempts.set(key,[...recent,now]);if(attempts.size>5000)for(const [k,v] of attempts)if(now-v.at(-1)>60000)attempts.delete(k);
  await fn(req,res);
 }catch(e){next(e)}};
 app.post('/api/auth/register',wrap(async(req,res)=>{
  const result=await accountTransaction(async connection=>{
   const {agents}=await lockedRoster(connection);
   const {agent,repId,alreadyLinked}=registrationRep(agents,req.body);
   const office=canonicalOffice(agent.office);
   if(alreadyLinked)return {status:'linked',office,repId};
   const existing=(await connection.query("SELECT id,requested_rep_id FROM public.rep_id_requests WHERE office=$1 AND rep_key=$2 AND status='pending'",[office,String(agent.repKey)])).rows[0];
   if(existing){
    if(idKey(existing.requested_rep_id)===idKey(repId))return {status:'pending',office,repId};
    throw fail('A request is already waiting for trainer approval. Ask a trainer to review it.',409);
   }
   await connection.query("INSERT INTO public.rep_id_requests(id,office,rep_key,first_name,last_name,requested_rep_id) VALUES($1,$2,$3,$4,$5,$6)",[crypto.randomUUID(),office,String(agent.repKey),String(req.body.firstName).trim(),String(req.body.lastName).trim(),repId]);
   return {status:'pending',office,repId};
  });
  res.status(result.status==='linked'?200:201).json(result);
 }));
 app.post('/api/auth/account',wrap(async(req,res)=>{
  const username=String(req.body.username||'').trim().toLowerCase(),password=String(req.body.password||'');
  if(password.length>128||!username||username.length>40)throw fail('Invalid username or password.',401);
  const account=(await (await db()).query('SELECT * FROM public.rep_accounts WHERE username=$1',[username])).rows[0];
  if(!await checkPassword(password,account?.password_hash||'00000000000000000000000000000000:'+ '00'.repeat(64))||!account)throw fail('Invalid username or password.',401);
  if(account.status==='pending')throw fail('Waiting for trainer approval.',403);
  const user=await accountUser(account);res.json({token:issueSessionToken(user),user});
 }));
}
export function registerAccountAdminRoutes(app,{requireAdmin,onAgentsUpdated=()=>{}}){
 app.get('/api/accounts/pending',requireAdmin,async(req,res,next)=>{try{
  const accounts=(await (await db()).query("SELECT id,office,rep_key,username,NULL::text AS requested_rep_id,created_at FROM public.rep_accounts WHERE status='pending' UNION ALL SELECT id,office,rep_key,NULL::text AS username,requested_rep_id,created_at FROM public.rep_id_requests WHERE status='pending' ORDER BY created_at")).rows;
  const agents=await getAgents();res.json({accounts:accounts.map(({rep_key,...a})=>({...a,repKey:rep_key,repName:agents.find(r=>String(r.repKey)===rep_key&&canonicalOffice(r.office)===a.office)?.repName||'Roster record missing'}))});
 }catch(e){next(e)}});
 app.post('/api/accounts/:id/:decision',requireAdmin,async(req,res,next)=>{try{
  const status={approve:'approved',reject:'rejected'}[req.params.decision];if(!status||!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(req.params.id))throw fail('Invalid request.');
  const changed=await accountTransaction(async connection=>{
   // Lock the roster before request rows, the same order used by registration.
   const {rows}=await lockedRoster(connection);
   const request=(await connection.query("SELECT * FROM public.rep_id_requests WHERE id=$1 AND status='pending' FOR UPDATE",[req.params.id])).rows[0];
   if(request){
    if(status==='approved'){
     const updated=approveRegistrationRows(rows,request);
     await connection.query('UPDATE public.project_tabs SET rows=$2::jsonb,revision=revision+1,updated_at=now() WHERE title=$1',[agentsTitle(),JSON.stringify(updated)]);
    }
    await connection.query('UPDATE public.rep_id_requests SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1',[request.id,status,req.admin.repKey]);
    return status==='approved';
   }
   // Keep legacy username/password registrations and existing sessions usable.
   const result=await connection.query("UPDATE public.rep_accounts SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1 AND status='pending' RETURNING id",[req.params.id,status,req.admin.repKey]);if(!result.rowCount)throw fail('Request already reviewed or missing.',409);
   return false;
  });
  if(changed)onAgentsUpdated();
  res.json({status});
 }catch(e){next(e)}});
}
