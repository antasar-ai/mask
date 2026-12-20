// Internal offsets are UTF-16. Syntriq and CEE-PII-Bench count Unicode code points.
interface Range { start: number; end: number }
interface Annotation extends Range { label: string }
export interface Example { text: string; spans: Annotation[] }

export function readExample(line: string, index: number): Example {
  const { text, spans, entities } = JSON.parse(line) as {
    text: string;
    spans?: Annotation[];
    entities?: (Range & { label?: string; type?: string; text: string })[];
  };
  const invalid = () => new Error(`Invalid annotation on line ${index + 1}`);
  if (typeof text !== 'string' || !(Array.isArray(spans) || Array.isArray(entities))) throw invalid();
  let labels = spans;
  if (!labels) {
    const offsets = [0];
    for (const char of text) offsets.push(offsets.at(-1)! + char.length);
    labels = entities!.map((e) => {
      const start = offsets[e.start]!;
      const end = offsets[e.end]!;
      if (text.slice(start, end) !== e.text) throw invalid();
      return { start, end, label: e.label ?? e.type! };
    });
  }
  for (const { start, end, label } of labels) {
    if (!label || !Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end || end > text.length) throw invalid();
  }
  return { text, spans: labels };
}

/** An overlap can leave most of a value exposed. Count the union of edits, regardless of predicted type. */
export function coverage({ text, spans }: Example, edits: Range[]) {
  const gold = new Uint8Array(text.length);
  const changed = new Uint8Array(text.length);
  for (const s of spans) gold.fill(1, s.start, s.end);
  for (const e of edits) changed.fill(1, e.start, e.end);
  const results = spans.map(({ start, end, label }) => {
    let hit = false;
    let missed = false;
    for (let i = start; i < end; i++) {
      if (!text[i]!.trim()) continue;
      if (changed[i]) hit = true;
      else missed = true;
    }
    return { label, start, end, status: !hit ? 'missed' : missed ? 'partial' : 'full' } as const;
  });
  let outside = 0;
  for (let i = 0; i < text.length; i++) if (changed[i] && !gold[i] && text[i]!.trim()) outside++;
  return { results, outside };
}
