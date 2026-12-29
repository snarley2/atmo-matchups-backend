import crypto from 'node:crypto';
import {promisify} from 'node:util';
import fs from 'node:fs/promises';
import pg from 'pg';
import {OFFICES,canonicalOffice} from '../offices.mjs';
import {validRepId,adminRole,nameParts} from './rep-identity.mjs';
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
export function registrationRep(agents,{office,repName}){
 if(!office||!OFFICES.some(o=>o.name===canonicalOffice(office)))throw fail('Choose your office.');
 const name=normalizedName(repName);
 const matches=agents.filter(a=>canonicalOffice(a.office)===canonicalOffice(office)&&normalizedName(a.repName)===name&&name);
 if(matches.length!==1)throw fail('Your name must match exactly one rep in your office roster. Ask a trainer to check Attendance.');
 if(validRepId(matches[0].rep_id)||(!matches[0].rep_id&&/-\d+$/.test(matches[0].repKey||'')&&!/^(?:prod-|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(matches[0].repKey||'')))throw fail('Your roster has a production ID. Use Rep ID sign-in instead.');
 return matches[0];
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
  const username=String(req.body.username||'').trim().toLowerCase(),password=String(req.body.password||'');
  if(!/^[a-z0-9._-]{3,40}$/.test(username)||password.length<10||password.length>128)throw fail('Use a 3–40 character username (letters, numbers, . _ -) and a 10–128 character password.');
  const agent=registrationRep(await getAgents(),req.body);
  const hash=await hashPassword(password);
  try{const result=await (await db()).query("INSERT INTO public.rep_accounts(id,office,rep_key,username,password_hash) VALUES($1,$2,$3,$4,$5) ON CONFLICT(office,rep_key) DO UPDATE SET id=excluded.id,username=excluded.username,password_hash=excluded.password_hash,status='pending',reviewed_at=NULL,reviewed_by=NULL,created_at=now() WHERE rep_accounts.status='rejected' RETURNING id",[crypto.randomUUID(),canonicalOffice(agent.office),String(agent.repKey),username,hash]);if(!result.rowCount)throw fail('An account request already exists. Ask a trainer.',409);}
  catch(e){if(e.code==='23505')throw fail('That username is unavailable.',409);throw e}
  res.status(201).json({status:'pending'});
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
export function registerAccountAdminRoutes(app,{requireAdmin}){
 app.get('/api/accounts/pending',requireAdmin,async(req,res,next)=>{try{
  const accounts=(await (await db()).query("SELECT id,office,rep_key,username,created_at FROM public.rep_accounts WHERE status='pending' ORDER BY created_at")).rows;
  const agents=await getAgents();res.json({accounts:accounts.map(({rep_key,...a})=>({...a,repKey:rep_key,repName:agents.find(r=>r.repKey===rep_key&&canonicalOffice(r.office)===a.office)?.repName||'Roster record missing'}))});
 }catch(e){next(e)}});
 app.post('/api/accounts/:id/:decision',requireAdmin,async(req,res,next)=>{try{
  const status={approve:'approved',reject:'rejected'}[req.params.decision];if(!status||!/^[0-9a-f-]{36}$/i.test(req.params.id))throw fail('Invalid request.');
  const result=await (await db()).query("UPDATE public.rep_accounts SET status=$2,reviewed_at=now(),reviewed_by=$3 WHERE id=$1 AND status='pending' RETURNING id",[req.params.id,status,req.admin.repKey]);if(!result.rowCount)throw fail('Request already reviewed or missing.',409);
  res.json({status});
 }catch(e){next(e)}});
}
