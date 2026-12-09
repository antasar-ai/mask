// OpenAI Privacy Filter on this machine: Node (onnxruntime-node, CPU) or browser (WebGPU, else WASM).
// Texts run as padded batches, one text per row; long texts are cut into overlapping windows and
// each token takes its label from the window where it sits farthest from an edge.

import { AutoConfig, AutoModelForTokenClassification, AutoTokenizer, env, Tensor } from '@huggingface/transformers';
import type { NerModel, NerSpan } from '@antasar/mask-core';
import { ENTITY_TYPES, NER_LABEL, parseLabels, softmaxRows, spansFromPath, transitions, viterbi, ZERO_BIASES, type Biases, type LabelInfo } from './bioes.ts';
import { tokenOffsets } from './offsets.ts';

export interface PrivacyFilterOptions {
  modelId?: string;
  /** Folder (Node) or same-origin URL prefix (browser) that holds <modelId>/config.json etc. */
  localModelPath: string;
  device?: 'webgpu' | 'wasm' | 'cpu';
  dtype?: 'q4' | 'q4f16' | 'fp32';
  /** Tokens per forward pass. */
  maxTokens?: number;
  /** Longest single window of one text. */
  windowTokens?: number;
  overlap?: number;
  biases?: Biases;
  /** Off-path tokens with 1 − P(O) at least this become soft spans. */
  minSoft?: number;
  /** Browser: where the ONNX Runtime .wasm and .mjs files are served. Without it transformers.js uses a CDN. */
  wasmPaths?: { mjs: string; wasm: string };
  /** Browser: ONNX Runtime threads for the processor path. */
  numThreads?: number;
  onLoad?: (p: { file?: string; progress?: number; status: string }) => void;
}

type Tokenizer = Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>>;
type Model = Awaited<ReturnType<typeof AutoModelForTokenClassification.from_pretrained>>;

export interface ModelStats {
  tokens: number;
  passes: number;
  ms: number;
}

export class PrivacyFilter implements NerModel {
  readonly id: string;
  readonly device: string;
  readonly dtype: string;
  readonly stats: ModelStats = { tokens: 0, passes: 0, ms: 0 };
  private tok: Tokenizer;
  private model: Model;
  private labels: LabelInfo[];
  private trans: Float32Array;
  private pad: number;
  private opts: Required<Pick<PrivacyFilterOptions, 'maxTokens' | 'windowTokens' | 'overlap' | 'minSoft'>>;

  private constructor(tok: Tokenizer, model: Model, labels: LabelInfo[], o: PrivacyFilterOptions, device: string, dtype: string) {
    this.id = `${o.modelId ?? 'openai/privacy-filter'}@${dtype}`;
    this.device = device;
    this.dtype = dtype;
    this.tok = tok;
    this.model = model;
    this.labels = labels;
    this.trans = transitions(labels, o.biases ?? ZERO_BIASES);
    this.pad = (model as unknown as { config: { pad_token_id?: number } }).config.pad_token_id ?? 199999;
    this.opts = { maxTokens: o.maxTokens ?? 2048, windowTokens: o.windowTokens ?? 1024, overlap: o.overlap ?? 128, minSoft: o.minSoft ?? 0.05 };
  }

  static async load(o: PrivacyFilterOptions): Promise<PrivacyFilter> {
    const id = o.modelId ?? 'openai/privacy-filter';
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.localModelPath = o.localModelPath;
    const onnx = (env.backends as { onnx?: { wasm?: { wasmPaths?: unknown; numThreads?: number } } }).onnx;
    if (o.wasmPaths && onnx?.wasm) {
      onnx.wasm.wasmPaths = o.wasmPaths;
      // the cache path imports the runtime from a blob: URL, which the app's CSP does not allow
      (env as { useWasmCache?: boolean }).useWasmCache = false;
    }
    if (o.numThreads && onnx?.wasm) onnx.wasm.numThreads = o.numThreads;
    else if (onnx?.wasm && typeof onnx.wasm.wasmPaths === 'object' && String((onnx.wasm.wasmPaths as { mjs?: string }).mjs).startsWith('https://')) {
      throw new Error('ONNX Runtime would load from a CDN: pass wasmPaths');
    }
    const device = o.device ?? 'cpu';
    const dtype = o.dtype ?? (device === 'webgpu' ? 'q4f16' : 'q4');
    const progress_callback = o.onLoad as never;
    const config = await AutoConfig.from_pretrained(id);
    const labels = parseLabels((config as unknown as { id2label: Record<string, string> }).id2label);
    const tok = await AutoTokenizer.from_pretrained(id, { progress_callback });
    const model = await AutoModelForTokenClassification.from_pretrained(id, { dtype, device, progress_callback } as never);
    return new PrivacyFilter(tok, model, labels, o, device, dtype);
  }

  async detect(texts: string[], onProgress?: (done: number, total: number) => void): Promise<NerSpan[][]> {
    const n = this.labels.length;
    const { maxTokens, windowTokens, overlap } = this.opts;
    const toks = texts.map((t) => (t.trim() ? this.tok.tokenize(t) : []));
    const ids = toks.map((t) => (t.length ? (this.tok.convert_tokens_to_ids(t) as number[]) : []));
    const probs = ids.map((x) => new Float32Array(x.length * n));
    const margin = ids.map((x) => new Float32Array(x.length).fill(-1));

    // windows of at most windowTokens, overlapping by `overlap`
    const windows: { text: number; s: number; e: number }[] = [];
    ids.forEach((x, i) => {
      if (!x.length) return;
      const stride = Math.max(1, windowTokens - overlap);
      for (let s = 0; ; s += stride) {
        const e = Math.min(x.length, s + windowTokens);
        windows.push({ text: i, s, e });
        if (e >= x.length) break;
      }
    });

    // Texts do not share a sequence: neighbours would leak into each other's 128-token band.
    // Windows of similar length go into one padded batch instead.
    const order = windows.map((_, k) => k).sort((a, b) => windows[b]!.e - windows[b]!.s - (windows[a]!.e - windows[a]!.s));
    const left = new Int32Array(texts.length);
    for (const win of windows) left[win.text]!++;
    let done = texts.filter((_, i) => !ids[i]!.length).length;
    let w = 0;
    while (w < order.length) {
      const batch: (typeof windows)[number][] = [];
      const L = windows[order[w]!]!.e - windows[order[w]!]!.s;
      while (w < order.length && batch.length < 64 && (batch.length + 1) * L <= Math.max(maxTokens, L)) batch.push(windows[order[w++]!]!);
      const seqs = batch.map((win) => ids[win.text]!.slice(win.s, win.e));
      const logits = await this.forward(seqs, L);
      batch.forEach((win, b) => {
        const len = win.e - win.s;
        const { probs: p } = softmaxRows(logits.subarray(b * L * n, (b * L + len) * n), len, n);
        const total = ids[win.text]!.length;
        for (let k = 0; k < len; k++) {
          const t = win.s + k;
          const lm = win.s === 0 ? Infinity : k;
          const rm = win.e === total ? Infinity : len - 1 - k;
          const m = Math.min(lm, rm);
          if (m > margin[win.text]![t]!) {
            margin[win.text]![t] = m;
            probs[win.text]!.set(p.subarray(k * n, (k + 1) * n), t * n);
          }
        }
        if (--left[win.text]! === 0) {
          done++;
          onProgress?.(done, texts.length);
        }
      });
    }

    return texts.map((text, i) => {
      const x = ids[i]!;
      if (!x.length) return [];
      const p = probs[i]!;
      const logp = new Float32Array(p.length);
      for (let k = 0; k < p.length; k++) logp[k] = Math.log(Math.max(p[k]!, 1e-12));
      const path = viterbi(logp, x.length, this.labels, this.trans);
      const { start, end } = tokenOffsets(text, toks[i]!);
      const out: NerSpan[] = [];
      for (const s of spansFromPath(path, p, this.labels, this.opts.minSoft)) {
        let a = start[s.start]!;
        let b = end[s.end - 1]!;
        while (a < b && /\s/.test(text[a]!)) a++;
        while (b > a && /\s/.test(text[b - 1]!)) b--;
        if (a >= b) continue;
        out.push({ start: a, end: b, label: NER_LABEL[ENTITY_TYPES[s.type]!], score: s.score, soft: s.soft });
      }
      return out;
    });
  }

  /** One padded batch: B sequences of at most L tokens. Returns logits [B, L, classes]. */
  private async forward(seqs: number[][], L: number): Promise<Float32Array> {
    const t0 = performance.now();
    const B = seqs.length;
    const idsArr = new BigInt64Array(B * L).fill(BigInt(this.pad));
    const mask = new BigInt64Array(B * L);
    seqs.forEach((q, b) => {
      for (let k = 0; k < q.length; k++) {
        idsArr[b * L + k] = BigInt(q[k]!);
        mask[b * L + k] = 1n;
      }
      this.stats.tokens += q.length;
    });
    const input_ids = new Tensor('int64', idsArr, [B, L]);
    const attention_mask = new Tensor('int64', mask, [B, L]);
    const out = (await (this.model as unknown as (x: object) => Promise<{ logits: Tensor }>)({ input_ids, attention_mask })) as { logits: Tensor };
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
