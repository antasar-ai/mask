// Generic XML files: MS Project XML, Confluence and SharePoint exports, SVG, XLIFF and the like.
// Uses the byte-preserving tokenizer, so untouched bytes stay identical.

import type { FormatHandler, HandlerContext, SegmentContext, VerifyResult } from '../types.ts';
import { decodeBytes, extOf } from './encoding.ts';
import { asciiHead, encodingFromLabel, finishMarkup, isInlineElement, refsForUnrepresentable, walkMarkup } from './html.ts';
import type { MarkupAttr } from './html.ts';
import { checkSize, withLimits } from './text.ts';
import { checkBalanced, decodeEntities, encodeAttr, encodeText, localName, parseAttrs, tokenizeXml, XmlError } from './xml.ts';
import { SkipFileError } from '../types.ts';

/** Leaf values up to this length are table-like cells; longer text is a paragraph. */
const CELL_MAX = 200;

const SKIP_ATTRS = /^(xmlns(:.*)?|xml:space|xml:lang|xsi:.*|version|encoding|standalone)$/;

/** Elements whose content is code, styling or binary data. */
const SKIPPED = new Set(['script', 'style', 'binData', 'BinData', 'base64Binary']);

export function xmlEncodingHint(bytes: Uint8Array) {
  const m = /^(?:\xef\xbb\xbf)?\s*<\?xml[^>]*encoding\s*=\s*["']([\w.:-]+)["']/.exec(asciiHead(bytes, 512));
  return encodingFromLabel(m?.[1]);
}

async function processXml(input: Uint8Array, ctx: HandlerContext): Promise<Uint8Array> {
  checkSize(input);
  const dec = decodeBytes(input, xmlEncodingHint(input));
  let tokens;
  try {
    tokens = tokenizeXml(dec.text);
  } catch (e) {
    if (e instanceof XmlError) throw new SkipFileError('invalid-xml', e.message);
    throw e;
  }
  const enc = dec.encoding;
  const changed = walkMarkup(
    tokens,
    {
      decodeText: decodeEntities,
      encodeText: (s) => refsForUnrepresentable(encodeText(s), enc),
      encodeCdata: (s) => s.replace(/]]>/g, ']]]]><![CDATA[>'),
      parseAttrs: (raw) => parseAttrs(raw) as MarkupAttr[],
      encodeAttr: (v, q) => refsForUnrepresentable(encodeAttr(v, q === "'" ? "'" : '"'), enc),
      isInline: isInlineElement,
      isLineBreak: (n) => localName(n) === 'br',
      isSkipped: (n) => SKIPPED.has(localName(n)),
      caseInsensitive: false,
      groupCtx: (g) => {
        const field = localName(g.element);
        const segCtx: SegmentContext = { kind: g.leaf && g.text.length <= CELL_MAX && !g.text.trim().includes('\n') ? 'cell' : 'paragraph' };
        if (field) segCtx.field = field;
        // The parent element is the record: <Resource><Name/><EmailAddress/></Resource>.
        if (segCtx.kind === 'cell' && g.path.length >= 2) {
          segCtx.record = `${g.path.slice(0, -1).map(localName).join('/')}@${g.ids[g.ids.length - 2]}`;
        }
        return segCtx;
      },
      attrCtx: (_el, at) => (SKIP_ATTRS.test(at.name) ? undefined : { kind: 'attribute', field: localName(at.name) }),
    },
    withLimits(ctx.rewrite, dec),
  );
  return finishMarkup(input, ctx, dec, tokens, changed);
}

const XML_EXTS = new Set(['xml', 'svg', 'xlf', 'xliff', 'resx', 'kml', 'gpx', 'rss', 'atom', 'xsd', 'xsl', 'xslt', 'mspdi', 'plist', 'opml', 'rdf']);

export const xmlFileHandler: FormatHandler = {
  id: 'xml',
  accepts: (name, head) => {
    const ext = extOf(name);
    if (XML_EXTS.has(ext)) return true;
    if (ext !== '') return false;
    return /^(?:\xef\xbb\xbf)?\s*<\?xml\s/.test(asciiHead(head, 64));
  },
  process: processXml,
  verify: async (output): Promise<VerifyResult> => {
    const problem = checkBalanced(decodeBytes(output, xmlEncodingHint(output)).text);
    return problem ? { ok: false, problems: [problem] } : { ok: true, problems: [] };
  },
};
