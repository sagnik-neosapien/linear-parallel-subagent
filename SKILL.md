---
name: linear-parallel-subagents
description: Use this skill whenever the user wants to break down a Linear ticket into parallel subtasks and hand them off to Claude Code subagents that work independently (often in git worktrees) with a final orchestrator-reviewer agent that merges completed work back to the parent branch. Also use it when the user wants a localhost web dashboard showing subagent progress — files edited, per-subtask percent complete, live activity log. Triggers include any mention of "parent ticket," "parent Linear issue," "break this ticket down," "parallelize this ticket," "spawn subagents for a ticket," "fan out this work," "subagent dashboard," "watch subagents," or requests to orchestrate multiple Claude Code agents against a single larger task. Use it even if the user only says something like "can multiple agents handle NEO-XXXX together" — that's the signal. Do NOT use for single-subtask work, simple refactors, or tickets that are already small enough for one agent.
---

# Linear Parallel Subagents

Take one parent Linear ticket, decompose it into a set of independent mental subtasks, fan those subtasks out to Claude Code subagents, and finish with an orchestrator-reviewer subagent that reviews each subagent's output and merges it back to the parent branch when it's ready.

Mental subtasks are **not** created as Linear issues. They live only in a markdown plan file in the repo. Linear stays clean; the parent ticket is the only ticket that exists.

## When to use this skill

- The user references a parent Linear ticket (e.g. NEO-1446) and wants it split across multiple agents.
- The scope is big enough that one agent in one branch would either lose context or bottleneck on itself.
- The subtasks have weak enough coupling that they can plausibly be developed in parallel.

If the parent ticket is small, linear (one file, one concern), or the subtasks are tightly coupled (each depends on the previous one's exact code), tell the user a single agent is a better fit and stop.

## The five phases

0. **Launch dashboard** — start the localhost progress dashboard so the user can watch.
1. **Decompose** — fetch the parent ticket, produce a markdown plan of subtasks.
2. **Dispatch** — spin up one subagent per subtask, choosing isolation strategy per task.
3. **Review and merge** — the orchestrator-reviewer subagent reviews each subagent's output and merges in the right order based on dependencies.
4. **Close out** — update the parent Linear ticket with a summary of what landed.

---

## Phase 0: Launch the dashboard

The skill ships a minimal localhost dashboard (Node/Express + plain HTML, SSE-driven) that shows overall progress, per-subtask status, files touched with +/- line counts, current step, and a live activity log. Subagents write to a shared state file; the dashboard tails it.

**Setup (first run in a repo):**

```bash
# From the repo root
cd <skill-install-path>/linear-parallel-subagents/dashboard
npm install   # one-time, installs express
```

**Start the dashboard (every run):**

```bash
node <skill-install-path>/linear-parallel-subagents/dashboard/server.js \
  --state <repo-root>/.subagent-state/state.json \
  --port 4477
```

Then tell the user: "Dashboard is live at http://localhost:4477 — you can open it now and watch progress as the subagents run."

Add `.subagent-state/` to `.gitignore` if it isn't already. It holds ephemeral coordination data, not source.

**How reporting works:**

There's a reporter CLI at `<skill-install-path>/linear-parallel-subagents/scripts/report.js` that writes to the state file atomically (with a lock, safe under parallel subagents). You'll bake calls to it into the worker and reviewer prompts in later phases — the exact commands are below in each phase. For convenience, define this shell variable when you set up the workspace and pass it into each subagent's prompt:

```bash
REPORT="node <skill-install-path>/linear-parallel-subagents/scripts/report.js --state <repo-root>/.subagent-state/state.json"
```

**Initialize the state once the plan is approved (end of Phase 1):**

```bash
$REPORT init --parent-id <PARENT-ID> --parent-title "<title>" --parent-branch <parent-branch>
# Then one subtask call per ST-N from the plan:
$REPORT subtask --id ST-1 --title "..." --isolation worktree --branch feat/... --status pending --depends-on ""
```

---

## Phase 1: Decompose the parent ticket

Fetch the parent ticket first. You'll need its description, acceptance criteria, and any linked context. If the user gave a ticket ID, use `Linear:get_issue`. If they pasted the ticket inline, just use that.

Then produce `plan.md` at the repo root (or `docs/plans/<ticket-id>.md` if the repo already has a plans folder). The plan has this shape:

```markdown
# <PARENT-ID>: <Parent title>

Parent branch: `feat/<parent-id>-<slug>`
Parent ticket: <link>

## Subtasks

### ST-1: <Short subtask title>
- **Scope:** <1-2 sentence description of what this subtask does and does not cover>
- **Files likely touched:** <list>
- **Depends on:** <none | ST-N>
- **Isolation:** <worktree | branch | same-branch>
- **Acceptance:** <bullet list of what "done" looks like>

### ST-2: ...
```

A few rules for good decomposition:

- **Aim for 2–6 subtasks.** Fewer than 2 means you didn't need this skill. More than 6 usually means you're over-slicing and the review phase will thrash.
- **Each subtask should be independently verifiable.** If ST-2's success can only be checked by running ST-1's code, collapse them or mark ST-2 as `Depends on: ST-1` explicitly.
- **Call out dependencies early.** The reviewer agent uses these to order merges.
- **Pick isolation per subtask** (see next section). Don't default all of them to worktrees.

Before dispatching anything, show the plan to the user and wait for a green light. Decomposition is the part they should sanity-check — everything after this is mechanical.

---

## Phase 2: Dispatch to subagents

### Choosing isolation per subtask

For each subtask, pick one of three isolation strategies based on what it touches:

- **`worktree`** — use when the subtask is substantial, touches many files, or runs for a long time. Each subagent gets its own working directory via `git worktree add`, and they can all build/test in parallel without clobbering each other. This is the default for anything non-trivial.
- **`branch`** — use when subtasks touch disjoint files and are small enough that running them sequentially in the same checkout is fine. Saves the worktree setup overhead.
- **`same-branch`** — use when a subtask is really a follow-up to another subtask on the same branch (e.g. ST-2 just adds tests for ST-1's code). Rare, but useful when two subtasks must land as one commit series.

When in doubt, prefer `worktree`. The overhead is small and the isolation is free insurance against cross-contamination.

### Setting up worktrees

For every subtask marked `worktree`:

```bash
# From the repo root, on the parent branch
git worktree add ../<repo>-<ST-N> -b feat/<parent-id>-st<N>-<slug>
```

Each subagent gets the path to its worktree and operates only there. The parent branch (`feat/<parent-id>-<slug>`) stays clean and is only touched by the reviewer when merging.

### The subagent prompt

Each worker subagent gets a prompt built from this template. Fill in the braces.

```
You are working on subtask {ST-N} of parent Linear ticket {PARENT-ID}.

Your working directory is: {WORKTREE_PATH}
Your branch is: {BRANCH_NAME}
The parent branch is: {PARENT_BRANCH}

## Your scope
{SCOPE from plan.md}

## Acceptance criteria
{ACCEPTANCE bullets from plan.md}

## Dependencies
{If "Depends on: ST-N" — note the branch name and that it may already be merged to parent; rebase on parent before starting.}
{If "Depends on: none" — start from parent branch HEAD.}

## Progress reporting (required)

You will report progress to the dashboard as you work. Use:

  REPORT="{REPORT_CMD}"

Report at these moments:

1. On start:
   $REPORT update --id {ST-N} --agent {AGENT_NAME} --status running --percent 5 --step "starting"

2. Every time you complete a logical chunk (roughly every 3–5 tool calls or on any meaningful state change). Pick a percent that honestly reflects progress toward the acceptance criteria, not toward your internal todo list:
   $REPORT update --id {ST-N} --percent 35 --step "implementing X" --message "optional short note"

3. After each commit, refresh the files-touched list:
   $REPORT files --id {ST-N} --worktree {WORKTREE_PATH} --base {PARENT_BRANCH}

4. On any error or blocker:
   $REPORT update --id {ST-N} --status blocked --message "what's blocking me"
   $REPORT event --agent {ST-N} --level error --msg "details"

5. When done (tests pass, acceptance met, pushed):
   $REPORT update --id {ST-N} --status review --percent 100 --step "ready for review"

## Constraints
- Stay within your scope. If you find you need to change files outside "Files likely touched," stop and report (status blocked) rather than expanding.
- Commit in logical chunks with conventional commit messages.
- Run the project's lint/typecheck/test before declaring done.
- When done, push your branch and write a summary to {WORKTREE_PATH}/.handoff.md covering: what you changed, any deviations from the plan, test results, and anything the reviewer should look at closely.
- Do NOT merge to the parent branch. That's the reviewer's job.
```

### Spawning the subagents

In Claude Code, spawn these via the Task tool. Spawn subagents for independent subtasks (no unmet dependencies) in parallel. For subtasks that depend on others, hold them until the dependency has been reviewed and merged — then spawn.

---

## Phase 3: Review and merge (orchestrator-reviewer)

The reviewer is a single subagent that runs after worker subagents finish. Its job is to review each completed subtask, merge the good ones to the parent branch in dependency order, and bounce back anything that doesn't meet acceptance.

### The reviewer prompt

```
You are the orchestrator-reviewer for parent Linear ticket {PARENT-ID}.

Parent branch: {PARENT_BRANCH}
Plan file: {PLAN_PATH}

## Your job

1. Read the plan file to understand all subtasks, their acceptance criteria, and their dependencies.
2. Build a merge order using a topological sort of dependencies. Ties broken by ST number.
3. For each subtask in that order:
   a. Report to dashboard: `$REPORT update --id {ST-N} --status review --step "reviewing"`.
   b. Check out its branch and read its .handoff.md.
   c. Diff it against the parent branch. Read the actual diff, not just the summary.
   d. Verify each acceptance bullet from the plan is met.
   e. Run lint / typecheck / tests on that branch.
   f. Decide: merge, request-changes, or escalate-to-human.
   g. Report the decision (see below).

## Dashboard reporting (required)

Use:

  REPORT="{REPORT_CMD}"

On merge:
  $REPORT update --id {ST-N} --status merged --percent 100 --step "merged to parent"
  $REPORT event --agent reviewer --msg "merged {ST-N} into {PARENT_BRANCH} at <short-sha>"

On request-changes:
  $REPORT update --id {ST-N} --status changes_requested --step "changes requested"
  $REPORT event --agent reviewer --msg "bounced {ST-N}: <one-line reason>"

On escalate:
  $REPORT update --id {ST-N} --status escalated --step "needs human"
  $REPORT event --agent reviewer --level error --msg "escalating {ST-N}: <why>"

## Decision rules

- **Merge** if: acceptance criteria met, tests pass, diff stays within scope, no obvious bugs.
  - Merge strategy: prefer `--no-ff` merge commits so the subtask structure is preserved in history. Use squash only if the subtask branch has noisy WIP commits and the user has asked for clean history.
  - After merging, push the parent branch.
- **Request changes** if: acceptance met in spirit but with fixable issues (missing test, style nit, small bug). Write the issues to the subagent's .handoff.md under a "## Review feedback" section and spawn the same subagent again with a prompt that says "address the review feedback in .handoff.md, then re-hand off."
- **Escalate to human** if: the subagent went out of scope, the approach is wrong, or two subtasks have a merge conflict that isn't mechanical. Stop the pipeline and surface the specific decision to the user.

## Merge conflicts

If a mechanical conflict arises while merging (e.g. two subtasks both touched an import list), resolve it yourself and note the resolution in the merge commit body. If the conflict is semantic — the two subtasks made incompatible design choices — escalate.

## Output

When all subtasks are processed, write a final summary at {PLAN_PATH%.md}-result.md with:
- Which subtasks merged, in what order
- Which got sent back and how many rounds
- Which got escalated and why
- Final state of the parent branch (commit hash)
```

### Important: the reviewer is not a yes-man

The most common failure mode of this pattern is a reviewer that rubber-stamps everything. If you find yourself writing a reviewer prompt that says "verify the subagent did the work" without teeth, rewrite it. The reviewer should be willing to bounce work back. A good signal the prompt is working: in a 4-subtask run, at least one subtask usually gets a "request changes" round.

---

## Phase 4: Close out

Once the reviewer has merged everything to the parent branch:

1. Run the full test suite on the parent branch one more time.
2. Open (or update) the PR for the parent branch. The PR description should be built from the plan file plus the reviewer's result file.
3. Update the Linear parent ticket with a comment summarizing:
   - Which subtasks were carved out (by title, since they don't exist as Linear issues)
   - Any deviations from the original plan
   - Link to the PR
4. Clean up worktrees: `git worktree remove <path>` for each one.

Only comment on Linear, don't change the ticket status — the user moves it to In Review / Done themselves after they've eyeballed the PR.

## Anti-patterns to avoid

- **Creating sub-issues in Linear.** The user explicitly doesn't want this. Plan stays in markdown.
- **Over-decomposing.** 8 subtasks that each touch 20 lines is worse than 3 subtasks that each touch 60. The review overhead eats the parallelism win.
- **Subtasks with circular dependencies.** If ST-1 needs something from ST-2 and vice versa, they're one subtask.
- **Skipping the plan approval step.** Decomposition is where human judgment matters most. Don't dispatch without sign-off.
- **Letting workers merge themselves.** Only the reviewer merges. This is what keeps the parent branch coherent.
- **Reviewer that never bounces work.** See the note above. Rubber-stamp reviewers make this whole pattern pointless.

## Quick reference: the happy path

```
start dashboard on localhost:4477
  → fetch parent ticket
  → write plan.md (2–6 subtasks, dependencies called out)
  → get user approval on plan
  → $REPORT init + $REPORT subtask for each ST-N
  → for each independent subtask: git worktree add + spawn worker subagent
  → workers report progress via $REPORT as they go (dashboard updates live)
  → workers complete, each writes .handoff.md and flips status to "review"
  → spawn orchestrator-reviewer subagent
  → reviewer topo-sorts, merges in order, reports merged/changes_requested/escalated
  → dependent subtasks spawn once their deps are merged
  → reviewer writes result file
  → open PR, comment on parent Linear ticket, remove worktrees
  → stop dashboard server (Ctrl+C)
```

---

## Reference files

- `references/dashboard-state.md` — full schema of `state.json` / `events.jsonl` and the complete reporter CLI reference. Load this when debugging state issues or extending the reporter.
- `dashboard/server.js` — Express server (SSE, file watching).
- `dashboard/public/index.html` — single-file UI.
- `scripts/report.js` — the reporter CLI that workers and the reviewer call.
