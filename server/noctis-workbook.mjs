// Read the small subset of OOXML used by the Noctis Excel production log.
// Runs in the existing Node server. No Excel installation, macros, new packages,
// formula execution, extracted ZIP files or Python runtime are required.
import {inflateRawSync} from "node:zlib";
import {posix as path} from "node:path";

export const MAX_EXCEL_BYTES=32*1024*1024;
const MAX_XML_BYTES=16*1024*1024;
const bad=message=>new Error("Noctis Excel workbook: "+message);
function zipReader(input){
  const buffer=Buffer.isBuffer(input)?input:Buffer.from(input);
  if(buffer.length>MAX_EXCEL_BYTES||buffer.length<22)throw bad("invalid workbook size");
  let end=-1;
  for(let i=buffer.length-22;i>=Math.max(0,buffer.length-65557);i--){
    if(buffer.readUInt32LE(i)===0x06054b50&&i+22+buffer.readUInt16LE(i+20)===buffer.length){end=i;break}
  }
  if(end<0)throw bad("not an XLSM/XLSX ZIP file");
  const count=buffer.readUInt16LE(end+10),size=buffer.readUInt32LE(end+12),offset=buffer.readUInt32LE(end+16);
  if(buffer.readUInt16LE(end+4)||buffer.readUInt16LE(end+6)||count!==buffer.readUInt16LE(end+8)||count>10000||offset+size>end)throw bad("unsupported or damaged ZIP directory");
  const entries=new Map();let at=offset;
  for(let i=0;i<count;i++){
    if(at+46>offset+size||buffer.readUInt32LE(at)!==0x02014b50)throw bad("damaged ZIP directory");
    const flags=buffer.readUInt16LE(at+8),method=buffer.readUInt16LE(at+10),compressed=buffer.readUInt32LE(at+20),uncompressed=buffer.readUInt32LE(at+24);
    const nameLength=buffer.readUInt16LE(at+28),extra=buffer.readUInt16LE(at+30),comment=buffer.readUInt16LE(at+32),local=buffer.readUInt32LE(at+42);
    if(at+46+nameLength+extra+comment>offset+size)throw bad("truncated ZIP directory");
    const name=buffer.toString("utf8",at+46,at+46+nameLength);
    if(entries.has(name))throw bad("duplicate ZIP member");
    entries.set(name,{flags,method,compressed,uncompressed,local});
    at+=46+nameLength+extra+comment;
  }
  return {
    has:name=>entries.has(name),
    read(name){
      const member=entries.get(name);
      if(!member)throw bad("missing "+name);
      const {flags,method,compressed,uncompressed,local}=member;
      if(flags&1||![0,8].includes(method)||uncompressed>MAX_XML_BYTES||local+30>offset||buffer.readUInt32LE(local)!==0x04034b50)throw bad("unsupported ZIP member "+name);
      const start=local+30+buffer.readUInt16LE(local+26)+buffer.readUInt16LE(local+28);
      if(start+compressed>offset)throw bad("truncated ZIP member "+name);
      const bytes=buffer.subarray(start,start+compressed);
      const output=method===0?bytes:inflateRawSync(bytes,{maxOutputLength:MAX_XML_BYTES});
      if(output.length!==uncompressed)throw bad("incorrect ZIP member size "+name);
      const xml=output.toString("utf8");
      if(/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml))throw bad("unsupported XML declaration");
      return xml;
    }
  };
}
function decodeXml(value=""){
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi,(match,hex,dec,name)=>{
    if(hex||dec){
      const cp=hex?parseInt(hex,16):Number(dec);
      return cp>=0&&cp<=0x10ffff?String.fromCodePoint(cp):match;
    }
    return ({amp:"&",lt:"<",gt:">",quot:'"',apos:"'"})[name.toLowerCase()]??match;
  });
}
function* elements(xml,tag){
  // Accept the default OOXML namespace or a namespace prefix. Tag names
  // are internal constants, not workbook-provided regular expressions.
  const prefix="(?:[\\w.-]+:)?";
  const re=new RegExp("<"+prefix+tag+"(?=[\\s/>])([^>]*?)(?:\\/>|>([\\s\\S]*?)<\\/"+prefix+tag+"\\s*>)","g");
  for(const match of xml.matchAll(re)){
    const attrs=Object.create(null);
    for(const attr of match[1].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g))attrs[attr[1]]=decodeXml(attr[2]??attr[3]);
    yield {attrs,body:match[2]??""};
  }
}
const inner=(xml,tag)=>elements(xml,tag).next().value?.body;
function cellText(xml){
  // Do not include phonetic guides from shared/rich strings.
  const body=xml.replace(/<(?:[\w.-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[\w.-]+:)?rPh\s*>/g,"");
  return [...elements(body,"t")].map(el=>decodeXml(el.body)).join("");
}
function worksheetRows(xml,strings){
  const data=inner(xml,"sheetData");
  if(data===undefined)throw bad("worksheet has no sheetData");
  const rows=[];
  for(const {attrs,body} of elements(data,"c")){
    const coordinate=String(attrs.r||"").match(/^([A-Z]+)([1-9]\d*)$/);
    if(!coordinate)continue;
    const row=Number(coordinate[2])-1;
    const column=[...coordinate[1]].reduce((n,ch)=>26*n+ch.charCodeAt(0)-64,0)-1;
    // The production table is in A:AB. Keep A:AZ, as the existing
    // Sheets importer does, and ignore other decorative worksheet regions.
    if(column<0||column>=52||row>=5000)continue;
    const raw=inner(body,"v");
    let value;
    if(attrs.t==="inlineStr")value=cellText(inner(body,"is")??"");
    else if(raw===undefined||raw==="")continue;
    else if(attrs.t==="s"){
      const index=Number(raw);
      if(!Number.isInteger(index)||index<0||index>=strings.length)throw bad("invalid shared-string index");
      value=strings[index];
    }
    else if(attrs.t==="b")value=raw==="1";
    else if(attrs.t==="e"||attrs.t==="str"||attrs.t==="d")value=decodeXml(raw);
    else{
      const number=Number(raw);
      value=Number.isFinite(number)?number:decodeXml(raw);
    }
    if(value==="")continue;
    while(rows.length<=row)rows.push([]);
    const cells=rows[row];while(cells.length<=column)cells.push("");
    cells[column]=value;
  }
  return rows;
}
export function openNoctisWorkbook(input){
  const zip=zipReader(input);
  const workbook=zip.read("xl/workbook.xml"),relXml=zip.read("xl/_rels/workbook.xml.rels");
  const rels=new Map();
  for(const {attrs} of elements(relXml,"Relationship")){
    if(attrs.TargetMode==="External"||!attrs.Type?.endsWith("/worksheet"))continue;
    const target=String(attrs.Target||"");
    const part=path.normalize(target.startsWith("/")?target.slice(1):path.join("xl",target));
    if(!part.startsWith("xl/")||!part.endsWith(".xml"))throw bad("unexpected worksheet relationship");
    rels.set(attrs.Id,part);
  }
  const parts=new Map(),sheets=[];
  for(const {attrs} of elements(inner(workbook,"sheets")??"","sheet")){
    const relId=attrs["r:id"]||Object.entries(attrs).find(([key])=>key.endsWith(":id"))?.[1];
    const part=rels.get(relId),sheetId=Number(attrs.sheetId);
    if(!part||!Number.isSafeInteger(sheetId)||sheetId<=0||!attrs.name)continue;
    if(parts.has(sheetId))throw bad("duplicate sheet ID");
    parts.set(sheetId,part);
    sheets.push({properties:{title:attrs.name,sheetId}});
  }
  if(!sheets.length)throw bad("no worksheets found");
  const strings=zip.has("xl/sharedStrings.xml")?[...elements(zip.read("xl/sharedStrings.xml"),"si")].map(el=>cellText(el.body)):[];
  return {sheets,readRows(sheetId){
    const part=parts.get(sheetId);
    if(!part)throw bad("unknown worksheet "+sheetId);
    return worksheetRows(zip.read(part),strings);
  }};
}
