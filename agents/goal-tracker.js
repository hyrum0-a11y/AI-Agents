const fs = require("fs");
const path = require("path");
const { appendToSheet, createSpreadsheet, loadSheetIds, saveSheetId } = require("./google-helpers");

const GOALS_PATH = path.join(__dirname, "..", "data", "goals.json");
const SHEET_KEY = "goal-tracker";

/**
 * Determine if a goal's reminder is due based on its frequency and lastChecked.
 */
function isDue(goal) {
  if (!goal.lastChecked) return true;

  const last = new Date(goal.lastChecked);
  const now = new Date();
  const diffMs = now - last;
  const diffDays = diffMs / (1000 * 60 * 60 * 24);

  switch (goal.frequency) {
    case "daily":
      return diffDays >= 1;
    case "weekly":
      return diffDays >= 7;
    case "monthly":
      return diffDays >= 30;
    default:
      return true;
  }
}

/**
 * Check if a goal is overdue (past its deadline and not at target).
 */
function isOverdue(goal) {
  if (!goal.deadline) return false;
  return new Date() > new Date(goal.deadline) && goal.current < goal.target;
}

/**
 * Calculate progress percentage.
 */
function progressPct(goal) {
  if (goal.target === 0) return 100;
  return Math.min(100, Math.round((goal.current / goal.target) * 100));
}

/**
 * Get or create the Goal Tracker spreadsheet.
 */
async function getSpreadsheetId(auth, addLog) {
  const ids = loadSheetIds();
  if (ids[SHEET_KEY]) return ids[SHEET_KEY];

  addLog("No Goal Tracker sheet found — creating a new one...");
  const { spreadsheetId, url } = await createSpreadsheet(auth, "Goal Tracker");
  saveSheetId(SHEET_KEY, spreadsheetId);
  addLog(`Created new spreadsheet: ${url}`);
  return spreadsheetId;
}

/**
 * Main entry point – called by the server.
 */
async function run({ sheetsAuth, addLog }) {
  const auth = await sheetsAuth.getClient();

  // 0. Resolve spreadsheet
  const spreadsheetId = await getSpreadsheetId(auth, addLog);

  // 1. Read goals
  addLog("Reading goals from data/goals.json");
  const goals = JSON.parse(fs.readFileSync(GOALS_PATH, "utf-8"));
  addLog(`Loaded ${goals.length} goal(s)`);

  const sheetRows = [];
  const now = new Date().toISOString();

  for (const goal of goals) {
    const due = isDue(goal);
    const overdue = isOverdue(goal);
    const pct = progressPct(goal);

    let status;
    if (pct >= 100) {
      status = "Completed";
    } else if (overdue) {
      status = "OVERDUE";
    } else if (due) {
      status = "Due for check-in";
    } else {
      status = "On track";
    }

    addLog(`[${status}] ${goal.title} — ${pct}% (${goal.current}/${goal.target} ${goal.unit})`);

    if (due || overdue) {
      sheetRows.push([
        now,
        goal.title,
        goal.description,
        `${goal.current}/${goal.target} ${goal.unit}`,
        `${pct}%`,
        goal.frequency,
        goal.deadline || "N/A",
        status,
      ]);
    }

    // Update lastChecked
    goal.lastChecked = now;
  }

  // 2. Save updated goals back to file
  fs.writeFileSync(GOALS_PATH, JSON.stringify(goals, null, 2));
  addLog("Updated lastChecked timestamps in goals.json");

  // 3. Write to Google Sheet
  if (sheetRows.length > 0) {
    addLog(`Writing ${sheetRows.length} goal update(s) to Google Sheet`);
    await appendToSheet(
      auth,
      spreadsheetId,
      "Goal Tracker",
      [
        "Checked At",
        "Goal",
        "Description",
        "Progress",
        "Percent",
        "Frequency",
        "Deadline",
        "Status",
      ],
      sheetRows
    );
  } else {
    addLog("No goals are due for a check-in right now");
  }

  // 4. Summary
  const overdueGoals = goals.filter(isOverdue);
  if (overdueGoals.length > 0) {
    addLog(`WARNING: ${overdueGoals.length} goal(s) are OVERDUE:`);
    overdueGoals.forEach((g) => addLog(`  - ${g.title} (deadline: ${g.deadline})`));
  }

  addLog(`Done – ${goals.length} goal(s) checked`);
}

module.exports = { run };
