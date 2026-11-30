# baton

A terminal UI for running several Claude Code agents in parallel, each on its own git branch and worktree, from one place.

You send ideas; each becomes a **thread**: its own worktree, its own Claude Code session, and a todo list the agent works through one item at a time, with a checkpoint commit after each. You watch them side by side, answer their questions, and merge finished work back with one confirmed keystroke.

baton drives the **Claude Code CLI you're already logged into** (`claude -p` over stream-json), not the API.

> Status: early and moving fast. Built and tested on macOS. The master agent that routes ideas into existing threads is the next milestone; see [`v0-plan.md`](v0-plan.md).

## Requirements

- Node.js 22+
- git
- [Claude Code](https://claude.com/claude-code), installed and logged in (`claude` on your PATH)

## Install

```sh
git clone https://github.com/bpalazzi512/baton.git
cd baton
npm install
npm link        # optional: puts `baton` on your PATH
```

## Use

Run it inside any git repo:

```sh
cd your-repo
baton                       # or: /path/to/baton/bin/baton
BATON_MODEL=haiku baton     # cheaper model while trying it out
BATON_NO_MOUSE=1 baton      # leave the mouse to the terminal (no wheel scrolling, even outside full width)
```

- With **Master** selected, type a task and press Enter: it becomes a new thread (named by a short AI summary) on branch `baton/<name>`, in a worktree under `~/.baton/`.
- Select a thread to type to it. **Tab** cycles how your message is queued: **todo** (end of the list), **follow-up** (right after the current turn), **now** (interrupts and runs immediately).
- When Claude asks a question, an answer panel replaces the input and the thread waits.
- Threads that need you (a question, ready for review, failed, interrupted) get an orange `●` and float to the top.

### Keys

| Where | Key | Action |
|---|---|---|
| Input | Enter / `\`+Enter | Send / newline |
| Input | ↑ ↓ | Move between lines, then input history |
| Input | Tab | todo → follow-up → now |
| Input | `@` | File picker: type to fuzzy-match repo files, ↑ ↓ choose, Tab/Enter insert, Esc close |
| Input | Esc | Go to the thread list |
| Thread list | ↑ ↓ | Select a thread (it's where you type) |
| Thread list | → / ← | Into / out of the thread's todos (Space expands one) |
| Thread list | Enter | Back to typing |
| Thread list | `n` | Next thread that needs you |
| Thread list | `m` | Merge: shows a confirmation; `y` squash-merges into main |
| Thread list | `x` | Discard: shows a confirmation; `y` deletes the worktree and branch |
| Thread list | `i` | Interrupt the current turn |
| Thread list | `c` | Copy Claude's last reply (raw markdown) to the clipboard |
| Thread list | `f` | Full width: hide the sidebar and release the mouse, so a plain drag selects transcript text (PgUp/PgDn still scroll) |
| Anywhere | Mouse wheel / PgUp PgDn | Scroll the selected thread's transcript (switching threads or sending jumps back to the bottom; the wheel is off in full width) |
| Anywhere | Ctrl-C | Quit |

### Merging

`m` squashes the thread's work into one commit, rebases it onto `main`, and fast-forwards `main` in your checkout. If `main` changed the same lines, the thread is asked to resolve the conflict, then you press `m` again. Nothing merges without your `y`.

## Configuration

**`.baton.json`** in your repo root (or `~/.baton/<repo>-<hash>/config.json`, local only):

```jsonc
{
  "maxRunningThreads": 5,
  "worktreeSetup": {
    "copy": [".env"],                        // gitignored files new worktrees need
    "run": ["pnpm install --frozen-lockfile"] // runs in each new worktree first
  }
}
```

**Environment variables:** `BATON_MODEL`, `BATON_MAX_THREADS`, `BATON_MAIN_BRANCH`, `BATON_TITLE_MODEL`, `BATON_NO_TITLES=1`, `BATON_CLAUDE_PATH`, `BATON_HOME` (default `~/.baton`), `BATON_NO_ALT_SCREEN=1`.

## Things to know

- **Threads run with permissions bypassed** so they can work unattended. A worktree is not a sandbox; use it in repos you trust.
- All threads share your Claude subscription's rate limits. The header shows 5-hour and 7-day usage.
- Threads aren't saved yet: quitting drops them from the UI (their worktrees and branches stay on disk).

## Development

```sh
npm test            # unit + UI tests against a fake Claude CLI (free, fast)
npm run typecheck
npx tsx test/e2e-real.tsx   # one real run against Claude Code (costs a little)
```

## License

baton is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. See [`LICENSE`](LICENSE) for the full text.

This program is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
