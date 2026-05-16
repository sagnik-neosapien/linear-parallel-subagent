#!/usr/bin/env node
/**
 * Dashboard server for linear-parallel-subagents.
 *
 * Serves a localhost dashboard that displays real-time progress of subagents
 * working on subtasks of a parent Linear ticket.
 *
 * Usage:
 *   node server.js --state <path-to-state.json> [--port 4477]
 *
 * The state file is the single source of truth. Subagents append events to
 * <state-dir>/events.jsonl and update <state-dir>/state.json atomically.
 * This server watches both and streams updates to connected browsers via SSE.
 */

const express = require('express');
const fs = require('fs');
const path = require('path');

// --- args ---
const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : fallback;
};
const STATE_PATH = path.resolve(getArg('--state', './.subagent-state/state.json'));
const STATE_DIR = path.dirname(STATE_PATH);
const EVENTS_PATH = path.join(STATE_DIR, 'events.jsonl');
const PORT = parseInt(getArg('--port', '4477'), 10);

// Ensure state dir exists so the watcher doesn't choke on startup
if (!fs.existsSync(STATE_DIR)) fs.mkdirSync(STATE_DIR, { recursive: true });
if (!fs.existsSync(STATE_PATH)) {
  fs.writeFileSync(STATE_PATH, JSON.stringify({
    parent: null,
    subtasks: [],
    updated_at: new Date().toISOString(),
  }, null, 2));
}
if (!fs.existsSync(EVENTS_PATH)) fs.writeFileSync(EVENTS_PATH, '');

// --- state loading ---
function readState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    // A subagent may be mid-write; return last-known-good shape
    return { parent: null, subtasks: [], updated_at: null, _error: err.message };
  }
}

function readRecentEvents(limit = 200) {
  try {
    const raw = fs.readFileSync(EVENTS_PATH, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    return lines.slice(-limit).map(l => {
      try { return JSON.parse(l); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

// --- SSE broadcast ---
const clients = new Set();
function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(payload); } catch { /* dead client; will be cleaned on close */ }
  }
}

// Poll the state and events files for changes and broadcast on diff.
// We poll rather than fs.watch because report.js writes state.json via
// atomic rename (write tmp + rename over). On macOS, fs.watch on a specific
// file binds to its inode — after the first rename the handle goes silent
// and downstream subagent updates never reach the browser.
const POLL_INTERVAL_MS = 1000;

function fileSignature(filepath) {
  try {
    const s = fs.statSync(filepath, { bigint: true });
    return `${s.mtimeNs}-${s.size}`;
  } catch {
    return null;
  }
}

let lastStateSig = fileSignature(STATE_PATH);
let lastEventsSig = fileSignature(EVENTS_PATH);

setInterval(() => {
  const stateSig = fileSignature(STATE_PATH);
  if (stateSig && stateSig !== lastStateSig) {
    lastStateSig = stateSig;
    broadcast('state', readState());
  }
  const eventsSig = fileSignature(EVENTS_PATH);
  if (eventsSig && eventsSig !== lastEventsSig) {
    lastEventsSig = eventsSig;
    const events = readRecentEvents(20);
    if (events.length) broadcast('events', events);
  }
}, POLL_INTERVAL_MS);

// --- Express app ---
const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/state', (req, res) => {
  res.json(readState());
});

app.get('/api/events', (req, res) => {
  const limit = parseInt(req.query.limit || '200', 10);
  res.json(readRecentEvents(limit));
});

app.get('/api/stream', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: state\ndata: ${JSON.stringify(readState())}\n\n`);
  res.write(`event: events\ndata: ${JSON.stringify(readRecentEvents(50))}\n\n`);

  clients.add(res);
  const keepalive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* noop */ }
  }, 15000);

  req.on('close', () => {
    clearInterval(keepalive);
    clients.delete(res);
  });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`[subagent-dashboard] state:  ${STATE_PATH}`);
  console.log(`[subagent-dashboard] events: ${EVENTS_PATH}`);
  console.log(`[subagent-dashboard] open:   http://localhost:${PORT}`);
});
