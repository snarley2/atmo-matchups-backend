import {decorateRoadtrips} from "./roadtrips.mjs";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { supabaseSheetsClient, replaceTabSnapshots, mutateTabRows } from "./supabase-sheets-client.mjs";
import { DEFAULT_OFFICE, canonicalOffice, officeLabel } from "../offices.mjs";

const spreadsheetId = process.env.GOOGLE_SHEET_ID;
const agentsTab = process.env.AGENTS_SHEET_NAME || "Agents";
const gapsTab = process.env.TEAM_GAPS_SHEET_NAME || "Team/Rep Gaps";
const matchupsTab = process.env.MATCHUPS_SHEET_NAME || "Daily Matchups";
const matchupDraftTab = process.env.MATCHUP_DRAFT_SHEET_NAME || "Matchup Draft";
const storeMatchupsTab = process.env.STORE_MATCHUPS_SHEET_NAME || "Store Matchups";
const workMatchupsTab = process.env.WORK_MATCHUPS_SHEET_NAME || "Work Matchups";
const lastWorkedTab = process.env.GOOGLE_SHEET_TAB || "Last Worked";
const lastWorkedHistoryTab = process.env.LAST_WORKED_HISTORY_SHEET_NAME || "Last Worked History";
const currentWeekTab = process.env.CURRENT_WEEK_SHEET_TAB || "Current Week Avg";
const lastWeekTab = process.env.LAST_WEEK_SHEET_TAB || "Last Week Avg";
const twoWeeksAgoTab = process.env.TWO_WEEKS_AGO_SHEET_TAB || "2 Weeks Ago Avg";
const threeWeeksAgoTab = process.env.THREE_WEEKS_AGO_SHEET_TAB || "3 Weeks Ago Avg";
const fieldNotesTab = process.env.FIELD_NOTES_SHEET_NAME || "Field Notes";
const manualNumbersTab = process.env.MANUAL_NUMBERS_SHEET_NAME || "Manual Numbers";
const suggestionsTab = process.env.SUGGESTIONS_SHEET_NAME || "Suggestions";

const AGENT_HEADERS = ["repKey", "repName", "office", "repType", "team", "teamLead", "trainer", "attendance", "experienceLevel", "rep_id", "roadtripId"];

function credentialsPath() {
  const configured = process.env.GOOGLE_SERVICE_ACCOUNT_FILE || process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!configured) return null;
  return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
}

export async function sheetsClient() {
  return supabaseSheetsClient();
}

async function ensureTab(client, title, headers = []) {
  const book = await client.spreadsheets.get({ spreadsheetId, fields: "sheets.properties" });
  const found = book.data.sheets?.find((s) => s.properties?.title === title);
  if (!found) {
    await client.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: { requests: [{ addSheet: { properties: { title } } }] },
    });
    if (headers.length) {
      await client.spreadsheets.values.update({
        spreadsheetId,
        range: `'${title}'!A1`,
        valueInputOption: "RAW",
        requestBody: { values: [headers] },
      });
    }
  }
}

async function clearEntireTab(client, title) {
  const spreadsheet = await client.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties",
  });

  const sheet = spreadsheet.data.sheets?.find(
    (item) => item.properties?.title === title
  );

  if (!sheet?.properties?.sheetId && sheet?.properties?.sheetId !== 0) {
    throw new Error(`Google Sheet tab not found: ${title}`);
  }

  await client.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        {
          updateCells: {
            range: {
              sheetId: sheet.properties.sheetId,
            },
            fields: "userEnteredValue",
          },
        },
      ],
    },
  });
}

export async function readTab(title) {
  const client = await sheetsClient();
  try {
    const res = await client.spreadsheets.values.get({ spreadsheetId, range: `'${title}'!A:AZ` });
    const values = res.data.values || [];
    return { headers: values[0] || [], rows: values.slice(1) };
  } catch (error) {
    if (error?.code === 400) return { headers: [], rows: [] };
    throw error;
  }
}

function rowsToObjects({ headers, rows }) {
  return rows.map((row) => Object.fromEntries(headers.map((header, i) => [header, row[i] ?? ""])));
}

export async function getAgents() {
  const tab = await readTab(agentsTab);
  return decorateRoadtrips(rowsToObjects(tab).filter((a) => a.repKey || a.repName).map(agent=>({...agent,office:canonicalOffice(agent.office)})));
}

// Append-only production imports: never clear or rewrite Attendance rows.
export async function appendMissingAgents(additions = []) {
  if (!additions.length) return 0;
  const client = await sheetsClient();
  await ensureTab(client, agentsTab, AGENT_HEADERS);
  // Re-read immediately before the write to avoid importing known rep identities.
  const existing = await getAgents();
  const normalize = value => String(value || "").toLowerCase().replace(/\([^)]*\)/g, "").replace(/[^a-z0-9]/g, "");
  const nameKeys = name => {
    const value = String(name || "").replace(/\s*\((?:PL|L|OWNER|TRAINER)\)\s*$/i, "").trim();
    if (!value) return [];
    const aliases = [normalize(value)];
    if (value.includes(",")) {
      const [last, ...first] = value.split(",");
      aliases.push(normalize(`${first.join(" ")} ${last}`));
    }
    return [...new Set(aliases.filter(Boolean))];
  };
  const identities = agent => nameKeys(agent.repName).map(name => `${normalize(agent.office)}|${name}`);
  const keys = new Set(existing.flatMap(identities));
  const fresh = additions.filter(agent => {
    const aliases = identities(agent);
    if (!aliases.length || aliases.some(k => keys.has(k))) return false;
    aliases.forEach(k => keys.add(k)); return true;
  });
  if (!fresh.length) return 0;
  const rows = fresh.map(agent => AGENT_HEADERS.map(field => agent[field] ?? ""));
  await client.spreadsheets.values.append({
    spreadsheetId,
    range: `'${agentsTab}'!A:K`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: {values: rows},
  });
  return fresh.length;
}

// Agents are authoritative user-managed data. Never clear and rebuild this tab.
// Locate the live row by its stable key before every targeted write.
async function agentRowForKey(repKey, office) {
  const tab = await readTab(agentsTab);
  const col = tab.headers.indexOf("repKey");
  if (col < 0) throw new Error("Agents sheet has no repKey header; refusing write");
  const matches=tab.rows.map((row,index)=>({row,index})).filter(({row})=>String(row[col]||"")===String(repKey)&&(!office||canonicalOffice(row[tab.headers.indexOf("office")])===canonicalOffice(office)));
  if(matches.length>1)throw Object.assign(new Error("Duplicate agent key: correct this rep in Agents before editing."),{status:409});
  const index=matches[0]?.index??-1;
  return index < 0 ? null : { rowNumber: index + 2, tab };
}

export async function appendAgent(agent) {
  if (!String(agent.repName || "").trim() || !String(agent.repKey || "").trim())
    throw new Error("Missing rep identity");
  const existing = await agentRowForKey(agent.repKey);
  if (existing) throw new Error("Agent key already exists");
  const client = await sheetsClient();
  await client.spreadsheets.values.append({
    spreadsheetId, range: `'${agentsTab}'!A:K`, valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [(await readTab(agentsTab)).headers.map(field => agent[field] ?? (field==="rep_id"?"n/a":""))] },
  });
  return agent;
}

export async function updateAgent(repKey, changes) {
 return mutateTabRows(agentsTab,rows=>{
  const h=rows[0];if(!h||!h.includes('repKey'))throw new Error('Agents sheet has no repKey header; refusing write');
  const keyCol=h.indexOf('repKey'),officeCol=h.indexOf('office');
  const matches=rows.slice(1).filter(row=>String(row[keyCol]||'')===String(repKey)&&(!changes.office||canonicalOffice(row[officeCol])===canonicalOffice(changes.office)));
  if(matches.length>1)throw Object.assign(new Error('Duplicate agent key: correct this rep in Agents before editing.'),{status:409});
  if(!matches.length)return null;
  const row=matches[0];
  for(const field of ['rep_id','roadtripId'])if(!h.includes(field))h.push(field);
  for(const field of ['repType','team','teamLead','trainer','attendance','experienceLevel','rep_id','roadtripId'])if(Object.hasOwn(changes,field))row[h.indexOf(field)]=changes[field]??'';
  return {rows,result:Object.fromEntries(h.map((field,i)=>[field,row[i]??'']))};
 });
}

export async function deleteAgent(repKey,office) {
  const located = await agentRowForKey(repKey,office);
  if (!located) return false;
  const client = await sheetsClient();
  const book = await client.spreadsheets.get({spreadsheetId,fields:"sheets.properties"});
  const sheet = book.data.sheets?.find(s=>s.properties?.title===agentsTab);
  if (!sheet) throw new Error("Agents sheet missing");
  await client.spreadsheets.batchUpdate({spreadsheetId,requestBody:{requests:[{
    deleteDimension:{range:{sheetId:sheet.properties.sheetId,dimension:"ROWS",startIndex:located.rowNumber-1,endIndex:located.rowNumber}}
  }]}});
  return true;
}

export async function replaceAgents(_agents) {
  throw new Error("Unsafe bulk Agents replacement disabled. Use appendAgent/updateAgent/deleteAgent.");
}

export async function getGaps() {
  const tab = await readTab(gapsTab);
  return rowsToObjects(tab);
}

const MATCHUP_HEADERS = ["Date", "Group ID", "Group", "Coach", "Focus", "Rep Key", "Rep Name", "Team", "Updated At"];

function matchupRows({ date, groups, updatedAt = new Date().toISOString() }) {
  return groups.flatMap((group, index) => {
    const members = Array.isArray(group.members) ? group.members : [];
    const base = [
      date || "",
      group.id || `group-${index + 1}`,
      group.name || `Group ${index + 1}`,
      group.coach || "",
      group.focus || "",
    ];
    if (!members.length) return [[...base, "", "", group.team || "", updatedAt]];
    return members.map((member) => [
      ...base,
      member.repKey || "",
      member.repName || "",
      member.team || group.team || "",
      updatedAt,
    ]);
  });
}

function rowsToMatchups(rows = []) {
  const groups = [];
  const byId = new Map();
  let date = "";
  let updatedAt = "";
  for (const row of rows) {
    date ||= String(row[0] || "");
    updatedAt = String(row[8] || updatedAt || "");
    const id = String(row[1] || row[2] || `group-${groups.length + 1}`);
    let group = byId.get(id);
    if (!group) {
      group = { id, name: String(row[2] || "Group"), coach: String(row[3] || ""), focus: String(row[4] || ""), team: String(row[7] || ""), members: [] };
      byId.set(id, group);
      groups.push(group);
    }
    if (row[5] || row[6]) {
      group.members.push({ repKey: String(row[5] || ""), repName: String(row[6] || ""), team: String(row[7] || "") });
    }
  }
  return { date, groups, updatedAt };
}

async function replaceMatchupTab(title, payload) {
  const client = await sheetsClient();

  await ensureTab(client, title, MATCHUP_HEADERS);

  const updatedAt = new Date().toISOString();

  const rows = matchupRows({
    ...payload,
    updatedAt,
  });

  console.log(`[sheets] Clearing all existing entries from "${title}"`);

  await clearEntireTab(client, title);

  console.log(
    `[sheets] Writing ${rows.length} matchup rows to "${title}"`
  );

  await client.spreadsheets.values.update({
    spreadsheetId,
    range: `'${title}'!A1`,
    valueInputOption: "RAW",
    requestBody: {
      values: [MATCHUP_HEADERS, ...rows],
    },
  });

  console.log(`[sheets] Finished replacing "${title}"`);

  return {
    ...payload,
    updatedAt,
  };
}

function officeMatchupTab(baseTitle, office) {
  const canonical = canonicalOffice(office);
  return canonical === DEFAULT_OFFICE ? baseTitle : `${baseTitle} - ${officeLabel(canonical)}`;
}

export async function saveMatchups({ date, groups, office = DEFAULT_OFFICE }) {
  // Final save intentionally wipes every existing row before posting the new matchups.
  return replaceMatchupTab(officeMatchupTab(matchupsTab, office), { date, groups, office: canonicalOffice(office) });
}

export async function getFinalMatchups(office = DEFAULT_OFFICE) {
  const tab = await readTab(officeMatchupTab(matchupsTab, office));
  return { ...rowsToMatchups(tab.rows), office: canonicalOffice(office) };
}

export async function saveDraftMatchups({ date, groups, office = DEFAULT_OFFICE }) {
  return replaceMatchupTab(officeMatchupTab(matchupDraftTab, office), { date, groups, office: canonicalOffice(office) });
}

export async function getDraftMatchups(office = DEFAULT_OFFICE) {
  const tab = await readTab(officeMatchupTab(matchupDraftTab, office));
  return { ...rowsToMatchups(tab.rows), office: canonicalOffice(office) };
}

const STORE_MATCHUP_HEADERS = [
  "Date", "Priority", "Store ID", "Store Locator", "Store #", "Tier",
  "Where to Staff", "Store Manager", "Type", "Store Production",
  "Rep Key", "Rep Name", "Team", "Trainer", "Rep Production", "Updated At", "Team IDs",
];

function storeMatchupRows({ date, groups, updatedAt = new Date().toISOString() }) {
  return (groups || []).flatMap((group, groupIndex) => {
    const members = Array.isArray(group.members) ? group.members : [];
    const base = [
      date || "",
      Number(group.priority) || groupIndex + 1,
      group.id || `store-${groupIndex + 1}`,
      group.name || `Store ${groupIndex + 1}`,
      group.storeNumber || "",
      group.tier || "neutral",
      group.staffing || "",
      group.manager || "",
      group.kind || "Production",
      Number(group.production) || 0,
    ];
    if (!members.length) return [[...base, "", "", "", "", 0, updatedAt, (group.teamIds||[]).join("|")]];
    return members.map((member) => [
      ...base,
      member.repKey || "",
      member.repName || "",
      member.team || "",
      member.trainer || "",
      Number(member.production) || 0,
      updatedAt,
      (group.teamIds||[]).join("|"),
    ]);
  });
}

function rowsToStoreMatchups(tab = {}) {
  const headers = tab.headers || [];
  const rows = tab.rows || [];
  const modern = headers.includes("Store Locator");
  const groups = [];
  const byId = new Map();
  let date = "";
  let updatedAt = "";
  for (const row of rows) {
    date ||= String(row[0] || "");
    updatedAt = String(row[modern ? 15 : 11] || updatedAt || "");
    const id = String(row[2] || row[3] || `store-${groups.length + 1}`);
    let group = byId.get(id);
    if (!group) {
      group = {
        id,
        priority: Number(row[1]) || groups.length + 1,
        name: String(row[3] || `Store ${groups.length + 1}`),
        storeNumber: modern ? String(row[4] || "") : "",
        tier: modern ? String(row[5] || "neutral") : "neutral",
        staffing: modern ? String(row[6] || "") : "",
        manager: modern ? String(row[7] || "") : "",
        kind: String(row[modern ? 8 : 4] || "Production"),
        production: Number(row[modern ? 9 : 5]) || 0,
        members: [],
        teamIds: String(row[16]||"").split("|").filter(Boolean),
      };
      byId.set(id, group);
      groups.push(group);
    }
    const memberOffset = modern ? 10 : 6;
    if (row[memberOffset] || row[memberOffset + 1]) {
      group.members.push({
        repKey: String(row[memberOffset] || ""),
        repName: String(row[memberOffset + 1] || ""),
        team: String(row[memberOffset + 2] || ""),
        trainer: String(row[memberOffset + 3] || ""),
        production: Number(row[memberOffset + 4]) || 0,
      });
    }
  }
  return { date, groups: groups.sort((a, b) => a.priority - b.priority), updatedAt };
}

export async function saveStoreMatchups({ date, groups }) {
  const client = await sheetsClient();
  await ensureTab(client, storeMatchupsTab, STORE_MATCHUP_HEADERS);
  const updatedAt = new Date().toISOString();
  const rows = storeMatchupRows({ date, groups, updatedAt });
  await client.spreadsheets.values.replace({
    spreadsheetId,
    range: `'${storeMatchupsTab}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: [STORE_MATCHUP_HEADERS, ...rows] },
  });
  return { date, groups, updatedAt };
}

export async function getStoreMatchups() {
  const tab = await readTab(storeMatchupsTab);
  return rowsToStoreMatchups(tab);
}

const WORK_MATCHUP_HEADERS = [
  "Date", "Priority", "Group ID", "Group Name", "Store ID", "Store Name",
  "Group Production", "Rep Key", "Rep Name", "Role", "Team", "Team Lead",
  "Rep Production", "Updated At", "Office", "Member Office",
];

function workMatchupRows({ date, groups, updatedAt = new Date().toISOString() }) {
  return (groups || []).flatMap((group, index) => {
    const members = Array.isArray(group.members) ? group.members : [];
    const base = [date || "", Number(group.priority) || index + 1, group.id || `work-${index + 1}`, group.name || `Work Team ${index + 1}`, group.storeId || "", group.storeName || "", Number(group.production) || 0];
    if (!members.length) return [[...base, "", "", "", "", "", 0, updatedAt, group.office||"", ""]];
    return members.map((member) => [...base, member.repKey || "", member.repName || "", member.repType || "", member.team || "", member.teamLead || member.trainer || "", Number(member.production) || 0, updatedAt, group.office||member.office||"", member.office||""]);
  });
}

function rowsToWorkMatchups(tab = {}) {
  const groups = [], byId = new Map();
  let date = "", updatedAt = "";
  for (const row of tab.rows || []) {
    date ||= String(row[0] || "");
    updatedAt = String(row[13] || updatedAt || "");
    const id = String(row[2] || `work-${groups.length + 1}`);
    let group = byId.get(id);
    if (!group) {
      group = { id, priority: Number(row[1]) || groups.length + 1, name: String(row[3] || `Work Team ${groups.length + 1}`), storeId: String(row[4] || ""), storeName: String(row[5] || ""), production: Number(row[6]) || 0, office: String(row[14]||""), members: [] };
      byId.set(id, group); groups.push(group);
    }
    if (row[7] || row[8]) group.members.push({ repKey: String(row[7] || ""), repName: String(row[8] || ""), repType: String(row[9] || ""), team: String(row[10] || ""), teamLead: String(row[11] || ""), trainer: String(row[11] || ""), production: Number(row[12]) || 0, office: String(row[15] || row[14] || "") });
  }
  // The header itself records that the board has been initialized. This must
  // stay true even when a user deletes every team and the sheet has no data
  // rows; otherwise the frontend assumes it is a first visit and recreates
  // the default teams on every load.
  const initialized = Array.isArray(tab.headers) && tab.headers.length > 0;
  return { date, groups: groups.sort((a, b) => a.priority - b.priority), updatedAt, initialized };
}

export async function saveWorkMatchups({ date, groups }) {
  const client = await sheetsClient();
  await ensureTab(client, workMatchupsTab, WORK_MATCHUP_HEADERS);
  const updatedAt = new Date().toISOString();
  await client.spreadsheets.values.replace({ spreadsheetId, range: `'${workMatchupsTab}'!A1`, valueInputOption: "RAW", requestBody: { values: [WORK_MATCHUP_HEADERS, ...workMatchupRows({ date, groups, updatedAt })] } });
  return { date, groups, updatedAt };
}

export async function saveWorkAndStoreMatchups({date,workGroups,storeGroups}){
  const updatedAt=new Date().toISOString();
  await replaceTabSnapshots([
    {title:workMatchupsTab,rows:[WORK_MATCHUP_HEADERS,...workMatchupRows({date,groups:workGroups,updatedAt})]},
    {title:storeMatchupsTab,rows:[STORE_MATCHUP_HEADERS,...storeMatchupRows({date,groups:storeGroups,updatedAt})]},
  ]);
  return {date,workGroups,storeGroups,updatedAt};
}

export async function getWorkMatchups() {
  const tab = await readTab(workMatchupsTab);
  return rowsToWorkMatchups(tab);
}


const FIELD_NOTE_HEADERS = ["Note ID", "Date", "Day", "Rep Key", "Rep Name", "Team", "Author", "Note", "Created At"];

export async function getFieldNotes() {
  const client = await sheetsClient();
  await ensureTab(client, fieldNotesTab, FIELD_NOTE_HEADERS);
  const res = await client.spreadsheets.values.get({
    spreadsheetId,
    range: `'${fieldNotesTab}'!A:I`,
  });
  const rows = (res.data.values || []).slice(1);
  return rows
    .filter((row) => row.some((value) => String(value || "").trim()))
    .map((row) => ({
      id: String(row[0] || ""),
      date: String(row[1] || ""),
      day: String(row[2] || ""),
      repKey: String(row[3] || ""),
      repName: String(row[4] || ""),
      team: String(row[5] || ""),
      author: String(row[6] || ""),
      note: String(row[7] || ""),
      createdAt: String(row[8] || ""),
    }))
    .sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
}

export async function addFieldNote(note) {
  const client = await sheetsClient();
  await ensureTab(client, fieldNotesTab, FIELD_NOTE_HEADERS);
  const row = FIELD_NOTE_HEADERS.map((header) => ({
    "Note ID": note.id,
    Date: note.date,
    Day: note.day,
    "Rep Key": note.repKey,
    "Rep Name": note.repName,
    Team: note.team,
    Author: note.author,
    Note: note.note,
    "Created At": note.createdAt,
  })[header] ?? "");

  await client.spreadsheets.values.append({
    spreadsheetId,
    range: `'${fieldNotesTab}'!A:I`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [row] },
  });

  return note;
}


const SUGGESTION_HEADERS = ["Suggestion ID", "Date", "Day", "Author", "Category", "Suggestion", "Status", "Created At"];

export async function getSuggestions() {
  const client = await sheetsClient();
  await ensureTab(client, suggestionsTab, SUGGESTION_HEADERS);
  const res = await client.spreadsheets.values.get({
    spreadsheetId,
    range: `'${suggestionsTab}'!A:H`,
  });
  return (res.data.values || []).slice(1)
    .filter((row) => row.some((value) => String(value || "").trim()))
    .map((row) => ({
      id: String(row[0] || ""),
      date: String(row[1] || ""),
      day: String(row[2] || ""),
      author: String(row[3] || ""),
      category: String(row[4] || "General"),
      suggestion: String(row[5] || ""),
      status: String(row[6] || "New"),
      createdAt: String(row[7] || ""),
    }))
    .sort((a, b) => String(b.createdAt || b.date).localeCompare(String(a.createdAt || a.date)));
}

export async function addSuggestion(item) {
  const client = await sheetsClient();
  await ensureTab(client, suggestionsTab, SUGGESTION_HEADERS);
  const row = [item.id, item.date, item.day, item.author, item.category, item.suggestion, item.status, item.createdAt];
  await client.spreadsheets.values.append({
    spreadsheetId,
    range: `'${suggestionsTab}'!A:H`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: [row] },
  });
  return item;
}


const MANUAL_NUMBER_HEADERS = [
  "Entry ID", "Date", "Day", "Rep Key", "Rep Name", "Team",
  "Talks", "Stops", "Zips", "Presentations", "Info",
  "Electric Sales", "Electric Partials", "Gas Sales", "Total Sales",
  "Entered By", "Created At", "Updated At", "Gas Partials"
];

function cleanNumber(value) {
  const n = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function manualObject(row = []) {
  return {
    id: String(row[0] || ""),
    date: String(row[1] || ""),
    day: String(row[2] || ""),
    repKey: String(row[3] || ""),
    repName: String(row[4] || ""),
    team: String(row[5] || ""),
    talks: cleanNumber(row[6]),
    stops: cleanNumber(row[7]),
    zips: cleanNumber(row[8]),
    presentations: cleanNumber(row[9]),
    info: cleanNumber(row[10]),
    electric: cleanNumber(row[11]),
    electricPartial: cleanNumber(row[12]),
    gas: cleanNumber(row[13]),
    totalSales: cleanNumber(row[14]),
    enteredBy: String(row[15] || ""),
    createdAt: String(row[16] || ""),
    updatedAt: String(row[17] || ""),
    gasPartial: cleanNumber(row[18]),
  };
}

export async function getManualNumbers() {
  const client = await sheetsClient();
  await ensureTab(client, manualNumbersTab, MANUAL_NUMBER_HEADERS);
  const res = await client.spreadsheets.values.get({ spreadsheetId, range: `'${manualNumbersTab}'!A:S` });
  return (res.data.values || []).slice(1)
    .filter((row) => row.some((value) => String(value || "").trim()))
    .map(manualObject)
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

export async function upsertManualNumbers(entry) {
  const client = await sheetsClient();
  await ensureTab(client, manualNumbersTab, MANUAL_NUMBER_HEADERS);
  const res = await client.spreadsheets.values.get({ spreadsheetId, range: `'${manualNumbersTab}'!A:S` });
  const values = res.data.values || [];
  if(values[0]?.[18]!=="Gas Partials")await client.spreadsheets.values.update({spreadsheetId,range:`'${manualNumbersTab}'!S1`,valueInputOption:"RAW",requestBody:{values:[["Gas Partials"]]}});
  const rows = values.slice(1);
  const key = String(entry.repKey || "").trim();
  const name = String(entry.repName || "").trim().toLowerCase();
  const matchIndex = rows.findIndex((row) => {
    const existing = manualObject(row);
    const sameRep = key ? existing.repKey === key : existing.repName.trim().toLowerCase() === name;
    return sameRep && existing.date === entry.date;
  });
  const existing = matchIndex >= 0 ? manualObject(rows[matchIndex]) : null;
  const normalized = {
    ...entry,
    id: existing?.id || entry.id,
    createdAt: existing?.createdAt || entry.createdAt,
    updatedAt: entry.updatedAt,
  };
  const row = [
    normalized.id, normalized.date, normalized.day, normalized.repKey, normalized.repName, normalized.team,
    normalized.talks, normalized.stops, normalized.zips, normalized.presentations, normalized.info,
    normalized.electric, normalized.electricPartial, normalized.gas, normalized.totalSales,
    normalized.enteredBy, normalized.createdAt, normalized.updatedAt, cleanNumber(normalized.gasPartial),
  ];
  if (matchIndex >= 0) {
    const sheetRow = matchIndex + 2;
    await client.spreadsheets.values.update({
      spreadsheetId, range: `'${manualNumbersTab}'!A${sheetRow}:S${sheetRow}`, valueInputOption: "RAW", requestBody: { values: [row] },
    });
  } else {
    await client.spreadsheets.values.append({
      spreadsheetId, range: `'${manualNumbersTab}'!A:S`, valueInputOption: "RAW", insertDataOption: "INSERT_ROWS", requestBody: { values: [row] },
    });
  }
  return normalized;
}

function easternYmd(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}
function ymdDate(ymd) { return new Date(`${ymd}T12:00:00-04:00`); }
function addDaysYmd(ymd, days) { const d = ymdDate(ymd); d.setUTCDate(d.getUTCDate() + days); return easternYmd(d); }
function saturdayWeekStart(ymd) {
  const d = ymdDate(ymd);
  const day = d.getUTCDay();
  const back = (day - 6 + 7) % 7;
  return addDaysYmd(ymd, -back);
}
function manualRow(entry, officeByRepKey = new Map()) {
  return {
    "Rep Name": entry.repName, "Rep Key": entry.repKey,
    Office: canonicalOffice(officeByRepKey.get(entry.repKey) || DEFAULT_OFFICE),
    Talk: entry.talks, Stop: entry.stops, Zip: entry.zips, Presentation: entry.presentations, Info: entry.info,
    "Electric Sales": entry.electric, "Electric Partials": entry.electricPartial, "Gas Sales": entry.gas, "Gas Partials": entry.gasPartial||0,
    Close: entry.electric + entry.electricPartial, "Data Source": "Manual", "Recorded Date": entry.date,
  };
}
function sumManual(entries = [], officeByRepKey = new Map()) {
  const byRep = new Map();
  for (const entry of entries) {
    const key = String(entry.repKey || entry.repName || "").trim().toLowerCase();
    if (!key) continue;
    const current = byRep.get(key) || { ...entry, talks:0,stops:0,zips:0,presentations:0,info:0,electric:0,electricPartial:0,gas:0,gasPartial:0,totalSales:0 };
    for (const field of ["talks","stops","zips","presentations","info","electric","electricPartial","gas","gasPartial","totalSales"]) current[field] += cleanNumber(entry[field]);
    if (entry.date > (current.date || "")) current.date = entry.date;
    byRep.set(key, current);
  }
  return [...byRep.values()].map((entry) => manualRow(entry, officeByRepKey));
}
function rowActivity(row = {}) {
  const keys = Object.keys(row);
  const aliases = ["talk","talks","stop","stops","zip","zips","presentation","presentations","pres","info","electric sales","electric sale","electric partials","close","closes","sales","total sales"];
  const normalize = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = new Set(aliases.map(normalize));
  return keys.some((key) => wanted.has(normalize(key)) && cleanNumber(row[key]) > 0);
}
function mergeWorkMyTFirst(workRows = [], manualRows = []) {
  const workNames = new Set(workRows.filter(rowActivity).map(rowOfficeRepKey));
  return [...workRows, ...manualRows.filter((row) => !workNames.has(rowOfficeRepKey(row)))];
}
function rowRepName(row = {}) { return String(row["Rep Name"] || row.repName || row.Name || "").trim().toLowerCase(); }
function rowOfficeRepKey(row = {}) { return `${canonicalOffice(row.Office || row.office)}|${rowRepName(row)}`; }
function rowRecordedDate(row = {}) {
  const candidates = [row["Recorded Date"], row["Last Worked Date"], row["Last Worked"], row.Date, row.date];
  const raw = candidates.find((value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || "").trim()));
  return String(raw || "");
}
function mergeLastWorkedWorkMyTFirst(workRows = [], manualRows = []) {
  const workByName = new Map(workRows.map((row) => [rowOfficeRepKey(row), row]).filter(([name]) => name));
  const manualByName = new Map(manualRows.map((row) => [rowOfficeRepKey(row), row]).filter(([name]) => name));
  const names = new Set([...workByName.keys(), ...manualByName.keys()]);
  const merged = [];
  for (const name of names) {
    const work = workByName.get(name);
    const manual = manualByName.get(name);
    if (!work || !rowActivity(work)) { merged.push(manual || work); continue; }
    if (!manual) { merged.push(work); continue; }
    const workDate = rowRecordedDate(work);
    const manualDate = rowRecordedDate(manual);
    // A newer manual day can become the rep's last-worked day. If both sources
    // are for the same day, WorkMyT wins to prevent duplicate/manual overrides.
    merged.push(manualDate && workDate && manualDate > workDate ? manual : work);
  }
  return merged.filter(Boolean);
}

export async function getPerformanceTabs() {
  const [lastWorked, lastWorkedHistory, currentWeek, lastWeek, twoWeeksAgo, threeWeeksAgo, manual, agents] = await Promise.all([
    readTab(lastWorkedTab),
    readTab(lastWorkedHistoryTab),
    readTab(currentWeekTab),
    readTab(lastWeekTab),
    readTab(twoWeeksAgoTab),
    readTab(threeWeeksAgoTab),
    getManualNumbers(),
    getAgents(),
  ]);
  const officeByRepKey = new Map(agents.map((agent) => [agent.repKey, canonicalOffice(agent.office)]));
  const work = {
    lastWorked: rowsToObjects(lastWorked),
    lastWorkedHistory: rowsToObjects(lastWorkedHistory),
    currentWeek: rowsToObjects(currentWeek),
    lastWeek: rowsToObjects(lastWeek),
    twoWeeksAgo: rowsToObjects(twoWeeksAgo),
    threeWeeksAgo: rowsToObjects(threeWeeksAgo),
  };
  const today = easternYmd();
  const currentStart = saturdayWeekStart(today);
  const currentEnd = addDaysYmd(currentStart, 6);
  const lastStart = addDaysYmd(currentStart, -7);
  const lastEnd = addDaysYmd(currentStart, -1);

  const latestByRep = new Map();
  for (const entry of manual) {
    const key = String(entry.repKey || entry.repName || "").trim().toLowerCase();
    if (!key) continue;
    if (!latestByRep.has(key) || entry.date > latestByRep.get(key).date) latestByRep.set(key, entry);
  }
  const manualLast = [...latestByRep.values()].map((entry) => manualRow(entry, officeByRepKey));
  const manualCurrent = sumManual(manual.filter((entry) => entry.date >= currentStart && entry.date <= currentEnd), officeByRepKey);
  const manualPrevious = sumManual(manual.filter((entry) => entry.date >= lastStart && entry.date <= lastEnd), officeByRepKey);

  return {
    lastWorked: mergeLastWorkedWorkMyTFirst(work.lastWorked, manualLast),
    lastWorkedHistory: work.lastWorkedHistory,
    currentWeek: mergeWorkMyTFirst(work.currentWeek, manualCurrent),
    lastWeek: mergeWorkMyTFirst(work.lastWeek, manualPrevious),
    // Historical weekly tabs are WorkMyT snapshots. They are used by
    // auto-generation leader scoring so leadership reflects consistency,
    // not a single strong week.
    twoWeeksAgo: work.twoWeeksAgo,
    threeWeeksAgo: work.threeWeeksAgo,
  };
}

function rowCountsForTracking(row = {}) {
  const normalizedHeaders = new Map(
    Object.keys(row).map((key) => [
      String(key).toLowerCase().replace(/[^a-z0-9]/g, ""),
      key,
    ]),
  );
  const value = (aliases) => {
    for (const alias of aliases) {
      const key = normalizedHeaders.get(
        String(alias).toLowerCase().replace(/[^a-z0-9]/g, ""),
      );
      if (key !== undefined) return cleanNumber(row[key]);
    }
    return 0;
  };

  return {
    talks: value(["Talk", "Talks"]),
    stops: value(["Stop", "Stops"]),
    zips: value(["Zip", "Zips"]),
    presentations: value(["Presentation", "Presentations", "Pres"]),
    info: value(["Info"]),
    electric: value(["Electric Sales", "Electric Sale"]),
    electricPartial: value(["Electric Partials", "Electric Partial Sales"]),
    gas: value(["Gas Sales", "Gas Sale"]),
  };
}

function normalizeTrackingDate(value) {
  const text = String(value || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;

  const match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (!match) return "";

  const [, month, day, year] = match;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

function trackingRecordedDate(row = {}) {
  return normalizeTrackingDate(
    row["Recorded Date"] ||
      row["Last Worked Date"] ||
      row["Last Worked"] ||
      row.Date ||
      row.date,
  );
}

function normalizedTrackingName(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function trackingRepName(row = {}) {
  return String(row["Rep Name"] || row.repName || row.Name || "").trim();
}

function daysBetweenYmd(from, to) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from || "") || !/^\d{4}-\d{2}-\d{2}$/.test(to || "")) {
    return null;
  }
  return Math.max(0, Math.round((ymdDate(to) - ymdDate(from)) / 86400000));
}

function averageCountRows(rows = []) {
  const fields = [
    "talks",
    "stops",
    "zips",
    "presentations",
    "info",
    "electric",
    "electricPartial",
    "gas",
  ];
  const result = Object.fromEntries(fields.map((field) => [field, 0]));

  if (!rows.length) return result;

  for (const row of rows) {
    for (const field of fields) result[field] += Number(row.counts?.[field] || 0);
  }

  for (const field of fields) {
    result[field] = Math.round((result[field] / rows.length) * 10) / 10;
  }

  return result;
}

export function buildNumbersTracking(agents, currentRows, historyRows, manualEntries, today = easternYmd()) {
  const byRepDate = new Map();
  const officeByRepKey = new Map((agents || []).map((agent) => [agent.repKey, canonicalOffice(agent.office)]));
  const officeNameKey = (office, name) => `${canonicalOffice(office)}|${normalizedTrackingName(name)}`;

  for (const row of [...historyRows, ...currentRows]) {
    const repName = trackingRepName(row);
    const normalizedName = normalizedTrackingName(repName);
    const date = trackingRecordedDate(row);

    if (!normalizedName || !date || !rowActivity(row)) continue;

    const office = canonicalOffice(row.Office || row.office);
    byRepDate.set(`${officeNameKey(office, repName)}|${date}`, {
      repName,
      office,
      date,
      counts: rowCountsForTracking(row),
      source: "WorkMyT",
    });
  }

  // Manual data only fills a rep/date where WorkMyT has no recorded activity.
  for (const entry of manualEntries) {
    const normalizedName = normalizedTrackingName(entry.repName);
    const date = normalizeTrackingDate(entry.date);
    if (!normalizedName || !date) continue;

    const office = officeByRepKey.get(entry.repKey) || DEFAULT_OFFICE;
    const key = `${officeNameKey(office, entry.repName)}|${date}`;
    if (byRepDate.has(key)) continue;

    byRepDate.set(key, {
      repName: entry.repName,
      office,
      date,
      counts: {
        talks: entry.talks,
        stops: entry.stops,
        zips: entry.zips,
        presentations: entry.presentations,
        info: entry.info,
        electric: entry.electric,
        electricPartial: entry.electricPartial,
        gas: entry.gas,
      },
      source: "Manual",
    });
  }

  const currentStart = saturdayWeekStart(today);
  const currentEnd = addDaysYmd(currentStart, 6);
  const records = [...byRepDate.values()];

  const reps = agents.map((agent) => {
    const agentName = normalizedTrackingName(agent.repName);
    const agentOffice = canonicalOffice(agent.office);
    const ownRecords = records
      .filter((record) => canonicalOffice(record.office) === agentOffice && normalizedTrackingName(record.repName) === agentName)
      .sort((left, right) => right.date.localeCompare(left.date));
    const latest = ownRecords[0] || null;
    const weekRecords = ownRecords.filter(
      (record) => record.date >= currentStart && record.date <= currentEnd,
    );
    const daysAgo = latest ? daysBetweenYmd(latest.date, today) : null;
    const status = daysAgo === null ? "black" : daysAgo <= 2 ? "green" : daysAgo <= 5 ? "yellow" : "black";

    return {
      repKey: agent.repKey,
      repName: agent.repName,
      office: agentOffice,
      team: agent.team || "Unassigned",
      teamLead: agent.teamLead || "",
      repType: agent.repType || "",
      attendance: agent.attendance || "in",
      lastRecordedDate: latest?.date || "",
      daysAgo,
      status,
      latestCounts: latest?.counts || averageCountRows([]),
      latestSource: latest?.source || "",
      weekRecordedDays: weekRecords.length,
      weekAverage: averageCountRows(weekRecords),
    };
  });

  return {
    generatedAt: new Date().toISOString(),
    weekStart: currentStart,
    weekEnd: currentEnd,
    reps,
  };
}

export async function getNumbersTracking() {
  const [agents, current, history, manual] = await Promise.all([
    getAgents(),
    readTab(lastWorkedTab),
    readTab(lastWorkedHistoryTab),
    getManualNumbers(),
  ]);

  return buildNumbersTracking(
    agents,
    rowsToObjects(current),
    rowsToObjects(history),
    manual,
  );
}
