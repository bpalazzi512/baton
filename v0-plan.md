# Custom Harness: V0 Plan

A terminal UI (Ink) that runs several Claude Code sessions in parallel, one per git worktree, with a master agent routing new ideas into threads. It uses the Claude Code CLI you're logged into, not the API.

## Decisions so far

| # | Topic | Decision |
|---|---|---|
| 1 | IDE | Configurable editor command (`code`, `cursor`, …), default `code` |
| 2 | Review | Diff review is the default review action. Opening the worktree in its own window is a second key. The main window is never touched. |
| 3 | Landing work | Local squash merge into `main` |
| 4 | Conflicts | The thread's own session resolves them, then you approve again |
| 5 | Propagation | In V0: after each merge, the master decides per running thread whether to sync now or leave it alone |
| 6 | Master actions | A local MCP server hosted by the harness |
| 7 | Todos | Owned by the harness, shown in the sidebar, fed to the thread one at a time |
| 12 | Repos | One repo per launch |
| 13 | Restarts | State is saved. On relaunch, threads come back paused and resume with `--resume <session-id>` |
| 14 | Keys | As proposed (see Keys below) |
| 15 | Parallelism | Configurable cap, default 5 running threads. Threads over the cap wait in a queue. |
| 16 | Merge confirmation | `m` never merges directly: it opens a confirmation panel, and only `y` proceeds |
| 17 | Integration | Merging isn't only conflict-free git. The master checks whether the thread's work needs connecting to other threads' work (e.g. a frontend to a new backend API) and can require an integration pass before the merge |
| 18 | Needs you | A "needs you" flag on any thread that's waiting on you, shown in the sidebar and counted in the header |
| 19 | Terminal handoff | `t` hands a thread's session to a real `claude --resume` in a new terminal window; the harness takes it back when that exits |
| 20 | Worktree setup | New worktrees only contain tracked files. A per-repo setup step copies/symlinks gitignored files (`.env`, `node_modules`) and runs install commands before the thread's first turn |

## Architecture

```
┌────────────────────────── harness (Node + TypeScript, one process) ─────────────────────────┐
│  Ink UI ── Store (threads, todos, statuses) ── persisted to state.json                      │
│               │                                                                             │
│     SessionRunner ×N ── spawns `claude -p` (stream-json in/out), cwd = thread worktree      │
│     MasterRunner  ×1 ── spawns `claude -p`, cwd = repo root, --mcp-config → harness MCP     │
│     MCP server (HTTP on localhost) ── tools mutate the Store                                │
│     GitOps ── worktree create/remove, commit, rebase, squash, fast-forward main             │
│     EditorOps ── open diff / open window via the configured editor CLI                      │
└─────────────────────────────────────────────────────────────────────────────────────────────┘
```

### Talking to Claude Code (SessionRunner)
- Each thread is a long-lived process:
  `claude -p --input-format stream-json --output-format stream-json --verbose --permission-mode bypassPermissions --strict-mcp-config --session-id <uuid> --append-system-prompt <thread rules>`
  with `cwd` set to the thread's worktree.
- User turns are written to stdin as JSON lines. Events are parsed from stdout and appended to the thread's transcript.
- The harness generates the session UUID and saves it *before* spawning (`--session-id`). `system/init` is sent again on every turn, so it doesn't mark a session start.
- The harness holds queued messages and sends them only at turn boundaries, which keeps todo/follow-up order under its control. "Stop now" uses the stream-json interrupt (`control_request` with subtype `interrupt`).
- A `result` event marks the end of a turn. The harness then commits a checkpoint (`todo: <text>`), marks the todo done, and sends the next one.
- On a crash or relaunch, the process is respawned with `--resume <session_id>`.
- Rate-limit and error results put the thread into `error` (or `rate-limited`) instead of retrying in a loop. `rate_limit_event` reports the 5-hour and 7-day utilization, shown in the header. When its status isn't `allowed`, no new threads start.

### Master
- A Claude session at the repo root, started with `--strict-mcp-config` and the harness server passed inline in `--mcp-config`. Its tools are limited to `Read`, `Grep`, `Glob` and the harness MCP tools, so it can look at the code but can't edit it.
- MCP tools:
  - `list_threads()`: id, title, goal, status, todos, changed files
  - `create_thread(title, goal, todos[])`: `title` is a short AI name (2–4 words) that becomes the branch and worktree name (`harness/<slug>`), so threads are never named after the first words of a message. Until the master exists, the harness gets this name from a one-shot Haiku summary before creating the worktree, falling back to the first words only if naming fails or takes over 15s.
  - `add_todo(thread_id, text)`: appended to the end of the list
  - `queue_followup(thread_id, text)`: runs right after the current turn
  - `sync_thread(thread_id)`: puts a "sync with main" step at the front of the thread's queue
  - `link_threads(a, b, reason)`: records that two threads' work must connect (e.g. frontend ↔ backend). The master calls it when it creates related threads, or when it notices the overlap later. Links show in the sidebar and feed the integration check.
  - `integration_verdict(thread_id, needed, reason, todos[], with_threads[])`: the master's answer to an integration check (see below)
- Every message routed to the master starts with a snapshot of the current threads (id, title, goal, status, todos). In the spike the master skipped `list_threads` and created a duplicate thread. Its system prompt also says to prefer `add_todo` when an idea overlaps an existing thread.
- Routing: anything typed while no thread is targeted goes to the master. The master decides between a new thread and an existing one, for example when the idea is blocked by a todo already in a thread. Targeting a thread with Enter skips the master; this is the "explicitly specified" case from the original notes.

### Thread lifecycle
`queued → running → idle (todos empty) → reviewing → merging → merged`
Side states: `setting-up` (worktree setup running, before the first turn), `conflict` (the thread is resolving it), `paused` (after a relaunch), `error` / `rate-limited`, `in-terminal` (handed off with `t`, see below).

### Needs you
A flag computed from thread state, separate from the lifecycle above. It's on, with a short reason, whenever the thread can't move forward without you:
| Reason | When |
|---|---|
| question | Claude asked via `AskUserQuestion` (the turn is paused until you answer in the question panel), or a turn ended with a plain-text question (the queue waits; your next message is the reply) |
| ready for review | All todos done and the thread is idle |
| turn failed | A turn ended in an error, or the process crashed |
| interrupted | You interrupted it and the queue is paused |
| integration decision | The master's integration verdict is waiting on `i` / `y` |
| paused | Restored after a relaunch and waiting for `r` |

It does *not* fire for running, queued or rate-limited threads, since nothing you do helps them.
- **Sidebar:** an orange `●` and the reason (e.g. `● review`) on the thread's row. Threads that need you sort to the top of their group, so they don't hide below busy ones.
- **Header:** "2 need you" next to the rate-limit numbers.
- **Alert:** when a thread starts needing you, the harness rings the terminal bell once. A macOS notification (`osascript -e 'display notification …'`) is an option in config, off by default.
- `n` jumps to the next thread that needs you.

### Terminal handoff (`t`)
For debugging or steering a thread by hand, `t` opens its session as a real, interactive Claude Code in a new terminal window:
1. If the thread is running, `t` refuses ("wait for the turn to finish, or `i` first"). Two processes must never write the same session at once.
2. The harness stops the thread's headless process and marks the thread `in-terminal`. Its queue is held, and new todos still queue up.
3. It opens a new terminal window running `cd <worktree> && claude --resume <session-id>; <notify harness>`. The terminal command is configurable (`terminal` in config, default macOS Terminal via `osascript`; iTerm and Ghostty templates provided).
4. The interactive session uses your normal permission settings, not the threads' bypassed permissions, so it asks before running commands as usual.
5. When you exit that Claude Code, the wrapper writes a marker file the harness watches. The harness takes the thread back: it checkpoint-commits anything changed in the terminal (`terminal: manual session`), logs "returned from terminal" in the transcript, and respawns headless with `--resume` on the next turn.
- **Questions (built in the single-thread version):** threads run with `--permission-prompt-tool stdio`, which makes `AskUserQuestion` available headless. The question arrives as a `can_use_tool` control_request, the turn blocks, and the harness answers with `updatedInput.answers`. The panel replaces the input box with numbered options, descriptions, "Type something else…", multi-select, and Ctrl-X to decline.
- *Spike item:* check that an interactive `claude --resume` keeps the same session ID (it shouldn't fork), and that the headless session picks up the turns made in the terminal.

## Git flow

- **Worktrees** live outside the repo, at `~/.custom-harness/<repo>-<hash>/worktrees/<slug>`, on branch `harness/<slug>` taken from `main`. Keeping them outside stops the main editor window and the master's searches from seeing duplicate files.
- **Worktree setup:** a fresh worktree has only tracked files, so gitignored things a project needs to run (`node_modules`, `.env`, local config, build output) are missing. Each repo can declare a setup step that runs once, right after the worktree is created and before the thread's first turn:
  ```jsonc
  // .harness.json in the repo root (commit it to share with the team), or
  // ~/.custom-harness/<repo>-<hash>/config.json (local only; wins if both exist)
  {
    "worktreeSetup": {
      "copy": [".env", ".env.local", "config/*.local.json"],  // globs, from the main checkout
      "symlink": [],                                           // e.g. ["node_modules"]: fast, but shared
      "run": ["pnpm install --frozen-lockfile"],               // in order, in the worktree
      "timeoutSec": 300
    }
  }
  ```
  - **Order:** copy, then symlink, then run. Copies come from the repo root as it is right now, so a changed `.env` reaches new threads.
  - **Status:** the thread shows `setting-up` with a spinner. Command output goes into the transcript, collapsed to one line per command (`⏺ Setup(pnpm install)` / `⎿ done in 14s`), and expands like a todo.
  - **Failures:** if a command fails or times out, the thread doesn't start. It gets the needs-you flag (`● setup failed`) with the output's last lines. You can fix the config and retry with `r`, or press `s` to skip setup and start anyway.
  - **Symlink trade-off:** symlinking `node_modules` is instant and uses no disk, but every thread shares it, so a thread that adds a dependency changes it for all of them. Copying or installing per worktree is isolated but slower. With pnpm or bun a per-worktree install is fast thanks to their shared cache, so that's the suggested default for JS repos.
  - **First-run hint:** if a repo has no setup configured but its root has gitignored files that look needed (`.env*`, `node_modules`, `venv`/`.venv`), the first thread shows a one-time hint offering a suggested config, which you accept, edit or dismiss. Nothing is copied or run without config.
  - **Secrets:** copied `.env` files land in the worktree folder under `~/.custom-harness/`, outside the repo. They're removed with the worktree when the thread is merged or discarded.
- **Checkpoints:** the harness commits after each finished todo, so there's always a clean point to rebase from.
- **Review (`d`, the default):** soft-reset the thread branch to its merge-base with `main`, so the whole change is staged as one diff against `main`. Then open the worktree in a new window of the configured editor and write a review request to `~/.custom-harness/review-requests/`. A tiny companion extension (VS Code and Cursor) sees the request for its workspace folder and runs `git.viewStagedChanges` to open the multi-file diff. The editor CLIs can't run commands themselves, which the spike confirmed. Without the extension, the window just opens.
- **Open window (`o`):** `<editor> -n <worktree>` with nothing else.
- **Merge (`m`), a squash, always confirmed:** `m` never merges directly. It opens a confirmation panel showing:
  - the thread's title and branch, and the commit message the squash will use
  - its todos, and any that are still pending, failed or interrupted, flagged in red
  - the diffstat against `main` (files changed, +/−)
  - warnings: the root checkout isn't on `main`, or has uncommitted changes that overlap the thread's files
  
  Only `y` proceeds. Any other key (Esc, `n`, Enter) cancels. If the thread isn't idle, `m` refuses and says why, with no option to force it.
  1. In the worktree, commit anything uncommitted, then squash the branch into one commit (`git reset --soft <merge-base>` + commit with the thread title and its done todos as the message).
  2. `git rebase main`. Squashing first means a conflict only has to be resolved once, not once per checkpoint. On a conflict, the thread gets a follow-up asking Claude to resolve it and run `git rebase --continue` (the one time it may run rebase). Afterwards the harness checks the rebase finished: if so the thread is back to review and you press `m` again (fresh diffstat); if not, it needs you (`● conflict`). Checkpoint commits are skipped while a rebase is in progress.
  3. In the repo root, `git merge --ff-only harness/<slug>`, so main gets exactly that one commit. Blocked up front (never forced) if the root isn't on `main`, or its uncommitted changes overlap the files the merge touches.
  4. Stop the session, remove the worktree (`--force`, for copied files like `.env`) and delete the branch, and drop the thread from the list.
- **Integration check (part of `m`):** before the confirmation panel opens, the harness asks the master: "Thread X is about to merge. Here is its goal, todos and diffstat, plus its linked threads and what merged recently. Does its work need connecting to anything before it lands?" The master can read the code (it has `Read`/`Grep`/`Glob` at the repo root and the thread's worktree path), then answers with `integration_verdict`:
  - **Not needed:** the panel shows "Integration: none needed" with the master's one-line reason, and `y` merges as usual.
  - **Needed:** the panel shows the reason and the proposed integration todos (e.g. "Point the settings page at the new `/api/prefs` endpoint, replacing the mock"). The default action becomes `i`: sync the thread with `main` (so the other side's merged code is present), add the integration todos to the front of its queue, and let it run. When it's idle again, `m` re-runs the check and shows the panel again. `y` is still available but relabeled "merge without integration", so skipping is a deliberate choice.
  - **Other side not merged yet:** if the counterpart thread is still running, the master says so. The panel suggests merging anyway and doing the integration pass on whichever thread merges second, since that one will have both sides after syncing. The harness remembers the pending integration on the link, so when the second thread hits `m`, the check knows to require it.
  
  Integration always happens inside a thread's worktree, never on `main` directly, so it goes through the same review → confirm → merge path as any other work.
- **Propagation:** after each merge, the harness tells the master which commit landed, which files it touched, and what each running thread is doing. The master calls `sync_thread` for each thread that should pick the change up now. Syncing means a rebase onto `main` at the next turn boundary, and conflicts go through the same loop as merges.

## UI

```
┌ Threads ─────────────┐┌ auth-refactor ── running ── todo 2/4 ─────────────────┐
│ ● Master             ││ > Read src/auth/session.ts                            │
│ ▶ auth-refactor  2/4 ││ > Edit src/auth/session.ts (+12 −4)                   │
│ ✓ fix-typo       idle││ Assistant: Swapped the token store to…               │
│ ⏸ search-index   0/3 ││                                                       │
│ … queued-thing       ││                                                       │
├──────────────────────┤│                                                       │
│ Todos (auth-refactor)││                                                       │
│ ✓ split session      ││                                                       │
│ ▶ move token store   ││                                                       │
│ ○ add tests          ││                                                       │
└──────────────────────┘└───────────────────────────────────────────────────────┘
 [→ auth-refactor · TODO] ▏type here…                    (Tab: todo/follow-up)
```
- Tool calls are shown on one condensed line each, and assistant text in full.
- The input's color and label show where your message goes: Master, or thread + mode.
- The input box mirrors Claude Code's: it wraps and grows (up to a third of the screen), with a `> ` prompt and a dim placeholder. Editing: ←/→, Option/Ctrl+←/→ (word), Home/End or Ctrl-A/E, Backspace, Ctrl-D, Option+Backspace or Ctrl-W (word), Ctrl-U/K (to line start/end). Newline: `\` + Enter, or Shift/Option+Enter where the terminal reports it. ↑/↓ move between lines, then step through input history (per repo, kept across restarts in `input-history.jsonl`).

### Keys
| Key | Action |
|---|---|
| Esc | Leave the input, so the arrow keys move through the sidebar |
| ↑/↓ | Select a thread |
| Enter | Target the selected thread with the input. Enter on Master returns to master routing. |
| Tab | Cycle input mode while a thread is targeted: todo (end of queue) → follow-up (after the current turn, ahead of todos) → now (interrupts the current turn and runs immediately; the queue continues after). |
| d | Review the diff (default review) |
| o | Open the worktree in a new editor window |
| m | Open the merge confirmation (shows diffstat, todos, warnings). `y` merges; any other key cancels. |
| i | Interrupt the thread's current turn |
| n | Jump to the next thread that needs you |
| t | Hand the thread's session to an interactive `claude --resume` in a new terminal window |
| r | Resume a paused thread, or retry a failed worktree setup |
| s | Skip a failed worktree setup and start the thread anyway |
| x | Discard the thread (asks to confirm, then removes the worktree and branch) |
| q / Ctrl-C | Quit. State is saved and sessions stop cleanly. |

## Persistence
- The state file is `~/.custom-harness/<repo>-<hash>/state.json`. It holds threads, todos, statuses, session ids, the master's session id and the thread queue, and is written on every change.
- Transcripts aren't stored. Claude Code already keeps sessions on disk, so `--resume` brings the context back. The UI shows "resumed" plus new events.
- On relaunch, every thread that was `running` comes back `paused` and waits for `r`. Everything else keeps its state.

## Config (`~/.custom-harness/config.json`, overridable per repo)
`editor` (default `code`), `terminal` (command template for the `t` handoff, default macOS Terminal), `notify` (macOS notifications when a thread needs you, default off), `maxRunningThreads` (default 5), `mainBranch` (default `main`), `claudePath`, `threadSystemPrompt`. Per-repo settings (`worktreeSetup`) can also live in `.harness.json` at the repo root.

## Milestones
0. ~~**Spike**~~ done. See `spike/FINDINGS.md`.
1. ~~**One thread end to end:**~~ done. Worktree, SessionRunner, todo/follow-up queue, checkpoint commits, minimal Ink view. Run with `bin/harness` inside a repo.
2. ~~**Many threads:**~~ done. Thread list with a Master row (typing there starts a new thread; the selected row is where you type), ↑/↓ threads and → / ← into todos, a running-thread cap with fair queueing, the needs-you flag (sidebar badge, header count, bell, `n`), non-blocking thread creation, and worktree setup (`.harness.json`, `setting-up`, `r`/`s`, one-time hint).
3. ~~**Finish threads:**~~ done. `m` → merge confirmation panel (commit message, todos with unfinished ones flagged, diffstat, warnings/blockers) → `y` squashes, rebases onto the base branch (conflicts go back to the thread, then `m` again), fast-forwards the base in the main checkout, removes the worktree and branch. `x` → discard confirmation → removes them without merging. The master's integration check and post-merge syncing stay in milestone 7.
4. **Master:** MCP server, MasterRunner, routing input through the master. (Moved ahead of persistence so the ideas → master → threads flow is usable sooner.)
5. **Persistence and handoff:** state.json, paused-on-relaunch, `--resume`, and the `t` terminal handoff, which reuses the same resume path.
6. **Review:** `d` / `o`, the companion editor extension.
7. **Propagation and integration:** the master's post-merge sync decision, `sync_thread`, `link_threads`, and the integration check inside `m`.

## Backlog (not yet scheduled)
- [ ] **Always-visible "how to run it" per thread.** Each thread keeps its current running/verify instructions (where it lives: `cd <worktree>`, branch, and the commands to run or test the work) somewhere you can always see them, instead of scrolling the transcript for the last time Claude explained it. Options: a section just below the selected thread in the sidebar, or a panel toggled with a key. Open question: where the instructions come from (ask the thread to keep a short "how to run" note up to date after each todo, or extract it from its latest reply).

## Out of V0
Multiple repos, pushing or opening PRs, sandboxing beyond worktrees, threads creating their own sub-threads, cost and usage tracking, searching transcripts.

## Risks / open items
- **Bypassed permissions:** threads can run any command, and the worktree isn't a sandbox. That's acceptable for V0 on your own machine, but it's worth noting.
- **Shared rate limits:** 5 threads plus the master all draw on one subscription, so a rate limit pauses threads instead of erroring them out.
- **stream-json is an unofficial interface:** the event shapes are recorded in `spike/FINDINGS.md`. Parse defensively and ignore unknown event types, since the CLI can change between versions.
- **Integration check latency and cost:** it adds one master turn (a few seconds of reading) to every `m`. If that's annoying for small threads, the master can short-circuit with "no linked threads, nothing recently merged that this touches".
- **Diff review:** not yet tested is whether `git.viewStagedChanges` opens the multi-diff editor for a worktree.
