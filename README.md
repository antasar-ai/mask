# antasar Mask

Masks names, companies, contact details and IDs in a folder of project files, in the browser. The output
is a copy with the same folders and formats in which every real name has a consistent, realistic substitute,
plus an optional restore file that puts the real names back into text written from the copy (an AI's answer,
for example). Files never leave the computer: the page talks only to the site it was loaded from.

Concept and decisions: [docs/CONCEPT.md](docs/CONCEPT.md). What it guarantees and what not: [SECURITY.md](SECURITY.md).

## What it reads

| Format | Handler | Notes |
|---|---|---|
| Word, Excel, PowerPoint (.docx .xlsx .pptx) | `packages/core/src/formats/{docx,xlsx,pptx}.ts` | Every part has a rule: rewrite, drop or recurse; a part without a rule fails the file. Macro files are skipped. |
| Outlook .msg, .eml | `packages/core/src/formats/msg/`, `eml.ts` | Headers, bodies (plain, HTML, RTF), attachments through the other handlers. Transport headers are dropped. |
| PDF | `packages/pdf` (MuPDF, AGPL) | Text, metadata, annotations, form fields, bookmarks, embedded files. Left out of the enterprise build. |
| CSV, JSON (Jira, Azure DevOps), XML, HTML, Markdown, text, ICS/VCF, ZIP | `packages/core/src/formats/` | Jira account IDs, `[~user]` mentions, DevOps identities and @mentions become `[id]` or the person's substitute. |

Not copied, and listed with the reason: pictures, audio and video; PDFs with a scanned page or an OCR layer
over a page image (the image would still show the names); encrypted files; Office files with macros; system
files (.DS_Store, Thumbs.db). Pictures inside documents are copied without their photo details (EXIF, XMP,
PNG text: author, camera, place); what they show is not checked, and the done screen says so. SVG pictures
are text and are masked.

## How it decides

1. **Scan:** patterns (email, phone, IBAN, IDs), table columns and mail headers that hold people, word lists of
   first names and surnames, and candidates: capitalised words that are in no dictionary.
2. **Classify:** the [bardsai EU PII model](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3)
   (ModernBERT, int8, 309 MB, Apache 2.0) reads each file whole, up to 20 million characters of distinct text, then
   every candidate in a few of its contexts. It runs on the graphics card (WebGPU, fp16, 420 MB) where the set up's
   system check finds one usable, and on the processor (WebAssembly, int8) everywhere else: about 11,000 and
   1,000 characters a second on a laptop. When the card fails or computes wrongly, the processor takes over.
3. **Decide:** the model decides what is a name and a company; word lists only parse names, propose them and pick
   substitutes. A name in running text is masked on the model's word, on a list or not ("Best," closing a mail is
   no surname, "Kunde Brandt Logistik GmbH" is the company Brandt Logistik). Fixed formats (emails, phones, IBANs,
   IDs), mail headers, person columns, author fields and a title before a name need no model. Once someone is
   known, their surname is replaced wherever it reads as a name, also where it is a word ("Freund ist
   informiert"): the model misses such a name on its own. Unsure names that occur often become questions (at most
   20). With the AI model switched off, the app masks only known names that are no ordinary words, plus the
   patterns, and says so.
4. **Write:** every match of the register is replaced, in every file. Each written file is opened again: its own
   check, a second masking pass that must change nothing, and a raw search of all its parts, the names of the files
   inside it and its path. A part the raw search cannot open fails the check.

Everything replaced in running text and table cells is marked, so an AI knows what was replaced, and putting it
back is exact: names `[[Jonas Becker]]` (a genitive stays outside: `[[Becker]]s`), companies, streets, email
addresses `[[person4711@maldorin.example]]`, host names `[[altrion-it.de]]`, initials `[[TK]]`, and removed details
`[[phone]]`, `[[iban]]`, `[[id]]`. Rounded amounts are the real figure and stay unmarked, as do file names, mail
headers, links and PDF text. The done screen has a short prompt to copy for the AI; restore removes the marks
(`[[phone]]` goes back to `[phone]`: the number itself never comes back), and also finds stand-ins an AI wrote
without them.

Substitutes are drawn with a random seed per job, so the public tool cannot be used to confirm who a substitute
stands for. A follow-up job that is given the earlier restore file reuses its seed and substitutes, placeholders
(Person_004) included.

The report (CSV) states the version and commit, whether the AI model ran, the settings, the answers given in the
review, and each file's outcome under its masked name. It holds no real name and no substitute.

## Run it

```bash
pnpm install
scripts/get-model.sh          # 309 MB into models/ (git-ignored); --gpu adds the graphics card's 420 MB
pnpm dev                      # http://localhost:5173
```

## Checks

```bash
pnpm test                     # unit tests
pnpm bench --no-model         # generated project folder, masked and checked by an independent leak checker
                              # (--max-leaks 0 --min-keep 1 fails on any leak or lost keep term, as CI does)
pnpm bench --seed 7           # the same with the model (Node, CPU)
pnpm e2e                      # the app in headless Chromium: folder in, ZIP out, leak check, names back
node probes/model-eval.ts     # model and rules on labelled German and English sentences
node probes/precision.ts      # the other error: words replaced or asked about that are not names
```

`tools/fixtures` generates realistic project folders (Jira and DevOps exports, status reports, mails, contracts,
slides, budgets) with every planted value recorded, and checks masked output against that record in every
part of every file.

## Hosting

A static site at mask.antasar.com. On Cloudflare (`apps/web/wrangler.jsonc`): the built app as static assets, the
model (over the 25 MiB asset limit) in R2, served by `apps/web/worker/index.ts`. The Worker runs for `/models/*`
only; every other file gets the same security headers (CSP `connect-src 'self'`, cross-origin isolation, HSTS)
from the `_headers` file the build writes from `apps/web/security.ts`. No workers.dev address, no preview links.
Upload the model with `apps/web/scripts/upload-large.sh`, then `pnpm build` and `npx wrangler deploy` in `apps/web`.
`npx wrangler dev --local` after `scripts/upload-large.sh --local` runs the same Worker on this computer.

## PDF engine

MuPDF (AGPL) stays: it removes text from content streams, which redaction needs, and passes the leak checker on
generated and real PDFs. Checked alternatives: PDFium through EmbedPDF (MIT/Apache) claims redaction but removal
from content streams is unverified; pdf.js with pdf-lib cannot remove text; open-redact-pdf is early. Apryse and
Nutrient would work but are commercial. A permissive second engine can join behind a flag once it passes the same
leak check. The enterprise build leaves PDF out, which keeps that build free of AGPL code.

## Licences

Code: Apache-2.0, except `packages/pdf` (AGPL-3.0, because of MuPDF). Model: Apache-2.0. Word lists and their
sources: [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md); the surname list comes from Wiktionary
(CC BY-SA 4.0) and needs a decision before the repository is made public.
