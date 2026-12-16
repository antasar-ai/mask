# antasar Mask

Mask names, companies, contact details and IDs in a folder of project files, right in your browser, before sharing them with an AI.

You get a masked copy with the same folder structure and file formats, where every real name has a consistent, realistic substitute. You can also save an optional restore file to put the real names back into an AI's answer.

Try it at [mask.antasar.com](https://mask.antasar.com) (no account required; works offline once loaded). For full security guarantees and limits, see [SECURITY.md](SECURITY.md).

## What the output looks like

| Original | Masked |
|---|---|
| `Max Müller` | `[[Jonas Becker]]` |
| `Helix GmbH` | `[[Corvana GmbH]]` |
| `max.mueller@helix.de` | `[[person4711@corvana.example]]` |
| `+49 89 123456-78` | `[[phone]]` |
| `DE89 3704 0044 0532 0130 00` | `[[iban]]` |

- **Brackets** mark every replacement so the AI knows what was masked and restore stays exact.
- **Contact numbers** (`[[phone]]`, `[[iban]]`) are removed permanently and do not come back on restore.
- **Fresh seed per job:** substitutes are randomised every run, so nobody can use the hosted tool to look up who a substitute stands for.

## How it works

1. **Scan for fixed patterns.** Finds values with a fixed shape: email addresses (and the names inside them), phone numbers, IBANs, IDs, logins, `@mentions`, and street addresses with house numbers.
2. **Detect people and companies locally.** The [bardsai EU PII model](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3) (ModernBERT, Apache-2.0) reads running text, table cells (with their column headers), document properties, and file names. No word list or column rule decides whether something is a name.
3. **Replace consistently.** Every match gets the same substitute across all files. Unambiguous names (`Okonkwo`) are replaced everywhere; names that are also common words or places (`Koch`, `Herbst`) are replaced only where the model marks them; initials (`MK`) are replaced for high-confidence people where they stand as initials. A name the model marks is masked whole where it stands, also when no rule splits it into first name and surname (`ANNA SCHMIDT`, `Emma LEE`, `Karl Theodor von und zu Guttenberg`).
4. **Verify before saving.** Each written file is checked four ways: every name the model marked was replaced (or kept by you), it still opens cleanly, a second masking pass changes nothing, and a raw search of file contents and paths finds no leftover originals. Any file that fails is left out and listed.

**Local AI runtime:** The model runs in your browser on WebGPU (`fp16`, 420 MB) where available, or falls back to WebAssembly (`int8`, 309 MB). It downloads once and is cached. If it can't download, start, or run, nothing is masked: the app explains why and what to try.

**Run report:** Each run also writes a CSV report with the version, settings, review decisions, and per-file outcomes under their masked names. It contains no real names and no substitutes.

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
- **Email:** Outlook (`.msg`), `.eml` (transport headers are dropped; attachments are masked too)
- **PDF:** text, metadata, bookmarks, forms and attachments (via PDFium and pdf-lib)
- **Data & text:** CSV, JSON (including Jira and Azure DevOps exports), XML, HTML, Markdown, plain text, ICS, VCF, ZIP

**Skipped (and listed with the reason):** standalone images, audio, video, scanned PDFs, encrypted files, macro-enabled Office files, and system files.

**Embedded images:** images inside documents have their metadata (EXIF, XMP, PNG text) stripped, but their pixels are not inspected.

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

## Licences

Code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2), © Antasar GmbH.

- **Allowed:** reading, auditing, running and changing the code for any purpose, including inside your company and for clients you mask files for.
- **Not allowed:** offering it, or a modified version, to others as a commercial product or service that competes with Antasar.
- **Two years later:** each released version also becomes available under [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0), with no restrictions on competing use.

The name "Antasar" and the logo are not licensed for use in other products.

The AI model, libraries and word lists keep their own licences (see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) and [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md)). Three word lists derived from Wiktionary are CC BY-SA 4.0. The build bundles every shipped licence into `licenses.txt`, linked from the app's footer.
