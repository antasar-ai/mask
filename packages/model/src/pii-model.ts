// bardsai/eu-pii-anonimization-multilang-v3 on this machine: a ModernBERT token classifier for the 24 EU
// languages (Apache-2.0). Two files of it: int8 (309 MB) for the processor, fp16 with an 8-bit word table (420 MB,
// scripts/make-gpu-model.py) for the graphics card. Node runs it on onnxruntime-node, the browser on WebAssembly or WebGPU.
//
// Decoding is the model card's word-level decoder (pii_detector.py): per token, probabilities pooled by
// entity type; per word, the mean over its tokens; one type per word; neighbouring words of one type
// merged unless the next one looks like a new entity.

import { AutoConfig, AutoModelForTokenClassification, AutoTokenizer, env, Tensor } from '@huggingface/transformers';
import type { NerLabel, NerModel, NerSpan } from '@antasar/mask-core';
import { GPU_FILE, GPU_PARTS, MODEL_ID, type ModelDtype } from './files.ts';

/** The model's types that the masker uses; the others (LOCATION, DATE_TIME, roles, amounts) still compete for a word. */
const LABEL: Record<string, NerLabel> = {
  PERSON_NAME: 'person',
  ORGANIZATION_NAME: 'org',
  POSTAL_ADDRESS: 'address',
  EMAIL_ADDRESS: 'email',
  PHONE_NUMBER: 'phone',
  DATE_OF_BIRTH: 'date',
  ACCOUNT_IDENTIFIER: 'account',
  BANK_ACCOUNT_IDENTIFIER: 'account',
  PAYMENT_CARD: 'account',
  PERSON_IDENTIFIER: 'account',
  DOCUMENT_IDENTIFIER: 'account',
  ORGANIZATION_IDENTIFIER: 'account',
  AUTH_SECRET: 'secret',
  PAYMENT_CARD_SECURITY: 'secret',
};

export interface PiiModelOptions {
  /** Folder (Node) or same-origin URL prefix (browser) that holds <MODEL_ID>/config.json etc. */
  localModelPath: string;
  device?: 'wasm' | 'cpu' | 'webgpu';
  /** Which ONNX file: q8 (int8, onnx/model_quantized.onnx) runs well on the CPU, fp16 on WebGPU. */
  dtype?: ModelDtype;
  /** Tokens per forward pass, padding included. */
  maxTokens?: number;
  /** Words where O wins but a used type still has at least this probability come back as soft spans. */
  minSoft?: number;
  /** Browser: where the ONNX Runtime .wasm and .mjs files are served. Without it transformers.js uses a CDN. */
  wasmPaths?: { mjs: string; wasm: string };
  /** Browser: the runtime's .wasm itself, when the page fetched it (the app ships it compressed). */
  wasmBinary?: ArrayBuffer;
  numThreads?: number;
  onLoad?: (p: { file?: string; progress?: number; loaded?: number; total?: number; status: string }) => void;
}

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type Model = Awaited<ReturnType<typeof AutoModelForTokenClassification.from_pretrained>>;

const WINDOW = 510; // + <bos> and <eos>: the 512 tokens the model was trained on
const STRIDE = 382; // 128 tokens of overlap, as the model card does
// Müller/Schmidt are two words: a slash separates names, as it separates the parts of a date or a phone number
const WORD = /[^\s,;|/"<>()[\]{}*^]+/g;
const OPEN = '([{<"\'«„';
const CLOSE = ')]}>"\'».,;:!?';

export class PiiModel implements NerModel {
  readonly id: string;
  readonly stats = { tokens: 0, passes: 0, ms: 0 };
  private readonly types: string[]; // entity types; index types.length is O
  private readonly typeOf: Int32Array; // class id → type index
  private readonly isStart: Uint8Array; // class id is a B- label
  private readonly bos: number;
  private readonly eos: number;
  private readonly pad: number;
  private readonly tok: Tokenizer;
  private readonly model: Model;
  private readonly opts: { maxTokens: number; minSoft: number };

  private constructor(tok: Tokenizer, model: Model, id2label: Record<string, string>, opts: { maxTokens: number; minSoft: number; id: string }) {
    this.id = opts.id;
    this.tok = tok;
    this.model = model;
    this.opts = opts;
    const labels = Object.keys(id2label).map((k) => id2label[k]!);
    this.types = [...new Set(labels.filter((l) => l !== 'O').map((l) => l.slice(2)))].sort();
    this.typeOf = Int32Array.from(labels, (l) => (l === 'O' ? this.types.length : this.types.indexOf(l.slice(2))));
    this.isStart = Uint8Array.from(labels, (l) => (l.startsWith('B-') ? 1 : 0));
    const id = (t: string) => this.tok.convert_tokens_to_ids([t])[0] as number;
    this.bos = id('<bos>');
    this.eos = id('<eos>');
    this.pad = id('<pad>');
  }

  static async load(o: PiiModelOptions): Promise<PiiModel> {
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = o.localModelPath;
    const onnx = (env.backends as { onnx?: { wasm?: { wasmPaths?: unknown; wasmBinary?: ArrayBuffer; numThreads?: number } } }).onnx;
    if (o.wasmPaths && onnx?.wasm) {
      onnx.wasm.wasmPaths = o.wasmPaths;
      // the cache path imports the runtime from a blob: URL, which the app's CSP does not allow
      (env as { useWasmCache?: boolean }).useWasmCache = false;
    }
    if (o.wasmBinary && onnx?.wasm) onnx.wasm.wasmBinary = o.wasmBinary;
    if (o.numThreads && onnx?.wasm) onnx.wasm.numThreads = o.numThreads;
    const progress_callback = o.onLoad as never;
    const config = (await AutoConfig.from_pretrained(MODEL_ID)) as unknown as { id2label: Record<string, string> };
    const tok = await AutoTokenizer.from_pretrained(MODEL_ID, { progress_callback });
    const dtype = o.dtype ?? 'q8';
    const model = await AutoModelForTokenClassification.from_pretrained(MODEL_ID, { dtype, device: o.device ?? 'cpu', progress_callback, model_file_name: dtype === 'fp16' ? GPU_FILE : 'model', use_external_data_format: dtype === 'fp16' ? GPU_PARTS : 0 } as never);
    return new PiiModel(tok, model, config.id2label, { maxTokens: o.maxTokens ?? 4096, minSoft: o.minSoft ?? 0.05, id: `${MODEL_ID}@${o.dtype ?? 'q8'}` });
  }

  async detect(texts: string[], onProgress?: (done: number, total: number) => void, checkpoint?: () => Promise<void>): Promise<NerSpan[][]> {
    const T = this.types.length + 1;
    const toks = texts.map((t) => (t.trim() ? (this.tok.tokenize(t) as string[]) : []));
    const ids = toks.map((t) => (t.length ? (this.tok.convert_tokens_to_ids(t) as number[]) : []));
    const offsets = texts.map((t, i) => tokenStarts(t, toks[i]!));
    // per character where a token starts: type mass summed over windows, token count, B- mass
    const acc = texts.map((t) => new Float32Array(t.length * T));
    const cnt = texts.map((t) => new Uint16Array(t.length));
    const bmass = texts.map((t) => new Float32Array(t.length));

    const windows: { text: number; s: number; e: number }[] = [];
    ids.forEach((x, i) => {
      for (let s = 0; s < x.length; s += STRIDE) {
        const e = Math.min(x.length, s + WINDOW);
        windows.push({ text: i, s, e });
        if (e >= x.length) break;
      }
    });
    // windows of similar length share a padded batch; texts never share a window
    const order = windows.map((_, k) => k).sort((a, b) => windows[b]!.e - windows[b]!.s - (windows[a]!.e - windows[a]!.s));
    // progress in tokens read, so it moves evenly: texts finish late, as their windows are sorted by length
    const work = windows.reduce((n, x) => n + x.e - x.s, 0);
    let worked = 0;
    const exps = new Float64Array(this.typeOf.length);
    for (let w = 0; w < order.length; ) {
      await checkpoint?.();
      const L = windows[order[w]!]!.e - windows[order[w]!]!.s + 2;
      const batch: (typeof windows)[number][] = [];
      while (w < order.length && (batch.length + 1) * L <= Math.max(this.opts.maxTokens, L)) batch.push(windows[order[w++]!]!);
      const logits = await this.forward(batch.map((b) => ids[b.text]!.slice(b.s, b.e)), L);
      const C = this.typeOf.length;
      batch.forEach((b, r) => {
        const text = texts[b.text]!;
        const a = acc[b.text]!;
        const bm = bmass[b.text]!;
        for (let k = b.s; k < b.e; k++) {
          let c = offsets[b.text]![k]!;
          if (c < 0) continue;
          while (c < text.length - 1 && /\s/.test(text[c]!)) c++;
          const row = (r * L + 1 + k - b.s) * C; // +1: <bos>
          // softmax over the classes, each exponent taken once
          let max = -Infinity;
          for (let j = 0; j < C; j++) max = Math.max(max, logits[row + j]!);
          if (!Number.isFinite(max)) throw new Error('The AI model returned invalid scores.');
          let sum = 0;
          for (let j = 0; j < C; j++) sum += exps[j] = Math.exp(logits[row + j]! - max);
          for (let j = 0; j < C; j++) {
            const p = exps[j]! / sum;
            a[c * T + this.typeOf[j]!]! += p;
            if (this.isStart[j]) bm[c]! += p;
          }
          cnt[b.text]![c]!++;
        }
        worked += b.e - b.s;
      });
      onProgress?.(worked, work);
    }
    return texts.map((text, i) => decodeWords(text, acc[i]!, cnt[i]!, bmass[i]!, this.types, this.opts.minSoft));
  }

  /** One padded batch of sequences, each wrapped in <bos> … <eos>. Returns logits [B, L, classes]. */
  private async forward(seqs: number[][], L: number): Promise<Float32Array> {
    const t0 = performance.now();
    const B = seqs.length;
    const input = new BigInt64Array(B * L).fill(BigInt(this.pad));
    const mask = new BigInt64Array(B * L);
    seqs.forEach((q, b) => {
      const row = [this.bos, ...q, this.eos];
      for (let k = 0; k < row.length; k++) {
        input[b * L + k] = BigInt(row[k]!);
        mask[b * L + k] = 1n;
      }
      this.stats.tokens += q.length;
    });
    const out = await (this.model as unknown as (x: object) => Promise<{ logits: Tensor }>)({
      input_ids: new Tensor('int64', input, [B, L]),
      attention_mask: new Tensor('int64', mask, [B, L]),
    });
    let logits = out.logits;
    if (logits.type !== 'float32') logits = logits.to('float32');
    this.stats.passes++;
    this.stats.ms += performance.now() - t0;
    return logits.data as Float32Array;
  }

  async dispose() {
    await (this.model as unknown as { dispose?: () => Promise<void> }).dispose?.();
  }
}

/**
 * One type per word, then neighbouring words of one type as one span. acc holds, per character where a token starts,
 * the probability of each type summed over windows (types, then O last); cnt how many tokens start there; bmass the
 * B- share. A span's score is the probability of its type, averaged over its words.
 */
export function decodeWords(text: string, acc: Float32Array, cnt: Uint16Array, bmass: Float32Array, types: string[], minSoft: number): NerSpan[] {
  const T = types.length + 1;
  const O = types.length;
  const out: (NerSpan & { type: number; mass: number[] })[] = [];
  const v = new Float32Array(T);
  for (const m of text.matchAll(WORD)) {
    let a = m.index;
    let b = a + m[0].length;
    while (a < b && OPEN.includes(text[a]!)) a++;
    while (b > a && CLOSE.includes(text[b - 1]!)) b--;
    if (a >= b) continue;
    v.fill(0);
    let n = 0;
    let first = -1;
    for (let c = a; c < b; c++) {
      if (!cnt[c]) continue;
      if (first < 0) first = c;
      n += cnt[c]!;
      for (let t = 0; t < T; t++) v[t]! += acc[c * T + t]!;
    }
    if (!n) continue;
    let k = 0;
    for (let t = 1; t < T; t++) if (v[t]! > v[k]!) k = t;
    const soft = k === O;
    // O wins: still worth a look when the model gave a used type some weight
    if (soft) {
      k = 0;
      for (let t = 1; t < O; t++) if (v[t]! > v[k]!) k = t;
    }
    // the probability of the type itself: a threshold of 0.9 means the model gives this type 90 %
    const p = v[k]! / n;
    if (soft && p < minSoft) continue;
    const label = LABEL[types[k]!];
    if (!label) continue;
    const prev = out[out.length - 1];
    const gap = prev ? text.slice(prev.end, a) : '';
    // 089/1234567 and 12/03/1985 are one value; two people with a slash between (Müller/Schmidt) stay two
    const joins = label === 'person' ? /[ ,\-.()]/g : /[ ,\-/.()]/g;
    if (prev && prev.type === k && prev.soft === soft && !gap.replace(joins, '') && !gap.includes('\n\n') && bmass[first]! / cnt[first]! < 0.5) {
      prev.end = b;
      prev.mass.push(p);
      prev.score = prev.mass.reduce((x, y) => x + y, 0) / prev.mass.length;
    } else out.push({ start: a, end: b, label, score: p, soft, type: k, mass: [p] });
  }
  return out
    .filter((s) => valid(text.slice(s.start, s.end), types[s.type]!))
    .map(({ start, end, label, score, soft }) => (soft ? { start, end, label, score, soft } : { start, end, label, score }));
}

/** The model card's format checks: phone numbers need 5 digits, identifiers 2, links must look like links. */
function valid(s: string, type: string): boolean {
  const digits = s.replace(/\D/g, '').length;
  if (type === 'PHONE_NUMBER') return digits >= 5;
  if (type === 'IDENTIFYING_LINK') return /https?:\/\/|www\.|\w\.[a-z]{2,}\b|\/\w/i.test(s);
  if (/IDENTIFIER$|^PAYMENT_CARD/.test(type)) return digits >= 2;
  return true;
}

/**
 * The character where each token starts, -1 for none. The tokenizer writes a space as ▁, puts a ▁ before
 * every piece between newlines (also where the text has no space), and spells characters it has no token
 * for as bytes (<0xE2><0x80><0x9C>): walking the text along the tokens lines them up exactly.
 */
export function tokenStarts(text: string, tokens: string[]): Int32Array {
  const out = new Int32Array(tokens.length).fill(-1);
  let pos = 0;
  let need = 0; // bytes still missing of a character spelled as bytes
  for (let t = 0; t < tokens.length; t++) {
    const byte = /^<0x([0-9A-F]{2})>$/.exec(tokens[t]!);
    if (byte) {
      const b = parseInt(byte[1]!, 16);
      if (need > 0) {
        if (--need === 0) pos += text.codePointAt(pos)! > 0xffff ? 2 : 1;
        continue;
      }
      out[t] = pos;
      need = b < 0x80 ? 0 : b >= 0xf0 ? 3 : b >= 0xe0 ? 2 : 1;
      if (need === 0) pos++;
      continue;
    }
    let piece = tokens[t]!.replace(/▁/g, ' ');
    while (piece.startsWith(' ') && text[pos] !== ' ') piece = piece.slice(1);
    if (!piece) continue;
    if (!text.startsWith(piece, pos)) {
      // the tokenizer changed something (it should not): find the piece close by, else leave it without a place
      const at = text.indexOf(piece, pos);
      if (at < 0 || at - pos > 16) continue;
      pos = at;
    }
    out[t] = pos;
    pos += piece.length;
  }
  return out;
}
