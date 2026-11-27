import { highlight, supportsLanguage } from 'cli-highlight';
import { marked, type Token, type Tokens } from 'marked';

/** A run of text with one style. `ansi` means `text` already carries ANSI codes (highlighted code). */
export interface Seg {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  dim?: boolean;
  color?: string;
  inverse?: boolean;
  ansi?: boolean;
}
export type StyledLine = Seg[];

type Style = Omit<Seg, 'text' | 'ansi'>;

const INLINE_CODE_COLOR = 'blueBright';
const LINK_COLOR = 'blue';

export function lineText(line: StyledLine): string {
  return line.map((s) => s.text).join('');
}

function unescapeHtml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

// ---------- inline ----------

function inline(tokens: Token[] | undefined, style: Style = {}): Seg[] {
  const out: Seg[] = [];
  for (const t of tokens ?? []) {
    switch (t.type) {
      case 'strong':
        out.push(...inline((t as Tokens.Strong).tokens, { ...style, bold: true }));
        break;
      case 'em':
        out.push(...inline((t as Tokens.Em).tokens, { ...style, italic: true }));
        break;
      case 'del':
        out.push(...inline((t as Tokens.Del).tokens, { ...style, strike: true }));
        break;
      case 'codespan':
        out.push({ ...style, text: unescapeHtml((t as Tokens.Codespan).text), color: INLINE_CODE_COLOR });
        break;
      case 'link': {
        const link = t as Tokens.Link;
        const label = inline(link.tokens, { ...style, color: LINK_COLOR, underline: true });
        out.push(...label);
        const labelText = label.map((s) => s.text).join('');
        if (link.href && link.href !== labelText && !link.href.startsWith('mailto:')) {
          out.push({ ...style, text: ` (${link.href})`, dim: true });
        }
        break;
      }
      case 'image':
        out.push({ ...style, text: `[image: ${(t as Tokens.Image).text || (t as Tokens.Image).href}]`, dim: true });
        break;
      case 'br':
        out.push({ ...style, text: '\n' });
        break;
      case 'text': {
        const tt = t as Tokens.Text;
        if (tt.tokens?.length) out.push(...inline(tt.tokens, style));
        else out.push({ ...style, text: unescapeHtml(tt.text) });
        break;
      }
      case 'escape':
        out.push({ ...style, text: unescapeHtml((t as Tokens.Escape).text) });
        break;
      default:
        out.push({ ...style, text: unescapeHtml((t as any).raw ?? (t as any).text ?? '') });
    }
  }
  return out;
}

// ---------- wrapping ----------

const segWidth = (segs: Seg[]) => segs.reduce((n, s) => n + s.text.length, 0);

/**
 * Word-wrap styled segments to `width`. The first output line starts with `first`,
 * the rest with `rest` (both usually indentation or a list marker).
 */
export function wrapSegs(segs: Seg[], width: number, first: Seg[] = [], rest: Seg[] = first): StyledLine[] {
  const lines: StyledLine[] = [];
  let line: Seg[] = [...first];
  let prefixCount = first.length;
  let len = segWidth(first);
  let lineStart = len;
  let pendingSpace: Seg | null = null;

  const newLine = () => {
    lines.push(line);
    line = [...rest];
    prefixCount = rest.length;
    len = lineStart = segWidth(rest);
    pendingSpace = null;
  };
  const push = (seg: Seg) => {
    // Never merge into prefix segments: callers rely on them staying separate.
    const last = line.length > prefixCount ? line[line.length - 1] : undefined;
    if (last && !last.ansi && sameStyle(last, seg)) last.text += seg.text;
    else line.push({ ...seg });
    len += seg.text.length;
  };

  for (const seg of segs) {
    // Explicit newlines inside a segment (hard breaks) force a new line.
    const parts = seg.text.split('\n');
    parts.forEach((part, pi) => {
      if (pi > 0) newLine();
      for (const piece of part.split(/(\s+)/)) {
        if (!piece) continue;
        if (/^\s+$/.test(piece)) {
          if (len > lineStart) pendingSpace = { ...seg, text: ' ' };
          continue;
        }
        let word = piece;
        const spaceLen = pendingSpace ? 1 : 0;
        if (len + spaceLen + word.length > width && len > lineStart) newLine();
        else if (pendingSpace) push(pendingSpace);
        pendingSpace = null;
        // Hard-split words longer than a full line.
        while (len + word.length > width && width - len > 0) {
          const room = width - len;
          push({ ...seg, text: word.slice(0, room) });
          word = word.slice(room);
          newLine();
        }
        if (word) push({ ...seg, text: word });
      }
    });
  }
  lines.push(line);
  return lines;
}

function sameStyle(a: Seg, b: Seg): boolean {
  return (
    !!a.bold === !!b.bold &&
    !!a.italic === !!b.italic &&
    !!a.underline === !!b.underline &&
    !!a.strike === !!b.strike &&
    !!a.dim === !!b.dim &&
    !!a.inverse === !!b.inverse &&
    a.color === b.color &&
    !a.ansi &&
    !b.ansi
  );
}

// ---------- blocks ----------

function codeBlock(code: string, lang: string | undefined, indent: Seg[]): StyledLine[] {
  const language = lang?.split(/\s/)[0];
  let text = code.replace(/\n$/, '');
  try {
    text = highlight(text, { language: language && supportsLanguage(language) ? language : undefined, ignoreIllegals: true });
  } catch {
    // fall back to plain
  }
  // Code is not wrapped; the view truncates long lines, like a terminal would.
  return text.split('\n').map((l) => [...indent, { text: l, ansi: true }]);
}

function table(t: Tokens.Table, width: number, indent: Seg[]): StyledLine[] {
  const plain = (cell: Tokens.TableCell) => inline(cell.tokens).map((s) => s.text).join('');
  const header = t.header.map(plain);
  const rows = t.rows.map((r) => r.map(plain));
  const cols = header.length;
  const widths = Array.from({ length: cols }, (_, c) => Math.max(header[c]!.length, ...rows.map((r) => (r[c] ?? '').length), 1));
  const total = segWidth(indent) + widths.reduce((a, b) => a + b, 0) + cols * 3 + 1;
  if (total > width) {
    // Too wide for a grid: one "header: value" line per cell, rows separated by a blank line.
    const out: StyledLine[] = [];
    rows.forEach((r, ri) => {
      if (ri > 0) out.push([...indent]);
      r.forEach((v, c) => out.push(...wrapSegs([{ text: `${header[c]}: `, bold: true }, { text: v }], width, indent, [...indent, { text: '  ' }])));
    });
    return out;
  }
  const pad = (s: string, c: number) => {
    const w = widths[c]!;
    const align = t.align[c];
    const space = w - s.length;
    if (align === 'right') return ' '.repeat(space) + s;
    if (align === 'center') return ' '.repeat(Math.floor(space / 2)) + s + ' '.repeat(Math.ceil(space / 2));
    return s + ' '.repeat(space);
  };
  const border = (l: string, m: string, r: string) => [...indent, { text: l + widths.map((w) => '─'.repeat(w + 2)).join(m) + r, dim: true }];
  const row = (cells: string[], bold: boolean): StyledLine => {
    const segs: Seg[] = [...indent, { text: '│', dim: true }];
    cells.forEach((v, c) => {
      segs.push({ text: ' ' + pad(v, c) + ' ', bold });
      segs.push({ text: '│', dim: true });
    });
    return segs;
  };
  return [border('┌', '┬', '┐'), row(header, true), border('├', '┼', '┤'), ...rows.map((r) => row(r, false)), border('└', '┴', '┘')];
}

function blocks(tokens: Token[], width: number, indent: Seg[], nested = false): StyledLine[] {
  const out: StyledLine[] = [];
  const gap = () => {
    if (out.length && lineText(out[out.length - 1]!).trim() !== '') out.push([...indent]);
  };
  for (const t of tokens) {
    switch (t.type) {
      case 'space':
        break;
      case 'heading': {
        const h = t as Tokens.Heading;
        gap();
        out.push(...wrapSegs(inline(h.tokens, { bold: true, underline: h.depth === 1, italic: h.depth === 1 }), width, indent));
        break;
      }
      case 'paragraph':
        gap();
        out.push(...wrapSegs(inline((t as Tokens.Paragraph).tokens), width, indent));
        break;
      case 'text': {
        // Block-level text (inside tight list items).
        const tt = t as Tokens.Text;
        out.push(...wrapSegs(tt.tokens ? inline(tt.tokens) : [{ text: unescapeHtml(tt.text) }], width, indent));
        break;
      }
      case 'code':
        gap();
        out.push(...codeBlock((t as Tokens.Code).text, (t as Tokens.Code).lang, indent));
        break;
      case 'blockquote': {
        gap();
        const bar: Seg[] = [...indent, { text: '▎ ', dim: true }];
        for (const line of blocks((t as Tokens.Blockquote).tokens, width, bar, nested)) {
          out.push(line.map((s, i) => (i < bar.length ? s : { ...s, italic: true, dim: true })));
        }
        break;
      }
      case 'list': {
        const list = t as Tokens.List;
        // Nested lists sit directly under their parent item.
        if (!nested) gap();
        list.items.forEach((item, i) => {
          let marker = list.ordered ? `${Number(list.start || 1) + i}. ` : '- ';
          if (item.task) marker += item.checked ? '[x] ' : '[ ] ';
          const markerSeg: Seg[] = [...indent, { text: marker, dim: !list.ordered }];
          const itemIndent: Seg[] = [...indent, { text: ' '.repeat(marker.length) }];
          const itemLines = blocks(item.tokens, width, itemIndent, true);
          // Replace the first line's indent with the marker.
          if (itemLines.length) {
            const first = itemLines[0]!;
            itemLines[0] = [...markerSeg, ...first.slice(itemIndent.length)];
          } else {
            itemLines.push(markerSeg);
          }
          // Loose lists put blank lines between paragraphs inside items; drop leading blanks.
          while (itemLines.length > 1 && lineText(itemLines[1]!).trim() === '' && !list.loose) itemLines.splice(1, 1);
          out.push(...itemLines);
        });
        break;
      }
      case 'table':
        gap();
        out.push(...table(t as Tokens.Table, width, indent));
        break;
      case 'hr':
        gap();
        out.push([...indent, { text: '─'.repeat(Math.max(3, Math.min(40, width - segWidth(indent)))), dim: true }]);
        break;
      case 'html':
        out.push(...wrapSegs([{ text: (t as Tokens.HTML).text.trim() }], width, indent));
        break;
      case 'def':
        break;
      default:
        if ((t as any).raw?.trim()) out.push(...wrapSegs([{ text: (t as any).raw.trim() }], width, indent));
    }
  }
  return out;
}

/** Render markdown to styled, wrapped lines. Every line starts with `indent` except the first, which starts with `first`. */
export function renderMarkdown(src: string, width: number, first: Seg[] = [], indent: Seg[] = []): StyledLine[] {
  let tokens: Token[];
  try {
    tokens = marked.lexer(src, { gfm: true });
  } catch {
    return wrapSegs([{ text: src }], width, first, indent);
  }
  const lines = blocks(tokens, width, indent);
  while (lines.length && lineText(lines[lines.length - 1]!).trim() === '') lines.pop();
  if (!lines.length) return [first];
  // Swap the first line's indent for the `first` prefix (e.g. the ⏺ bullet).
  lines[0] = [...first, ...lines[0]!.slice(indent.length)];
  return lines;
}
