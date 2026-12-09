import { describe, expect, it } from 'vitest';
import { SkipFileError } from '../types.ts';
import { collectSegments } from '../testing.ts';
import { docxHandler } from './docx.ts';
import { utf8 } from './encoding.ts';
import { legacyHandler } from './legacy.ts';
import { writeCfb } from './msg/cfb-write.ts';
import { HandlerRegistry } from './registry.ts';
import { textFallbackHandler, textFamilyHandlers } from './text-family.ts';

const registry = new HandlerRegistry([docxHandler, ...textFamilyHandlers, textFallbackHandler]);
const word97 = () => writeCfb([{ path: 'WordDocument', type: 'stream', content: new Uint8Array(64) }]);

async function refusal(bytes: Uint8Array, name: string) {
  const handler = registry.find(name, bytes)!;
  const err = await collectSegments(handler, bytes, name, registry).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(SkipFileError);
  return { handler: handler.id, reason: (err as SkipFileError).reason, message: (err as SkipFileError).message };
}

describe('files we recognise but cannot mask', () => {
  it('refuses RTF under any name: its escapes hide names from the plain-text fallback', async () => {
    const rtf = utf8("{\\rtf1\\ansi J\\'fcrgen M\\'fcller}");
    expect(await refusal(rtf, 'brief.rtf')).toEqual({ handler: 'legacy', reason: 'unsupported', message: 'RTF files cannot be masked yet: save it as .docx to mask it' });
    expect((await refusal(rtf, 'brief.txt')).handler).toBe('legacy');
    expect(textFallbackHandler.accepts('brief.dat', rtf)).toBe(false);
  });

  it('refuses an empty document as damaged, and leaves an empty text file to the text handler', async () => {
    for (const name of ['a.pdf', 'a.msg', 'a.doc']) expect(await refusal(new Uint8Array(0), name)).toMatchObject({ handler: 'legacy', reason: 'corrupt', message: 'The file is empty' });
    expect(legacyHandler.accepts('a.txt', new Uint8Array(0))).toBe(false);
  });

  it('names the real format of an Office 97-2003 file, also when it was renamed', async () => {
    expect((await refusal(word97(), 'alt.doc')).message).toBe('The file is a Word 97-2003 document (.doc): save it as .docx to mask it');
    expect((await refusal(word97(), 'alt.xls')).message).toBe('The file is a Word 97-2003 document (.doc): save it as .docx to mask it');
    expect(await refusal(word97(), 'alt.docx')).toMatchObject({ handler: 'docx', message: 'The file is a Word 97-2003 document (.doc) named .docx: save it as .docx to mask it' });
    const book = writeCfb([{ path: 'BOOK', type: 'stream', content: new Uint8Array(64) }]);
    expect((await refusal(book, 'alt.docx')).message).toBe('The file is an Excel 5.0/95 workbook (.xls) named .docx: save it as .xlsx to mask it');
    expect((await refusal(utf8('PK'), 'a.odt')).message).toBe('The file is an OpenDocument text (.odt): save it as .docx to mask it');
  });
});
