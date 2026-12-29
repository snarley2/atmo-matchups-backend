import crypto from 'node:crypto';
import {OFFICES,canonicalOffice} from '../offices.mjs';
const fail=(message,status=400)=>Object.assign(new Error(message),{status});
const key=s=>String(s||'').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]/g,'');
function choose(items,query,aliases,label){
 const q=key(query);if(!q)throw fail('Enter a '+label+'.');
 const exact=items.filter(item=>aliases(item).some(a=>key(a)===q));
 const matches=exact.length?exact:items.filter(item=>aliases(item).some(a=>key(a).includes(q)));
 if(matches.length!==1)throw fail(matches.length?'Ambiguous '+label+' "'+query+'": '+matches.map(x=>x.name).join(', '):'No '+label+' matches "'+query+'".');
 return matches[0];
}
export function planStorePrompt({prompt,office='ALL',teams,catalog,groups,preferences}){
 if(office!=='ALL'&&!OFFICES.some(o=>o.name===canonicalOffice(office)))throw fail('Invalid office.');
 if(typeof prompt!=='string'||!prompt.trim()||prompt.length>4000)throw fail('Enter a prompt of up to 4,000 characters.');
 const allTeams=teams.filter(t=>t.members?.length);
 const scope=allTeams.filter(t=>office==='ALL'||(t.office&&canonicalOffice(t.office)===office)||t.members.some(m=>m.office&&canonicalOffice(m.office)===office));
 const stores=catalog.map(s=>({...s,teamIds:[...(groups.find(g=>String(g.id)===String(s.id))?.teamIds||[])].map(String)}));
 // Keep any historical/custom catalog rows intact.
 for(const g of groups)if(!stores.some(s=>String(s.id)===String(g.id)))stores.push({...g,teamIds:(g.teamIds||[]).map(String)});
 const before=stores.map(s=>[s.id,[...s.teamIds].sort()]);
 const revision=crypto.createHash('sha256').update(JSON.stringify({office,prompt:prompt.trim(),before,teams:allTeams.map(t=>[t.id,t.name,t.production,t.members.map(m=>[m.repKey,m.office])]),preferences:[...preferences].sort((a,b)=>(a.office+a.repKey).localeCompare(b.office+b.repKey))})).digest('hex');
 const set=(team,store)=>{for(const s of stores)s.teamIds=s.teamIds.filter(id=>id!==String(team.id));if(store)store.teamIds.push(String(team.id))};
 const resolveTeam=query=>{if(/^(?:the )?(?:highest|top) (?:production|producing) team$/i.test(query)){const ordered=[...scope].sort((a,b)=>(b.production||0)-(a.production||0));if(!ordered.length||(ordered.length>1&&(ordered[0].production||0)===(ordered[1].production||0)))throw fail("Highest-producing team is unavailable or tied; specify a team name.");return ordered[0]}return choose(scope,query.replace(/^(?:the )?team (?:of|with) /i,'').replace(/(?:'s|’s) team$/i,''),t=>[t.id,t.name,...t.members.map(m=>m.repName)],'work team');};
 const resolveStore=query=>choose(stores.filter(s=>catalog.some(c=>c.id===s.id)),query,s=>[s.id,s.name,s.storeNumber?'#'+s.storeNumber:'',s.name.replace(/^walmart\s*-?\s*/i,'')],'store');
 const commands=prompt.split(/[;\n]+/).map(s=>s.trim().replace(/\.$/,'')).filter(Boolean);
 for(const command of commands){
  const auto=command.match(/^(?:assign|match|place)\s+(?:all\s+)?unassigned teams\s+(?:by|using|based on)\s+(top\s*5(?:\s+(?:store\s+)?(?:preferences|stores|picks))?|production|(?:top\s*5(?:\s+(?:preferences|stores|picks))?\s+and\s+production))$/i);
  if(auto){
   const usePrefs=/top/i.test(auto[1]);
   const unassigned=scope.filter(t=>!stores.some(s=>s.teamIds.includes(String(t.id)))).sort((a,b)=>(b.production||0)-(a.production||0)||String(a.name).localeCompare(String(b.name)));
   const tier={green:3,yellow:2,neutral:1,red:0};
   for(const team of unassigned){
    const choices=stores.filter(s=>!s.teamIds.length&&catalog.some(c=>c.id===s.id));
    const score=s=>usePrefs?team.members.reduce((n,m)=>{const i=preferences.find(p=>String(p.repKey)===String(m.repKey)&&canonicalOffice(p.office)===canonicalOffice(m.office))?.storeIds?.indexOf(s.id)??-1;return n+(i<0?0:5-i)},0):0;
    choices.sort((a,b)=>score(b)-score(a)||(tier[b.tier]??1)-(tier[a.tier]??1)||a.name.localeCompare(b.name));
    if(choices[0])set(team,choices[0]);
   }
   continue;
  }
  const remove=command.match(/^unassign\s+(.+)$/i);
  if(remove){set(resolveTeam(remove[1]),null);continue}
  const assign=command.match(/^(?:assign|put|send|move|place)\s+(.+?)\s+(?:to|at|in)\s+(.+)$/i);
  if(assign){set(resolveTeam(assign[1]),resolveStore(assign[2]));continue}
  throw fail('Unsupported instruction: "'+command+'". Use "Assign Work Team 1 to Carnegie", "Unassign Work Team 2", or "Assign unassigned teams by top 5 preferences and production". Separate instructions with new lines or semicolons.');
 }
 const changes=scope.flatMap(t=>{
  const old=before.filter(([,ids])=>ids.includes(String(t.id))).map(([id])=>stores.find(s=>s.id===id)?.name||id).join(', ')||'Unassigned';
  const next=stores.filter(s=>s.teamIds.includes(String(t.id))).map(s=>s.name).join(', ')||'Unassigned';
  return old!==next?[{teamId:t.id,teamName:t.name,from:old,to:next}]:[];
 });
 return {revision,changes,groups:stores};
}
