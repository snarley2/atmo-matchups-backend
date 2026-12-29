import test from 'node:test';
import assert from 'node:assert/strict';
import {planTeamListPrompt,isTeamListPrompt} from '../server/team-list-prompt.mjs';
import {noctisWeekEnd,selectProductionTabs} from '../server/production-import.mjs';
import {parseProductionRows,attachProductionLogs,setProductionLogRecords} from '../server/production-csv.mjs';
const office='MADHAV MEHTA',other='CANYON TUMAN';
const roster=['Wayne Example','Jamie Litt','Nikita Example','Alex Demo','Chris Doe','Jordan Sample'].map((repName,i)=>({repName,repKey:'r'+i,office:i===5?other:office,attendance:'in',repType:'Trainer'}));
const workGroups=[{id:'a',name:'Old A',office,members:[roster[0],roster[2]]},{id:'b',name:'Old B',office,members:[roster[1],roster[3]]},{id:'c',name:'Other',office:other,members:[roster[5]]}];
const catalog=[{id:'moon',name:'Walmart Moon'},{id:'carnegie',name:'Walmart Carnegie',storeNumber:'5040'}];
const groups=[{...catalog[0],teamIds:['a','c']}];
const plan=(prompt,extra={})=>planTeamListPrompt({prompt,office,roster,workGroups,catalog,groups,...extra});
test('paste a pair, solo and triple by first/last names; optional store',()=>{
 const result=plan('Wayne/Litt -> Carnegie\nNikita\nAlex/Chris/Jordan',{office:'ALL'});
 assert.deepEqual(result.teamPreview.map(t=>t.members.length),[2,1,3]);
 assert.equal(result.teamPreview[0].store,'Walmart Carnegie');
 assert.equal(result.teamPreview[1].store,'Unassigned');
 assert.equal(new Set(result.workGroups.flatMap(t=>t.members.map(m=>m.repKey))).size,6);
 assert.deepEqual(result.groups.find(s=>s.id==='moon').teamIds,[]);
 assert(isTeamListPrompt('Wayne/Litt\nNikita'));assert(!isTeamListPrompt('Assign Work Team 1 to Carnegie'));
});
test('keep unlisted teammates and outside-office assignments, or replace only selected office',()=>{
 const merged=plan('Wayne/Litt');
 assert.deepEqual(merged.workGroups.find(g=>g.id==='a').members.map(m=>m.repKey),['r2']);
 assert.deepEqual(merged.workGroups.find(g=>g.id==='b').members.map(m=>m.repKey),['r3']);
 assert.deepEqual(merged.groups.find(s=>s.id==='moon').teamIds,['a','c']);
 const replaced=plan('Wayne/Litt',{replaceExisting:true});
 assert.deepEqual(replaced.workGroups.flatMap(g=>g.members.map(m=>m.repKey)),['r0','r1','r5']);
 assert.deepEqual(replaced.groups.find(s=>s.id==='moon').teamIds,['c']);
 assert.equal(replaced.removed.length,2);
});
test('same team retains existing store, list changes are deterministic',()=>{
 const result=plan('Nikita/Wayne');
 assert.equal(result.teamPreview[0].id,'a');assert.equal(result.teamPreview[0].store,'Walmart Moon');
 assert.equal(plan('Nikita/Wayne').revision,result.revision);
 assert.notEqual(plan('Nikita/Wayne',{replaceExisting:true}).revision,result.revision);
});
test('reject duplicates, absent reps, ambiguous names, invalid sizes and unknown stores',()=>{
 assert.throws(()=>plan('Wayne/Litt\nWayne'),/already listed/);
 assert.throws(()=>plan('Example'),/Ambiguous/);
 assert.throws(()=>plan('Wayne/Litt/Nikita/Alex'),/1–3/);
 assert.throws(()=>plan('Wayne//Litt'),/1–3/);
 assert.throws(()=>plan('Wayne -> Unknown'),/No store/);
 assert.throws(()=>plan('Jordan'),/No rep/);
 assert.throws(()=>plan('Wayne',{roster:roster.map(r=>r.repKey==='r0'?{...r,attendance:'absent'}:r)}),/not available/);
});
test('Noctis Sunday and Saturday titles select four recent weeks, including year rollover',()=>{
 assert.equal(noctisWeekEnd('1227','2026-12-28'),'2027-01-02');
 assert.equal(noctisWeekEnd('122626','2026-12-28'),'2026-12-26');
 assert.equal(noctisWeekEnd('1227','2027-01-04'),'2027-01-02');
 const tabs=['1227','122626','121926','121226','12526','NRG_RAW'].map((title,sheetId)=>({properties:{title,sheetId}}));
 assert.deepEqual(selectProductionTabs(tabs,'2026-12-28',other).map(t=>t.weekEnd),['2027-01-02','2026-12-26','2026-12-19','2026-12-12']);
});
test('Noctis reads W:AB when day labels are missing, sums actual daily cells if needed and stops before metrics',()=>{
 const h=Array(30).fill('');h[22]='T Ele';h[23]='T Gas';h[24]='LW T El';h[25]='LW T Gas';h[26]='LW2 T El';h[27]='LW2 T Gas';
 const rep=Array(30).fill('');rep[0]='Sample Rep (PL)';rep[1]='x';rep[4]=2;rep[5]=1;rep[6]=1;rep[22]='#DIV/0!';rep[23]='';rep[24]=9;rep[25]=4;rep[26]=12;rep[27]=2;
 const rows=[[],[],h,rep,['Agents Working:'],['Store Manager',3,3,3]];
 const [record,...rest]=parseProductionRows(rows,'Noctis Production Log - 01.02.2027.sheet');
 assert.equal(rest.length,0);assert.equal(record.weekElectric,3);assert.equal(record.weekGas,1);assert.equal(record.lastWeek,9);assert.equal(record.twoWeeksAgo,12);assert.equal(record.lastDay.date,'2026-12-28');assert.equal(record.days.length,2);assert.equal(record.days[0].worked,false);assert.equal(record.lastDay.production,138);
 setProductionLogRecords([{...record,office:other,sourceFile:'renamed-source.sheet'}]);
 assert.equal(attachProductionLogs([{repKey:'a',repName:'Sample Rep',office:other}])[0].productionLog.production,138);
});
