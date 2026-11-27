import { render } from 'ink';
import { repoRoot as findRepoRoot, resolveMainBranch } from './git.ts';
import { claudeTitler } from './titles.ts';
import { App } from './ui/App.tsx';

const ENTER_ALT_SCREEN = '\x1b[?1049h';
const LEAVE_ALT_SCREEN = '\x1b[?1049l';
const CLEAR_SCREEN = '\x1b[2J\x1b[3J\x1b[H';
const SHOW_CURSOR = '\x1b[?25h';

/**
 * Run full-screen in the terminal's alternate buffer (like vim/htop): the UI owns the whole window,
 * and your scrollback is restored untouched on exit. Returns a function that restores the terminal.
 */
function enterAlternateScreen(): () => void {
  const out = process.stdout;
  if (!out.isTTY || process.env.HARNESS_NO_ALT_SCREEN) return () => {};
  out.write(ENTER_ALT_SCREEN + CLEAR_SCREEN);
  // Resizing (including zooming in/out) reflows the terminal; wipe the old frame so none of it is left
  // behind. Registered before Ink's own resize handler, so Ink redraws onto a clean screen.
  const onResize = () => out.write(CLEAR_SCREEN);
  out.on('resize', onResize);
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    out.off('resize', onResize);
    out.write(SHOW_CURSOR + LEAVE_ALT_SCREEN);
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
  return restore;
}

async function main() {
  let root: string;
  try {
    root = await findRepoRoot(process.cwd());
  } catch {
    console.error('custom-harness: run this inside a git repository.');
    process.exit(1);
  }
  const baseBranch = await resolveMainBranch(root, process.env.HARNESS_MAIN_BRANCH ?? 'main');
  const claudePath = process.env.HARNESS_CLAUDE_PATH;
  const sessionOpts = {
    model: process.env.HARNESS_MODEL,
    claudePath,
    titler: process.env.HARNESS_NO_TITLES ? undefined : claudeTitler({ claudePath, model: process.env.HARNESS_TITLE_MODEL }),
  };
  const restoreScreen = enterAlternateScreen();
  const maxRunning = process.env.HARNESS_MAX_THREADS ? Number(process.env.HARNESS_MAX_THREADS) : undefined;
  const app = render(<App repoRoot={root} baseBranch={baseBranch} sessionOpts={sessionOpts} maxRunning={maxRunning} />, { exitOnCtrlC: false });
  try {
    await app.waitUntilExit();
  } finally {
    restoreScreen();
  }
}

void main();
