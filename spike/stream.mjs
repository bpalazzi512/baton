// Spike: drive `claude -p` over stream-json. Two turns, kill, resume, one more turn.
// Usage: node spike/stream.mjs <cwd> <logfile>
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { appendFileSync, writeFileSync } from 'node:fs';

const [cwd, logFile] = process.argv.slice(2);
writeFileSync(logFile, '');
const log = (tag, obj) => appendFileSync(logFile, JSON.stringify({ tag, t: Date.now(), ...obj }) + '\n');

function start(extraArgs) {
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--permission-mode', 'bypassPermissions',
    '--model', 'haiku',
    '--append-system-prompt', 'You are a harness thread. Do not commit; the harness handles commits.',
    ...extraArgs,
  ];
  const proc = spawn('claude', args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const waiters = [];
  let sessionId = null;
  createInterface({ input: proc.stdout }).on('line', (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { log('nonjson', { line }); return; }
    log('event', { ev });
    if (ev.session_id) sessionId = ev.session_id;
    if (ev.type === 'result') waiters.shift()?.(ev);
  });
  proc.stderr.on('data', (d) => log('stderr', { text: d.toString() }));
  proc.on('exit', (code, signal) => log('exit', { code, signal }));
  const send = (text) => new Promise((resolve) => {
    waiters.push(resolve);
    const msg = { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } };
    log('send', { msg });
    proc.stdin.write(JSON.stringify(msg) + '\n');
  });
  return { proc, send, get sessionId() { return sessionId; } };
}

const summarize = (r) => ({ subtype: r.subtype, is_error: r.is_error, result: r.result, cost: r.total_cost_usd, turns: r.num_turns, session: r.session_id });

const myId = randomUUID();
console.log('assigned session id', myId);
const a = start(['--session-id', myId]);
let r = await a.send('Remember the codeword PINEAPPLE-42. Reply with just "ok".');
console.log('turn1', summarize(r));
r = await a.send('Create a file named hello.txt containing "hi from thread", then reply "done".');
console.log('turn2', summarize(r));
console.log('session id seen', a.sessionId, 'matches assigned:', a.sessionId === myId);
a.proc.kill('SIGTERM');
await new Promise((res) => a.proc.on('exit', res));

const b = start(['--resume', myId]);
r = await b.send('What was the codeword? Reply with just the codeword.');
console.log('turn3 (resumed)', summarize(r));
console.log('resumed session id', b.sessionId, 'same:', b.sessionId === myId);
b.proc.stdin.end();
await new Promise((res) => b.proc.on('exit', res));
console.log('log at', logFile);
