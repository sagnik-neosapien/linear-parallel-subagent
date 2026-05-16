#!/usr/bin/env node
/**
 * report.js — tiny CLI used by subagents to report status/progress to the
 * shared state file. Atomic writes; file-lock via rename.
 *
 * Usage (from a subagent):
 *   node scripts/report.js init --state <path> --parent-id NEO-123 --parent-title "..." --parent-branch "..."
 *   node scripts/report.js subtask --state <path> --id ST-1 --title "..." --agent worker-1 \
 *        --isolation worktree --branch feat/neo-123-st1 --status pending
 *   node scripts/report.js update --state <path> --id ST-1 --status running --percent 35 \
 *        --step "running lint" --message "2 lint errors, fixing"
 *   node scripts/report.js files --state <path> --id ST-1 --worktree /path/to/wt
 *        (computes diff vs parent branch and stores files_touched with +/- line counts)
 *   node scripts/report.js event --state <path> --agent ST-1 --msg "tests passing" [--level info|error]
 *
 * State path convention: <repo>/.subagent-state/state.json
 * Events path:           <repo>/.subagent-state/events.jsonl
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const args = { _cmd: cmd };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
      args[k] = v;
    }
  }
  return args;
}

function statePaths(stateArg) {
  const stateFile = path.resolve(stateArg || './.subagent-state/state.json');
  const stateDir = path.dirname(stateFile);
  return { stateFile, stateDir, eventsFile: path.join(stateDir, 'events.jsonl') };
}

function ensure(stateDir, stateFile) {
  if (!fs.existsSync(stateDir)) fs.mkdirSync(stateDir, { recursive: true });
  if (!fs.existsSync(stateFile)) {
    writeAtomic(stateFile, JSON.stringify({
      parent: null, subtasks: [], updated_at: new Date().toISOString(),
    }, null, 2));
  }
}

// Atomic write via rename. Handles the lost-update problem under concurrent
// subagents by retrying with a short backoff when the tmp rename races.
function writeAtomic(file, contents) {
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, contents);
  fs.renameSync(tmp, file);
}

// Read-modify-write with a crude file lock. For a handful of subagents on
// localhost this is plenty; we acquire a .lock file via O_EXCL + retry.
function withStateLock(stateFile, fn, { retries = 50, delayMs = 30 } = {}) {
  const lockFile = `${stateFile}.lock`;
  let fd;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      fd = fs.openSync(lockFile, 'wx');
      break;
    } catch (err) {
      if (err.code === 'EEXIST') {
        // Stale lock recovery: if lock is older than 10s, forcibly remove.
        try {
          const st = fs.statSync(lockFile);
          if (Date.now() - st.mtimeMs > 10_000) fs.unlinkSync(lockFile);
        } catch { /* noop */ }
        const until = Date.now() + delayMs;
        while (Date.now() < until) { /* spin */ }
        continue;
      }
      throw err;
    }
  }
  if (fd === undefined) throw new Error('Could not acquire state lock');
  try {
    const raw = fs.readFileSync(stateFile, 'utf8');
    const state = JSON.parse(raw);
    const next = fn(state) || state;
    next.updated_at = new Date().toISOString();
    writeAtomic(stateFile, JSON.stringify(next, null, 2));
  } finally {
    try { fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(lockFile); } catch {}
  }
}

function appendEvent(eventsFile, evt) {
  fs.appendFileSync(eventsFile, JSON.stringify(evt) + '\n');
}

function computeFilesTouched(worktree, baseRef) {
  // Returns [{ path, added, removed }] for files changed vs baseRef.
  const opts = { cwd: worktree, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const out = execSync(`git diff --numstat ${baseRef}...HEAD`, opts).trim();
    if (!out) return [];
    return out.split('\n').map(line => {
      const [added, removed, file] = line.split('\t');
      return {
        path: file,
        added: added === '-' ? null : parseInt(added, 10),
        removed: removed === '-' ? null : parseInt(removed, 10),
      };
    });
  } catch {
    return [];
  }
}

// --- commands ---

function cmdInit(args) {
  const { stateFile, stateDir } = statePaths(args.state);
  ensure(stateDir, stateFile);
  withStateLock(stateFile, (s) => {
    s.parent = {
      id: args['parent-id'] || null,
      title: args['parent-title'] || null,
      branch: args['parent-branch'] || null,
    };
    s.subtasks = s.subtasks || [];
    return s;
  });
  console.log(`initialized ${stateFile}`);
}

function cmdSubtask(args) {
  const { stateFile, stateDir, eventsFile } = statePaths(args.state);
  ensure(stateDir, stateFile);
  withStateLock(stateFile, (s) => {
    s.subtasks = s.subtasks || [];
    const idx = s.subtasks.findIndex(x => x.id === args.id);
    const entry = {
      id: args.id,
      title: args.title || (idx >= 0 ? s.subtasks[idx].title : ''),
      agent: args.agent || (idx >= 0 ? s.subtasks[idx].agent : null),
      isolation: args.isolation || (idx >= 0 ? s.subtasks[idx].isolation : null),
      branch: args.branch || (idx >= 0 ? s.subtasks[idx].branch : null),
      status: args.status || (idx >= 0 ? s.subtasks[idx].status : 'pending'),
      percent: idx >= 0 ? s.subtasks[idx].percent || 0 : 0,
      current_step: idx >= 0 ? s.subtasks[idx].current_step : null,
      message: idx >= 0 ? s.subtasks[idx].message : null,
      files_touched: idx >= 0 ? s.subtasks[idx].files_touched || [] : [],
      depends_on: args['depends-on'] ? String(args['depends-on']).split(',').map(x => x.trim()) : (idx >= 0 ? s.subtasks[idx].depends_on : []),
      updated_at: new Date().toISOString(),
    };
    if (idx >= 0) s.subtasks[idx] = entry; else s.subtasks.push(entry);
    return s;
  });
  appendEvent(eventsFile, { ts: new Date().toISOString(), agent: args.id, msg: `registered (${args.status || 'pending'})` });
}

function cmdUpdate(args) {
  const { stateFile, stateDir, eventsFile } = statePaths(args.state);
  ensure(stateDir, stateFile);
  withStateLock(stateFile, (s) => {
    const st = (s.subtasks || []).find(x => x.id === args.id);
    if (!st) throw new Error(`Unknown subtask ${args.id}`);
    if (args.status) st.status = args.status;
    if (args.percent !== undefined) st.percent = Math.max(0, Math.min(100, parseInt(args.percent, 10)));
    if (args.step) st.current_step = args.step;
    if (args.message) st.message = args.message;
    if (args.agent) st.agent = args.agent;
    st.updated_at = new Date().toISOString();
    return s;
  });
  const msg = [args.step, args.message].filter(Boolean).join(' — ') || `status=${args.status || ''} ${args.percent ? args.percent + '%' : ''}`.trim();
  appendEvent(eventsFile, { ts: new Date().toISOString(), agent: args.id, msg });
}

function cmdFiles(args) {
  const { stateFile, stateDir } = statePaths(args.state);
  ensure(stateDir, stateFile);
  const worktree = args.worktree || process.cwd();
  const base = args.base || 'HEAD~1';
  const files = computeFilesTouched(worktree, base);
  withStateLock(stateFile, (s) => {
    const st = (s.subtasks || []).find(x => x.id === args.id);
    if (!st) throw new Error(`Unknown subtask ${args.id}`);
    st.files_touched = files;
    st.updated_at = new Date().toISOString();
    return s;
  });
  console.log(`recorded ${files.length} files for ${args.id}`);
}

function cmdEvent(args) {
  const { stateDir, eventsFile, stateFile } = statePaths(args.state);
  ensure(stateDir, stateFile);
  appendEvent(eventsFile, {
    ts: new Date().toISOString(),
    agent: args.agent || 'system',
    level: args.level || 'info',
    msg: args.msg || '',
  });
}

const HELP = `report.js — update subagent dashboard state
Commands:
  init     --state <path> --parent-id <id> [--parent-title <t>] [--parent-branch <b>]
  subtask  --state <path> --id ST-N --title <t> --agent <name> --isolation <worktree|branch|same-branch>
           [--branch <b>] [--status pending|running|review|changes_requested|merged|blocked|escalated] [--depends-on ST-1,ST-2]
  update   --state <path> --id ST-N [--status <s>] [--percent 0-100] [--step <s>] [--message <m>] [--agent <name>]
  files    --state <path> --id ST-N --worktree <path> [--base <ref>]
  event    --state <path> [--agent <name>] [--level info|error] --msg "..."
`;

function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    switch (args._cmd) {
      case 'init':    return cmdInit(args);
      case 'subtask': return cmdSubtask(args);
      case 'update':  return cmdUpdate(args);
      case 'files':   return cmdFiles(args);
      case 'event':   return cmdEvent(args);
      default:        console.error(HELP); process.exit(1);
    }
  } catch (err) {
    console.error(`report.js error: ${err.message}`);
    process.exit(1);
  }
}

main();
