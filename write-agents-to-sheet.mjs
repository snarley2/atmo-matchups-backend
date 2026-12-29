import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {uniqueNameMatch,nameScore} from "./server/rep-identity.mjs";
import crypto from "node:crypto";
import dotenv from "dotenv";
import { supabaseSheetsClient, closeSupabase } from "./server/supabase-sheets-client.mjs";
import { DEFAULT_OFFICE, canonicalOffice, officeRecordKey } from "./offices.mjs";

dotenv.config();

const SPREADSHEET_ID = "supabase";
const SOURCE_SHEET_NAME = process.env.LAST_WORKED_SHEET_NAME || process.env.GOOGLE_SHEET_TAB || "Last Worked";
const AGENTS_SHEET_NAME = process.env.AGENTS_SHEET_NAME || "Agents";
const FALLBACK_OFFICE = process.env.DEFAULT_OFFICE || DEFAULT_OFFICE;

const AGENT_HEADERS = [
  "repKey",
  "repName",
  "office",
  "repType",
  "team",
  "teamLead",
  "attendance",
  "experienceLevel",
  "rep_id",
];

function normalize(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeHeader(value) {
  return normalize(value).replace(/[^a-z0-9]/g, "");
}

function findHeaderIndex(headers, candidates) {
  const wanted = new Set(candidates.map(normalizeHeader));
  return headers.findIndex((header) => wanted.has(normalizeHeader(header)));
}

function valueAt(row, index) {
  return index >= 0 ? String(row[index] ?? "").trim() : "";
}

export async function run() {
if (!process.env.SUPABASE_DB_URL) throw new Error("Missing SUPABASE_DB_URL");
const sheets = supabaseSheetsClient();

const spreadsheet = await sheets.spreadsheets.get({
  spreadsheetId: SPREADSHEET_ID,
});

const sheetTitles = new Set(
  (spreadsheet.data.sheets ?? [])
    .map((sheet) => sheet.properties?.title)
    .filter(Boolean)
);

if (!sheetTitles.has(SOURCE_SHEET_NAME)) {
  throw new Error(
    `Source sheet "${SOURCE_SHEET_NAME}" was not found. ` +
      `Set LAST_WORKED_SHEET_NAME in .env if the tab uses a different name.`
  );
}

if (!sheetTitles.has(AGENTS_SHEET_NAME)) {
  console.log(`[agents] Creating missing sheet "${AGENTS_SHEET_NAME}"...`);
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SPREADSHEET_ID,
    requestBody: {
      requests: [
        {
          addSheet: {
            properties: { title: AGENTS_SHEET_NAME },
          },
        },
      ],
    },
  });

  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${AGENTS_SHEET_NAME}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: [AGENT_HEADERS] },
  });
}

console.log(`[agents] Reading new reps directly from "${SOURCE_SHEET_NAME}"...`);

const sourceResponse = await sheets.spreadsheets.values.get({
  spreadsheetId: SPREADSHEET_ID,
  range: `'${SOURCE_SHEET_NAME}'!A:Z`,
});

const sourceValues = sourceResponse.data.values ?? [];
if (sourceValues.length === 0) {
  console.log(`[agents] "${SOURCE_SHEET_NAME}" is empty. Nothing to add.`);
  return;
}

const sourceHeaders = sourceValues[0] ?? [];
const sourceRows = sourceValues.slice(1);

const repNameIndex = findHeaderIndex(sourceHeaders, [
  "repName",
  "Rep Name",
  "Rep",
  "Agent",
  "Agent Name",
  "Name",
]);

if (repNameIndex < 0) {
  throw new Error(
    `Could not find the rep-name column in "${SOURCE_SHEET_NAME}". ` +
      `Headers found: ${sourceHeaders.join(", ")}`
  );
}

const officeIndex = findHeaderIndex(sourceHeaders, ["office", "campaign"]);
const repTypeIndex = findHeaderIndex(sourceHeaders, ["repType", "Rep Type", "type"]);
const teamIndex = findHeaderIndex(sourceHeaders, ["team"]);
const teamLeadIndex = findHeaderIndex(sourceHeaders, [
  "teamLead",
  "Team Lead",
  "trainer",
  "leader",
]);

const agentsResponse = await sheets.spreadsheets.values.get({
  spreadsheetId: SPREADSHEET_ID,
  range: `'${AGENTS_SHEET_NAME}'!A:Z`,
});

const agentsValues = agentsResponse.data.values ?? [];
let agentsHeaders = agentsValues[0] ?? [];
let existingRows = agentsValues.slice(1);

if (agentsHeaders.length === 0) {
  agentsHeaders = [...AGENT_HEADERS];
  existingRows = [];
  await sheets.spreadsheets.values.update({
    spreadsheetId: SPREADSHEET_ID,
    range: `'${AGENTS_SHEET_NAME}'!A1`,
    valueInputOption: "RAW",
    requestBody: { values: [agentsHeaders] },
  });
}

const existingRepNameIndex = findHeaderIndex(agentsHeaders, [
  "repName",
  "Rep Name",
  "Rep",
  "Agent",
  "Agent Name",
  "Name",
]);

if (existingRepNameIndex < 0) {
  throw new Error(
    `Could not find repName in "${AGENTS_SHEET_NAME}". ` +
      `Headers found: ${agentsHeaders.join(", ")}`
  );
}

const existingNames = new Set(
  existingRows
    .map((row) => {
      const existingOfficeIndex = findHeaderIndex(agentsHeaders, ["office", "campaign"]);
      return officeRecordKey(row[existingRepNameIndex], valueAt(row, existingOfficeIndex) || FALLBACK_OFFICE);
    })
    .filter(Boolean)
);

const seenSourceNames = new Set();
const newAgents = [];

for (const row of sourceRows) {
  const repName = valueAt(row, repNameIndex);
  const office = canonicalOffice(valueAt(row, officeIndex) || FALLBACK_OFFICE);
  const key = officeRecordKey(repName, office);

  const officeRows=existingRows.filter(row=>canonicalOffice(valueAt(row,findHeaderIndex(agentsHeaders,["office","campaign"]))||FALLBACK_OFFICE)===office);
  const resemblesExisting=officeRows.some(row=>nameScore(repName,row[existingRepNameIndex])>=2);
  if (!normalize(repName) || existingNames.has(key) || seenSourceNames.has(key) || resemblesExisting) {
    continue;
  }

  seenSourceNames.add(key);

  newAgents.push({
    repKey: crypto.randomUUID(),
    repName,
    office,
    repType: valueAt(row, repTypeIndex) || "New Rep",
    team: valueAt(row, teamIndex),
    teamLead: valueAt(row, teamLeadIndex),
    attendance: "in",
    experienceLevel: "Newer",
  });
}

if (newAgents.length === 0) {
  console.log(
    `[agents] No new reps found. "${AGENTS_SHEET_NAME}" is already up to date.`
  );
  return;
}

// Build rows in the Agents sheet's existing column order so manual/custom columns remain untouched.
const rowsToAppend = newAgents.map((agent) =>
  agentsHeaders.map((header) => {
    const normalized = normalizeHeader(header);
    if (normalized === "repkey") return agent.repKey;
    if (["repname", "rep", "agent", "agentname", "name"].includes(normalized)) {
      return agent.repName;
    }
    if (normalized === "office") return agent.office;
    if (normalized === "reptype") return agent.repType;
    if (normalized === "team") return agent.team;
    if (["teamlead", "trainer", "leader"].includes(normalized)) return agent.teamLead;
    if (normalized === "attendance") return agent.attendance;
    if (normalized === "repid") return "n/a";
    if (normalized === "experiencelevel" || normalized === "leadershipreadiness") {
      return agent.experienceLevel;
    }
    return "";
  })
);

await sheets.spreadsheets.values.append({
  spreadsheetId: SPREADSHEET_ID,
  range: `'${AGENTS_SHEET_NAME}'!A:Z`,
  valueInputOption: "RAW",
  insertDataOption: "INSERT_ROWS",
  requestBody: { values: rowsToAppend },
});

console.log(
  `[agents] Added ${newAgents.length} new rep${newAgents.length === 1 ? "" : "s"} to "${AGENTS_SHEET_NAME}":`
);
for (const agent of newAgents) {
  console.log(`  + ${agent.repName}`);
}

}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  run().finally(closeSupabase).catch(error=>{console.error("[agents]",error);process.exitCode=1});
}
