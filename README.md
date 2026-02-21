# AI Agent Dashboard

A local web dashboard for running and monitoring AI agents. Each agent automates a task (email summarization, goal tracking, etc.) and reports results to Google Sheets.

![Dashboard](https://img.shields.io/badge/status-local--dev-blue)

## Quick Start

```bash
npm install
cp .env.example .env    # then fill in your keys (see below)
npm run dev              # starts on http://localhost:3001
```

## Project Structure

```
AI-AGENT-DASHBOARD/
├── server.js              # Express server + API routes + Google OAuth
├── agents/
│   ├── google-helpers.js  # Shared Google Sheets helpers (append, read, create)
│   ├── email-summarizer.js# Profile-based email extraction with Claude
│   └── goal-tracker.js    # Goal check-in tracker
├── public/
│   ├── index.html         # Dashboard UI (agent runner)
│   ├── goals.html         # Goals management page
│   └── email.html         # Email profiles control panel
├── data/
│   ├── goals.json         # Goal tracker data
│   ├── email-profiles.json# Email profile configurations
│   └── sheet-ids.json     # Auto-created sheet IDs (goal tracker)
├── .env.example           # Template for environment variables
└── package.json
```

## Pages

| Page | URL | Purpose |
|------|-----|---------|
| Agents | `/` | Run & monitor agents (Goal Tracker) |
| Goals | `/goals.html` | Create, edit, delete goals with progress tracking |
| Email | `/email.html` | Configure & run email extraction profiles |

## Setup Guide

### 1. Get an Anthropic API Key

1. Go to [console.anthropic.com](https://console.anthropic.com/)
2. Create an API key
3. Add it to `.env` as `ANTHROPIC_API_KEY`

### 2. Set Up Google Cloud Project

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create a new project (or select an existing one)
3. Enable these APIs:
   - **Gmail API** — [Enable here](https://console.cloud.google.com/apis/library/gmail.googleapis.com)
   - **Google Sheets API** — [Enable here](https://console.cloud.google.com/apis/library/sheets.googleapis.com)
   - **Google Drive API** — [Enable here](https://console.cloud.google.com/apis/library/drive.googleapis.com)

### 3. Create a Service Account (for Google Sheets)

1. Go to **IAM & Admin > Service Accounts**
2. Create a new service account
3. Download the JSON key file and save it as `credentials.json` in the project root
4. Share your Google Sheet with the service account email (Editor access)

### 4. Create OAuth2 Credentials (for Gmail)

1. Go to **APIs & Services > OAuth consent screen** and configure it (Testing mode is fine)
2. Add your Google account as a test user
3. Go to **APIs & Services > Credentials**
4. Click **Create Credentials > OAuth client ID**
5. Select **Web application**
6. Set the redirect URI to: `http://localhost:3001/auth/google/callback`
7. Copy the **Client ID** and **Client Secret** into `.env`

### 5. Configure .env

```env
ANTHROPIC_API_KEY=sk-ant-xxxxx
GOOGLE_CREDENTIALS_PATH=./credentials.json
GOOGLE_CLIENT_ID=xxxxx.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=xxxxx
GOOGLE_REDIRECT_URI=http://localhost:3001/auth/google/callback
GOOGLE_SHEET_ID=your-spreadsheet-id
PORT=3001
```

### 6. Authorize Gmail Access

1. Start the server: `npm run dev`
2. Open http://localhost:3001
3. Click **"Gmail: Not connected"** in the top-right corner
4. Sign in with your Google account and grant permissions
5. You'll be redirected back and the status will show **"Gmail: Connected"**

## Agents

### Email Summarizer (Profile-Based)

Managed via the Email page (`/email.html`). Each profile defines:
- **Senders** to filter (e.g. `linkedin.com`, `indeed.com`) — editable inline on the card
- **Keywords** to match in subject lines — editable inline on the card
- **Profile type**: `job-posting` (structured extraction) or `general` (bullet-point summary)
- **Search controls**: timeframe (days), read/unread filter, max results
- **Worksheet tab** name in the Google Sheet

#### Filter Logic

- **Within Senders**: values are OR'd (matches any sender)
- **Within Keywords**: values are OR'd (matches any keyword in subject)
- **Between Senders and Keywords**: AND (email must match at least one sender AND at least one keyword)
- **Empty field**: skipped entirely — leave Senders empty to match any sender, or Keywords empty to match any subject

#### Features

- **Inline-editable criteria**: Senders and Keywords can be changed directly on the profile card without opening the edit modal. Changes auto-save on blur and are flushed before running.
- **Structured extraction** for job postings: extracts Job Title, Company, Location, Salary, Job Type, Remote status, Key Skills, Summary into separate columns
- **Non-job email skipping**: Claude is prompted to return `[]` for emails that aren't actual job postings (community posts, newsletters, promos). Parse failures are skipped instead of writing fallback rows.
- **Source & Date** derived from email metadata (not AI-guessed)
- **Deduplication**: checks existing sheet data before appending — won't add the same job twice (keyed on Job Title + Company for job-posting, From + Subject for general)
- **Max limit warning**: logs a warning when the number of results hits the max emails cap, indicating there may be more matching emails
- **Auto-init**: creating a profile immediately sets up the worksheet tab with headers
- Marks processed emails as read (configurable per profile)

#### Extraction Model

Uses `claude-haiku-4-5-20251001` with a 10,000 character body limit and 4,000 max output tokens.

### Goal Tracker & Reminder

- Reads goals from `data/goals.json` (or manage via the Goals page)
- Checks if each goal is due for a check-in based on its frequency (daily/weekly/monthly)
- Calculates progress and flags overdue goals
- Writes updates to its own auto-created Google Sheet
- Updates `lastChecked` timestamps

## Auth Architecture

This project uses **dual authentication**:
- **Service Account** (`credentials.json`) — for Google Sheets & Drive access (both agents)
- **OAuth2** (user consent flow) — for Gmail access (email summarizer only)

The service account email must have Editor access to your Google Sheet.

## Tech Stack

- **Backend**: Node.js, Express
- **Frontend**: Vanilla HTML/CSS/JS (dark theme)
- **AI**: Anthropic Claude API (Haiku 4.5)
- **Google APIs**: Gmail, Sheets, Drive (via `googleapis`)
