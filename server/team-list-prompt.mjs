import crypto from 'node:crypto';
import {OFFICES,canonicalOffice} from '../offices.mjs';
import {workAvailable} from './work-state.mjs';
const fail=message=>Object.assign(new Error(message),{status:400});
const normalize=s=>String(s||'').normalize('NFKD').replace(/[\u0300-\u036f]/g,'').toLowerCase().trim();
const key=s=>normalize(s).replace(/[^a-z0-9]/g,'');
const words=s=>normalize(s).match(/[a-z0-9]+/g)||[];
const identity=r=>JSON.stringify([canonicalOffice(r.office),String(r.repKey)]);
const memberSignature=members=>members.map(identity).sort().join('|');
const digest=object=>crypto.createHash('sha256').update(JSON.stringify(object)).digest('hex');
const lineError=(line,message)=>fail('Line '+line+': '+message);
function repMatch(query,roster,line){
 const q=key(query);if(!q)throw lineError(line,'Enter a rep name between slashes.');
 const full=roster.filter(r=>key(r.repName)===q||key(r.repKey)===q);
 const word=roster.filter(r=>words(r.repName).some(w=>w===q));
 const prefix=roster.filter(r=>key(r.repName).startsWith(q)||words(r.repName).some(w=>w.startsWith(q)));
 const matches=full.length?full:word.length?word:prefix;
 if(!matches.length)throw lineError(line,'No rep matches "'+query+'". Check spelling or select All offices.');
 if(matches.length!==1)throw lineError(line,'Ambiguous rep "'+query+'": '+matches.map(r=>r.repName+' ('+r.office+')').join(', ')+'. Use a full name or narrow the office.');
 const rep=matches[0];
 if(!workAvailable(rep))throw lineError(line,rep.repName+' is not available according to Attendance.');
 return rep;
}
function storeMatch(query,catalog,line){
 const q=key(query);const aliases=s=>[s.id,s.name,s.storeNumber||'',String(s.name||'').replace(/^walmart\s*-?\s*/i,'')].map(key).filter(Boolean);
 if(!q)throw lineError(line,'Enter a store after the arrow.');
 const exact=catalog.filter(s=>aliases(s).includes(q)),matches=exact.length?exact:catalog.filter(s=>aliases(s).some(a=>a.includes(q)));
 if(matches.length!==1)throw lineError(line,matches.length?'Ambiguous store "'+query+'": '+matches.map(s=>s.name).join(', '):'No store matches "'+query+'".');
 return matches[0];
}
export function isTeamListPrompt(text){
 const lines=String(text||'').split(/[;\n]+/).map(s=>s.trim()).filter(Boolean);
 return lines.length>0&&lines.every(line=>!/^(assign|unassign|match|place|put|send|move)\s/i.test(line));
}
export function planTeamListPrompt({prompt,office='ALL',roster,workGroups,groups,catalog,replaceExisting=false}){
 if(office!=='ALL'){
  office=canonicalOffice(office);
  if(!OFFICES.some(o=>o.name===office))throw fail('Invalid office.');
 }
 if(typeof prompt!=='string'||!prompt.trim()||prompt.length>20000)throw fail('Enter a team list of up to 20,000 characters.');
 const scope=rep=>office==='ALL'||canonicalOffice(rep.office)===office;
 const activeRoster=roster.filter(r=>r.repKey&&r.repName&&r.office&&scope(r));
 const selected=new Map();
 const lines=prompt.split(/[;\n]+/).map((text,i)=>({text:text.trim(),line:i+1})).filter(({text})=>text);
 const listed=lines.map(({text,line})=>{
  const pieces=text.split(/\s*(?:->|→)\s*/);
  if(pieces.length>2)throw lineError(line,'Only one store arrow is allowed per team.');
  const names=pieces[0].split('/').map(s=>s.trim());
  if(!names.length||names.length>3||names.some(n=>!n))throw lineError(line,'Each team must contain 1–3 names separated by /.');
  const members=names.map(name=>{
   const rep=repMatch(name,activeRoster,line),id=identity(rep);
   if(selected.has(id))throw lineError(line,rep.repName+' is already listed on line '+selected.get(id)+'. Every rep may appear only once.');
   selected.set(id,line);return rep;
  });
  return {line,members,store:pieces.length===2?storeMatch(pieces[1],catalog,line):null};
 });
 const stores=catalog.map(s=>({...s,...groups.find(g=>String(g.id)===String(s.id)),teamIds:[...(groups.find(g=>String(g.id)===String(s.id))?.teamIds||[])].map(String)}));
 for(const g of groups)if(!stores.some(s=>String(s.id)===String(g.id)))stores.push({...g,teamIds:[...(g.teamIds||[])].map(String)});
 const beforeStores=stores.map(s=>[String(s.id),[...s.teamIds].sort()]);
 // Normalize older saved members whose office was inherited from their group.
 const raw=workGroups.map(g=>({...g,members:(g.members||[]).map(m=>{
  const saved={...m,office:m.office||g.office};
  const candidates=roster.filter(r=>r.office&&canonicalOffice(r.office)===canonicalOffice(saved.office));
  const direct=candidates.find(r=>String(r.repKey)===String(saved.repKey));
  const names=candidates.filter(r=>key(r.repName)===key(saved.repName));
  const live=direct||(names.length===1?names[0]:null);
  return live?{...saved,repKey:live.repKey,repName:live.repName,office:live.office}:saved;
 })}));
 const signature=g=>memberSignature(g.members||[]);
 const consumed=new Set(),allOldIds=new Set(raw.map(g=>String(g.id))),newIds=new Set();
 const setStore=(id,store)=>{for(const s of stores)s.teamIds=s.teamIds.filter(x=>x!==String(id));if(store){const s=stores.find(s=>String(s.id)===String(store.id));s.teamIds.push(String(id));}};
 const storeNames=id=>stores.filter(s=>s.teamIds.includes(String(id))).map(s=>s.name).join(', ')||'Unassigned';
 const priorStore=id=>beforeStores.filter(([,ids])=>ids.includes(String(id))).map(([sid])=>stores.find(s=>String(s.id)===sid)?.name||sid).join(', ')||'Unassigned';
 const teams=listed.map(({members,line,store},index)=>{
  const sig=memberSignature(members);
  const existing=raw.find(g=>!consumed.has(String(g.id))&&signature(g)===sig);
  let id=existing?String(existing.id):'prompt-'+digest(sig).slice(0,24);
  if(!existing){let n=1;const base=id;while(allOldIds.has(id)||newIds.has(id))id=base+'-'+n++;}
  if(existing)consumed.add(id);newIds.add(id);
  const electric=members.reduce((sum,m)=>sum+(Number(m.productionLog?.lastDay?.electric)||0)+(Number(m.productionLog?.lastDay?.partials)||0),0);
  const gas=members.reduce((sum,m)=>sum+(Number(m.productionLog?.lastDay?.gas)||0),0);
  if(store)setStore(id,store);
  return {...existing,id,name:existing?.name||members.map(m=>m.repName).join(' / '),office:members[0].office,priority:index+1,members,electric,gas,production:electric*40+gas*18};
 });
 const removed=[],updated=[],remaining=[];
 for(const g of raw){
  if(consumed.has(String(g.id)))continue;
  const members=g.members.filter(m=>!selected.has(identity(m))&&!(replaceExisting&&scope(m)));
  const intentionallyCleared=replaceExisting&&(office==='ALL'||g.office&&scope(g));
  if(!members.length&&(g.members.length||intentionallyCleared)){
   removed.push({id:g.id,name:g.name,members:g.members.map(m=>m.repName),store:priorStore(g.id)});setStore(g.id,null);continue;
  }
  if(members.length!==g.members.length)updated.push({id:g.id,name:g.name,members:members.map(m=>m.repName),removedMembers:g.members.filter(m=>!members.includes(m)).map(m=>m.repName),store:storeNames(g.id)});
  // When a cross-office team's first/owning office is moved out, keep its remaining office.
  const nextOffice=members.length&&!members.some(m=>canonicalOffice(m.office)===canonicalOffice(g.office))?members[0].office:g.office;
  remaining.push({...g,office:nextOffice,members});
 }
 const work=[...teams,...remaining].map((g,i)=>({...g,priority:i+1}));
 const teamPreview=teams.map(g=>({id:g.id,name:g.name,members:g.members.map(m=>({name:m.repName,office:m.office})),store:storeNames(g.id),existing:consumed.has(g.id)}));
 const changes=teams.filter(g=>priorStore(g.id)!==storeNames(g.id)).map(g=>({teamId:g.id,teamName:g.name,from:priorStore(g.id),to:storeNames(g.id)}));
 const revision=digest({office,prompt:prompt.trim(),replaceExisting,work:raw.map(g=>[g.id,g.name,g.office,g.priority,g.members.map(m=>[identity(m),m.repName])]),stores:beforeStores,roster:activeRoster.map(r=>[identity(r),r.repName,r.attendance,r.repType,r.roadtripActive]).sort((a,b)=>a[0].localeCompare(b[0]))});
 return {revision,mode:'teams',changes,teamPreview,removed,updated,remainingCount:remaining.length,workGroups:work,groups:stores};
}
