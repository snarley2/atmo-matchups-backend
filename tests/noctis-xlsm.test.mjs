import test from "node:test";
import assert from "node:assert/strict";
import {deflateRawSync} from "node:zlib";
import fs from "node:fs/promises";
import {openNoctisWorkbook} from "../server/noctis-workbook.mjs";
import {fetchProductionSnapshots,noctisFileId,saveProductionSnapshots} from "../server/production-import.mjs";
import {parseProductionRows,setProductionLogRecords,attachProductionLogs} from "../server/production-csv.mjs";
import {migrateIdentityRows} from "../server/identity-migration.mjs";
import {buildLeaderboard} from "../server/leaderboard.mjs";
import {PRODUCTION_SOURCES} from "../production-sources.mjs";

const office="CANYON TUMAN",today="2026-12-28";
// Minimal, synthetic OOXML ZIP: no real employee data, no executable content.
function zip(entries){
 const chunks=[],directory=[];let offset=0;
 for(const [filename,xml] of Object.entries(entries)){
  const name=Buffer.from(filename),data=Buffer.from(xml),compressed=deflateRawSync(data);
  let crc=0xffffffff;for(const byte of data){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc>>>1)^((crc&1)?0xedb88320:0)}crc=(crc^0xffffffff)>>>0;
  const header=Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(8,8);header.writeUInt32LE(crc,14);
  header.writeUInt32LE(compressed.length,18);header.writeUInt32LE(data.length,22);header.writeUInt16LE(name.length,26);
  const central=Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(8,10);central.writeUInt32LE(crc,16);
  central.writeUInt32LE(compressed.length,20);central.writeUInt32LE(data.length,24);central.writeUInt16LE(name.length,28);central.writeUInt32LE(offset,42);
  chunks.push(header,name,compressed);directory.push(central,name);offset+=header.length+name.length+compressed.length;
 }
 const cd=Buffer.concat(directory),end=Buffer.alloc(22),count=Object.keys(entries).length;
 end.writeUInt32LE(0x06054b50);end.writeUInt16LE(count,8);end.writeUInt16LE(count,10);end.writeUInt32LE(cd.length,12);end.writeUInt32LE(offset,16);
 return Buffer.concat([...chunks,cd,end]);
}
const fixture=zip({
 "xl/workbook.xml":'<workbook><sheets><sheet name="1227" sheetId="4" r:id="rId8"/><sheet name="122626" sheetId="9" r:id="rId3"/><sheet name="Notes" sheetId="12" r:id="rId9"/></sheets></workbook>',
 "xl/_rels/workbook.xml.rels":'<Relationships><Relationship Id="rId8" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/custom1.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/custom2.xml"/><Relationship Id="rId9" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/notes.xml"/></Relationships>',
 "xl/sharedStrings.xml":'<sst><si><t>Sample Rep</t></si><si><r><t>T </t></r><r><t>Ele</t></r></si><si><t>T Gas</t></si><si><t>x</t></si><si><t>LW T El</t></si><si><t>LW T Gas</t></si></sst>',
 "xl/worksheets/custom1.xml":'<worksheet><sheetData><row r="5"><c r="W5" t="s"><v>1</v></c><c r="X5" t="s"><v>2</v></c><c r="Y5" t="s"><v>4</v></c><c r="Z5" t="s"><v>5</v></c></row><row r="7"><c r="A7" t="s"><v>0</v></c><c r="B7" t="s"><v>3</v></c><c r="D7"/><c r="W7"><f>SUM(B7:V7)</f><v>0</v></c><c r="X7"><v>0</v></c><c r="Y7"><v>3</v></c><c r="Z7"><v>1</v></c></row></sheetData></worksheet>',
 "xl/worksheets/custom2.xml":'<worksheet><sheetData><row r="5"><c r="B5" t="inlineStr"><is><t>SUN 20</t></is></c><c r="W5" t="s"><v>1</v></c><c r="X5" t="s"><v>2</v></c></row><row r="7"><c r="A7" t="s"><v>0</v></c><c r="B7"><v>0</v></c><c r="E7" t="s"><v>3</v></c><c r="H7"><v>2</v></c><c r="I7"><v>1</v></c><c r="J7"><v>1</v></c><c r="W7"><f>SUM(B7,H7,J7)</f><v>3</v></c><c r="X7"><v>1</v></c></row></sheetData></worksheet>',
 "xl/worksheets/notes.xml":"<worksheet><sheetData/></worksheet>",
 "xl/vbaProject.bin":"Ignored macro member"
});
function fakeSheets(noctisId,allowNoctis=false){
 const requested=[];
 const grid=office=>{
  const ai=office==="MADHAV MEHTA",noctis=office==="CANYON TUMAN",start=ai?3:1,total=start+21;
  const h=Array(total+2).fill("");h[0]=ai?"Rep Name":"Name";
  h[total]=ai?"TW Elec":noctis?"T Ele":"Electric";h[total+1]=ai?"TW Gas":noctis?"T Gas":"Gas";
  const r=Array(total+2).fill("");r[0]="Sample Rep";r[start]=2;r[start+1]=1;r[total]=2;r[total+1]=1;
  return [h,r];
 };
 return {requested,spreadsheets:{
  get:async({spreadsheetId})=>{requested.push(spreadsheetId);if(spreadsheetId===noctisId&&!allowNoctis)throw new Error("XLSM cannot be read by Sheets");return {data:{sheets:[{properties:{title:"122626",sheetId:1}}]}};},
  values:{get:async({spreadsheetId})=>({data:{values:grid(spreadsheetId===noctisId?office:PRODUCTION_SOURCES.find(s=>s.spreadsheetId===spreadsheetId).office)}})}
 }};
}
test("read macro workbook bytes, worksheet relationships, cached formulas, blanks, zeros and shared strings",()=>{
 const workbook=openNoctisWorkbook(fixture);
 assert.deepEqual(workbook.sheets.map(s=>s.properties.title),["1227","122626","Notes"]);
 const rows=workbook.readRows(9);
 assert.equal(rows[4][1],"SUN 20");assert.equal(rows[4][22],"T Ele");assert.equal(rows[6][1],0);assert.equal(rows[6][4],"x");
 const [rep]=parseProductionRows(rows,"Noctis Production Log - 12.26.2026.sheet");
 assert.equal(rep.weekElectric,3);assert.equal(rep.weekGas,1);assert.equal(rep.lastDay.date,"2026-12-22");
 assert.equal(rep.lastDay.production,138);assert.equal(rep.days.length,3);
 assert.throws(()=>openNoctisWorkbook(Buffer.from("not an Excel file")),/workbook/);
});
test("Drive download serves Noctis only; three native Sheets offices still import, publish and rank",async()=>{
 const id="sample-noctis-file",client=fakeSheets(id),calls=[];
 const driveClient={files:{get:async(request,options)=>{
  calls.push([request,options]);
  return {data:request.alt==="media"?fixture:{name:"Noctis Production Log.xlsm",mimeType:"application/vnd.ms-excel.sheet.macroEnabled.12",size:String(fixture.length)}};
 }}};
 const snapshots=await fetchProductionSnapshots(client,today,{driveClient,env:{NOCTIS_PRODUCTION_FILE_ID:`https://drive.google.com/file/d/${id}/view`}});
 assert.equal(client.requested.length,3);assert(!client.requested.includes(id));
 assert.equal(calls.length,2);assert.equal(calls[1][0].alt,"media");assert.equal(calls[1][1].responseType,"arraybuffer");
 const noctis=snapshots.filter(s=>s.office===office);
 assert.deepEqual(noctis.map(s=>s.weekEnd),["2027-01-02","2026-12-26"]);
 assert(noctis.every(s=>s.format==="Excel via Drive"&&s.spreadsheetId===id));
 const queries=[];
 await saveProductionSnapshots({query:async(sql,args)=>queries.push([sql,args])},noctis);
 assert.equal(queries.at(-1)[0],"COMMIT");
 assert.equal(queries.filter(([sql])=>sql.startsWith("INSERT INTO public.production_weekly_reps")).length,2);
 const allRecords=snapshots.flatMap(s=>s.records);
 const {tabs}=migrateIdentityRows([],allRecords),[headers,...rows]=tabs[0].rows;
 const agents=rows.map(row=>Object.fromEntries(headers.map((h,i)=>[h,row[i]])));
 const leaderboard=buildLeaderboard(agents,allRecords,[],today);
 const rep=leaderboard.rows.find(r=>r.office===office);
 assert.equal(rep.previous.electric,3);assert.equal(rep.previous.gas,1);assert.equal(rep.previous.points,138);
 assert.equal(agents.find(a=>a.office===office).rep_id,"n/a");
 setProductionLogRecords(allRecords);
 assert.equal(attachProductionLogs(agents).find(a=>a.office===office).productionLog.lastDay.date,"2026-12-22");
});
test("native Sheets compatibility and broken Excel source does not replace other offices",async()=>{
 const id="native-noctis",client=fakeSheets(id,true);
 const snapshots=await fetchProductionSnapshots(client,today,{env:{NOCTIS_PRODUCTION_SHEET_ID:id},driveClient:{files:{get:async()=>({data:{mimeType:"application/vnd.google-apps.spreadsheet"}})}}});
 assert(client.requested.includes(id));assert.equal(snapshots.find(s=>s.office===office).format,"Google Sheets");
 const broken=await fetchProductionSnapshots(fakeSheets(id),today,{allowPartial:true,env:{NOCTIS_PRODUCTION_FILE_ID:id},driveClient:{files:{get:async r=>({data:r.alt==="media"?Buffer.from("bad"):{name:"Noctis.xlsm"}})}}});
 assert.equal(broken.failures.length,1);assert.equal(broken.failures[0].office,office);assert.equal(broken.length,3);
 assert.equal(noctisFileId("https://drive.google.com/open?id=abc-123"),"abc-123");
 assert.throws(()=>noctisFileId("https://example.com/file/d/abc"),/Google Drive/);
});
test("actual supplied Noctis workbook imports all five active reps and prior-week values",{skip:!process.env.NOCTIS_TEST_WORKBOOK},async()=>{
 const file=process.env.NOCTIS_TEST_WORKBOOK,bytes=await fs.readFile(file),id="actual-xlsm-test";
 const snapshots=await fetchProductionSnapshots(fakeSheets(id),today,{env:{NOCTIS_PRODUCTION_FILE_ID:id},driveClient:{files:{get:async r=>({data:r.alt==="media"?bytes:{name:"Noctis Production Log.xlsm",mimeType:"application/vnd.ms-excel.sheet.macroEnabled.12"}})}}});
 const noctis=snapshots.filter(s=>s.office===office);
 assert.deepEqual(noctis.map(s=>s.title),["1227","122626","121926","121226"]);
 assert.equal(noctis[0].records.length,5);assert.equal(noctis[1].records.length,5);
 assert.deepEqual(noctis[1].records.map(r=>[r.weekElectric,r.weekGas]),[[0,0],[0,0],[20,0],[10,3],[17,8]]);
 const local=await fetchProductionSnapshots(fakeSheets(id),today,{env:{NOCTIS_PRODUCTION_FILE:file,NOCTIS_PRODUCTION_FILE_ID:id}});
 assert.equal(local.find(s=>s.office===office).format,"Excel local file");
 assert.deepEqual(local.filter(s=>s.office===office).map(s=>s.records),noctis.map(s=>s.records));
});
