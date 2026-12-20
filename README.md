# antasar Mask

Mask names, companies, contact details and IDs in a folder of project files, right in your browser, before sharing them with an AI.

You get a masked copy with the same folder structure and file formats, with consistent substitutes for detected names. You can also save an optional restore file to put the real names back into an AI's answer.

Try it at [mask.antasar.com](https://mask.antasar.com) (no account required, works offline once loaded). For privacy and limits, see [SECURITY.md](SECURITY.md).

## What the output looks like

| Original | Masked |
|---|---|
| `Max Müller` | `[[Jonas Becker]]` |
| `Helix GmbH` | `[[Corvana GmbH]]` |
| `max.mueller@helix.de` | `[[person4711@corvana.example]]` |
| `+49 89 123456-78` | `[[phone]]` |
| `DE89 3704 0044 0532 0130 00` | `[[iban]]` |

- **Brackets** mark replacements in running text and cells. File names, PDF text, links and mail headers can use unbracketed replacements.
- **Contact numbers** (`[[phone]]`, `[[iban]]`) are removed permanently and do not come back on restore.
- **Fresh seed per job:** substitutes are randomised every run, so nobody can use the hosted tool to look up who a substitute stands for.

## How it works

1. **Scan for fixed patterns.** Finds values with a fixed shape: email addresses (and the names inside them), phone numbers, IBANs, IDs, logins and `@mentions`. Words that only look like a value (`Login: offen`, `Passwort: KeePass`) are never replaced across the folder.
2. **Detect people, companies and street addresses locally.** The [bardsai EU PII model](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3) reads running text, labelled table cells, document properties and file names. Column headers travel with each value, including in aligned text tables. Explicit first and last name fields help catch names in directories, and link the two halves of a name in one row. For ambiguous words already known as names, the same model can check a short local context again. A standalone company word scoring below 0.5 stays limited to marked occurrences unless a longer company name, domain, stronger prediction or review decision confirms it. A one-word company that is also a city, an industry or an ordinary word is replaced only where the model marked it. Order, invoice and tracking numbers stay for context; account, customer and policy references are masked.
3. **Replace consistently.** One register covers the folder. Names that also mean ordinary words, such as `Koch`, depend on context including model predictions, titles and person fields. Rewritten email addresses use reserved `.example` domains. With people or IDs enabled, recognized SharePoint and OneDrive sharing URLs become inert links. Links cannot be restored.
4. **Verify before saving.** The app checks marked names, runs format checks, tries the replacements again and searches for known originals in file contents and paths. Files that fail are left out. These checks can still miss personal data.

**Local AI runtime.** Setup shows which build will run and its download size, including the tokenizer. WebGPU (FP16) needs about 454 MB and WebAssembly on CPU (INT8) needs about 343 MB. That build stays in use for the whole scan. Each inference call includes a separate test sentence to catch silent failures. A failed call gets one retry on the same build. If detection fails, the scan stops before saving. There is no folder-wide text cutoff.

## Large SharePoint folders

1. Sync the library locally and select **Always keep on this device** in OneDrive. Wait for sync to finish. Avoid edits during the run. The browser reads selected files again when writing the copy.
2. Use desktop Chrome or Edge. Select the source folder. **Start masking** lets you review replacements before saving. To skip review, turn on **Save automatically** under **More options**, choose a destination, then click **Mask and save**. Verified files go in a new subfolder. Keep the recovery key separate from the copy.
3. Keep the tab open. **Pause** stops at a safe point between files or AI batches. **Resume** continues in the same tab. A model download or a file already in progress may finish first. Keep the computer awake while running. A 20 GB library can take hours or days depending on text volume and hardware. Reloading loses progress. Leave room for the copy and temporary files. ZIP output supports ZIP64, but browser storage and download limits apply. Without temporary disk storage the ZIP fallback stops at 512 MiB.
4. Check the grouped exclusions and spot-check the copy before sharing. The optional audit CSV uses input numbers and codes because even a file name can identify a person.

The 512 MiB input limit applies **per file**. Text handlers generally cap individual inputs at 50 MiB. A single ZIP or Office package has separate safety limits including 20,000 entries, 1 GiB expanded and a compression ratio check. Large individual documents or very many distinct names can still exhaust memory. Select the synced folder directly instead of a single SharePoint ZIP download.

## Nothing leaves your browser

Files are read and written inside the browser tab. You can verify every claim yourself:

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
- **Email:** Outlook (`.msg`) and `.eml`. The app drops transport headers and masks supported attachments, including text PDFs in forwarded email. It lists removed attachments in the local results.
- **PDF:** text, metadata, bookmarks, forms and attachments (via PDFium and pdf-lib)
- **Data & text:** simple RTF, CSV, TSV, JSON, JSONL, NDJSON (including Jira and Azure DevOps exports), XML, HTML, Markdown, plain text, ICS, VCF, ZIP

**Skipped files.** Standalone images, audio, video, scanned PDFs, encrypted documents, unsupported macro content, older binary Office formats and recovery keys are excluded. System files are ignored. HTML or XML exports with `.doc` or `.xls` extensions can be read when recognized. RTF with embedded objects or pictures is excluded.

**Embedded images.** By default the web app replaces supported PNG, JPEG and GIF images inside Office documents, mail attachments and ZIP files with blank images. Files with remaining detected pictures, including PDF logos, are excluded by default. Turning off **Remove embedded images** keeps unchecked pictures. There is no OCR. Encoded data, drawings and other unrecognized content may remain.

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

The probe accepts local JSONL from [Syntriq’s German PII benchmark](https://huggingface.co/datasets/syntriq/german-pii-benchmark) and [CEE-PII-Bench v0.2](https://huggingface.co/datasets/flowxai/cee-pii-bench). Both are synthetic. To reproduce the checks, download the pinned test files separately. The app never downloads them.

```bash
mkdir -p fixtures-out
curl -fL https://huggingface.co/datasets/syntriq/german-pii-benchmark/resolve/f8e92bab65d0fa8486f07d9fabdcd37fd971e493/test.jsonl -o fixtures-out/german.jsonl
curl -fL https://huggingface.co/datasets/flowxai/cee-pii-bench/resolve/84ee883574624e6fde2f81932da187f59b3253e4/ceepii_bench_v0.2_hard.jsonl -o fixtures-out/cee-hard.jsonl
node probes/model-eval.ts --input fixtures-out/german.jsonl --mask-only
node probes/model-eval.ts --input fixtures-out/cee-hard.jsonl --mask-only
```

Each line is one file in a shared folder. The probe counts a label as fully covered only when predictions or preview edits cover every non-space character, regardless of type. It reports partial coverage, misses, edits outside annotations and changes to documents with no labels. Review the partial cases with `--show` on synthetic data. The app intentionally keeps parts of addresses and company names, and datasets differ on whether tracking numbers and other IDs should be masked. Use the folder leak check to inspect saved output.

## Licences

Code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2), © Antasar GmbH.

- **Allowed:** reading, auditing, running and changing the code for any purpose, including inside your company and for clients you mask files for.
- **Not allowed:** offering it, or a modified version, to others as a commercial product or service that competes with Antasar.
- **Two years later:** each released version also becomes available under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0), with no restrictions on competing use.

The name "Antasar" and the logo are not licensed for use in other products.

The AI model, libraries and word lists keep their own licences (see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md)). Three word lists derived from Wiktionary are CC BY-SA 4.0. The build bundles every shipped licence into `licenses.txt`, linked from the app's footer.
