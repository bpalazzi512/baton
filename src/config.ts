import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoDataDir } from './paths.ts';

/** Per-repo setup that prepares a fresh worktree before the thread's first turn. */
export interface WorktreeSetup {
  /** Paths or globs (`*`, `?` within a path segment), relative to the repo root, copied into the worktree. */
  copy?: string[];
  /** Paths symlinked from the main checkout (fast, but shared by every thread). */
  symlink?: string[];
  /** Shell commands run in order inside the worktree. */
  run?: string[];
  timeoutSec?: number;
}

export interface RepoConfig {
  worktreeSetup?: WorktreeSetup;
  maxRunningThreads?: number;
}

export interface LoadedConfig {
  config: RepoConfig;
  /** Files the config came from, lowest priority first. */
  sources: string[];
  errors: string[];
}

/** Shared config committed in the repo. */
export const repoConfigPath = (repoRoot: string) => join(repoRoot, '.harness.json');
/** Local-only config; wins over the repo file. */
export const localConfigPath = (repoRoot: string) => join(repoDataDir(repoRoot), 'config.json');

/** Strip // and /* *\/ comments and trailing commas, leaving strings alone (enough JSONC for config files). */
export function stripJsonComments(src: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < src.length) {
    const c = src[i]!;
    if (inString) {
      out += c;
      if (c === '\\') {
        out += src[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
    } else {
      out += c;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function loadRepoConfig(repoRoot: string): LoadedConfig {
  const result: LoadedConfig = { config: {}, sources: [], errors: [] };
  for (const file of [repoConfigPath(repoRoot), localConfigPath(repoRoot)]) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(file, 'utf8')));
      Object.assign(result.config, parsed);
      result.sources.push(file);
    } catch (err: any) {
      result.errors.push(`${file}: ${err.message}`);
    }
  }
  return result;
}
