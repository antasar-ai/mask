// Simple standalone RTF uses the same escape, code page and run handling as Outlook bodies.
// Refuse opaque destinations instead of copying an unchecked object or a picture of the original.
import { SkipFileError, type FormatHandler } from '../types.ts';
import { extOf, startsWithBytes } from './encoding.ts';
import { binaryToBytes, bytesToBinary } from './msg/charset.ts';
import { checkRtf, rewriteRtf } from './msg/rtf.ts';
import { checkSize } from './text.ts';

export const rtfHandler: FormatHandler = {
  id: 'rtf',
  accepts: (name, head) => ['rtf', 'doc'].includes(extOf(name)) && startsWithBytes(head, [0x7b, 0x5c, 0x72, 0x74, 0x66]),
  async process(input, ctx) {
    checkSize(input);
    const raw = bytesToBinary(input);
    const problem = checkRtf(raw);
    if (problem) throw new SkipFileError('corrupt', problem);
    if (/\\(?:object|objdata|pict|bin|datastore|private|fontemb|filetbl|themedata|xmlnstbl|passwordhash|macrosig|fromhtml|bkmkstart|bkmkend)(?![a-z])/i.test(raw)) {
      throw new SkipFileError('unsupported', 'This RTF contains embedded or hidden data. Save it as .docx to mask it.');
    }
    const out = rewriteRtf(raw, { loc: 'rtf', rewrite: ctx.rewrite });
    return ctx.mode === 'write' && out !== undefined ? binaryToBytes(out) : input;
  },
  async verify(output) {
    const problem = checkRtf(bytesToBinary(output));
    return { ok: !problem, problems: problem ? [problem] : [] };
  },
};
