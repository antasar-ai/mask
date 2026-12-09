# antasar Mask

Masks names, companies, contact details and IDs in a folder of project files, in the browser. The output
is a copy with the same folders and formats in which every real name has a consistent, realistic substitute,
plus an optional restore file that puts the real names back into text written from the copy (an AI's answer,
for example). Files never leave the computer: the page talks only to the site it was loaded from.

Concept and decisions: [docs/CONCEPT.md](docs/CONCEPT.md).

## What it reads

| Format | Handler | Notes |
|---|---|---|
| Word, Excel, PowerPoint (.docx .xlsx .pptx) | `packages/core/src/formats/{docx,xlsx,pptx}.ts` | Every part has a rule: rewrite, drop or recurse; a part without a rule fails the file. Macro files are skipped. |
| Outlook .msg, .eml | `packages/core/src/formats/msg/`, `eml.ts` | Headers, bodies (plain, HTML, RTF), attachments through the other handlers. Transport headers are dropped. |
| PDF | `packages/pdf` (MuPDF, AGPL) | Text, metadata, annotations, form fields, bookmarks, embedded files. Left out of the enterprise build. |
| CSV, JSON (Jira, Azure DevOps), XML, HTML, Markdown, text, ICS/VCF, ZIP | `packages/core/src/formats/` | |

Pictures, audio and video are not checked and not copied; the app lists them.

## How it decides

1. **Scan:** patterns (email, phone, IBAN, IDs), table columns and mail headers that hold people, word lists of
   first names and surnames, and candidates: capitalised words that are in no dictionary.
2. **Classify:** the [OpenAI Privacy Filter](https://huggingface.co/openai/privacy-filter) scores candidates in
   their contexts (and reads all text in small jobs). It runs on the graphics card through WebGPU.
3. **Decide:** sure names are masked; unsure ones that occur often become questions (at most 20); the rest are
   masked. Without a graphics card the app runs on lists and patterns only and says so.
4. **Write:** every match of the register is replaced, in every file. Each written file is opened again: its own
   check, a second masking pass that must change nothing, and a raw search of all its parts.

## Run it

```bash
pnpm install
scripts/get-model.sh          # 1.7 GB into models/ (git-ignored)
pnpm dev                      # http://localhost:5173
```

## Checks

```bash
pnpm test                     # unit tests
pnpm bench --no-model         # generated project folder, masked and checked by an independent leak checker
pnpm bench --seed 7           # the same with the model (Node, CPU)
pnpm e2e                      # the app in headless Chromium: folder in, ZIP out, leak check, names back
node probes/model-eval.ts     # model and rules on labelled German and English sentences
```

`tools/fixtures` generates realistic project folders (Jira and DevOps exports, status reports, mails, contracts,
slides, budgets) with every planted value recorded, and checks masked output against that record in every
part of every file.

## Hosting

A static site. On Cloudflare (`apps/web/wrangler.jsonc`): the built app as static assets, the files over the
25 MiB asset limit (ONNX Runtime and the model) in R2, served by `apps/web/worker/index.ts`, which also sets the
security headers (CSP `connect-src 'self'`, cross-origin isolation). Upload the large files with
`apps/web/scripts/upload-large.sh`, then `npx wrangler deploy` in `apps/web`.

## Licences

Code: Apache-2.0, except `packages/pdf` (AGPL-3.0, because of MuPDF). Model: Apache-2.0. Word lists and their
sources: [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md); the surname list comes from Wiktionary
(CC BY-SA 4.0) and needs a decision before the repository is made public.
