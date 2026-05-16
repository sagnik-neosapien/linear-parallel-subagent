# linear-parallel-subagents

A Claude Code skill for breaking a Linear ticket into parallel subtasks, dispatching each to its own subagent (usually in a git worktree), reviewing and merging their work with an orchestrator-reviewer subagent — and watching the whole thing happen in real time on a localhost web dashboard.

```
┌─ parent Linear ticket ─────────────────────────────────────┐
│                                                             │
│  plan.md ──► ST-1 ─┐                                        │
│            ├── ST-2 ─┤  (workers in parallel worktrees)     │
│            └── ST-3 ─┤                                      │
│                      ▼                                      │
│              reviewer ──► merges to parent branch           │
│                                                             │
└─────────────────────────────────────────────────────────────┘
        │
        ▼
  .subagent-state/ ──► http://localhost:4477 (live dashboard)
```

---

## Install

### 1. Drop the skill into Claude Code

```bash
# Wherever your Claude Code skills live
cp -r linear-parallel-subagents ~/.claude/skills/
# or per-project
cp -r linear-parallel-subagents <repo>/.claude/skills/
```

### 2. Install the dashboard's one dependency

```bash
cd ~/.claude/skills/linear-parallel-subagents/dashboard
npm install
```

This installs Express and nothing else. Requires Node 18+.

### 3. Add `.subagent-state/` to your repo's `.gitignore`

```
echo '.subagent-state/' >> .gitignore
```

The state files are ephemeral coordination data — they don't belong in version control.

### 4. (Optional) Convenience alias

If you find yourself invoking this across multiple repos, add a shell alias:

```bash
alias subagent-dash='node ~/.claude/skills/linear-parallel-subagents/dashboard/server.js --state ./.subagent-state/state.json --port 4477'
```

---

## Triggering the skill

The skill auto-triggers in Claude Code when you say things like:

- "Break down NEO-1446 across subagents"
- "Parallelize this parent ticket"
- "Fan out NEO-XXXX — use the dashboard"
- "Can multiple agents handle this ticket together?"

If it doesn't trigger when you expect it to, you can force it: *"Use the linear-parallel-subagents skill to break down NEO-XXXX."*

---

## Usage walkthrough

Here's what a typical session looks like.

**You:** *"Break down NEO-1446 into subagents with the dashboard."*

**Claude (Phase 0):** starts the dashboard.

```
Dashboard is live at http://localhost:4477 — open it now.
```

**Claude (Phase 1):** fetches the ticket via the Linear MCP, writes `plan.md` at your repo root:

```markdown
# NEO-1446: Battery data capture via platform channels

Parent branch: `feat/neo-1446-battery`

## Subtasks

### ST-1: Pigeon contract + Dart generation
- **Scope:** Define BatteryInfo + BatteryHostApi in pigeons/; run codegen.
- **Files likely touched:** pigeons/battery_api.dart, lib/src/battery/battery_api.g.dart
- **Depends on:** none
- **Isolation:** worktree
- **Acceptance:** Codegen runs clean; generated files compile.

### ST-2: Android native implementation
...

### ST-3: iOS native implementation
...

### ST-4: Dart-side polling + Remote Config integration
- **Depends on:** ST-1
...
```

**You:** review the plan, approve.

**Claude (Phase 2):** creates worktrees, spawns workers for ST-1/2/3 in parallel (ST-4 waits on ST-1). Each worker reports progress via the reporter CLI as they code. The dashboard updates live.

**Claude (Phase 3):** once workers hit `status: review`, spawns the reviewer. Reviewer topo-sorts, merges in order, bounces anything that doesn't meet acceptance.

**Claude (Phase 4):** opens the PR, comments on the Linear ticket, cleans up worktrees.

You watch the whole thing on the dashboard.

---

## Dashboard reference

Default URL: `http://localhost:4477`

**What you see:**

- **Top bar** — parent ticket ID + title, connection indicator (green = SSE live).
- **Overall card** — aggregate progress bar, counts (total, merged, in flight, blocked).
- **Subtask cards** — one per ST-N, with status badge, agent name, isolation strategy, branch, current step, per-subtask percent, files touched with +/- line counts.
- **Activity feed** — chronological event log, reviewer events highlighted in purple.

**Status badge meanings:**

| Badge | Meaning |
|---|---|
| `pending` | Registered but no agent has started |
| `running` | Worker is actively coding |
| `review` | Worker finished, awaiting reviewer |
| `changes_requested` | Reviewer bounced it back |
| `merged` | Reviewer merged to parent branch |
| `blocked` | Worker hit something it can't proceed past |
| `escalated` | Reviewer punted to human (you) |

---

## Manual control (when you need it)

Most of the time you won't touch these — Claude handles them. But if you're debugging or want to poke at state:

```bash
# Convenience
REPORT="node ~/.claude/skills/linear-parallel-subagents/scripts/report.js --state ./.subagent-state/state.json"

# Watch state as JSON
watch -n1 'jq . .subagent-state/state.json'

# Tail the event log
tail -f .subagent-state/events.jsonl | jq .

# Manually bounce a subtask (e.g., you noticed something the reviewer missed)
$REPORT update --id ST-2 --status changes_requested --message "missed the null case in getBatteryInfo"

# Manually mark a subtask merged (if you did the merge yourself)
$REPORT update --id ST-1 --status merged --percent 100

# Add a note to the activity feed
$REPORT event --agent human --msg "manual merge of ST-1 at a4f9c2e"
```

See `references/dashboard-state.md` for the full schema and every reporter subcommand.

---

## Troubleshooting

### Dashboard won't start

**`Error: Cannot find module 'express'`**
You skipped the install step. `cd` into `dashboard/` and run `npm install`.

**`Error: listen EADDRINUSE: address already in use :::4477`**
Something else is on port 4477 (most likely a previous dashboard instance that didn't shut down). Either:
- `lsof -ti:4477 | xargs kill`
- or run with a different port: `--port 4488`

**`Error: ENOENT: no such file or directory, watch '...'`**
The state file's directory didn't exist when `fs.watch` tried to attach. The server creates `.subagent-state/` on boot, but if you pointed `--state` at an unwritable path, it'll fail. Check that the path is under a directory you own.

### Dashboard shows "connecting…" forever

The browser can't reach the SSE endpoint. Check the server terminal — if you see no request logged when you loaded the page, the browser hit a different address. Things to check:
- You're on `http://localhost:<port>`, not `https://`.
- No corporate proxy intercepting localhost (rare but seen).
- Server is bound to `127.0.0.1` — if you need remote access (you probably don't), edit `server.js` to bind to `0.0.0.0`. Only do this on a trusted network; there's no auth.

### Dashboard is live but no subtasks appear

Either the parent ticket hasn't been initialized, or the subagents haven't started reporting yet. Check:

```bash
cat .subagent-state/state.json
```

If you see `{"parent": null, "subtasks": [], ...}`, Phase 1 completed but Phase 2 hasn't dispatched yet. If you see `"subtasks": [{...}]` but the dashboard is empty, hard-refresh the browser.

### Subtask stuck at `running` forever

The worker likely crashed or got interrupted. Check:

```bash
# Last event for that subtask
grep '"ST-3"' .subagent-state/events.jsonl | tail
# Worker's handoff file (if it got that far)
cat <worktree-path>/.handoff.md
```

If the worker is genuinely dead, either respawn it (tell Claude to "restart ST-3") or manually mark it blocked:
```bash
$REPORT update --id ST-3 --status blocked --message "worker crashed, needs respawn"
```

### Reporter commands fail with `Could not acquire state lock`

Something's holding the lock file. This usually means a previous reporter invocation was killed mid-write. Force-remove it:

```bash
rm .subagent-state/state.json.lock
```

The reporter's stale-lock recovery handles this automatically after 10 seconds, so if you wait, it'll clear on its own.

### state.json is malformed / corrupted

Rare — would require a crash between `writeFileSync` and `rename`, which is a very small window. If it happens:

```bash
# Check if there's a recoverable tmp file
ls -la .subagent-state/state.json.tmp.*
# If yes, inspect and potentially rename it
cat .subagent-state/state.json.tmp.<whatever>
mv .subagent-state/state.json.tmp.<whatever> .subagent-state/state.json
```

If nothing's salvageable, you can reset from the plan file:

```bash
rm .subagent-state/state.json
# Re-run Phase 1's init calls — Claude can do this, or manually:
$REPORT init --parent-id NEO-1446 --parent-title "..." --parent-branch feat/neo-1446
$REPORT subtask --id ST-1 --title "..." --isolation worktree --status pending
# ...etc
```

Active worker progress is lost, but since each worker is on its own branch, the code itself isn't — the workers can rehydrate their state from their branches when respawned.

### Worktree already exists

**`fatal: '<path>' already exists`**
A previous run left the worktree behind. Remove it cleanly:

```bash
git worktree remove <path>
# Or if it's broken:
git worktree remove --force <path>
git worktree prune
```

### Worker wants to merge to parent itself

If a worker subagent tries to merge to the parent branch despite the prompt telling it not to, that's a prompt-following failure — escalate to the user (you). The reviewer subagent is the only thing that should ever touch the parent branch. If this happens repeatedly, strengthen the "Do NOT merge" line in the worker prompt template in SKILL.md.

### Reviewer is rubber-stamping everything

The reviewer's prompt in SKILL.md has explicit guidance on when to bounce work back, but if you're seeing every subtask merged with zero pushback, the reviewer isn't reading diffs carefully enough. Two things to try:

1. Tighten the acceptance bullets in `plan.md`. Vague bullets ("implement the feature") give the reviewer nothing to verify. Specific bullets ("new endpoint returns 200 with schema X; adds unit test for Y") force the reviewer to actually check.
2. Explicitly instruct the reviewer to run tests and lint on each branch, not just read the diff. The prompt already says this, but on long runs models sometimes shortcut.

### Too many subtasks (plan has 8+)

Over-decomposition. Ask Claude to consolidate: "Fold ST-6 and ST-7 into ST-2 — they're all touching the same file." A good plan for this skill has 2–6 subtasks. 8+ means the review phase will thrash and you're spending more time coordinating than coding.

### Circular dependency in the plan

If ST-1 depends on ST-2 and ST-2 depends on ST-1, the reviewer's topo sort will fail. This should never happen if the plan was written correctly — it means the decomposition is wrong. Collapse the two into one subtask.

### Shutting things down

```bash
# Stop the dashboard server
pkill -f "linear-parallel-subagents/dashboard/server.js"

# Remove worktrees
git worktree list                                 # see what's out there
git worktree remove ../myrepo-ST-1
git worktree prune                                # clean up dangling refs

# Full reset (ephemeral state only — does not touch branches/commits)
rm -rf .subagent-state/
```

---

## Security notes

- The dashboard binds to `127.0.0.1` and has no authentication. Do not expose it beyond localhost.
- The reporter CLI takes arbitrary strings for `--message` and `--step`. These are escaped in the HTML dashboard, but don't pipe untrusted input through them — e.g., don't blindly pass unsanitized webhook payloads into `$REPORT event --msg`.
- State files live under your repo. Nothing is sent to Anthropic or Linear beyond what Claude Code would do on your behalf anyway (fetching ticket details, updating the parent ticket comment in Phase 4).

---

## What's in this skill

```
linear-parallel-subagents/
├── SKILL.md                              # orchestration workflow
├── README.md                             # this file
├── dashboard/
│   ├── server.js                         # Express + SSE
│   ├── package.json
│   └── public/index.html                 # the UI
├── scripts/
│   └── report.js                         # reporter CLI
└── references/
    └── dashboard-state.md                # state schema + CLI reference
```

---

## License / attribution

Built for Sagnik's NeoSapien workflow. No external dependencies beyond Express. MIT if you want to fork it.
