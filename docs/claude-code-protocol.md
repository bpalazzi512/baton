# Driving Claude Code headlessly: findings

Claude Code 2.1.331, Node 22, VS Code 1.115.0, Cursor 2.5.26. From two throwaway spike scripts (kept out of the repo) run on 2026-11-24.

## Works as planned
- **Long-lived stream-json session.** Spawned with `claude -p --input-format stream-json --output-format stream-json --verbose`. Each stdin line `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"..."}]}}` is one turn, and the process stays alive between turns.
- **The harness can choose the session ID.** `--session-id <uuid>` is used as-is, so the ID can be saved *before* the process starts, with no race on the init event.
- **Resume.** After killing the process, `--resume <uuid>` brought back the context (it remembered the codeword) with the same session ID.
- **Bypassed permissions.** With `--permission-mode bypassPermissions`, Write ran with no prompt.
- **Harness-hosted MCP server.** A stateless Streamable HTTP server on `127.0.0.1:<random port>`, passed inline as JSON with `--mcp-config '{...}'`, showed as `connected`, and the master called its tools.
- **Interrupt.** The stdin line `{"type":"control_request","request_id":"<uuid>","request":{"subtype":"interrupt"}}` produced a `control_response` with subtype `success`. The turn ended with `result` subtype `error_during_execution` and `terminal_reason: "aborted_streaming"`, and the session stayed usable.

## Event stream (what the parser has to handle)
| type / subtype | Notes |
|---|---|
| `system/init` | **Sent again on every turn**, not just at startup. Includes `session_id`, `model`, `permissionMode` and `mcp_servers[].status`. |
| `system/thinking_tokens` | Progress count. Useful for a "thinking…" indicator. |
| `assistant` | `message.content[]` holds `text`, `thinking` or `tool_use` (`name`, `input`). `parent_tool_use_id` is set inside subagents. |
| `user` | `tool_result` blocks, matched by `tool_use_id`. |
| `rate_limit_event` | `rate_limit_info.status` plus `unifiedWindows.five_hour/seven_day.utilization` (0–1) and `resetsAt`. |
| `control_response` | Reply to a control_request. |
| `result` | End of the turn. `subtype` (`success` / `error_during_execution`), `result` text, `terminal_reason`, `stop_reason`, `total_cost_usd`, `usage`, `permission_denials`, `queued_turn_count`. |

## Surprises → plan changes
1. **Without `--strict-mcp-config`, threads load your claude.ai connectors** (Gmail, Drive, Docs and others showed in `init`). Threads and the master get `--strict-mcp-config`.
2. **The master skipped `list_threads`.** It created a new thread for "also move cookie parsing" instead of adding a todo to the existing session-split thread. Fix: the harness prepends a snapshot of the current threads (id, title, goal, todos, status) to every message it routes to the master, and the system prompt says to prefer `add_todo` when an idea overlaps an existing thread.
3. **A message sent mid-turn is queued by the CLI** and runs as its own turn after the current one, with a separate `result`. The harness still holds messages itself and sends them at turn boundaries, so it controls todo vs follow-up order. Interrupt is available for "stop now".
4. **Multi-file diff.** Neither `code` nor `cursor` can run an editor command from its CLI. `--diff` only compares two files. Both git extensions include `git.viewStagedChanges` and `git.openAllChanges`. Plan: a tiny companion extension (works in both VS Code and Cursor). On activation, and by watching `~/.baton/review-requests/`, it picks up requests for its own workspace folder and runs `git.viewStagedChanges`. If the extension isn't installed, the review just opens the window. *Not tested yet: whether `git.viewStagedChanges` opens the multi-diff editor for a worktree.*

## Cost of this spike
About $0.03 on Haiku (the CLI's `total_cost_usd`). Utilization of the 5-hour window was 2%.
