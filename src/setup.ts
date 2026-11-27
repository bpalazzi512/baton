import { execFile, spawn } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { WorktreeSetup } from './config.ts';

export type SetupLog = (kind: 'tool' | 'tool-error' | 'harness', text: string) => void;

export interface SetupResult {
  ok: boolean;
  /** Last lines of output from the failing step. */
  error?: string;
}

const globToRegExp = (seg: string) =>
  new RegExp('^' + seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]') + '$');

/** Expand a pattern relative to `root`. Supports `*` and `?` inside path segments (no `**`). */
export function expandPattern(root: string, pattern: string): string[] {
  const segs = pattern.split('/').filter((s) => s && s !== '.');
  let paths = [''];
  for (const seg of segs) {
    const next: string[] = [];
    for (const base of paths) {
      if (!/[*?]/.test(seg)) {
        const p = base ? `${base}/${seg}` : seg;
        if (existsSync(join(root, p))) next.push(p);
        continue;
      }
      let entries: string[] = [];
      try {
        entries = readdirSync(join(root, base));
      } catch {
        continue;
      }
      const re = globToRegExp(seg);
      for (const e of entries) if (re.test(e)) next.push(base ? `${base}/${e}` : e);
    }
    paths = next;
  }
  return paths.filter(Boolean).sort();
}

function runCommand(cmd: string, cwd: string, timeoutMs: number): Promise<{ ok: boolean; output: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn('/bin/sh', ['-c', cmd], { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const onData = (d: Buffer) => {
      output = (output + d.toString()).slice(-8000);
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
    }, timeoutMs);
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && !timedOut, output, timedOut });
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ ok: false, output: err.message, timedOut: false });
    });
  });
}

const tail = (s: string, n = 4) => s.trim().split('\n').slice(-n).join('\n');
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Copy, then symlink, then run, logging each step like a tool call. Stops at the first failure. */
export async function runWorktreeSetup(setup: WorktreeSetup, repoRoot: string, worktree: string, log: SetupLog): Promise<SetupResult> {
  for (const pattern of setup.copy ?? []) {
    const matches = expandPattern(repoRoot, pattern);
    if (!matches.length) {
      log('tool', `Setup(copy ${pattern})\nNothing matched in the main checkout; skipped`);
      continue;
    }
    try {
      for (const m of matches) {
        mkdirSync(dirname(join(worktree, m)), { recursive: true });
        cpSync(join(repoRoot, m), join(worktree, m), { recursive: true, force: true });
      }
      log('tool', `Setup(copy ${pattern})\nCopied ${matches.length === 1 ? matches[0] : plural(matches.length, 'path')}`);
    } catch (err: any) {
      log('tool-error', `Setup(copy ${pattern})\n${err.message}`);
      return { ok: false, error: err.message };
    }
  }
  for (const p of setup.symlink ?? []) {
    const src = join(repoRoot, p);
    const dest = join(worktree, p);
    if (!existsSync(src)) {
      log('tool', `Setup(symlink ${p})\nNot found in the main checkout; skipped`);
      continue;
    }
    let destExists = false;
    try {
      lstatSync(dest);
      destExists = true;
    } catch {}
    if (destExists) {
      log('tool', `Setup(symlink ${p})\nAlready exists in the worktree; skipped`);
      continue;
    }
    try {
      mkdirSync(dirname(dest), { recursive: true });
      symlinkSync(src, dest);
      log('tool', `Setup(symlink ${p})\nLinked to ${relative(worktree, src)}`);
    } catch (err: any) {
      log('tool-error', `Setup(symlink ${p})\n${err.message}`);
      return { ok: false, error: err.message };
    }
  }
  const timeoutMs = (setup.timeoutSec ?? 300) * 1000;
  for (const cmd of setup.run ?? []) {
    const started = Date.now();
    const res = await runCommand(cmd, worktree, timeoutMs);
    const secs = Math.round((Date.now() - started) / 1000);
    if (!res.ok) {
      const why = res.timedOut ? `timed out after ${Math.round(timeoutMs / 1000)}s` : `failed after ${secs}s`;
      const error = `${why}${res.output.trim() ? `\n${tail(res.output)}` : ''}`;
      log('tool-error', `Setup(${cmd})\n${error}`);
      return { ok: false, error };
    }
    log('tool', `Setup(${cmd})\nDone in ${secs}s`);
  }
  return { ok: true };
}

function isIgnored(repoRoot: string, path: string): Promise<boolean> {
  return new Promise((resolve) => execFile('git', ['check-ignore', '-q', path], { cwd: repoRoot }, (err) => resolve(!err)));
}

/**
 * Suggest a setup for a repo that has none: gitignored files a fresh worktree would lack
 * (.env files, installed dependencies, virtualenvs). Returns null if nothing looks needed.
 */
export async function suggestSetup(repoRoot: string): Promise<{ setup: WorktreeSetup; reasons: string[] } | null> {
  const has = (p: string) => existsSync(join(repoRoot, p));
  const setup: WorktreeSetup = {};
  const reasons: string[] = [];

  const envFiles = expandPattern(repoRoot, '.env*').filter((p) => !p.endsWith('.example') && !p.endsWith('.sample'));
  const ignoredEnv: string[] = [];
  for (const f of envFiles) if (await isIgnored(repoRoot, f)) ignoredEnv.push(f);
  if (ignoredEnv.length) {
    setup.copy = ignoredEnv.length > 1 ? ['.env*'] : ignoredEnv;
    reasons.push(`${ignoredEnv.join(', ')} ${ignoredEnv.length === 1 ? 'is' : 'are'} gitignored, so new worktrees won't have ${ignoredEnv.length === 1 ? 'it' : 'them'}`);
  }

  if (has('node_modules') && (await isIgnored(repoRoot, 'node_modules'))) {
    const install = has('pnpm-lock.yaml')
      ? 'pnpm install --frozen-lockfile'
      : has('bun.lock') || has('bun.lockb')
        ? 'bun install --frozen-lockfile'
        : has('yarn.lock')
          ? 'yarn install --frozen-lockfile'
          : has('package-lock.json')
            ? 'npm ci'
            : 'npm install';
    setup.run = [...(setup.run ?? []), install];
    reasons.push(`node_modules is gitignored; each worktree installs its own with \`${install}\``);
  }

  for (const venv of ['.venv', 'venv']) {
    if (has(venv) && (await isIgnored(repoRoot, venv))) {
      const cmd = has('uv.lock')
        ? 'uv sync'
        : has('requirements.txt')
          ? `python3 -m venv ${venv} && ${venv}/bin/pip install -q -r requirements.txt`
          : null;
      if (cmd) {
        setup.run = [...(setup.run ?? []), cmd];
        reasons.push(`${venv} is gitignored; each worktree builds its own with \`${cmd}\``);
      } else {
        reasons.push(`${venv} is gitignored and there is no lockfile to rebuild it from; add a setup command yourself`);
      }
      break;
    }
  }
  return reasons.length ? { setup, reasons } : null;
}
