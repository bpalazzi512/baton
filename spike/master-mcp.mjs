// Spike 2: (a) harness-hosted HTTP MCP server reachable from a `claude -p` session,
// (b) a message written to stdin mid-turn, (c) interrupt via control_request.
// Usage: node spike/master-mcp.mjs <cwd> <logfile>
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const [cwd, logFile] = process.argv.slice(2);
writeFileSync(logFile, '');
const log = (tag, obj) => appendFileSync(logFile, JSON.stringify({ tag, t: Date.now(), ...obj }) + '\n');

// ---- harness state + MCP server ----
const threads = [{ id: 't1', title: 'auth-refactor', status: 'running', todos: ['split session module'] }];
const calls = [];
function buildServer() {
  const s = new McpServer({ name: 'harness', version: '0.0.0' });
  s.registerTool('list_threads', { description: 'List harness threads', inputSchema: {} }, async () => {
    calls.push(['list_threads']);
    return { content: [{ type: 'text', text: JSON.stringify(threads) }] };
  });
  s.registerTool('create_thread', {
    description: 'Create a new thread',
    inputSchema: { title: z.string(), goal: z.string(), todos: z.array(z.string()) },
  }, async (args) => {
    calls.push(['create_thread', args]);
    const t = { id: 't' + (threads.length + 1), status: 'queued', ...args };
    threads.push(t);
    return { content: [{ type: 'text', text: `created ${t.id}` }] };
  });
  s.registerTool('add_todo', {
    description: 'Append a todo to an existing thread',
    inputSchema: { thread_id: z.string(), text: z.string() },
  }, async (args) => {
    calls.push(['add_todo', args]);
    threads.find((t) => t.id === args.thread_id)?.todos.push(args.text);
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return s;
}
const http = createServer(async (req, res) => {
  // Stateless: a fresh server+transport per request.
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => transport.handleRequest(req, res, body ? JSON.parse(body) : undefined));
});
await new Promise((r) => http.listen(0, '127.0.0.1', r));
const port = http.address().port;
const mcpConfig = JSON.stringify({ mcpServers: { harness: { type: 'http', url: `http://127.0.0.1:${port}/mcp` } } });

// ---- session ----
const proc = spawn('claude', [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
  '--model', 'haiku',
  '--mcp-config', mcpConfig, '--strict-mcp-config',
  '--allowedTools', 'mcp__harness__list_threads,mcp__harness__create_thread,mcp__harness__add_todo,Read,Grep,Glob',
  '--append-system-prompt', 'You are the harness master. Route ideas into threads using the harness tools. Never edit files.',
], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
const waiters = [];
const seen = [];
createInterface({ input: proc.stdout }).on('line', (line) => {
  let ev; try { ev = JSON.parse(line); } catch { log('nonjson', { line }); return; }
  log('event', { ev });
  seen.push(ev);
  if (ev.type === 'system' && ev.subtype === 'init') console.log('mcp_servers', JSON.stringify(ev.mcp_servers));
  if (ev.type === 'control_response') console.log('control_response', JSON.stringify(ev).slice(0, 300));
  if (ev.type === 'result') waiters.shift()?.(ev);
});
proc.stderr.on('data', (d) => log('stderr', { text: d.toString() }));
const write = (obj) => { log('send', { obj }); proc.stdin.write(JSON.stringify(obj) + '\n'); };
const user = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const nextResult = () => new Promise((r) => waiters.push(r));
const brief = (r) => ({ subtype: r.subtype, result: r.result?.slice(0, 200), stop: r.stop_reason, term: r.terminal_reason, queued: r.queued_turn_count, idx: r.result_index });

// (a) MCP routing
let p = nextResult();
write(user('New idea: "add rate limiting to the login endpoint". Also: "the session module split should also move cookie parsing". Route both. Then reply with one line saying what you did.'));
console.log('A routing', brief(await p));
console.log('A tool calls', JSON.stringify(calls));

// (b) mid-turn message: send a long task, then a second message shortly after.
const r1 = nextResult(); const r2 = nextResult();
write(user('Count slowly from 1 to 40, one number per line, then say END-ONE.'));
await new Promise((r) => setTimeout(r, 1500));
write(user('Now just say END-TWO.'));
console.log('B first', brief(await r1));
console.log('B second', brief(await r2));

// (c) interrupt mid-turn
const r3 = nextResult();
write(user('Write a 600-word essay about worktrees.'));
await new Promise((r) => setTimeout(r, 2500));
write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } });
console.log('C interrupted', brief(await r3));
const r4 = nextResult();
write(user('Reply with just "alive".'));
console.log('C after', brief(await r4));

proc.stdin.end();
await new Promise((r) => proc.on('exit', r));
http.close();
console.log('threads now', JSON.stringify(threads));
