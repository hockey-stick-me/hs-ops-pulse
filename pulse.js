// pulse.js
// HockeyStick Ops Pulse — daily ClickUp audit posted to Slack.
//
// Runs in GitHub Actions on a cron. Uses native fetch (Node 20+), no deps.
//
// Required env vars (set as GitHub repo secrets):
//   CLICKUP_API_TOKEN    Personal token from ClickUp profile
//   CLICKUP_TEAM_ID      Numeric workspace ID (from app.clickup.com URL)
//   ANTHROPIC_API_KEY    sk-ant-...
//   SLACK_WEBHOOK_URL    Incoming webhook for #ops-wip

// ─── Config ────────────────────────────────────────────────────────────

const env = (k) => {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var: ${k}`);
  return v;
};

const CLICKUP_API_TOKEN = env('CLICKUP_API_TOKEN');
const CLICKUP_TEAM_ID = env('CLICKUP_TEAM_ID');
const ANTHROPIC_API_KEY = env('ANTHROPIC_API_KEY');
const SLACK_WEBHOOK_URL = env('SLACK_WEBHOOK_URL');

const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-haiku-4-5-20251001';

// 25 ClickUp lists in scope: 23 client lists + Infrastructure + Marketing
const LIST_IDS = [
  '901209365735', // ASTK
  '901210273538', // Go Native
  '901213547784', // Arafa
  '901211394042', // Happy Vision
  '901204859699', // Haxel
  '901205075854', // Sheffield
  '901215521440', // Solo Tex
  '901205075856', // Kraft Home
  '901214750597', // Ariika
  '901213573674', // Julius Mienl
  '901211464481', // Mouvz
  '901214077035', // BEYOND
  '901211142272', // Trade Bridge
  '901215181066', // More Cottons
  '901215321630', // Nuncier (RAQIM)
  '901215352064', // Midea & Toshiba
  '901215553981', // Lesel
  '901215747522', // Al Camileon
  '901215869534', // SAFI
  '901216006955', // Amr Saad
  '901216768808', // LOKAL
  '901216948869', // CLOUD
  '901217317081', // Clue
  '901204951301', // Infrastructure (HS internal)
  '901207083601', // Marketing (HS internal)
];

const STALE_DAYS = 7;
const PENDING_CLIENT_KEYWORDS = ['pending client', 'waiting client', 'client review'];

// ─── ClickUp ───────────────────────────────────────────────────────────

async function fetchTasks(filters = {}) {
  const all = [];
  let page = 0;
  while (true) {
    const params = new URLSearchParams();
    for (const id of LIST_IDS) params.append('list_ids[]', id);
    for (const [k, v] of Object.entries(filters)) params.set(k, String(v));
    params.set('subtasks', 'false');
    params.set('order_by', 'updated');
    params.set('reverse', 'true');
    params.set('page', String(page));

    const url = `https://api.clickup.com/api/v2/team/${CLICKUP_TEAM_ID}/task?${params}`;
    const res = await fetch(url, { headers: { Authorization: CLICKUP_API_TOKEN } });
    if (!res.ok) throw new Error(`ClickUp ${res.status}: ${await res.text()}`);
    const data = await res.json();
    all.push(...data.tasks);
    if (data.tasks.length < 100) break;
    page += 1;
    if (page > 10) break;
  }
  return all;
}

// ─── Audit ─────────────────────────────────────────────────────────────

function startOfTodayUTC() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function isPendingClient(task) {
  const s = (task.status?.status ?? '').toLowerCase();
  return PENDING_CLIENT_KEYWORDS.some((k) => s.includes(k));
}

function computeAudit(allOpen, closedYesterday) {
  const todayMs = startOfTodayUTC();
  const tomorrowMs = todayMs + 24 * 60 * 60 * 1000;
  const staleCutoff = todayMs - STALE_DAYS * 24 * 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;

  const dueToday = allOpen.filter((t) => {
    if (!t.due_date) return false;
    const d = Number(t.due_date);
    return d >= todayMs && d < tomorrowMs;
  });

  const overdue = allOpen
    .filter((t) => t.due_date && Number(t.due_date) < todayMs)
    .map((t) => ({
      task: t,
      daysLate: Math.floor((todayMs - Number(t.due_date)) / dayMs),
    }))
    .sort((a, b) => b.daysLate - a.daysLate);

  const pendingClient = allOpen.filter(isPendingClient);
  const stale = allOpen.filter((t) => Number(t.date_updated) < staleCutoff);
  const unassigned = allOpen.filter((t) => !t.assignees?.length);
  const noDueDate = allOpen.filter((t) => !t.due_date);

  const byList = {};
  for (const t of allOpen) {
    const k = t.list?.name ?? 'Unknown';
    (byList[k] ??= []).push(t);
  }

  const byOwner = {};
  for (const t of allOpen) {
    const names = t.assignees?.length
      ? t.assignees.map((a) => a.username)
      : ['UNASSIGNED'];
    for (const n of names) {
      const o = (byOwner[n] ??= { open: 0, dueToday: 0, overdue: 0, pendingClient: 0 });
      o.open += 1;
      if (t.due_date && Number(t.due_date) >= todayMs && Number(t.due_date) < tomorrowMs) o.dueToday += 1;
      if (t.due_date && Number(t.due_date) < todayMs) o.overdue += 1;
      if (isPendingClient(t)) o.pendingClient += 1;
    }
  }

  return {
    totalOpen: allOpen.length,
    closedYesterdayCount: closedYesterday.length,
    closedYesterdayList: closedYesterday,
    dueToday,
    overdue,
    pendingClient,
    stale,
    unassigned,
    noDueDate,
    byList,
    byOwner,
  };
}

// ─── Claude (one narrow call, JSON out) ────────────────────────────────

function groupCount(arr) {
  const o = {};
  for (const x of arr) o[x] = (o[x] || 0) + 1;
  return o;
}

async function callClaude(audit) {
  const summary = {
    open: audit.totalOpen,
    closedYesterday: audit.closedYesterdayCount,
    dueToday: audit.dueToday.length,
    dueTodayUnassigned: audit.dueToday.filter((t) => !t.assignees?.length).length,
    overdue: audit.overdue.length,
    worstOverdue: audit.overdue.slice(0, 5).map((o) => ({
      list: o.task.list.name,
      task: o.task.name,
      daysLate: o.daysLate,
    })),
    pendingClient: audit.pendingClient.length,
    pendingClientByList: groupCount(audit.pendingClient.map((t) => t.list.name)),
    unassigned: audit.unassigned.length,
    unassignedByList: groupCount(audit.unassigned.map((t) => t.list.name)),
    stale: audit.stale.length,
    listSizes: Object.fromEntries(
      Object.entries(audit.byList).map(([k, v]) => [k, v.length])
    ),
  };

  const system = [
    'You are a sharp ops analyst for HockeyStick, an Egyptian e-commerce agency.',
    'Given audit data on ClickUp tasks, write tight, action-first commentary.',
    'No filler, no qualifiers, no em dashes. Numbers over adjectives.',
    'Output STRICT JSON only, matching the schema in the user prompt.',
  ].join(' ');

  const user = [
    `Audit data:\n${JSON.stringify(summary, null, 2)}`,
    '',
    'Return JSON exactly matching this schema:',
    '{',
    '  "headline": "<one line, max 110 chars, the single most important pattern today>",',
    '  "patterns": ["<pattern 1>", "<pattern 2>", "<pattern 3>"],',
    '  "actions": ["<action 1, imperative verb>", "<action 2>", "<action 3>"]',
    '}',
    '',
    'Rules:',
    '- patterns: each line is one observation, max 100 chars. Pick the 3 highest-leverage findings.',
    '- actions: each line starts with a verb. Do not invent owners.',
    '- If overdue concentrates in one list, name that list.',
    '- If many unassigned, call it an ownership crisis.',
    '- JSON only. No markdown, no preamble.',
  ].join('\n');

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 600,
      system,
      messages: [{ role: 'user', content: user }],
    }),
  });

  if (!res.ok) throw new Error(`Claude ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const text = (data.content || [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text || '')
    .join('')
    .trim();

  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    return {
      headline: 'Pulse generated, commentary parser fell back to defaults.',
      patterns: [],
      actions: [],
    };
  }
}

// ─── Slack formatting ──────────────────────────────────────────────────

function fmtDate() {
  // e.g. "Mon 04 May 2026" in Cairo time
  const d = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Africa/Cairo',
  });
  return fmt.format(d);
}

function topListsString(tasks, n = 3) {
  const counts = groupCount(tasks.map((t) => t.list.name));
  return Object.entries(counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `${k} ${v}`)
    .join(', ');
}

function escapeMrkdwn(s) {
  return String(s ?? '').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]);
}

function buildBlocks(audit, claude) {
  const blocks = [];
  const headlineNumbers = [
    `${audit.totalOpen} open`,
    `${audit.dueToday.length} due today`,
    `${audit.overdue.length} overdue`,
    `${audit.pendingClient.length} pending client`,
    `${audit.closedYesterdayCount} closed yesterday`,
  ].join(' · ');

  blocks.push({
    type: 'header',
    text: { type: 'plain_text', text: `☀️ Ops Pulse · ${fmtDate()}` },
  });

  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: headlineNumbers }],
  });

  if (claude.headline) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*${escapeMrkdwn(claude.headline)}*` },
    });
  }

  blocks.push({ type: 'divider' });

  // 1. PULSE (last 24h)
  const closed = audit.closedYesterdayList.length
    ? audit.closedYesterdayList
        .slice(0, 8)
        .map((t) => `• ${escapeMrkdwn(t.list.name)} : ${escapeMrkdwn(t.name)}`)
        .join('\n') +
      (audit.closedYesterdayList.length > 8
        ? `\n_+${audit.closedYesterdayList.length - 8} more_`
        : '')
    : '_nothing closed_';

  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: `*1. PULSE (last 24h)*\n✅ Closed: ${audit.closedYesterdayCount}\n${closed}`,
    },
  });

  // 2. ACTION REQUIRED
  const dueTodayLines = audit.dueToday.length
    ? audit.dueToday
        .slice(0, 12)
        .map((t) => {
          const owner = t.assignees?.length
            ? t.assignees.map((a) => a.username).join(', ')
            : '⚠️ NO OWNER';
          return `• ${escapeMrkdwn(t.list.name)} : ${escapeMrkdwn(t.name)} : ${owner}`;
        })
        .join('\n')
    : '_none_';

  const overdueLines = audit.overdue.length
    ? audit.overdue
        .slice(0, 10)
        .map((o) => {
          const owner = o.task.assignees?.length
            ? o.task.assignees.map((a) => a.username).join(', ')
            : '⚠️ NO OWNER';
          return `• ${escapeMrkdwn(o.task.list.name)} : ${escapeMrkdwn(o.task.name)} : ${o.daysLate}d late : ${owner}`;
        })
        .join('\n') +
      (audit.overdue.length > 10
        ? `\n_+${audit.overdue.length - 10} more in ClickUp_`
        : '')
    : '_none_';

  const pendingClientLines = audit.pendingClient.length
    ? Object.entries(groupCount(audit.pendingClient.map((t) => t.list.name)))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([list, n]) => `• ${escapeMrkdwn(list)} : ${n} task${n > 1 ? 's' : ''}`)
        .join('\n')
    : '_none_';

  blocks.push({
    type: 'section',
    text: {
      type: 'mrkdwn',
      text: [
        '*2. ACTION REQUIRED*',
        `🎯 *Due today (${audit.dueToday.length})*`,
        dueTodayLines,
        '',
        `🚨 *Overdue (${audit.overdue.length})*`,
        overdueLines,
        '',
        `🧊 *Pending client (${audit.pendingClient.length}, chase today)*`,
        pendingClientLines,
      ].join('\n'),
    },
  });

  // 3. CLICKUP HYGIENE
  const hygieneText = [
    '*3. CLICKUP HYGIENE*',
    `❌ No assignee: ${audit.unassigned.length}` +
      (audit.unassigned.length ? ` (top: ${topListsString(audit.unassigned, 3)})` : ''),
    `❌ No due date: ${audit.noDueDate.length}`,
    `❌ Stale ${STALE_DAYS}+ days: ${audit.stale.length}` +
      (audit.stale.length ? ` (top: ${topListsString(audit.stale, 3)})` : ''),
    '',
    '_The tool is only as useful as we keep it. Update YOUR tasks today._',
  ].join('\n');

  blocks.push({ type: 'section', text: { type: 'mrkdwn', text: hygieneText } });

  // 4. BY PERSON
  const ownerLines = Object.entries(audit.byOwner)
    .sort((a, b) => b[1].open - a[1].open)
    .slice(0, 12)
    .map(([name, o]) => {
      const tag = name === 'UNASSIGNED' ? '⚠️ Unassigned' : `@${name}`;
      return `• ${tag} : ${o.open} open · ${o.dueToday} due today · ${o.overdue} overdue · ${o.pendingClient} pending client`;
    })
    .join('\n');

  blocks.push({
    type: 'section',
    text: { type: 'mrkdwn', text: `*4. BY PERSON*\n${ownerLines || '_no data_'}` },
  });

  // 5. AI insight (patterns + actions)
  if ((claude.patterns && claude.patterns.length) || (claude.actions && claude.actions.length)) {
    const patternsText = (claude.patterns || []).map((p) => `• ${escapeMrkdwn(p)}`).join('\n');
    const actionsText = (claude.actions || []).map((a) => `• ${escapeMrkdwn(a)}`).join('\n');
    blocks.push({ type: 'divider' });
    blocks.push({
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: [
          patternsText ? `*Patterns*\n${patternsText}` : '',
          actionsText ? `*Today's actions*\n${actionsText}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
    });
  }

  return blocks;
}

async function postSlack(blocks) {
  const res = await fetch(SLACK_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ blocks, text: '☀️ Ops Pulse' }),
  });
  if (!res.ok) throw new Error(`Slack ${res.status}: ${await res.text()}`);
}

// ─── Main ──────────────────────────────────────────────────────────────

async function main() {
  const todayMs = startOfTodayUTC();
  const yesterdayStart = todayMs - 24 * 60 * 60 * 1000;

  console.log('Fetching open tasks...');
  const open = await fetchTasks({ include_closed: false });
  console.log(`Open tasks: ${open.length}`);

  console.log('Fetching tasks closed yesterday...');
  const closedY = await fetchTasks({
    include_closed: true,
    date_done_gt: yesterdayStart,
    date_done_lt: todayMs,
  });
  console.log(`Closed yesterday: ${closedY.length}`);

  const audit = computeAudit(open, closedY);

  console.log('Calling Claude for commentary...');
  let claudeOut = { headline: '', patterns: [], actions: [] };
  try {
    claudeOut = await callClaude(audit);
  } catch (err) {
    console.error('Claude call failed, posting without commentary:', err.message);
  }

  console.log('Posting to Slack...');
  const blocks = buildBlocks(audit, claudeOut);
  await postSlack(blocks);

  console.log('Done.');
}

main().catch(async (err) => {
  console.error('FATAL:', err);
  try {
    await fetch(SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: `⚠️ Ops Pulse failed: ${String(err.message || err).slice(0, 500)}`,
      }),
    });
  } catch (_) {
    /* swallow */
  }
  process.exit(1);
});
