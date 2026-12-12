import type { FileIssue, FormatHandler, HandlerContext, Rewrite } from '../types.ts';
import { SkipFileError } from '../types.ts';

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
        const sub = this.context(`${path}/${name}`, mode, inner, issue, depth + 1);
        const out = await h.process(bytes, sub);
        // an embedded file is checked like a file of its own; a part that no longer opens fails the outer file
        if (mode === 'write' && out !== bytes) {
          const v = await h.verify(out, sub);
          if (!v.ok) throw new SkipFileError('unsafe', `check failed: ${name}: ${v.problems.slice(0, 3).join('; ')}`);
        }
        return out;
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
