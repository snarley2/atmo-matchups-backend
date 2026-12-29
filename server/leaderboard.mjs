import {OFFICES,canonicalOffice} from '../offices.mjs';
import {validRepId,normalizeRepId,nameParts,uniqueNameMatch} from './rep-identity.mjs';
const day=86400000;
export function productionWeekDates(today){
 const date=new Date(today+'T12:00:00Z'),end=date.getTime()+(6-date.getUTCDay())*day;
 const iso=t=>new Date(t).toISOString().slice(0,10);
 return {current:{start:iso(end-6*day),end:iso(end)},previous:{start:iso(end-13*day),end:iso(end-7*day)}};
}
const nameKey=name=>nameParts(name).sort().join(' ');
function findRecord(agent,records){
 const id=normalizeRepId(agent.rep_id);
 if(validRepId(id)){
  const exact=records.filter(r=>validRepId(r.repId)&&normalizeRepId(r.repId)===id);
  if(exact.length===1)return exact[0];
 }
 const candidates=records.filter(r=>!validRepId(id)||!validRepId(r.repId)||normalizeRepId(r.repId)===id);
 const exact=candidates.filter(r=>nameKey(r.repName)===nameKey(agent.repName));
 return exact.length===1?exact[0]:exact.length>1?null:uniqueNameMatch(candidates,agent.repName);
}
function totals(electric,gas,source){
 if(electric==null||gas==null||!Number.isFinite(Number(electric))||!Number.isFinite(Number(gas)))return null;
 return {electric:Number(electric),gas:Number(gas),points:Number(electric)*40+Number(gas)*18,source};
}
export function buildLeaderboard(agents,records,status,today){
 const weeks=productionWeekDates(today);
 const rows=agents.filter(a=>OFFICES.some(o=>o.name===canonicalOffice(a.office))).map(agent=>{
  const office=canonicalOffice(agent.office),officeRecords=records.filter(r=>r.office===office);
  const current=findRecord(agent,officeRecords.filter(r=>r.weekEnd===weeks.current.end));
  const previous=findRecord(agent,officeRecords.filter(r=>r.weekEnd===weeks.previous.end));
  return {repKey:agent.repKey,repName:agent.repName,office,repType:agent.repType,current:totals(current?.weekElectric,current?.weekGas,'weekly log'),previous:totals(previous?.weekElectric,previous?.weekGas,'weekly log')||totals(current?.lastWeek,current?.lastWeekGas,'current log previous-week totals')};
 });
 for(const period of ['current','previous']){
  const ranked=rows.filter(row=>row[period]).sort((a,b)=>b[period].points-a[period].points||a.repName.localeCompare(b.repName));
  let last,rank;ranked.forEach((row,i)=>{if(row[period].points!==last)rank=i+1;last=row[period].points;row[period].rank=rank});
 }
 return {weeks,rows,offices:OFFICES.map(o=>({...o,current:status.find(s=>s.office===o.name&&s.weekEnd===weeks.current.end)?.importedAt||null,previous:status.find(s=>s.office===o.name&&s.weekEnd===weeks.previous.end)?.importedAt||null,rosterCount:rows.filter(r=>r.office===o.name).length}))};
}
