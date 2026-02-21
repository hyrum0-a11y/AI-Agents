const { google } = require("googleapis");
const fs = require("fs");
const path = require("path");

const SHEET_IDS_PATH = path.join(__dirname, "..", "data", "sheet-ids.json");

/**
 * Load the persisted sheet-ID map (agent key → spreadsheet ID).
 */
function loadSheetIds() {
  if (fs.existsSync(SHEET_IDS_PATH)) {
    return JSON.parse(fs.readFileSync(SHEET_IDS_PATH, "utf-8"));
  }
  return {};
}

/**
 * Save a sheet ID for an agent key so it persists across runs.
 */
function saveSheetId(key, id) {
  const map = loadSheetIds();
  map[key] = id;
  fs.writeFileSync(SHEET_IDS_PATH, JSON.stringify(map, null, 2));
}

/**
 * Create a brand-new Google Spreadsheet and return its ID + URL.
 */
async function createSpreadsheet(auth, title) {
  const sheets = google.sheets({ version: "v4", auth });
  const res = await sheets.spreadsheets.create({
    requestBody: { properties: { title } },
  });
  return {
    spreadsheetId: res.data.spreadsheetId,
    url: res.data.spreadsheetUrl,
  };
}

/**
 * Append rows to a Google Sheet.
 * @param {object}   auth           – OAuth2 client with valid credentials
 * @param {string}   spreadsheetId  – Target spreadsheet ID
 * @param {string}   sheetName      – Tab name (e.g. "Email Summaries")
 * @param {string[]} headers        – Column headers (written once if sheet is empty)
 * @param {any[][]}  rows           – Data rows to append
 */
async function appendToSheet(auth, spreadsheetId, sheetName, headers, rows) {
  const sheets = google.sheets({ version: "v4", auth });

  // Ensure the tab exists; create it if not
  try {
    const meta = await sheets.spreadsheets.get({ spreadsheetId });
    const exists = meta.data.sheets.some(
      (s) => s.properties.title === sheetName
    );
    if (!exists) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title: sheetName } } }],
        },
      });
    }
  } catch (err) {
    if (!err.message.includes("already exists")) throw err;
  }

  // Write headers if row 1 is empty
  try {
    const headerCheck = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A1:A1`,
    });
    if (!headerCheck.data.values || headerCheck.data.values.length === 0) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${sheetName}!A1`,
        valueInputOption: "RAW",
        requestBody: { values: [headers] },
      });
    }
  } catch {
    // Tab might be brand new — write headers anyway
    await sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${sheetName}!A1`,
      valueInputOption: "RAW",
      requestBody: { values: [headers] },
    });
  }

  if (rows.length === 0) return;

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: `${sheetName}!A1`,
    valueInputOption: "RAW",
    insertDataOption: "INSERT_ROWS",
    requestBody: { values: rows },
  });
}

/**
 * Read all rows from a worksheet. Returns a 2D array (first row = headers).
 */
async function readSheetData(auth, spreadsheetId, sheetName) {
  const sheets = google.sheets({ version: "v4", auth });
  try {
    const res = await sheets.spreadsheets.values.get({
      spreadsheetId,
      range: `${sheetName}!A:ZZ`,
    });
    return res.data.values || [];
  } catch (err) {
    // Sheet doesn't exist yet — no existing data
    return [];
  }
}

module.exports = { appendToSheet, readSheetData, createSpreadsheet, loadSheetIds, saveSheetId };
