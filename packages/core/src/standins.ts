// Drawing stand-ins. Each comes from a pool, in a fixed order from the job's seed and the real value, so the same
// job always draws the same; never one already handed out, never one that reads as a real name of this job; and
// an earlier job's stand-in where the restore file has one, so a follow-up keeps its people.

import { isParticle } from './detect/names.ts';
import type { Register } from './register.ts';
import { nameKey } from './text/normalize.ts';

export interface StandInEntry {
  type: string;
  original: string;
  substitute: string;
}

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** The surname a pair is keyed by: van der Berg → Berg, Weiser-Bolz → Weiser. */
export function surnameHead(lastFull: string): string {
  const parts = lastFull.split(/[\s-]+/).filter(Boolean);
  return parts.find((p, i) => i === parts.length - 1 || !isParticle(p)) ?? lastFull;
}

export class Draw {
  private readonly used: Set<string>;
  private readonly exhausted = new Set<string[]>();
  private readonly safePools = new Map<string[], string[]>();
  /** Names and company words of this job: an earlier stand-in that is one of them now is drawn again. */
  private readonly realNow: Set<string>;
  /** Real names of four letters or more: no stand-in may start or end with one. */
  private readonly real: Set<string>;
  private readonly prev = new Map<string, string>();
  private readonly seed: number;
  private readonly previous: StandInEntry[];

  constructor(seed: number, reg: Register, previous: StandInEntry[], banned: Set<string>) {
    this.seed = seed;
    this.previous = previous;
    this.used = new Set(banned);
    // never hand out a word that occurs as a name or company in this job
    for (const m of [reg.first, reg.last]) for (const k of m.keys()) this.used.add(k);
    for (const o of reg.orgs.values()) for (const d of o.distinctive) this.used.add(nameKey(d));
    // nor one the user keeps: the copy shows it as it is, and restoring would take it for the stand-in
    for (const k of reg.kept) this.used.add(k);
    this.realNow = new Set(this.used);
    // the first entry wins: after it, a key can list stand-ins the same name had in older copies
    for (const e of previous) {
      const k = `${e.type}:${nameKey(e.original)}`;
      if (!this.prev.has(k)) this.prev.set(k, e.substitute);
    }
    // van der Berg is stored whole; this job's token is Berg
    for (const e of previous) {
      if (e.type !== 'last' || e.original.split(/\s+/).length < 2) continue;
      const k = `last:${nameKey(surnameHead(e.original))}`;
      if (!this.prev.has(k)) this.prev.set(k, e.substitute);
    }
    for (const e of previous) this.used.add(nameKey(e.substitute));
    // Bartholomäus next to a real Barth reads as Barth once a line break of the file's encoding falls after the h
    this.real = new Set([...reg.first.keys(), ...reg.last.keys()].filter((k) => k.length >= 4));
  }

  /** An earlier job's stand-in, unless a real person or company of this job is called that now. */
  earlier(type: string, key: string): string | undefined {
    const p = this.prev.get(`${type}:${key}`);
    return p && (nameKey(p) === key || !this.realNow.has(nameKey(p))) ? p : undefined;
  }

  /** Placeholder style: the highest number an earlier job gave (Person_004 → 4), so new ones count on. */
  highest(prefix: string): number {
    const re = new RegExp(`^${prefix}_(\\d+)$`);
    return this.previous.reduce((n, e) => Math.max(n, Number(re.exec(e.substitute)?.[1] ?? 0)), 0);
  }

  take(c: string) {
    this.used.add(nameKey(c));
  }

  /** Up to eight free stand-ins for a key, in the order pick would try them; the earlier job's first. */
  candidates(pool: string[], salt: string, key: string, type: string): string[] {
    const p = this.earlier(type, key);
    if (p) return [p];
    const out: string[] = [];
    for (const c of this.walk(pool, salt, key)) if (out.push(c) >= 8) break;
    return out.length ? out : [this.pick(pool, salt, key, type)];
  }

  /** The stand-in for a key, taken. */
  pick(pool: string[], salt: string, key: string, type: string): string {
    const p = this.earlier(type, key);
    if (p) return p;
    for (const c of this.walk(pool, salt, key)) return (this.take(c), c);
    // Once the single names run out, walk the Cartesian product from a seeded
    // offset. Both halves must still be safe names, even when the directory is large.
    let safe = this.safePools.get(pool);
    if (!safe) {
      safe = pool.filter((s) => !this.realNow.has(nameKey(s)) && this.safeAffixes(nameKey(s)));
      this.safePools.set(pool, safe);
    }
    const n = Math.max(1, safe.length);
    const start = hash(`${this.seed}:${salt}:${key}`) % (n * n);
    for (let i = 0; ; i++) {
      const at = (start + i) % (n * n);
      const base = safe.length ? `${safe[at % n]}-${safe[Math.floor(at / n)]}` : 'Alias';
      const c = !safe.length || i >= n * n ? `${base}${Math.floor(i / (n * n)) + 1}` : base;
      if (!this.used.has(nameKey(c))) return (this.take(c), c);
    }
  }

  private start(pool: string[], salt: string, key: string): number {
    return hash(`${this.seed}:${salt}:${key}`) % Math.max(1, pool.length);
  }

  /** The free stand-ins for a key, in a fixed order that starts at the key's hash. */
  private *walk(pool: string[], salt: string, key: string) {
    if (this.exhausted.has(pool)) return;
    let found = false;
    const start = this.start(pool, salt, key);
    for (let i = 0; i < pool.length; i++) {
      const c = pool[(start + i) % pool.length]!;
      if (this.free(c)) {
        found = true;
        yield c;
      }
    }
    if (!found) this.exhausted.add(pool);
  }

  private free(c: string): boolean {
    const k = nameKey(c);
    return !this.used.has(k) && this.safeAffixes(k);
  }

  private safeAffixes(k: string): boolean {
    for (let n = 4; n < k.length; n++) if (this.real.has(k.slice(0, n)) || this.real.has(k.slice(k.length - n))) return false;
    return true;
  }
}
