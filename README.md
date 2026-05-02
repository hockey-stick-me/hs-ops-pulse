# HS Ops Pulse

Daily ClickUp audit posted to Slack `#ops-wip`. Runs at 07:00 Cairo via GitHub Actions.

## What it does

Every morning at 07:00 Cairo (05:00 UTC), the workflow:

1. Reads all open tasks across the 25 audit lists in ClickUp (23 client lists + Infrastructure + Marketing)
2. Reads all tasks closed in the previous 24 hours
3. Computes the audit: due today, overdue, pending client, stale 7+ days, unassigned, no due date, by-person totals
4. Asks Claude (Haiku 4.5) for a one-line headline, three patterns, three actions
5. Posts a structured Slack message to `#ops-wip`

Cost: roughly $0.005 per run, $0.15 per month on Anthropic. Everything else is free.

## Files in this repo

```
.github/workflows/ops-pulse.yml   GitHub Actions cron + manual trigger
pulse.js                          The script (single file, no dependencies)
README.md                         This file
```

No `package.json`, no `node_modules`. The script uses native `fetch` from Node 20.

## One-time setup

### 1. Create the four secrets

In this repo: **Settings** → **Secrets and variables** → **Actions** → **New repository secret**

Add these four:

| Name | Value | Where to get it |
|---|---|---|
| `CLICKUP_API_TOKEN` | `pk_...` | ClickUp profile → **Settings** → **Apps** → **API Token** → Generate |
| `CLICKUP_TEAM_ID` | `9012369755` | The numeric ID after `app.clickup.com/` in your URL |
| `ANTHROPIC_API_KEY` | `sk-ant-...` | console.anthropic.com → API Keys |
| `SLACK_WEBHOOK_URL` | `https://hooks.slack.com/services/...` | api.slack.com → your app → **Incoming Webhooks** → Add to workspace, pick `#ops-wip` |

### 2. Test it before relying on the cron

Go to the **Actions** tab, click `ops-pulse`, click **Run workflow**, pick the `main` branch, click the green **Run workflow** button. Wait ~30 seconds. Watch for the message to land in `#ops-wip`.

If anything fails, the script posts a short error message to the same channel so you know.

### 3. Confirm the cron is live

After the first manual run succeeds, the schedule is automatic. The next scheduled run is the next 05:00 UTC. Check the **Actions** tab the next morning.

## Editing

### Change the list of audited ClickUp lists
Edit the `LIST_IDS` array near the top of `pulse.js`. Comments next to each ID identify the client.

### Change the Claude model
Set the `CLAUDE_MODEL` env var in the workflow (under the `env:` block). Defaults to `claude-haiku-4-5-20251001` for cost. Sonnet 4.6 (`claude-sonnet-4-6`) gives better commentary at ~10x cost.

### Change the schedule
Edit the cron expression in `.github/workflows/ops-pulse.yml`. GitHub uses UTC. Cairo is UTC+2 (UTC+3 during DST). To run at 07:00 Cairo year-round including DST, the safest is two cron rules:
```yaml
schedule:
  - cron: '0 5 * * *'   # 07:00 Cairo standard time
  - cron: '0 4 * * *'   # 07:00 Cairo during DST
```
(GitHub will run both, but the script is idempotent enough that posting at both 04:00 and 05:00 UTC during the wrong half of the year would only happen during the DST transition weeks.)

Simpler approach: leave it at `'0 5 * * *'` and accept a 1-hour shift twice a year.

### Change the Slack channel
Either:
- Update the webhook URL in the secret to point to a different channel, OR
- Create a new webhook and replace the secret value

Webhooks are channel-scoped, so the channel is set when you generate the webhook in Slack.

## Architecture (for future reference)

```
GitHub Actions cron
       │
       ▼
   pulse.js
       │
       ├── ClickUp API (read tasks across 25 lists)
       ├── Claude API (Haiku 4.5, one structured JSON call)
       └── Slack webhook (Block Kit message)
```

No database, no state. Stateless on every run. If we ever want week-over-week comparisons, that is when we add a database.

## Failure modes the script handles

- **ClickUp 5xx or rate limit**: throws, GitHub Actions marks the run as failed, error notice posted to Slack
- **Claude failure or invalid JSON**: pulse still posts to Slack without the AI commentary section (audit numbers are deterministic, do not depend on Claude)
- **Slack webhook failure**: error logged, run fails

Check the **Actions** tab logs for any failed run.

## Two automations sharing this repo (later)

When the Weekly Health Check ships, it goes in this same repo as a second script `health-check.js` and a second workflow `.github/workflows/health-check.yml` with `cron: '0 5 * * 1'` (Monday only).
