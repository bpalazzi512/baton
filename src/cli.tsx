import { render } from 'ink';
import { repoRoot as findRepoRoot, resolveMainBranch } from './git.ts';
import { claudeTitler } from './titles.ts';
import { App } from './ui/App.tsx';

// bin/baton runs `tsx --tsconfig <baton>/tsconfig.json`, and tsx exports that as TSX_TSCONFIG_PATH.
// Left set, it reaches every thread's claude and its shell, so any tsx a thread runs (e.g. a repo's
// tests) compiles against baton's tsconfig instead of its own. tsx has already read it by now.
delete process.env.TSX_TSCONFIG_PATH;

const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H';
const SHOW_CURSOR = '\x1b[?25h';
// Report mouse buttons and the wheel (SGR encoding). Without this, terminals turn the wheel into ↑/↓
// in the alternate screen, which moved input history and the thread list instead of the transcript.
const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1000l';

/**
 * Run full-screen in the terminal's alternate buffer (like vim/htop): the UI owns the whole window,
 * and your scrollback is restored untouched on exit. Returns `restore` (gives the terminal back) and
 * `setMouse` (turns mouse capture on or off, e.g. off in full-width mode so the terminal can select text).
 */
function enterAlternateScreen(): { restore: () => void; setMouse: (on: boolean) => void } {
  const out = process.stdout;
  if (!out.isTTY || process.env.BATON_NO_ALT_SCREEN) return { restore: () => {}, setMouse: () => {} };
  const allowMouse = !process.env.BATON_NO_MOUSE;
  let mouse = allowMouse;
  out.write(ENTER_ALT_SCREEN + CLEAR_SCREEN + (mouse ? MOUSE_ON : ''));
  const setMouse = (on: boolean) => {
    const next = on && allowMouse;
    if (next === mouse || restored) return;
    mouse = next;
    out.write(next ? MOUSE_ON : MOUSE_OFF);
  };
  // Resizing (including zooming in/out) reflows the terminal; wipe the old frame so none of it is left
  // behind. Registered before Ink's own resize handler, so Ink redraws onto a clean screen.
  const onResize = () => out.write(CLEAR_SCREEN);
  out.on('resize', onResize);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    out.off('resize', onResize);
    out.write((mouse ? MOUSE_OFF : '') + SHOW_CURSOR + LEAVE_ALT_SCREEN);
  };
  // Always give the terminal back, even on a crash or a kill.
  process.on('exit', restore);
  for (const sig of ['SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      restore();
      process.exit(128 + (sig === 'SIGTERM' ? 15 : 1));
    });
  }
  process.on('uncaughtException', (err) => {
    restore();
    console.error(err);
    process.exit(1);
  });
  return { restore, setMouse };
}

async function main() {
  let root: string;
  try {
    root = await findRepoRoot(process.cwd());
  } catch {
    console.error('baton: run this inside a git repository.');
    process.exit(1);
  }
  const baseBranch = await resolveMainBranch(root, process.env.BATON_MAIN_BRANCH ?? 'main');
  const claudePath = process.env.BATON_CLAUDE_PATH;
  const sessionOpts = {
    model: process.env.BATON_MODEL,
    claudePath,
    titler: process.env.BATON_NO_TITLES ? undefined : claudeTitler({ claudePath, model: process.env.BATON_TITLE_MODEL }),
  };
  const screen = enterAlternateScreen();
  const maxRunning = process.env.BATON_MAX_THREADS ? Number(process.env.BATON_MAX_THREADS) : undefined;
  const app = render(<App repoRoot={root} baseBranch={baseBranch} sessionOpts={sessionOpts} maxRunning={maxRunning} onMouseCapture={screen.setMouse} />, { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    screen.restore();
  }
}

void main();
