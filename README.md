# antasar Mask

Mask names, companies, contact details and IDs in a folder of project files, right in your browser, before sharing them with an AI.

The app writes a masked copy with the same folder structure and file formats, replacing detected names with consistent substitutes. An optional restore file lets you put the real names back into an AI's answer.

Try it at [mask.antasar.com](https://mask.antasar.com). No account is required, and it works offline once loaded. For privacy guarantees and limits, see [SECURITY.md](SECURITY.md).

## What the output looks like

| Original | Masked |
|---|---|
| `Max Müller` | `[[Jonas Becker]]` |
| `Helix GmbH` | `[[Corvana GmbH]]` |
| `max.mueller@helix.de` | `[[person4711@corvana.example]]` |
| `+49 89 123456-78` | `[[phone]]` |
| `DE89 3704 0044 0532 0130 00` | `[[iban]]` |

- Replacements in running text and cells are wrapped in `[[brackets]]`. File names, PDF text, links and mail headers can use plain replacements instead.
- Contact details like `[[phone]]` and `[[iban]]` are stripped permanently and cannot be restored.
- Dates stay: created and modified dates inside Office, PDF and calendar files are not changed, and files in the ZIP download keep their original modified date. A save into a folder gets today's date, because browsers cannot set file dates; the restore file lists each file's original path and modified date. Browsers cannot read a file's created date.
- Substitutes are randomised per run, so nobody can use the hosted tool to look up who a substitute stands for.

## How it works

1. Pattern scan: finds fixed-shape values such as email addresses (and names inside them), phone numbers, IBANs, IDs, logins and `@mentions`. Common non-values like `Login: offen` or `Passwort: KeePass` are ignored.
2. Local AI detection: the [bardsai EU PII model](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3) reads running text, table cells with their column headers, document properties and file names to find people, companies and street addresses. Order, invoice and tracking numbers stay for context, while account, customer and policy references are masked.
3. Consistent replacement: one register covers the whole folder. Ambiguous words like `Koch` or one-word company names that are also cities or common words are only replaced when context supports it. Email domains become reserved `.example` addresses, and recognized SharePoint or OneDrive sharing links are neutered (and cannot be restored).
4. Pre-save checks: before writing, the app checks marked names, validates output formats, re-runs replacements to confirm nothing changes, and scans contents and paths for known originals. Files that fail are left out, though these checks can still miss personal data.

The model runs locally on WebGPU (FP16, about 454 MB including tokenizer) or WebAssembly on CPU (INT8, about 343 MB). Setup picks one build for the whole scan. Each batch includes a check sentence to catch silent inference failures; if detection fails after a retry, the scan stops before saving. There is no folder-wide text cutoff.

## Large SharePoint folders

1. Sync the library locally in OneDrive, choose Always keep on this device, and wait for sync to finish. Select the synced folder directly instead of a SharePoint ZIP download, and avoid editing files during the run.
2. Open the app in desktop Chrome or Edge and select the folder. Use Start masking to review replacements first, or turn on Save automatically under More options to pick a destination and run with Mask and save. Verified files go into a new subfolder; keep the recovery key separate.
3. Keep the tab open and the computer awake. Pause stops at a safe boundary and Resume continues in the same tab, while reloading loses progress. A 20 GB library can take hours or days depending on text volume and hardware.
4. Review the grouped exclusions and spot-check the output before sharing. The optional audit CSV uses input numbers and codes rather than file paths, because file names can identify people.

Files are capped at 512 MiB each (50 MiB for most text formats). ZIP and Office archives also have safety caps (20,000 entries, 1 GiB expanded, plus a compression-ratio check). ZIP output uses ZIP64 where browser disk storage is available; the in-memory fallback stops at 512 MiB.

## Nothing leaves your browser

Files are read and written inside the browser tab. You can verify every claim yourself:

| Claim | How to check |
|---|---|
| Only talks to its own site | `curl -sI https://mask.antasar.com \| grep -i content-security` shows `connect-src 'self'`. Headers live in [`apps/web/security.ts`](apps/web/security.ts). |
| Loads only app code, word lists and model | Open DevTools → Network during a run: requests go to `/assets/`, `/data/` and `/models/` only. |
| Works offline | After the page and model load, disconnect from the network and run a folder. |
| AI model runs locally | [`packages/model/src/pii-model.ts`](packages/model/src/pii-model.ts) sets `allowRemoteModels = false`. Runs on WebGPU or WebAssembly; no AI API is called. |
| No server-side processing | The only server code is [`apps/web/worker/index.ts`](apps/web/worker/index.ts), which serves model files from storage and sees no user data. |
| No tracking | No analytics, cookies or accounts. The browser stores the cached app/model (Cache Storage), the ZIP being built (Origin Private File System) and, when you create a recovery key, a copy of the latest one (IndexedDB) so the next batch can continue on it. |
| Deployed build matches a commit | The footer and CSV report show the version and commit hash, e.g. `0.1.0+a96265d`. |

You can also [run it yourself](#run-locally) and host the static build on your own server.

## Supported formats

- Office: Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`)
- Email: Outlook (`.msg`) and `.eml`. Transport headers are dropped, supported attachments (including text PDFs) are masked, and removed attachments are listed in the results.
- PDF: text, metadata, bookmarks, forms and attachments (via PDFium and pdf-lib)
- Process models: BPMN, DMN and CMMN (`.bpmn`, `.dmn`, `.cmmn`, or saved as `.xml`). Labels, documentation, assignees and scripts are masked; element IDs that contain names are renamed the same way everywhere, and the file is only written if every reference still resolves, so it still opens in Camunda, Signavio or bpmn.io.
- Data and text: simple RTF, CSV, TSV, JSON, JSONL, NDJSON (including Jira and Azure DevOps exports), XML, HTML, Markdown, plain text, ICS, VCF and ZIP

Standalone images, audio, video, scanned PDFs, encrypted files, unsupported macros, older binary Office formats, RTF with embedded objects and recovery keys are skipped. Before the scan, setup shows the selected files by type and how many can't be masked. By default they stay out of the copy. Choosing Include unmasked copies them unchanged under masked names, except damaged files, files over the size limit and recovery keys. They're flagged on the last page and in the audit report. System files are ignored. HTML or XML exports with `.doc` or `.xls` extensions are read when recognized.

By default, supported PNG, JPEG and GIF images inside Office files, mail attachments, mail bodies and ZIP files are replaced with blank images, and files with other detected pictures (such as PDF logos) are excluded. Turning off Remove embedded images keeps them unchecked. There is no OCR, so drawings or encoded content can still leak personal data.

## Run locally

Requires Node 24 and pnpm.

```bash
git clone https://github.com/antasar-ai/mask && cd mask
pnpm install
pnpm dev                      # http://localhost:5173
```

The first `pnpm dev` downloads the AI model (763 MB: the WebGPU and the WebAssembly version) from mask.antasar.com into `models/` and checks every file against the checksums in [`packages/model/src/files.ts`](packages/model/src/files.ts). Later starts use that copy and work offline. `pnpm model` downloads it without starting the server.

## Deploy

The site runs on Cloudflare: the app as static assets, the model from the R2 bucket `antasar-mask-large` through [`apps/web/worker/index.ts`](apps/web/worker/index.ts). With wrangler logged in to the account (`pnpm --filter @antasar/mask-web exec wrangler login`):

```bash
pnpm ship                     # build, upload model files the bucket lacks, deploy to mask.antasar.com
```

To host it elsewhere, serve `apps/web/dist` (from `pnpm build`) with the headers from [`apps/web/security.ts`](apps/web/security.ts) and `models/` under `/models/`. The cross-origin isolation headers (COOP/COEP) are required.

## Tests

```bash
pnpm test                     # unit tests
pnpm bench --oracle           # leak check on generated project folders; without --oracle it uses the real model
pnpm e2e                      # full app in headless Chromium: folder in, ZIP out, leak check, restore
node probes/model-eval.ts     # the model against labelled German and English sentences
node probes/precision.ts      # false positives: non-names replaced or asked about
```

The oracle marks exactly the people and companies [`tools/fixtures`](tools/fixtures) planted, so the benchmark tests the masker without the model. CI runs type checks, unit tests, the oracle benchmark on seven generated folders (any leak fails) and the e2e test.

### Evaluate on independent data

The probe accepts local JSONL from [Syntriq’s German PII benchmark](https://huggingface.co/datasets/syntriq/german-pii-benchmark) and [CEE-PII-Bench v0.2](https://huggingface.co/datasets/flowxai/cee-pii-bench). Both are synthetic; download them separately (the app never fetches them):

```bash
mkdir -p fixtures-out
curl -fL https://huggingface.co/datasets/syntriq/german-pii-benchmark/resolve/f8e92bab65d0fa8486f07d9fabdcd37fd971e493/test.jsonl -o fixtures-out/german.jsonl
curl -fL https://huggingface.co/datasets/flowxai/cee-pii-bench/resolve/84ee883574624e6fde2f81932da187f59b3253e4/ceepii_bench_v0.2_hard.jsonl -o fixtures-out/cee-hard.jsonl
node probes/model-eval.ts --input fixtures-out/german.jsonl --mask-only
node probes/model-eval.ts --input fixtures-out/cee-hard.jsonl --mask-only
```

Each line is treated as one file in a shared folder. A label counts as covered only when every non-space character is masked, and the probe reports partial coverage, misses, extra edits and edits to unlabelled files. Inspect partial cases with `--show` (the app intentionally keeps parts of addresses and company names, and datasets disagree on tracking numbers and similar IDs), or run the folder leak check on saved output.

## Licences

Code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2), © Antasar GmbH.

- You may read, audit, run and change the code for any purpose, including inside your company and for clients you mask files for.
- You may not offer it, or a modified version, to others as a commercial product or service that competes with Antasar.
- Two years after release, each version also becomes available under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) with no restrictions on competing use.

The name "Antasar" and the logo are not licensed for use in other products.

The AI model, libraries and word lists keep their own licences (see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md)). Three word lists derived from Wiktionary are CC BY-SA 4.0. The build bundles every shipped licence into `licenses.txt`, linked from the app's footer.
