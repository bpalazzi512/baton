import type { DiscardPreview, MergePreview } from '../finish.ts';
import { wrapSegs, type Seg, type StyledLine } from './markdown.ts';

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

function statSegs(p: { stat: { files: number; insertions: number; deletions: number } }): Seg[] {
  return [
    { text: plural(p.stat.files, 'file'), dim: true },
    { text: ' ' },
    { text: `+${p.stat.insertions}`, color: 'green' },
    { text: ' ' },
    { text: `−${p.stat.deletions}`, color: 'red' },
  ];
}

/** Lines for the merge confirmation panel (inside the input box's border). */
export function mergePanelLines(p: MergePreview | undefined, title: string, width: number, running: boolean): StyledLine[] {
  const out: StyledLine[] = [];
  out.push([{ text: '⇢ Merge ', bold: true, color: 'yellow' }, { text: `"${title}"`, bold: true }, { text: p ? ` into ${p.base}` : '', bold: true, color: 'yellow' }]);
  if (!p) {
    out.push([{ text: 'Checking the branch…', dim: true }]);
    return out;
  }
  out.push([
    { text: `${p.branch} · ${plural(p.commitsAhead, 'commit')} → 1 squashed commit · `, dim: true },
    ...statSegs(p),
  ]);
  out.push([]);
  out.push([{ text: 'Commit message', dim: true }]);
  p.commitMessage.split('\n').forEach((line, i) => {
    if (line) out.push(...wrapSegs([{ text: line, bold: i === 0 }], width, [{ text: '  ' }]));
  });
  if (p.unfinished.length) {
    out.push([]);
    out.push([{ text: 'Not done', color: 'red', bold: true }]);
    for (const it of p.unfinished.slice(0, 5)) {
      out.push(...wrapSegs([{ text: `${it.status === 'pending' ? '○' : '✗'} ${(it.title ?? it.text).split('\n')[0]} (${it.status})`, color: 'red' }], width, [{ text: '  ' }]));
    }
  }
  if (p.stat.lines.length) {
    out.push([]);
    for (const l of p.stat.lines.slice(0, 6)) out.push([{ text: '  ' + l.trim(), dim: true }]);
    if (p.stat.lines.length > 6) out.push([{ text: `  … and ${p.stat.lines.length - 6} more`, dim: true }]);
  }
  if (p.warnings.length || p.blockers.length) out.push([]);
  for (const w of p.warnings) out.push(...wrapSegs([{ text: w, color: 'yellow' }], width, [{ text: '! ', color: 'yellow' }], [{ text: '  ' }]));
  for (const b of p.blockers) out.push(...wrapSegs([{ text: b, color: 'red' }], width, [{ text: '✗ ', color: 'red' }], [{ text: '  ' }]));
  out.push([]);
  out.push(
    running
      ? [{ text: 'Merging…', color: 'yellow' }]
      : p.blockers.length
        ? [{ text: "Can't merge yet. Any key closes.", dim: true }]
        : [{ text: 'y', bold: true, color: 'green' }, { text: ' merge · any other key cancels', dim: true }],
  );
  return out;
}

/** Lines for the discard confirmation panel. */
export function discardPanelLines(p: DiscardPreview | undefined, title: string, width: number, running: boolean): StyledLine[] {
  const out: StyledLine[] = [];
  out.push([{ text: '✗ Discard ', bold: true, color: 'red' }, { text: `"${title}"`, bold: true }, { text: '?', bold: true, color: 'red' }]);
  if (!p) {
    out.push([{ text: 'Checking the branch…', dim: true }]);
    return out;
  }
  const lost = p.commitsAhead || p.stat.files
    ? [{ text: 'Deletes its worktree and branch ', dim: true }, { text: p.branch }, { text: `, with ${p.commitsAhead} unmerged commit${p.commitsAhead === 1 ? '' : 's'} (`, dim: true }, ...statSegs(p), { text: ').', dim: true }]
    : [{ text: `Deletes its worktree and branch ${p.branch}. It has no unmerged changes.`, dim: true }];
  out.push(...wrapSegs(lost as Seg[], width));
  if (p.running) out.push(...wrapSegs([{ text: 'It is running a turn; it will be stopped.', color: 'yellow' }], width, [{ text: '! ', color: 'yellow' }], [{ text: '  ' }]));
  out.push([]);
  out.push(running ? [{ text: 'Discarding…', color: 'yellow' }] : [{ text: 'y', bold: true, color: 'red' }, { text: ' discard · any other key cancels', dim: true }]);
  return out;
}
