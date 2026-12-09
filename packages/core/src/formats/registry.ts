import type { Edit, FileIssue, FormatHandler, HandlerContext, Rewrite, Segment } from '../types.ts';

/** Picks the handler for a file and wires recursion for embedded files. */
export class HandlerRegistry {
  readonly handlers: FormatHandler[];
  constructor(handlers: FormatHandler[]) {
    this.handlers = handlers;
  }

  find(name: string, bytes: Uint8Array): FormatHandler | undefined {
    const head = bytes.subarray(0, 4096);
    return this.handlers.find((h) => h.accepts(name, head));
  }

  /** Builds the context for one file. Embedded files share mode, rewrite and the issue sink. */
  context(path: string, mode: 'scan' | 'write', rewrite: Rewrite, issue: (i: FileIssue & { path: string }) => void, depth = 0): HandlerContext {
    return {
      path,
      mode,
      rewrite,
      issue: (i) => issue({ ...i, path }),
      recurse: async (name, bytes) => {
        if (depth >= 4) {
          issue({ level: 'fail', code: 'nesting', message: 'Embedded files nested too deeply', path: `${path}/${name}` });
          return null;
        }
        const h = this.find(name, bytes);
        if (!h) return null;
        // an embedded file's locations and records start with its name, so they never collide with the outer file's
        const inner: Rewrite = (s) => rewrite({ ...s, loc: `${name}>${s.loc}`, ctx: s.ctx.record ? { ...s.ctx, record: `${name}>${s.ctx.record}` } : s.ctx });
        return h.process(bytes, this.context(`${path}/${name}`, mode, inner, issue, depth + 1));
      },
    };
  }

  async process(path: string, bytes: Uint8Array, mode: 'scan' | 'write', rewrite: Rewrite, issues: (FileIssue & { path: string })[] = []) {
    const h = this.find(path, bytes);
    if (!h) return { handler: undefined, output: null, issues };
    const output = await h.process(bytes, this.context(path, mode, rewrite, (i) => issues.push(i)));
    return { handler: h, output, issues };
  }
}

// Helpers for handler tests: collect what a handler sees, or replace plain words.

export async function collectSegments(handler: FormatHandler, bytes: Uint8Array, path = 'test', registry?: HandlerRegistry): Promise<Segment[]> {
  const segs: Segment[] = [];
  const rewrite: Rewrite = (s) => {
    segs.push(s);
    return undefined;
  };
  const reg = registry ?? new HandlerRegistry([handler]);
  await handler.process(bytes, reg.context(path, 'scan', rewrite, () => {}));
  return segs;
}

/** A rewrite that replaces every whole-word occurrence of the keys of `map`. */
export function wordRewrite(map: Record<string, string>): Rewrite {
  const keys = Object.keys(map).sort((a, b) => b.length - a.length);
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = keys.length ? new RegExp(`(?<![\\p{L}\\p{N}])(${keys.map(esc).join('|')})(?![\\p{L}\\p{N}])`, 'gu') : null;
  return (seg) => {
    if (!re) return undefined;
    const edits: Edit[] = [];
    for (const m of seg.text.matchAll(re)) edits.push({ start: m.index, end: m.index + m[0].length, text: map[m[0]]! });
    return edits.length ? edits : undefined;
  };
}

export async function rewriteWith(handler: FormatHandler, bytes: Uint8Array, map: Record<string, string>, path = 'test', registry?: HandlerRegistry) {
  const issues: (FileIssue & { path: string })[] = [];
  const reg = registry ?? new HandlerRegistry([handler]);
  const output = await handler.process(bytes, reg.context(path, 'write', wordRewrite(map), (i) => issues.push(i)));
  return { output, issues };
}
