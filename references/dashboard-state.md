# Dashboard state schema & reporter reference

This is how the dashboard, workers, and reviewer coordinate. Load this file only if you're debugging a state issue or extending the reporter.

## Files

All ephemeral, lives under `<repo>/.subagent-state/` (gitignored):

- `state.json` — current snapshot of parent + all subtasks. Atomic, lock-protected.
- `events.jsonl` — append-only activity log; one JSON event per line.
- `state.json.lock` — transient lock file, removed after each write.
- `state.json.tmp.*` — transient pre-rename staging files.

## state.json shape

```json
{
  "parent": {
    "id": "NEO-1446",
    "title": "Battery data capture via platform channels",
    "branch": "feat/neo-1446-battery"
  },
  "subtasks": [
    {
      "id": "ST-1",
      "title": "Pigeon contract + Dart generation",
      "agent": "worker-1",
      "isolation": "worktree",
      "branch": "feat/neo-1446-st1-pigeon",
      "status": "merged",
      "percent": 100,
      "current_step": "merged to parent",
      "message": null,
      "files_touched": [
        { "path": "pigeons/battery_api.dart", "added": 24, "removed": 0 },
        { "path": "lib/src/battery/battery_api.g.dart", "added": 187, "removed": 0 }
      ],
      "depends_on": [],
      "updated_at": "2026-04-18T08:14:22.001Z"
    }
  ],
  "updated_at": "2026-04-18T08:14:22.001Z"
}
```

## Valid `status` values

- `pending` — registered but no agent has started
- `running` — worker is actively working
- `review` — worker finished, awaiting reviewer
- `changes_requested` — reviewer bounced it; worker needs to address feedback
- `merged` — reviewer merged to parent branch
- `blocked` — worker hit something it can't proceed past
- `escalated` — reviewer punted to human

## events.jsonl shape

```
{"ts":"2026-04-18T08:07:24.857Z","agent":"ST-1","msg":"registered (running)"}
{"ts":"2026-04-18T08:07:24.926Z","agent":"ST-1","msg":"generating Dart bindings"}
{"ts":"2026-04-18T08:08:12.441Z","agent":"reviewer","msg":"merged ST-1 into feat/neo-1446-battery at a4f9c2e"}
```

`level: "error"` is added for error events; `agent: "system"` for unattributed events.

## Reporter commands

All commands take `--state <path>` pointing at `state.json`. In practice, bake the prefix into a shell variable:

```bash
REPORT="node <skill-path>/linear-parallel-subagents/scripts/report.js --state <repo>/.subagent-state/state.json"
```

### init — set parent ticket

```bash
$REPORT init --parent-id NEO-1446 --parent-title "Battery data" --parent-branch feat/neo-1446
```

### subtask — register a subtask (upserts by id)

```bash
$REPORT subtask --id ST-1 --title "Pigeon contract" \
  --agent worker-1 --isolation worktree --branch feat/neo-1446-st1 \
  --status pending --depends-on ""
```

`--depends-on` is comma-separated (`ST-1,ST-2`) or empty.

### update — change status / percent / step / message

```bash
$REPORT update --id ST-1 --status running --percent 40 \
  --step "running tests" --message "2 failures, investigating"
```

Only pass the fields you're changing; others are preserved.

### files — record files-touched (diff vs base ref)

```bash
$REPORT files --id ST-1 --worktree /path/to/worktree --base feat/neo-1446
```

Runs `git diff --numstat <base>...HEAD` inside the worktree and stores `{path, added, removed}` for each file.

### event — append to activity log

```bash
$REPORT event --agent ST-1 --msg "tests passing"
$REPORT event --agent reviewer --level error --msg "ST-3 conflict not mechanical"
```

## Concurrency

`report.js` takes an exclusive lock via `open(..., 'wx')` on `state.json.lock` and retries on `EEXIST` for ~1.5s. Stale locks older than 10s are force-removed on retry. State is written to `state.json.tmp.<pid>.<ts>` and `rename()`'d atomically. Under normal parallel-subagent loads (single-digit concurrency on localhost) this is robust; the dashboard's read side silently tolerates a mid-write JSON parse failure by returning last-known-good.

## Dashboard endpoints

- `GET /` — static HTML dashboard
- `GET /api/state` — current JSON snapshot
- `GET /api/events?limit=N` — last N events (default 200)
- `GET /api/stream` — SSE stream (`event: state`, `event: events`)

The SSE stream is driven by `fs.watch()` with 50ms debounce on both state and events files.
