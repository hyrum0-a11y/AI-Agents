require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const { google } = require("googleapis");
const { TEMPLATES } = require("./agents/email-summarizer");
const { appendToSheet } = require("./agents/google-helpers");

const app = express();
const PORT = process.env.PORT || 3001;
const GOALS_PATH = path.join(__dirname, "data", "goals.json");
const EMAIL_PROFILES_PATH = path.join(__dirname, "data", "email-profiles.json");

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ---------------------------------------------------------------------------
// Agent registry – add new agents here
// ---------------------------------------------------------------------------
const agents = {
  "goal-tracker": {
    name: "Goal Tracker & Reminder",
    description: "Reads goals from data/goals.json, checks reminder frequency, updates Google Sheets, and flags overdue goals.",
    module: "./agents/goal-tracker",
  },
};

// In-memory state for each agent
const agentState = {};
for (const id of Object.keys(agents)) {
  agentState[id] = { status: "idle", lastRun: null, logs: [] };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function addLog(agentId, message) {
  const entry = { time: new Date().toISOString(), message };
  agentState[agentId].logs.push(entry);
  // Keep last 100 log entries
  if (agentState[agentId].logs.length > 100) {
    agentState[agentId].logs = agentState[agentId].logs.slice(-100);
  }
}

// ---------------------------------------------------------------------------
// Auth: Service Account (for Google Sheets)
// ---------------------------------------------------------------------------
function getSheetsAuth() {
  const credPath = path.resolve(process.env.GOOGLE_CREDENTIALS_PATH || "./credentials.json");
  const auth = new google.auth.GoogleAuth({
    keyFile: credPath,
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive",
    ],
  });
  return auth;
}

// ---------------------------------------------------------------------------
// Auth: OAuth2 (for Gmail – requires user consent)
// ---------------------------------------------------------------------------
let gmailAuth = null;

function getGmailAuthClient() {
  if (gmailAuth) return gmailAuth;
  gmailAuth = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REDIRECT_URI
  );

  // Load saved token if it exists
  const tokenPath = path.join(__dirname, "google-token.json");
  if (fs.existsSync(tokenPath)) {
    const token = JSON.parse(fs.readFileSync(tokenPath, "utf-8"));
    gmailAuth.setCredentials(token);
  }

  return gmailAuth;
}

// Step 1: redirect user to Google consent screen
app.get("/auth/google", (_req, res) => {
  const auth = getGmailAuthClient();
  const url = auth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: ["https://www.googleapis.com/auth/gmail.modify"],
  });
  res.redirect(url);
});

// Step 2: handle the callback
app.get("/auth/google/callback", async (req, res) => {
  try {
    const auth = getGmailAuthClient();
    const { tokens } = await auth.getToken(req.query.code);
    auth.setCredentials(tokens);
    fs.writeFileSync(
      path.join(__dirname, "google-token.json"),
      JSON.stringify(tokens, null, 2)
    );
    res.redirect("/?auth=success");
  } catch (err) {
    console.error("OAuth callback error:", err.message);
    res.redirect("/?auth=error");
  }
});

// Check auth status
app.get("/api/auth/status", (_req, res) => {
  const tokenPath = path.join(__dirname, "google-token.json");
  const credPath = path.resolve(process.env.GOOGLE_CREDENTIALS_PATH || "./credentials.json");
  res.json({
    sheetsConnected: fs.existsSync(credPath),
    gmailConnected: fs.existsSync(tokenPath),
  });
});

// ---------------------------------------------------------------------------
// API routes
// ---------------------------------------------------------------------------

// List all agents with their state
app.get("/api/agents", (_req, res) => {
  const list = Object.entries(agents).map(([id, info]) => ({
    id,
    name: info.name,
    description: info.description,
    needsGmail: info.needsGmail || false,
    ...agentState[id],
  }));
  res.json(list);
});

// Run an agent
app.post("/api/agents/:id/run", async (req, res) => {
  const { id } = req.params;
  if (!agents[id]) return res.status(404).json({ error: "Agent not found" });
  if (agentState[id].status === "running") {
    return res.status(409).json({ error: "Agent is already running" });
  }

  // Start agent in background
  agentState[id].status = "running";
  agentState[id].logs = [];
  addLog(id, "Agent started");

  res.json({ message: "Agent started", status: "running" });

  // Run the agent asynchronously
  try {
    const agentModule = require(agents[id].module);
    const sheetsAuth = getSheetsAuth();
    const gmailOAuth = agents[id].needsGmail ? getGmailAuthClient() : null;
    await agentModule.run({
      sheetsAuth,
      gmailAuth: gmailOAuth,
      addLog: (msg) => addLog(id, msg),
    });
    agentState[id].status = "completed";
    agentState[id].lastRun = new Date().toISOString();
    addLog(id, "Agent completed successfully");
  } catch (err) {
    agentState[id].status = "failed";
    agentState[id].lastRun = new Date().toISOString();
    addLog(id, `Error: ${err.message}`);
    console.error(`Agent ${id} failed:`, err);
  }
});

// Get logs for an agent
app.get("/api/agents/:id/logs", (req, res) => {
  const { id } = req.params;
  if (!agents[id]) return res.status(404).json({ error: "Agent not found" });
  res.json({ logs: agentState[id].logs });
});

// ---------------------------------------------------------------------------
// Goals CRUD API
// ---------------------------------------------------------------------------

function readGoals() {
  return JSON.parse(fs.readFileSync(GOALS_PATH, "utf-8"));
}

function writeGoals(goals) {
  fs.writeFileSync(GOALS_PATH, JSON.stringify(goals, null, 2));
}

// List all goals
app.get("/api/goals", (_req, res) => {
  try {
    res.json(readGoals());
  } catch (err) {
    res.status(500).json({ error: "Failed to read goals" });
  }
});

// Create a new goal
app.post("/api/goals", (req, res) => {
  try {
    const goals = readGoals();
    const { title, description, target, current, unit, frequency, deadline } = req.body;

    if (!title || target == null || !unit || !frequency) {
      return res.status(400).json({ error: "Missing required fields: title, target, unit, frequency" });
    }
    if (!["daily", "weekly", "monthly"].includes(frequency)) {
      return res.status(400).json({ error: "frequency must be daily, weekly, or monthly" });
    }

    const newGoal = {
      id: `goal-${Date.now()}`,
      title,
      description: description || "",
      target: Number(target),
      current: Number(current) || 0,
      unit,
      frequency,
      deadline: deadline || null,
      lastChecked: null,
    };

    goals.push(newGoal);
    writeGoals(goals);
    res.status(201).json(newGoal);
  } catch (err) {
    res.status(500).json({ error: "Failed to create goal" });
  }
});

// Update a goal
app.put("/api/goals/:id", (req, res) => {
  try {
    const goals = readGoals();
    const idx = goals.findIndex((g) => g.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: "Goal not found" });

    const allowed = ["title", "description", "target", "current", "unit", "frequency", "deadline"];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        goals[idx][key] = ["target", "current"].includes(key)
          ? Number(req.body[key])
          : req.body[key];
      }
    }

    if (req.body.frequency && !["daily", "weekly", "monthly"].includes(req.body.frequency)) {
      return res.status(400).json({ error: "frequency must be daily, weekly, or monthly" });
    }

    writeGoals(goals);
    res.json(goals[idx]);
  } catch (err) {
    res.status(500).json({ error: "Failed to update goal" });
  }
});

// Delete a goal
app.delete("/api/goals/:id", (req, res) => {
  try {
    let goals = readGoals();
    const len = goals.length;
    goals = goals.filter((g) => g.id !== req.params.id);
    if (goals.length === len) {
      return res.status(404).json({ error: "Goal not found" });
    }
    writeGoals(goals);
    res.json({ message: "Goal deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete goal" });
  }
});

// ---------------------------------------------------------------------------
// Email Profiles CRUD + Run API
// ---------------------------------------------------------------------------

function readEmailProfiles() {
  return JSON.parse(fs.readFileSync(EMAIL_PROFILES_PATH, "utf-8"));
}

function writeEmailProfiles(profiles) {
  fs.writeFileSync(EMAIL_PROFILES_PATH, JSON.stringify(profiles, null, 2));
}

// In-memory state for each profile
const profileState = {};
function getProfileState(id) {
  if (!profileState[id]) {
    profileState[id] = { status: "idle", lastRun: null, logs: [] };
  }
  return profileState[id];
}

function addProfileLog(id, message) {
  const state = getProfileState(id);
  state.logs.push({ time: new Date().toISOString(), message });
  if (state.logs.length > 100) state.logs = state.logs.slice(-100);
}

// List all profiles with state
app.get("/api/email-profiles", (_req, res) => {
  try {
    const profiles = readEmailProfiles();
    const list = profiles.map((p) => ({
      ...p,
      ...getProfileState(p.id),
    }));
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: "Failed to read email profiles" });
  }
});

// Create a profile
app.post("/api/email-profiles", (req, res) => {
  try {
    const profiles = readEmailProfiles();
    const { name, sheetTab, profileType, senders, keywords, timeframeDays, readFilter, maxResults, markAsRead, enabled } = req.body;

    if (!name || !sheetTab) {
      return res.status(400).json({ error: "Missing required fields: name, sheetTab" });
    }

    const newProfile = {
      id: `profile-${Date.now()}`,
      name,
      sheetTab,
      profileType: profileType || "general",
      senders: senders || [],
      keywords: keywords || [],
      timeframeDays: timeframeDays || 7,
      readFilter: readFilter || "unread",
      maxResults: maxResults || 25,
      markAsRead: markAsRead !== false,
      enabled: enabled !== false,
      lastRun: null,
    };

    profiles.push(newProfile);
    writeEmailProfiles(profiles);
    res.status(201).json(newProfile);

    // Initialize the worksheet tab with headers in the background
    const template = TEMPLATES[newProfile.profileType] || TEMPLATES.general;
    getSheetsAuth().getClient().then((auth) => {
      return appendToSheet(auth, process.env.GOOGLE_SHEET_ID, newProfile.sheetTab, template.headers, []);
    }).catch((err) => {
      console.error(`Failed to initialize sheet tab "${newProfile.sheetTab}":`, err.message);
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to create profile" });
  }
});

// Update a profile
app.put("/api/email-profiles/:id", (req, res) => {
  try {
    const profiles = readEmailProfiles();
    const idx = profiles.findIndex((p) => p.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: "Profile not found" });

    const allowed = ["name", "sheetTab", "profileType", "senders", "keywords", "timeframeDays", "readFilter", "maxResults", "markAsRead", "enabled"];
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        profiles[idx][key] = req.body[key];
      }
    }

    writeEmailProfiles(profiles);
    res.json(profiles[idx]);

    // If sheetTab or profileType changed, initialize the new tab
    if (req.body.sheetTab || req.body.profileType) {
      const updated = profiles[idx];
      const template = TEMPLATES[updated.profileType] || TEMPLATES.general;
      getSheetsAuth().getClient().then((auth) => {
        return appendToSheet(auth, process.env.GOOGLE_SHEET_ID, updated.sheetTab, template.headers, []);
      }).catch((err) => {
        console.error(`Failed to initialize sheet tab "${updated.sheetTab}":`, err.message);
      });
    }
  } catch (err) {
    res.status(500).json({ error: "Failed to update profile" });
  }
});

// Delete a profile
app.delete("/api/email-profiles/:id", (req, res) => {
  try {
    let profiles = readEmailProfiles();
    const len = profiles.length;
    profiles = profiles.filter((p) => p.id !== req.params.id);
    if (profiles.length === len) {
      return res.status(404).json({ error: "Profile not found" });
    }
    writeEmailProfiles(profiles);
    delete profileState[req.params.id];
    res.json({ message: "Profile deleted" });
  } catch (err) {
    res.status(500).json({ error: "Failed to delete profile" });
  }
});

// Run a single profile
app.post("/api/email-profiles/:id/run", async (req, res) => {
  const { id } = req.params;
  const profiles = readEmailProfiles();
  const profile = profiles.find((p) => p.id === id);
  if (!profile) return res.status(404).json({ error: "Profile not found" });

  const state = getProfileState(id);
  if (state.status === "running") {
    return res.status(409).json({ error: "Profile is already running" });
  }

  state.status = "running";
  state.logs = [];
  addProfileLog(id, `Running profile: ${profile.name}`);
  res.json({ message: "Profile started", status: "running" });

  try {
    const { runProfile } = require("./agents/email-summarizer");
    await runProfile({
      sheetsAuth: getSheetsAuth(),
      gmailAuth: getGmailAuthClient(),
      profile,
      addLog: (msg) => addProfileLog(id, msg),
    });
    state.status = "completed";
    state.lastRun = new Date().toISOString();
    addProfileLog(id, "Completed successfully");

    // Persist lastRun to the profile file
    const current = readEmailProfiles();
    const pidx = current.findIndex((p) => p.id === id);
    if (pidx !== -1) {
      current[pidx].lastRun = state.lastRun;
      writeEmailProfiles(current);
    }
  } catch (err) {
    state.status = "failed";
    state.lastRun = new Date().toISOString();
    addProfileLog(id, `Error: ${err.message}`);
    console.error(`Email profile ${id} failed:`, err);
  }
});

// Run all enabled profiles
app.post("/api/email-profiles/run-all", async (_req, res) => {
  const profiles = readEmailProfiles().filter((p) => p.enabled);
  if (profiles.length === 0) {
    return res.json({ message: "No enabled profiles to run" });
  }

  res.json({ message: `Running ${profiles.length} profile(s)` });

  for (const profile of profiles) {
    const state = getProfileState(profile.id);
    if (state.status === "running") continue;

    state.status = "running";
    state.logs = [];
    addProfileLog(profile.id, `Running profile: ${profile.name}`);

    try {
      const { runProfile } = require("./agents/email-summarizer");
      await runProfile({
        sheetsAuth: getSheetsAuth(),
        gmailAuth: getGmailAuthClient(),
        profile,
        addLog: (msg) => addProfileLog(profile.id, msg),
      });
      state.status = "completed";
      state.lastRun = new Date().toISOString();
      addProfileLog(profile.id, "Completed successfully");

      const current = readEmailProfiles();
      const pidx = current.findIndex((p) => p.id === profile.id);
      if (pidx !== -1) {
        current[pidx].lastRun = state.lastRun;
        writeEmailProfiles(current);
      }
    } catch (err) {
      state.status = "failed";
      state.lastRun = new Date().toISOString();
      addProfileLog(profile.id, `Error: ${err.message}`);
      console.error(`Email profile ${profile.id} failed:`, err);
    }
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
app.listen(PORT, () => {
  console.log(`AI Agent Dashboard running at http://localhost:${PORT}`);
});
