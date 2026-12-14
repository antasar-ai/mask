# antasar Mask

Mask names, companies, contact details and IDs in a folder of project files, right in your browser, before sharing them with an AI.

You get a copy with the same folder structure and file formats, where every real name has a consistent, realistic substitute, plus an optional restore file to put the real names back into an AI's answer.

Try it at [mask.antasar.com](https://mask.antasar.com) (no account, works offline once loaded). Security guarantees and limits: [SECURITY.md](SECURITY.md).

## What the output looks like

| Original | Masked |
|---|---|
| `Max Müller` | `[[Jonas Becker]]` |
| `Helix GmbH` | `[[Corvana GmbH]]` |
| `max.mueller@helix.de` | `[[person4711@corvana.example]]` |
| `+49 89 123456-78` | `[[phone]]` |
| `DE89 3704 0044 0532 0130 00` | `[[iban]]` |

Brackets mark every replacement so an AI knows what was masked and restore is exact. Removed numbers (`[[phone]]`, `[[iban]]`) do not come back on restore. Substitutes use a fresh random seed per job, so nobody can use the hosted tool to look up who a substitute stands for.

## How it works

1. **Scan.** Patterns find only what has a fixed shape: email addresses (and the name in them), phone numbers, IBANs, IDs, logins and @mentions, streets with a house number.
2. **Classify.** The [bardsai EU PII model](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3) (ModernBERT, Apache-2.0) reads every piece of text (running text, table cells with their column name, document properties, file names) and decides what is a person or a company. No word list or column rule decides a name. It runs on WebGPU (fp16, 420 MB) where available and falls back to WebAssembly (int8, 309 MB); it downloads once and is cached. Without it, only fixed shapes and your own words are masked.
3. **Replace.** A name that means nothing else (Okonkwo) is replaced wherever it stands. A name that is also a word or a place (Koch, Herbst) is replaced where the model marked it, and in all its capitalised mentions once the model marked most of them, never in lower case. Initials (MK) are replaced for people the model is sure of, where they stand as initials.
4. **Write and verify.** Every match is replaced consistently across all files. Each written file is reopened and checked three ways: valid format, idempotent second pass, and a raw byte/path search for any leaked original value. Files that fail are left out and listed.

Each run also writes a CSV report with the version, settings, review answers and per-file outcomes under their masked names. It contains no real names and no substitutes.

## Nothing leaves your browser

Files are read and written inside the browser tab. You can check every claim yourself:

| Claim | How to check |
|---|---|
| Only talks to its own site | `curl -sI https://mask.antasar.com \| grep -i content-security` shows `connect-src 'self'`. Headers live in [`apps/web/security.ts`](apps/web/security.ts). |
| Loads only app code, word lists and model | Open DevTools → Network during a run: requests go to `/assets/`, `/data/` and `/models/` only. |
| Works offline | After the page and model load, disconnect from the network and run a folder. |
| AI model runs locally | [`packages/model/src/pii-model.ts`](packages/model/src/pii-model.ts) sets `allowRemoteModels = false`. Runs on WebGPU or WebAssembly; no AI API is called. |
| No server-side processing | The only server code is [`apps/web/worker/index.ts`](apps/web/worker/index.ts), which serves model files from storage and sees no user data. |
| No tracking | No analytics, cookies or accounts. The browser stores only the cached app/model (Cache Storage) and the ZIP being built (Origin Private File System). |
| Deployed build matches a commit | The footer and CSV report show the version and commit hash, e.g. `0.1.0+a96265d`. |

You can also [run it yourself](#run-locally) and host the static build on your own server.

## Supported formats

- **Office:** Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`)
- **Email:** Outlook (`.msg`), `.eml` (transport headers are dropped; attachments are masked too)
- **PDF:** text, metadata, bookmarks, forms and attachments (via PDFium and pdf-lib)
- **Data & text:** CSV, JSON (including Jira and Azure DevOps exports), XML, HTML, Markdown, plain text, ICS, VCF, ZIP

**Skipped (and listed with the reason):** standalone images, audio and video, scanned PDFs, encrypted files, macro-enabled Office files, and system files. Embedded images inside documents keep their pixels unchecked, with photo metadata (EXIF, XMP, PNG text) stripped.

## Run locally

Requires Node 24 and pnpm.

```bash
pnpm install
scripts/get-model.sh          # downloads 309 MB CPU model into models/; add --gpu for the 420 MB WebGPU version
pnpm dev                      # http://localhost:5173
pnpm build                    # static output in apps/web/dist
```

To self-host, serve `apps/web/dist` with the headers from [`apps/web/security.ts`](apps/web/security.ts) and the model files under `/models/`. The cross-origin isolation headers (COOP/COEP) are required.

## Tests

```bash
pnpm test                     # unit tests
pnpm bench --oracle           # masks a generated project folder and runs an independent leak checker (--oracle: a stand-in
                              # that marks exactly the planted people and companies; without it, the real model in models/)
pnpm e2e                      # full app in headless Chromium: folder in, ZIP out, leak check, restore
node probes/model-eval.ts     # the model against labelled German and English sentences
node probes/precision.ts      # checks for false positives (non-names replaced or asked about)
```

CI runs type checks, unit tests, the leak benchmark with the oracle across six generated folders plus one 8× larger (any leak fails CI), and the browser e2e test. [`tools/fixtures`](tools/fixtures) generates the synthetic project folders (Jira/DevOps exports, status reports, emails, contracts, slides and budgets) with every planted value recorded.

## Licences

Code is licensed under [Apache-2.0](LICENSE). The AI model, libraries and word lists keep their own licences (see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md)). Three word lists derived from Wiktionary are CC BY-SA 4.0. The build bundles every shipped licence into `licenses.txt`, linked from the app's footer.
