#!/usr/bin/env node
// Minimal stand-in for `claude -p --input-format stream-json --output-format stream-json`.
// Commands (the user message text):
//   write <file> <content...>  -> Write tool call creating the file, then "wrote <file>"
//   slow                       -> takes 5s; an interrupt control_request aborts it
//   crash                      -> exits 1 mid-turn
//   fail                       -> result with subtype error_during_execution
//   ask                        -> AskUserQuestion via a can_use_tool control_request; waits for the answer
//   askplain                   -> ends the turn with a plain-text question
//   anything else              -> echoes "echo: <text>"
// Appends its argv as a JSON line to $FAKE_CLAUDE_ARGV_LOG if set.
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_ARGV_LOG) appendFileSync(process.env.FAKE_CLAUDE_ARGV_LOG, JSON.stringify(argv) + '\n');
const flag = (name) => { const i = argv.indexOf(name); return i === -1 ? undefined : argv[i + 1]; };
const sessionId = flag('--session-id') ?? flag('--resume') ?? randomUUID();
const out = (obj) => process.stdout.write(JSON.stringify({ ...obj, session_id: sessionId, uuid: randomUUID() }) + '\n');

let cost = 0;
let turnIndex = 0;
let pendingInterrupt = null;
let pendingPermission = null;
const queue = [];
let busy = false;

const result = (subtype, text, extra = {}) => {
  cost += 0.001;
  out({ type: 'result', subtype, is_error: subtype !== 'success', result: text, total_cost_usd: cost, num_turns: 1, result_index: turnIndex++, terminal_reason: 'completed', ...extra });
};

async function runTurn(text) {
  out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'fake', permissionMode: flag('--permission-mode') });
  out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { five_hour: { utilization: 0.12 }, seven_day: { utilization: 0.03 } } } });
  const [cmd, ...rest] = text.trim().split(/\s+/);
  if (text.includes('rebase --continue')) {
    // The harness's conflict-resolution request: resolve every listed file and finish the rebase,
    // unless FAKE_CLAUDE_NO_RESOLVE is set (to test the unresolved path).
    if (!process.env.FAKE_CLAUDE_NO_RESOLVE) {
      const files = text.split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2));
      for (const f of files) writeFileSync(join(process.cwd(), f), 'resolved\n');
      const g = (...args) => execFileSync('git', args, { cwd: process.cwd(), env: { ...process.env, GIT_EDITOR: 'true' }, stdio: 'pipe' });
      g('add', ...files);
      g('-c', 'core.editor=true', 'rebase', '--continue');
      out({ type: 'assistant', message: { content: [{ type: 'text', text: `resolved ${files.join(', ')}` }] } });
    } else {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'I could not resolve it' }] } });
    }
    result('success', 'conflict turn');
  } else if (cmd === 'write') {
    const [file, ...content] = rest;
    const id = 'toolu_' + randomUUID();
    const path = join(process.cwd(), file);
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Write', input: { file_path: path, content: content.join(' ') } }] } });
    writeFileSync(path, content.join(' ') + '\n');
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `wrote ${file}` }] } });
    result('success', `wrote ${file}`);
  } else if (cmd === 'slow') {
    out({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 10 });
    // `slow <file>` writes a partial file first, like a turn interrupted mid-work.
    if (rest[0]) writeFileSync(join(process.cwd(), rest[0]), 'partial\n');
    const aborted = await new Promise((resolve) => {
      const timer = setTimeout(() => { pendingInterrupt = null; resolve(false); }, 5000);
      pendingInterrupt = () => { clearTimeout(timer); resolve(true); };
    });
    if (aborted) {
      // Mirror the real CLI when interrupted mid tool call: a rejected tool_result, then a result whose
      // terminal_reason is not 'aborted_streaming'.
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_slow', is_error: true, content: "The user doesn't want to proceed with this tool use." }] } });
      result('error_during_execution', undefined, { terminal_reason: 'aborted_tools', stop_reason: 'tool_use' });
    }
    else { out({ type: 'assistant', message: { content: [{ type: 'text', text: 'slow done' }] } }); result('success', 'slow done'); }
  } else if (cmd === 'ask') {
    const toolUseId = 'toolu_' + randomUUID();
    const input = { questions: [{ question: 'Which store?', header: 'Store', multiSelect: false, options: [{ label: 'Redis', description: 'Shared, survives restarts' }, { label: 'Memory', description: 'Simplest' }] }] };
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: toolUseId, name: 'AskUserQuestion', input }] } });
    const requestId = randomUUID();
    const response = await new Promise((resolve) => {
      pendingPermission = { requestId, resolve };
      out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input, tool_use_id: toolUseId, requires_user_interaction: true } });
    });
    if (response?.behavior === 'allow') {
      const answers = response.updatedInput?.answers ?? {};
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, content: 'answered' }] } });
      const text = `answers: ${JSON.stringify(answers)}`;
      out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
      result('success', text);
    } else {
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content: response?.message ?? 'denied' }] } });
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'declined, assuming Memory' }] } });
      result('success', 'declined');
    }
  } else if (cmd === 'askplain') {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'I looked at the options.\n\nShould I use **Redis** or an in-memory store?' }] } });
    result('success', 'question');
  } else if (cmd === 'crash') {
    process.stderr.write('fake crash\n');
    process.exit(1);
  } else if (cmd === 'fail') {
    result('error_during_execution', 'boom');
  } else {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: `echo: ${text}` }] } });
    result('success', `echo: ${text}`);
  }
}

async function drain() {
  if (busy) return;
  busy = true;
  while (queue.length) await runTurn(queue.shift());
  busy = false;
  if (stdinClosed) process.exit(0);
}

let stdinClosed = false;
createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type === 'control_response') {
    if (pendingPermission && msg.response?.request_id === pendingPermission.requestId) {
      const p = pendingPermission;
      pendingPermission = null;
      p.resolve(msg.response.response);
    }
    return;
  }
  if (msg.type === 'control_request') {
    out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });
    if (msg.request?.subtype === 'interrupt') pendingInterrupt?.();
    return;
  }
  if (msg.type === 'user') {
    queue.push(msg.message.content.map((c) => c.text ?? '').join(''));
    void drain();
  }
}).on('close', () => { stdinClosed = true; if (!busy) process.exit(0); });
