import test from 'node:test';
import assert from 'node:assert/strict';
import {migrateIdentityRows} from '../server/identity-migration.mjs';
import {buildLeaderboard,productionWeekDates} from '../server/leaderboard.mjs';
import {planStorePrompt} from '../server/store-prompt.mjs';
import {validRepId} from '../server/rep-identity.mjs';
import {registrationRep,approveRegistrationRows,hashPassword,checkPassword} from '../server/rep-accounts.mjs';
import {fetchProductionSnapshots} from '../server/production-import.mjs';
import {OFFICES} from '../offices.mjs';
import {PRODUCTION_SOURCES} from '../production-sources.mjs';
const makeAgent=(office,i)=>({repKey:'rep'+i,repName:'Example Person',office,rep_id:i===0?'WXF-8470':'n/a',repType:'New Rep'});
const agents=OFFICES.map((o,i)=>makeAgent(o.name,i));
test('empty Agents tab initializes with all four offices and non-login placeholders',()=>{
 const records=agents.map(a=>({...a,repId:a.rep_id}));
 const result=migrateIdentityRows([],records);
 const h=result.tabs[0].rows[0],rows=result.tabs[0].rows.slice(1);
 assert.equal(rows.length,4);assert.equal(new Set(rows.map(r=>r[h.indexOf('office')])).size,4);
 assert.equal(rows.filter(r=>r[h.indexOf('rep_id')]==='n/a').length,3);
 assert.deepEqual(migrateIdentityRows(result.tabs,records).tabs,result.tabs);
 for(const value of ['n/a','NA','N-A','UNKNOWN','NONE',''])assert.equal(validRepId(value),false);
 assert(validRepId('WXF-8470'));
});
test('ID registration matches one roster entry across offices and refuses duplicates',()=>{
 const candidates=agents.map((agent,i)=>({...agent,repName:['Existing Person','Person, Example','Canyon Middle Smith','Other Person'][i]}));
 const details={firstName:'Example',lastName:'Person',repId:'wxf-9876'};
 const result=registrationRep(candidates,details);
 assert.equal(result.agent.repKey,'rep1');assert.equal(result.repId,'WXF-9876');assert.equal(result.alreadyLinked,false);
 assert.equal(registrationRep(candidates,{firstName:'Canyon',lastName:'Smith',repId:'ABC-1234'}).agent.repKey,'rep2');
 assert.throws(()=>registrationRep(agents,details),/exactly one/);
 assert.throws(()=>registrationRep(candidates,{...details,firstName:'Wrong'}),/exactly one/);
 assert.throws(()=>registrationRep(candidates,{...details,repId:'n/a'}),/full production/);
 assert.throws(()=>registrationRep(candidates,{...details,repId:'CYD1-WXF-8470'}),/already assigned/);
 assert.throws(()=>registrationRep(candidates,{...details,repId:'MXM-1324'}),/already assigned/);
 assert.throws(()=>registrationRep(candidates,{...details,firstName:'Existing'}),/different Rep ID/);
 assert.equal(registrationRep(candidates,{firstName:'Existing',lastName:'Person',repId:'WXF-8470'}).alreadyLinked,true);
 const headers=['repKey','office','repName','repType','team','attendance','rep_id'];
 candidates[1]={...candidates[1],repType:'Trainer',team:'Blue',attendance:'absent'};
 const rows=[headers,...candidates.map(agent=>headers.map(h=>agent[h]||''))];
 const request={rep_key:'rep1',office:candidates[1].office,first_name:'Example',last_name:'Person',requested_rep_id:'WXF-9876'};
 const approved=approveRegistrationRows(rows,request);
 assert.equal(rows[2][6],'n/a');assert.deepEqual(approved[2],['rep1',candidates[1].office,'Person, Example','Trainer','Blue','absent','WXF-9876']);
 assert.deepEqual(approved[1],rows[1]);assert.deepEqual(approved[3],rows[3]);
 assert.throws(()=>approveRegistrationRows(approved,{...request,requested_rep_id:'ABC-1234'}),/different Rep ID/);
 assert.throws(()=>approveRegistrationRows(rows,{...request,requested_rep_id:'WXF-8470'}),/already assigned/);
});
test('legacy password accounts still verify existing hashes',async()=>{
 const hash=await hashPassword('test password 123');assert(!hash.includes('test password'));assert(await checkPassword('test password 123',hash));assert.equal(await checkPassword('wrong',hash),false);
 assert.notEqual(hash,await hashPassword('test password 123'));
});
test('leaderboard ranks by weighted points across offices, preserves zero and missing, uses exact dates',()=>{
 const today='2026-12-28',weeks=productionWeekDates(today);
 assert.deepEqual(weeks,{current:{start:'2026-12-27',end:'2027-01-02'},previous:{start:'2026-12-20',end:'2026-12-26'}});
 const records=agents.slice(0,3).map((a,i)=>({office:a.office,repName:a.repName,repId:a.rep_id,weekEnd:weeks.current.end,weekElectric:i===2?0:5,weekGas:i===2?0:1,lastWeek:3,lastWeekGas:2}));
 records.push({...records[0],weekEnd:weeks.previous.end,weekElectric:8,weekGas:0});
 const data=buildLeaderboard(agents,records,[],today);
 assert.deepEqual(data.rows.map(r=>r.current?.rank),[1,1,3,undefined]);
 assert.deepEqual(data.rows.map(r=>r.current?.points),[218,218,0,undefined]);
 assert.equal(data.rows[0].previous.points,320);assert.equal(data.rows[1].previous.points,156);
 assert.equal(data.rows[3].current,null);
});
const teams=agents.map((a,i)=>({id:'t'+i,name:'Work Team '+(i+1),office:a.office,members:[a],production:i*100}));
const catalog=[{id:'carnegie',name:'Walmart Carnegie',tier:'green'},{id:'moon',name:'Walmart Moon',tier:'yellow'},{id:'cranberry',name:'Walmart Cranberry',tier:'green'}];
const groups=[{...catalog[2],teamIds:['t3']}];
const preferences=[{office:agents[0].office,repKey:'rep0',storeIds:['moon']}];
const plan=(prompt,office='ALL',override={})=>planStorePrompt({prompt,office,teams,catalog,groups,preferences,...override});
test('store prompt applies explicit moves, rejects ambiguous rep names and respects office filters',()=>{
 const result=plan('Assign Work Team 1 to Carnegie; put Work Team 2 at Moon');
 assert.equal(result.changes.length,2);assert.deepEqual(result.groups.find(s=>s.id==='cranberry').teamIds,['t3']);
 assert.throws(()=>plan("assign Example Person to Moon"),/Ambiguous/);
 assert.throws(()=>plan("assign Work Team 2 to Moon",agents[0].office),/No work team/);
 assert.equal(plan('Unassign Work Team 4').changes[0].to,'Unassigned');
 assert.throws(()=>plan('whatever'),/Unsupported/);
});
test('automated store prompt uses preferences, keeps assigned teams, detects stale state',()=>{
 const result=plan('Assign unassigned teams by top 5 preferences and production',agents[0].office);
 assert.equal(result.changes[0].to,'Walmart Moon');
 assert.deepEqual(result.groups.find(s=>s.id==='cranberry').teamIds,['t3']);
 assert.notEqual(result.revision,plan('Assign unassigned teams by top 5 preferences and production',agents[0].office,{groups:[...groups,{...catalog[0],teamIds:['t1']}]}).revision);
});
test('partial source import retains all other offices when one source fails',async()=>{
 const client={spreadsheets:{get:async({spreadsheetId})=>{if(spreadsheetId===PRODUCTION_SOURCES[0].spreadsheetId)throw new Error('no access');return {data:{sheets:[{properties:{title:'1226',sheetId:1}}]}}},values:{get:async({spreadsheetId})=>{
  const ai=spreadsheetId===PRODUCTION_SOURCES.find(s=>s.office==='MADHAV MEHTA').spreadsheetId;
  return {data:{values:ai?[['Rep Name','Role','Rep ID','SUN 20','','','TW Elec','TW Gas'],['Example Person','Rep','WXF-8470',2,1,0,2,1]]:[['Name','Electric','Gas'],['Example Person',2,1]]}};
 }}}};
 const results=await fetchProductionSnapshots(client,'2026-12-28',{allowPartial:true});
 assert.equal(results.length,3);assert.equal(results.failures.length,1);assert.equal(results.failures[0].office,PRODUCTION_SOURCES[0].office);
});
