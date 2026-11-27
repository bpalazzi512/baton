import { execFile } from 'node:child_process';

/** Produces a short label for a todo, or null if it can't. */
export type Titler = (text: string) => Promise<string | null>;

const SYSTEM_PROMPT =
  'You write short labels for todo items in a coding tool. Reply with ONLY the label: 2-4 words and ' +
  'at most 26 characters, imperative, no trailing period, no quotes, no "Label:" or similar prefix. ' +
  'Prefer the key file or function name.';

/** Prefixes small models sometimes put before the label ("Todo label: Fix X", "Title - Fix X"). */
const PREFIX_RE = /^(?:\*\*)?(?:(?:todo|thread|short)\s+)?(?:label|title|name)(?:\*\*)?(?:\s*:|\s+[-–—]\s)\s*(?:\*\*)?/i;

/** Texts this short (and single-line) are already a fine label. */
export function needsTitle(text: string, maxLen = 28): boolean {
  return text.includes('\n') || text.trim().length > maxLen;
}

export function cleanTitle(raw: string): string | null {
  const strip = (t: string) => t.trim().replace(/^["'`*]+|["'`*.]+$/g, '').trim();
  const line = strip(strip(raw.trim().split('\n')[0]!).replace(PREFIX_RE, ''));
  if (!line || line.length > 60) return null;
  return line;
}

/**
 * Titler backed by a one-shot `claude -p` call on a small model: no tools, no MCP,
 * no session saved. About 2-3s and a fraction of a cent per todo.
 */
export function claudeTitler(opts: { claudePath?: string; model?: string; timeoutMs?: number; maxConcurrent?: number } = {}): Titler {
  const maxConcurrent = opts.maxConcurrent ?? 2;
  let running = 0;
  const waiting: (() => void)[] = [];
  const acquire = () =>
    running < maxConcurrent ? (running++, Promise.resolve()) : new Promise<void>((r) => waiting.push(() => (running++, r())));
  const release = () => {
    running--;
    waiting.shift()?.();
  };

  return async (text) => {
    await acquire();
    try {
      const args = [
        '-p', '--model', opts.model ?? 'haiku',
        '--tools', '', '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
        '--output-format', 'json', '--system-prompt', SYSTEM_PROMPT, text,
      ];
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(opts.claudePath ?? 'claude', args, { timeout: opts.timeoutMs ?? 30000 }, (err, out) =>
          err ? reject(err) : resolve(out),
        );
      });
      const parsed = JSON.parse(stdout);
      return parsed.is_error ? null : cleanTitle(String(parsed.result ?? ''));
    } catch {
      return null;
    } finally {
      release();
    }
  };
}
