// The AI model in models/ (git-ignored), checked file by file against MODEL_FILES (packages/model/src/files.ts).
//
//   node scripts/model.ts get      downloads the files models/ lacks from mask.antasar.com (pnpm dev runs this)
//   node scripts/model.ts upload   puts the files the site lacks into its R2 bucket (pnpm ship runs this)

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { MODEL_FILES, MODEL_ID, modelFiles } from '../packages/model/src/files.ts';

const SITE = `https://mask.antasar.com/models/${MODEL_ID}/`;
const BUCKET = 'antasar-mask-large';
const DIR = join(import.meta.dirname, '..', 'models', MODEL_ID);
const MB = (n: number) => `${Math.round(n / 1e6)} MB`;

const loaded = [...new Set([...modelFiles('q8'), ...modelFiles('fp16')])].sort().join();
if (loaded !== Object.keys(MODEL_FILES).sort().join()) throw new Error('MODEL_FILES must list exactly the files modelFiles() loads');

async function digest(file: string, algorithm: 'sha256' | 'md5'): Promise<string> {
  const h = createHash(algorithm);
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

async function get(): Promise<void> {
  let bytes = 0;
  for (const [name, { size, sha256 }] of Object.entries(MODEL_FILES)) {
    const file = join(DIR, name);
    if (existsSync(file) && statSync(file).size === size) continue;
    process.stdout.write(`model: downloading ${name} (${MB(size)}) ... `);
    const res = await fetch(SITE + name);
    if (!res.ok || !res.body) throw new Error(`${SITE}${name}: HTTP ${res.status}`);
    mkdirSync(dirname(file), { recursive: true });
    const h = createHash('sha256');
    const hashing = new Transform({ transform: (chunk, _, done) => (h.update(chunk), done(null, chunk)) });
    await pipeline(Readable.fromWeb(res.body as never), hashing, createWriteStream(`${file}.part`));
    const got = h.digest('hex');
    if (got !== sha256) {
      rmSync(`${file}.part`);
      throw new Error(`${name}: SHA-256 ${got}, expected ${sha256}`);
    }
    renameSync(`${file}.part`, file);
    bytes += size;
    console.log('ok');
  }
  console.log(`model: ready in models/${bytes ? ` (${MB(bytes)} downloaded)` : ''}`);
}

async function upload(): Promise<void> {
  for (const [name, { sha256 }] of Object.entries(MODEL_FILES)) {
    const file = join(DIR, name);
    if (!existsSync(file) || (await digest(file, 'sha256')) !== sha256) throw new Error(`models/${MODEL_ID}/${name} is missing or differs from MODEL_FILES: run pnpm model`);
    // R2's ETag is the file's MD5: the site has this file when they match (weak, W/"…", when Cloudflare compressed it)
    const head = await fetch(SITE + name, { method: 'HEAD' }).catch(() => undefined);
    if (head?.ok && head.headers.get('etag')?.replace(/^W\//, '').replaceAll('"', '') === (await digest(file, 'md5'))) {
      console.log(`model: ${name} already on the site`);
      continue;
    }
    console.log(`model: uploading ${name}`);
    execFileSync('pnpm', ['--filter', '@antasar/mask-web', 'exec', 'wrangler', 'r2', 'object', 'put', `${BUCKET}/models/${MODEL_ID}/${name}`, '--file', file, '--remote'], { stdio: 'inherit' });
  }
}

const command = process.argv[2];
if (command === 'get') await get();
else if (command === 'upload') await upload();
else throw new Error('usage: node scripts/model.ts get|upload');
