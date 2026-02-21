const { google } = require("googleapis");
const Anthropic = require("@anthropic-ai/sdk");
const { appendToSheet, readSheetData } = require("./google-helpers");

// ---------------------------------------------------------------------------
// Extraction templates — define columns and Claude prompts per profile type
// ---------------------------------------------------------------------------
const TEMPLATES = {
  "job-posting": {
    headers: [
      "Job Title", "Company", "Location", "Salary", "Source", "Date Found",
      "Job Type", "Remote?", "Company Rating", "Key Skills/Qualifications",
      "Job Summary", "Application Status", "Applied Date", "Follow-up Date",
      "Interview Dates", "Notes",
    ],
    prompt: `Extract job posting details from this email. Return ONLY a JSON array where each element is one job posting found in the email. Each posting should be an object with these exact keys:
"jobTitle", "company", "location", "salary", "jobType", "remote", "companyRating", "keySkills", "jobSummary"

Rules:
- "remote" should be "Yes", "No", or "Hybrid" — look for words like remote, on-site, hybrid, work from home
- "jobType" should be "Full-time", "Part-time", "Contract", or "Co-Op"
- "salary" should include the range if available (e.g. "$80,000 - $120,000/yr"), otherwise leave empty
- "keySkills" should be a comma-separated list of key requirements/technologies mentioned
- "jobSummary" should be one short sentence describing the role
- "location" should include city and state if available (e.g. "Austin, TX")
- Try hard to extract every field. Only use empty string if truly not mentioned anywhere in the email.
- If the email contains multiple job listings, return one object per job
- If the email does NOT contain any job postings (e.g. community posts, newsletters, promotional content, profile tips), return an empty array: []
- Return ONLY the JSON array, no other text

`,
    parseRow(parsed, meta) {
      return [
        parsed.jobTitle || "",
        parsed.company || "",
        parsed.location || "",
        parsed.salary || "",
        meta.source || "",
        meta.dateFound || "",
        parsed.jobType || "",
        parsed.remote || "",
        parsed.companyRating || "",
        parsed.keySkills || "",
        parsed.jobSummary || "",
        "Not Applied",
        "", "", "", "",
      ];
    },
  },
  general: {
    headers: ["Processed At", "From", "Subject", "Email Date", "Summary"],
    prompt: `Summarize this email in 2-3 bullet points. Focus on key information and any action items:

`,
    parseRow: null, // uses simple text mode
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Derive the job board source name from the sender's email/name.
 */
function deriveSource(from) {
  const lower = from.toLowerCase();
  if (lower.includes("linkedin")) return "LinkedIn";
  if (lower.includes("indeed")) return "Indeed";
  if (lower.includes("glassdoor")) return "Glassdoor";
  if (lower.includes("ziprecruiter")) return "ZipRecruiter";
  if (lower.includes("dice")) return "Dice";
  if (lower.includes("monster")) return "Monster";
  if (lower.includes("hired")) return "Hired";
  if (lower.includes("wellfound") || lower.includes("angellist")) return "Wellfound";
  // Fall back to domain name
  const match = lower.match(/@([^>.]+)/);
  return match ? match[1] : from;
}

/**
 * Format an email Date header into M/D/YYYY.
 */
function formatEmailDate(dateStr) {
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
  } catch {
    return dateStr;
  }
}

/**
 * Strip HTML but preserve line breaks for structural tags so Claude
 * can still read the email layout.
 */
function stripHtml(html) {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#\d+;/g, "")
    .replace(/[ \t]+/g, " ")
    .replace(/\n /g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function decodeBody(payload) {
  if (payload.body && payload.body.data) {
    return Buffer.from(payload.body.data, "base64url").toString("utf-8");
  }
  if (payload.parts) {
    for (const part of payload.parts) {
      if (part.mimeType === "text/plain" && part.body && part.body.data) {
        return Buffer.from(part.body.data, "base64url").toString("utf-8");
      }
    }
    for (const part of payload.parts) {
      if (part.mimeType === "text/html" && part.body && part.body.data) {
        return stripHtml(Buffer.from(part.body.data, "base64url").toString("utf-8"));
      }
    }
  }
  return "(no body)";
}

function getHeader(headers, name) {
  const h = headers.find((h) => h.name.toLowerCase() === name.toLowerCase());
  return h ? h.value : "";
}

/**
 * Call Claude to extract data from email text.
 */
async function extractWithClaude(promptPrefix, emailText, meta) {
  const client = new Anthropic();
  const trimmed = emailText.slice(0, 10000);
  const context = meta
    ? `Subject: ${meta.subject}\nFrom: ${meta.from}\nDate: ${meta.date}\n\nEmail body:\n`
    : "";
  const resp = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 4000,
    messages: [
      { role: "user", content: promptPrefix + context + trimmed },
    ],
  });
  return resp.content[0].text;
}

/**
 * Build a Gmail search query from profile filters.
 */
function buildQuery(profile) {
  const days = profile.timeframeDays || 7;
  const after = Math.floor((Date.now() - days * 24 * 60 * 60 * 1000) / 1000);

  const parts = [];

  // Read/unread filter
  const readFilter = profile.readFilter || "unread";
  if (readFilter === "unread") parts.push("is:unread");
  else if (readFilter === "read") parts.push("is:read");
  // "all" = no filter

  parts.push(`after:${after}`);

  if (profile.senders && profile.senders.length > 0) {
    const fromClause = profile.senders.map((s) => `from:${s}`).join(" OR ");
    parts.push(`(${fromClause})`);
  }

  if (profile.keywords && profile.keywords.length > 0) {
    const kwClause = profile.keywords.map((k) => `subject:${k}`).join(" OR ");
    parts.push(`(${kwClause})`);
  }

  return parts.join(" ");
}

/**
 * Run the email summarizer for a single profile.
 */
async function runProfile({ sheetsAuth, gmailAuth, profile, addLog }) {
  const gmail = google.gmail({ version: "v1", auth: gmailAuth });
  const template = TEMPLATES[profile.profileType] || TEMPLATES.general;

  // 1. Build query and search
  const query = buildQuery(profile);
  addLog(`Gmail query: ${query}`);

  const maxResults = profile.maxResults || 25;
  const listRes = await gmail.users.messages.list({
    userId: "me",
    q: query,
    maxResults,
  });

  const messageIds = (listRes.data.messages || []).map((m) => m.id);
  addLog(`Found ${messageIds.length} matching email(s)`);
  if (messageIds.length >= maxResults) {
    addLog(`Warning: Hit max limit of ${maxResults} — there may be more matching emails. Increase "Max Emails" or narrow your filters.`);
  }

  if (messageIds.length === 0) return;

  const sheetRows = [];

  for (const msgId of messageIds) {
    const msg = await gmail.users.messages.get({
      userId: "me",
      id: msgId,
      format: "full",
    });

    const headers = msg.data.payload.headers;
    const from = getHeader(headers, "From");
    const subject = getHeader(headers, "Subject");
    const date = getHeader(headers, "Date");
    const body = decodeBody(msg.data.payload);

    addLog(`Processing: "${subject}" from ${from}`);

    const emailMeta = {
      from,
      subject,
      date,
      source: deriveSource(from),
      dateFound: formatEmailDate(date),
    };

    try {
      const result = await extractWithClaude(template.prompt, body, emailMeta);

      if (template.parseRow) {
        // Structured extraction — parse JSON response
        // Strip markdown code fences if present
        const cleaned = result.replace(/```json\s*/g, "").replace(/```\s*/g, "").trim();
        const parsed = JSON.parse(cleaned);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          sheetRows.push(template.parseRow(item, emailMeta));
        }
        addLog(`  Extracted ${items.length} item(s) from this email`);
      } else {
        // Simple summary mode
        sheetRows.push([
          new Date().toISOString(),
          from,
          subject,
          date,
          result,
        ]);
      }
    } catch (err) {
      addLog(`  Skipped (not a job posting or parse error): "${subject}"`);
    }

    // Mark as read if profile says so (default: yes)
    if (profile.markAsRead !== false) {
      await gmail.users.messages.modify({
        userId: "me",
        id: msgId,
        requestBody: { removeLabelIds: ["UNREAD"] },
      });
    }
  }

  // 2. Deduplicate against existing sheet data
  const sheetTab = profile.sheetTab || "Email Summaries";
  const authClient = await sheetsAuth.getClient();
  const existing = await readSheetData(authClient, process.env.GOOGLE_SHEET_ID, sheetTab);

  let newRows = sheetRows;
  if (existing.length > 1) {
    // Build a set of existing entry keys for fast lookup
    const existingKeys = new Set();
    const dataRows = existing.slice(1); // skip header row

    if (template.parseRow) {
      // Job-posting: key on Job Title (col 0) + Company (col 1)
      for (const row of dataRows) {
        const key = `${(row[0] || "").toLowerCase().trim()}||${(row[1] || "").toLowerCase().trim()}`;
        existingKeys.add(key);
      }
      const before = newRows.length;
      newRows = newRows.filter((row) => {
        const key = `${(row[0] || "").toLowerCase().trim()}||${(row[1] || "").toLowerCase().trim()}`;
        return !existingKeys.has(key);
      });
      const skipped = before - newRows.length;
      if (skipped > 0) addLog(`Skipped ${skipped} duplicate(s) already in sheet`);
    } else {
      // General: key on From (col 1) + Subject (col 2)
      for (const row of dataRows) {
        const key = `${(row[1] || "").toLowerCase().trim()}||${(row[2] || "").toLowerCase().trim()}`;
        existingKeys.add(key);
      }
      const before = newRows.length;
      newRows = newRows.filter((row) => {
        const key = `${(row[1] || "").toLowerCase().trim()}||${(row[2] || "").toLowerCase().trim()}`;
        return !existingKeys.has(key);
      });
      const skipped = before - newRows.length;
      if (skipped > 0) addLog(`Skipped ${skipped} duplicate(s) already in sheet`);
    }
  }

  // 3. Write to Google Sheet
  if (newRows.length === 0) {
    addLog("No new rows to write (all duplicates)");
    return;
  }

  addLog(`Writing ${newRows.length} new row(s) to worksheet "${sheetTab}"`);
  await appendToSheet(
    authClient,
    process.env.GOOGLE_SHEET_ID,
    sheetTab,
    template.headers,
    newRows
  );
  addLog(`Done – ${newRows.length} row(s) written`);
}

module.exports = { runProfile, TEMPLATES };
