import { spawn } from 'node:child_process';

/** Clipboard commands to try, in order, for this platform. */
function commands(): [string, string[]][] {
  if (process.platform === 'darwin') return [['pbcopy', []]];
  if (process.platform === 'win32') return [['clip', []]];
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

function pipeTo(cmd: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
    } catch {
      return resolve(false);
    }
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
    child.stdin.end(text);
  });
}

/** OSC 52: asks the terminal itself to set the clipboard (works over ssh in most modern terminals). */
export function osc52(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, 'utf8').toString('base64')}\x07`;
}

/**
 * Copy `text` to the system clipboard. Tries the platform's clipboard command first, then falls back
 * to OSC 52 on `out`. Resolves to how it was copied, or null if there was no way to.
 */
export async function copyToClipboard(text: string, out: NodeJS.WriteStream | undefined = process.stdout): Promise<'system' | 'terminal' | null> {
  for (const [cmd, args] of commands()) {
    if (await pipeTo(cmd, args, text)) return 'system';
  }
  if (out?.isTTY) {
    out.write(osc52(text));
    return 'terminal';
  }
  return null;
}
