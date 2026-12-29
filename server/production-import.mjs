import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import {google} from "googleapis";
import pg from "pg";
import {validRepId} from "./rep-identity.mjs";
import {syncProductionIdentities} from "./identity-migration.mjs";
import {PRODUCTION_SOURCES} from "../production-sources.mjs";
import {parseProductionRows,setProductionLogRecords,getProductionLogRecords,productionOffice} from "./production-csv.mjs";

let pool, schemaReady, refreshPromise, importedAt=0, inFlight, cacheStatus=[];
export const getProductionCacheStatus=()=>cacheStatus;
const LOCK="atmo-production-import";
export const easternDate=()=>new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date());
function database(){
  if(!process.env.SUPABASE_DB_URL)throw new Error("Missing SUPABASE_DB_URL");
  return pool ||= new pg.Pool({connectionString:process.env.SUPABASE_DB_URL,max:3,ssl:process.env.SUPABASE_DB_SSL==="false"?false:{rejectUnauthorized:process.env.SUPABASE_DB_SSL_VERIFY==="true"}});
}
async function ensureSchema(){
  if(!schemaReady)schemaReady=fs.readFile(new URL("../supabase/production.sql",import.meta.url),"utf8").then(sql=>database().query(sql)).catch(error=>{schemaReady=null;throw error});
  return schemaReady;
}
// Compact titles include 101726, 1017 and 103. Saturday validation and the
// current-week upper bound distinguish them from old tabs from other years.
export function productionWeekEnd(title,today=easternDate()){
  const date=new Date(`${today}T12:00:00Z`);
  const upper=new Date(date.getTime()+(6-date.getUTCDay())*86400000).toISOString().slice(0,10);
  const year=date.getUTCFullYear();
  const candidates=[];
  const add=(month,day,y)=>{
    y=Number(y);if(y<100)y+=2000;
    const d=new Date(Date.UTC(y,Number(month)-1,Number(day),12));
    if(d.getUTCFullYear()!==y||d.getUTCMonth()!==Number(month)-1||d.getUTCDate()!==Number(day)||d.getUTCDay()!==6)return;
    const iso=d.toISOString().slice(0,10);
    if(iso<=upper&&d>=new Date(`${year-2}-01-01T00:00:00Z`))candidates.push(iso);
  };
  const text=String(title).trim();
  const separated=text.match(/^(\d{1,2})[./_-](\d{1,2})(?:[./_-](\d{2}|\d{4}))?$/);
  if(separated){const [,m,d,y]=separated;for(const yy of y?[y]:[year,year-1,year-2])add(m,d,yy);}
  else if(/^\d{3,6}$/.test(text)){
    for(const ml of [1,2])for(const dl of [1,2]){
      if(ml+dl===text.length)for(const yy of [year,year-1,year-2])add(text.slice(0,ml),text.slice(ml),yy);
      if(ml+dl+2===text.length)add(text.slice(0,ml),text.slice(ml,ml+dl),text.slice(-2));
    }
  }
  return candidates.sort().at(-1)||null;
}
// Noctis uses Sunday start dates for draft/active tabs and Saturday end
// dates for completed ones. Match recent real calendar dates explicitly;
// compact titles like 1227 must not be misread as a two-digit year.
function titleMatchesDate(title,date){
  const month=date.getUTCMonth()+1,day=date.getUTCDate(),year=date.getUTCFullYear();
  const m=String(month),d=String(day),mm=m.padStart(2,'0'),dd=d.padStart(2,'0'),yy=String(year).slice(-2);
  const forms=new Set();
  for(const mPart of new Set([m,mm]))for(const dPart of new Set([d,dd])){
    for(const suffix of ['',yy,String(year)])forms.add(mPart+dPart+suffix);
    for(const separator of ['/','.','-','_'])for(const suffix of ['',separator+yy,separator+year])forms.add(mPart+separator+dPart+suffix);
  }
  return forms.has(String(title).trim());
}
export function noctisWeekEnd(title,today=easternDate()){
  const date=new Date(today+'T12:00:00Z'),start=date.getTime()-date.getUTCDay()*86400000;
  for(let offset=0;offset<12;offset++){
    const sunday=new Date(start-offset*7*86400000),saturday=new Date(sunday.getTime()+6*86400000);
    if(titleMatchesDate(title,saturday)||titleMatchesDate(title,sunday))return saturday.toISOString().slice(0,10);
  }
  return productionWeekEnd(title,today);
}
export function selectProductionTabs(sheets,today,office){
  const noctis=office==="CANYON TUMAN";
  const tabs=sheets.map(sheet=>({...sheet.properties,weekEnd:noctis?noctisWeekEnd(sheet.properties.title,today):productionWeekEnd(sheet.properties.title,today)})).filter(tab=>tab.weekEnd).sort((a,b)=>{
    const byWeek=b.weekEnd.localeCompare(a.weekEnd);if(byWeek||!noctis)return byWeek;
    // Prefer the actual completed Saturday tab over a copied Sunday template.
    const date=new Date(a.weekEnd+"T12:00:00Z");
    return Number(titleMatchesDate(b.title,date))-Number(titleMatchesDate(a.title,date));
  });
  // Four weeks for Noctis: a current rep can have no worked day in either
  // of the most recent two tabs. Older dated rows preserve last-worked totals.
  const weeks=new Set();return tabs.filter(tab=>{if(weeks.has(tab.weekEnd))return false;weeks.add(tab.weekEnd);return true}).slice(0,noctis?4:2);
}

function sheetsClient(){
  const keyFile=process.env.GOOGLE_SERVICE_ACCOUNT_FILE||process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const raw=process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  const credentials=raw?JSON.parse(raw):process.env.GOOGLE_CLIENT_EMAIL&&process.env.GOOGLE_PRIVATE_KEY?{client_email:process.env.GOOGLE_CLIENT_EMAIL,private_key:process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g,"\n")}:undefined;
  if(!keyFile&&!credentials)throw new Error("Production imports require a Google service account with read access to the four production workbooks");
  const auth=new google.auth.GoogleAuth({...keyFile?{keyFile:path.resolve(keyFile)}:{credentials},scopes:["https://www.googleapis.com/auth/spreadsheets.readonly"]});
  return google.sheets({version:"v4",auth});
}
export async function fetchProductionSnapshots(client,today=easternDate(),{allowPartial=false}={}){
  const snapshots=[],failures=[];
  for(const originalSource of PRODUCTION_SOURCES){
    // Override only Noctis if its live Google Sheet was replaced. A local
    // Excel attachment cannot tell us the live Google spreadsheet ID.
    const override=process.env.NOCTIS_PRODUCTION_SHEET_ID?.trim();
    const source=originalSource.office==="CANYON TUMAN"&&override?{...originalSource,spreadsheetId:override.match(/\/spreadsheets\/d\/([^/]+)/)?.[1]||override}:originalSource;
    const officeSnapshots=[];
    try{
    const book=await client.spreadsheets.get({spreadsheetId:source.spreadsheetId,fields:"sheets.properties"},{timeout:30000});
    const tabs=selectProductionTabs(book.data.sheets||[],today,source.office);
    if(!tabs.length)throw new Error(`${source.office}: no dated production tabs found`);
    for(const tab of tabs){
      try{
      const range=`'${tab.title.replace(/'/g,"''")}'!A:AZ`;
      const response=await client.spreadsheets.values.get({spreadsheetId:source.spreadsheetId,range,valueRenderOption:"UNFORMATTED_VALUE"},{timeout:30000});
      const rows=response.data.values||[];
      const idHeader=rows.find(row=>row.some(cell=>/^rep\s*id$|^agent\s*id$/i.test(String(cell||"").trim())));
      if(idHeader){
        const idColumn=idHeader.findIndex(cell=>/^rep\s*id$|^agent\s*id$/i.test(String(cell||"").trim()));
        let number=idColumn+1,letters="";while(number){number--;letters=String.fromCharCode(65+number%26)+letters;number=Math.floor(number/26);}
        const formatted=await client.spreadsheets.values.get({spreadsheetId:source.spreadsheetId,range:`'${tab.title.replace(/'/g,"''")}'!${letters}:${letters}`,valueRenderOption:"FORMATTED_VALUE"},{timeout:30000});
        for(let i=0;i<rows.length;i++)if(formatted.data.values?.[i]?.[0]!==undefined)rows[i][idColumn]=String(formatted.data.values[i][0]);
      }
      const fileName=`${source.prefix} - ${tab.weekEnd.slice(5,7)}.${tab.weekEnd.slice(8,10)}.${tab.weekEnd.slice(0,4)}.sheet`;
      const parsed=parseProductionRows(rows,fileName);
      const records=[...new Map(parsed.map(record=>[repIdentity(source.office,record),record])).values()];
      if(!records.length)throw new Error(`${source.office} / ${tab.title}: no valid reps found; keeping stored production`);
      officeSnapshots.push({...source,...tab,rows,records});
      }catch(error){if(!allowPartial)throw error;failures.push({office:source.office,weekEnd:tab.weekEnd,error:error.message});console.error("[production-import]",source.office,tab.weekEnd,error.message);}
    }
    snapshots.push(...officeSnapshots);
    }catch(error){if(!allowPartial)throw error;failures.push({office:source.office,error:error.message});console.error("[production-import]",source.office,error.message);}
  }
  if(!snapshots.length&&failures.length)throw new Error("All production sources failed: "+failures.map(f=>f.office+": "+f.error).join("; "));
  snapshots.failures=failures;return snapshots;
}
function repIdentity(office,record){return (validRepId(record.repId)?record.repId:"") || "prod-"+crypto.createHash("sha256").update(`${office}|${record.keys.at(-1)}`).digest("hex").slice(0,24);}
export async function saveProductionSnapshots(connection,snapshots){
  await connection.query("BEGIN");
  try{
    for(const snapshot of snapshots){
      const {office,weekEnd,spreadsheetId,sheetId,title,rows,records}=snapshot;
      await connection.query(`INSERT INTO public.production_weeks(office,week_end,spreadsheet_id,gid,source_title,raw_rows,records)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) ON CONFLICT(office,week_end) DO UPDATE SET
        spreadsheet_id=excluded.spreadsheet_id,gid=excluded.gid,source_title=excluded.source_title,raw_rows=excluded.raw_rows,records=excluded.records,imported_at=now()`,[office,weekEnd,spreadsheetId,sheetId,title,JSON.stringify(rows),JSON.stringify(records)]);
      await connection.query("DELETE FROM public.production_weekly_reps WHERE office=$1 AND week_end=$2",[office,weekEnd]);
      await connection.query("DELETE FROM public.production_days WHERE office=$1 AND work_date BETWEEN $2::date - 6 AND $2::date",[office,weekEnd]);
      for(const record of records){
        const repKey=repIdentity(office,record), name=record.repName.replace(/[↑↓]/g,"").trim();
        const electric=record.weekElectric??null,gas=record.weekGas??null,production=electric!==null&&gas!==null?electric*40+gas*18:null;
        await connection.query("INSERT INTO public.production_weekly_reps(office,rep_key,rep_name,week_end,electric,gas,production) VALUES($1,$2,$3,$4,$5,$6,$7)",[office,repKey,name,weekEnd,electric,gas,production]);
        for(const day of record.days||[])await connection.query("INSERT INTO public.production_days(office,rep_key,rep_name,work_date,worked,electric,gas,partials,production) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)",[office,repKey,name,day.date,day.worked,day.electric,day.gas,day.partials,day.production]);
      }
    }
    await connection.query("COMMIT");
  }catch(error){await connection.query("ROLLBACK");throw error;}
}
export async function refreshProductionCache(force=false){
  if(!force&&Date.now()-importedAt<60000)return;
  if(refreshPromise){if(!force)return refreshPromise;await refreshPromise;}
  refreshPromise=(async()=>{
    await ensureSchema();
    const result=await database().query('SELECT office,week_end::text AS "weekEnd",imported_at AS "importedAt",records FROM public.production_weeks ORDER BY week_end DESC,office');
    cacheStatus=result.rows.map(({office,weekEnd,importedAt})=>({office,weekEnd,importedAt}));
    setProductionLogRecords(result.rows.flatMap(row=>row.records.map(record=>({...record,office:row.office,weekEnd:row.weekEnd}))));importedAt=Date.now();
  })().finally(()=>{refreshPromise=null});return refreshPromise;
}
export async function importProductionSheets(){
  if(inFlight)return {skipped:true,reason:"already running"};
  inFlight=true;let connection,locked=false;
  try{
    await ensureSchema();connection=await database().connect();
    const result=await connection.query("SELECT pg_try_advisory_lock(hashtext($1)) AS locked",[LOCK]);locked=result.rows[0].locked;
    if(!locked)return {skipped:true,reason:"another server is importing"};
    const snapshots=await fetchProductionSnapshots(sheetsClient(),easternDate(),{allowPartial:true});
    await saveProductionSnapshots(connection,snapshots);await refreshProductionCache(true);
    await syncProductionIdentities(connection,getProductionLogRecords());
    console.log(`[production-import] Stored ${snapshots.length} office/week snapshots in Supabase`);
    return {success:true,weeks:snapshots.length,reps:snapshots.reduce((sum,snapshot)=>sum+snapshot.records.length,0),failures:snapshots.failures||[],offices:[...new Set(snapshots.map(s=>s.office))]};
  }finally{
    if(locked)await connection.query("SELECT pg_advisory_unlock(hashtext($1))",[LOCK]).catch(()=>{});
    connection?.release();inFlight=false;
  }
}
export async function synchronizeRepIdentities(){
  await refreshProductionCache();
  const connection=await database().connect();
  try{return await syncProductionIdentities(connection,getProductionLogRecords().filter(record=>record.office||productionOffice(record.sourceFile)).map(record=>({...record,office:record.office||productionOffice(record.sourceFile)})));}
  finally{connection.release();}
}
export async function closeProductionDatabase(){if(pool)await pool.end();pool=undefined;schemaReady=null;importedAt=0;}
