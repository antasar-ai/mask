// Label decoding for OpenAI Privacy Filter: 33 classes, O plus BIOES over 8 entity types.
// The model card's recommended decoder is a constrained Viterbi; this is that decoder, with the
// operating-point biases from viterbi_calibration.json (all 0 in the default point).

import type { NerLabel } from '@antasar/mask-core';

export const ENTITY_TYPES = ['account_number', 'private_address', 'private_date', 'private_email', 'private_person', 'private_phone', 'private_url', 'secret'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const NER_LABEL: Record<EntityType, NerLabel> = {
  account_number: 'account',
  private_address: 'address',
  private_date: 'date',
  private_email: 'email',
  private_person: 'person',
  private_phone: 'phone',
  private_url: 'url',
  secret: 'secret',
};

export interface Biases {
  transition_bias_background_stay: number;
  transition_bias_background_to_start: number;
  transition_bias_end_to_background: number;
  transition_bias_end_to_start: number;
  transition_bias_inside_to_continue: number;
  transition_bias_inside_to_end: number;
}

export const ZERO_BIASES: Biases = {
  transition_bias_background_stay: 0,
  transition_bias_background_to_start: 0,
  transition_bias_end_to_background: 0,
  transition_bias_end_to_start: 0,
  transition_bias_inside_to_continue: 0,
  transition_bias_inside_to_end: 0,
};

type Tag = 'O' | 'B' | 'I' | 'E' | 'S';

export interface LabelInfo {
  tag: Tag;
  type: number; // index into ENTITY_TYPES, -1 for O
}

/** Reads id2label from config.json into tag and type per class id. */
export function parseLabels(id2label: Record<string, string>): LabelInfo[] {
  const n = Object.keys(id2label).length;
  const out: LabelInfo[] = [];
  for (let i = 0; i < n; i++) {
    const l = id2label[String(i)];
    if (!l) throw new Error(`label ${i} missing`);
    if (l === 'O') {
      out.push({ tag: 'O', type: -1 });
      continue;
    }
    const tag = l.charAt(0) as Tag;
    const type = ENTITY_TYPES.indexOf(l.slice(2) as EntityType);
    if (type < 0 || !'BIES'.includes(tag)) throw new Error(`unknown label ${l}`);
    out.push({ tag, type });
  }
  return out;
}

const NEG = -1e9;

/** Transition scores between class ids: NEG where BIOES forbids the move. */
export function transitions(labels: LabelInfo[], b: Biases = ZERO_BIASES): Float32Array {
  const n = labels.length;
  const t = new Float32Array(n * n).fill(NEG);
  for (let i = 0; i < n; i++) {
    const a = labels[i]!;
    for (let j = 0; j < n; j++) {
      const c = labels[j]!;
      let v = NEG;
      if (a.tag === 'O' || a.tag === 'E' || a.tag === 'S') {
        const fromBackground = a.tag === 'O';
        if (c.tag === 'O') v = fromBackground ? b.transition_bias_background_stay : b.transition_bias_end_to_background;
        else if (c.tag === 'B' || c.tag === 'S') v = fromBackground ? b.transition_bias_background_to_start : b.transition_bias_end_to_start;
      } else if (c.type === a.type) {
        // B or I continue into I or end with E of the same type
        if (c.tag === 'I') v = b.transition_bias_inside_to_continue;
        else if (c.tag === 'E') v = b.transition_bias_inside_to_end;
      }
      t[i * n + j] = v;
    }
  }
  return t;
}

/** Log-softmax per token, in place on a copy. probs[t*n + k] gets P(k | token t). */
export function softmaxRows(logits: Float32Array, rows: number, n: number): { logp: Float32Array; probs: Float32Array } {
  const logp = new Float32Array(rows * n);
  const probs = new Float32Array(rows * n);
  for (let r = 0; r < rows; r++) {
    let max = -Infinity;
    for (let k = 0; k < n; k++) max = Math.max(max, logits[r * n + k]!);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += Math.exp(logits[r * n + k]! - max);
    const lse = max + Math.log(sum);
    for (let k = 0; k < n; k++) {
      const lp = logits[r * n + k]! - lse;
      logp[r * n + k] = lp;
      probs[r * n + k] = Math.exp(lp);
    }
  }
  return { logp, probs };
}

/** Best label path under BIOES constraints. Returns a class id per token. */
export function viterbi(logp: Float32Array, rows: number, labels: LabelInfo[], trans: Float32Array): Int32Array {
  const n = labels.length;
  const path = new Int32Array(rows);
  if (!rows) return path;
  let score = new Float32Array(n);
  let next = new Float32Array(n);
  const back = new Int32Array(rows * n);
  for (let k = 0; k < n; k++) {
    const tag = labels[k]!.tag;
    score[k] = tag === 'O' || tag === 'B' || tag === 'S' ? logp[k]! : NEG;
  }
  for (let r = 1; r < rows; r++) {
    for (let j = 0; j < n; j++) {
      let best = -Infinity;
      let arg = 0;
      for (let i = 0; i < n; i++) {
        const v = score[i]! + trans[i * n + j]!;
        if (v > best) {
          best = v;
          arg = i;
        }
      }
      next[j] = best + logp[r * n + j]!;
      back[r * n + j] = arg;
    }
    [score, next] = [next, score];
  }
  let best = -Infinity;
  let arg = 0;
  for (let k = 0; k < n; k++) {
    const tag = labels[k]!.tag;
    if (tag !== 'O' && tag !== 'E' && tag !== 'S') continue;
    if (score[k]! > best) {
      best = score[k]!;
      arg = k;
    }
  }
  for (let r = rows - 1; r >= 0; r--) {
    path[r] = arg;
    arg = back[r * n + arg]!;
  }
  return path;
}

export interface TokenSpan {
  /** Token indices, end exclusive. */
  start: number;
  end: number;
  type: number;
  /** Mean of 1 − P(O) over the span's tokens. */
  score: number;
  /** Not on the decoded path: tokens the model gave some chance of being an entity. */
  soft: boolean;
}

/** Spans from the decoded path, plus soft spans where P(O) < 1 − minSoft off the path. */
export function spansFromPath(path: Int32Array, probs: Float32Array, labels: LabelInfo[], minSoft = 0.05): TokenSpan[] {
  const n = labels.length;
  const rows = path.length;
  const out: TokenSpan[] = [];
  const notO = (r: number) => 1 - probs[r * n]!;
  let r = 0;
  while (r < rows) {
    const l = labels[path[r]!]!;
    if (l.tag === 'B' || l.tag === 'S') {
      let e = r + 1;
      if (l.tag === 'B') while (e < rows && labels[path[e]!]!.tag !== 'E') e++;
      e = Math.min(rows, l.tag === 'B' ? e + 1 : e);
      let s = 0;
      for (let k = r; k < e; k++) s += notO(k);
      out.push({ start: r, end: e, type: l.type, score: s / (e - r), soft: false });
      r = e;
      continue;
    }
    if (l.tag === 'O' && notO(r) >= minSoft) {
      let e = r;
      let max = 0;
      const typeMass = new Float32Array(8);
      while (e < rows && labels[path[e]!]!.tag === 'O' && notO(e) >= minSoft) {
        max = Math.max(max, notO(e));
        for (let k = 1; k < n; k++) {
          const ty = labels[k]!.type;
          typeMass[ty] = typeMass[ty]! + probs[e * n + k]!;
        }
        e++;
      }
      let type = 0;
      for (let k = 1; k < 8; k++) if (typeMass[k]! > typeMass[type]!) type = k;
      out.push({ start: r, end: e, type, score: max, soft: true });
      r = e;
      continue;
    }
    r++;
  }
  return out;
}
