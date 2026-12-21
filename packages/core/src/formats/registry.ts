import type { FileIssue, FormatHandler, HandlerContext, Rewrite } from '../types.ts';
import { SkipFileError } from '../types.ts';

import { blankRaster } from './imagemeta.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { ENCODED_MAIL } from './text.ts';

const TEXT_HANDLERS = new Set(['text', 'text-fallback', 'csv', 'html', 'xml', 'bpmn', 'json', 'ics-vcf']);

function textPayload(bytes: Uint8Array, head: Uint8Array) {
  const sample = decodeBytes(head);
  if (/^(?:%PDF-|PK\x03\x04|\{\\rtf|\x89PNG|GIF8)/.test(sample.text)) return false;
  if (sample.encoding.startsWith('utf-16')) {
    if (bytes.length % 2 !== 0) return false;
    for (let i = 0; i < bytes.length; i += 2) if (!bytes[i] && !bytes[i + 1]) return false;
    return true;
  }
  return !bytes.includes(0);
}

/** Picks the handler for a file and wires recursion for embedded files. */
export class HandlerRegistry {
  readonly handlers: FormatHandler[];
  readonly blankImages: boolean;
  constructor(handlers: FormatHandler[], blankImages = false) {
    this.blankImages = blankImages;
    this.handlers = handlers;
  }

  find(name: string, bytes: Uint8Array): FormatHandler | undefined {
    if (/\.antasar$/i.test(name)) return undefined;
    const head = bytes.subarray(0, 4096);
    const handler = this.handlers.find((h) => h.accepts(name, head));
    // A sync placeholder or binary payload with a text extension must not pass
    // through a text decoder and come out as a successfully masked document.
    if (handler && TEXT_HANDLERS.has(handler.id)) {
      if (!textPayload(bytes, head)) return undefined;
      if (ENCODED_MAIL.test(decodeBytes(head).text)) return undefined;
    }
    return handler;
  }

  /** Builds the context for one file. Embedded files share mode, rewrite and the issue sink. */
  context(path: string, mode: 'scan' | 'write', rewrite: Rewrite, issue: (i: FileIssue & { path: string }) => void, depth = 0): HandlerContext {
    return {
      path,
      mode,
      blankImages: this.blankImages,
      rewrite,
      issue: (i) => issue({ ...i, path }),
      recurse: async (name, bytes, removable = false) => {
        if (depth >= 4) {
          issue({ level: 'fail', code: 'nesting', message: 'Embedded files nested too deeply', path: `${path}/${name}` });
          return null;
        }
        const blank = this.blankImages && blankRaster(extOf(name));
        if (blank) {
          issue({ level: 'info', code: 'image-blanked', message: 'An embedded image was replaced with a blank image.', path });
          return mode === 'write' ? blank.slice() : bytes;
        }
        const h = this.find(name, bytes);
        if (!h) return null;
        // an embedded file's locations and records start with its name, so they never collide with the outer file's
        const inner: Rewrite = (s) => rewrite({ ...s, loc: `${name}>${s.loc}`, ctx: s.ctx.record ? { ...s.ctx, record: `${name}>${s.ctx.record}` } : s.ctx });
        // A discarded attachment must not leave a picture or failure flag on the whole mail.
        const pending: (FileIssue & { path: string })[] = [];
        const sub = this.context(`${path}/${name}`, mode, inner, (i) => {
          if (!removable || i.code === 'nesting') issue(i);
          else pending.push(i);
        }, depth + 1);
        const out = await h.process(bytes, sub);
        // an embedded file is checked like a file of its own; a part that no longer opens fails the outer file
        if (mode === 'write' && out !== bytes) {
          const v = await h.verify(out, sub);
          if (!v.ok) {
            const message = `check failed: ${name}: ${v.problems.slice(0, 3).join('; ')}`;
            // a removable attachment goes; any other part fails the file, which keeps its masked bytes for Save anyway
            if (removable) throw new SkipFileError('unsafe', message);
            issue({ level: 'fail', code: 'check-failed', message, path: `${path}/${name}` });
          }
        }
        const problem = pending.find((i) => i.level === 'fail' || (this.blankImages && (i.code === 'image-not-checked' || i.code === 'not-checked')));
        if (problem) throw new SkipFileError('unsafe', problem.message);
        pending.forEach(issue);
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
