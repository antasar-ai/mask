# antasar Mask: concept

Working name. Draft 4 for staff-engineer review, 9 December 2026. Clickable prototype: [prototype/clickdummy.html](../prototype/clickdummy.html). Changes since draft 1 are listed under [What changed after review](#what-changed-after-review).

**Recommendation.** Build a static web app that runs entirely in the user's browser (Edge or Chrome), published as open source.

- **In:** the user drops a folder or files.
- **Found:** people with their emails and phone numbers, companies, addresses, and bank and ID numbers. Project codenames are masked when the user lists them. Amounts are found too, if the user wants.
- **Asked:** a few questions where the app is unsure: none to five for a typical folder, never more than 20.
- **Out:** a mirrored folder with the same formats and structure, in which every real name has a consistent, realistic substitute. `Max Müller` becomes `Jonas Becker`, and "der Max" becomes "der Jonas".
- **Restore file (optional):** downloaded separately; it brings the real names back in any AI result.

The AI model for names in running text is bardsai's open-source EU PII model. It downloads once and runs on the user's machine: on the graphics card (616 MB) where the browser offers a usable one, on the processor (309 MB) everywhere else.

**Ask.** Confirm the defaults in [Decisions to confirm](#decisions-to-confirm). We then build in the order given in [Build order](#build-order). There is no separate spike: each open risk is an automated probe or test in the repository, or a measurement the app takes on the user's machine.

![Architecture: read, discover, register, check, questions, write, all inside the browser](architecture.svg)

**Terms used in this document.**

- **Register:** the list of everything to mask, one entry per real person, company or project, with all spellings.
- **Substitute:** what replaces a real value in the output.
- **Restore file:** the register saved to disk, so names can be brought back later.
- **Check:** the automatic leak scan of the masked text before anything is written.
- **Preview:** the user's before/after look at real files.
- **Verify:** re-opening each written file to prove it is intact and clean.

## Four design choices carry the product

1. **Discover once, replace everywhere.** Finding out *who and what* is sensitive is the expensive part. It runs once and produces the register. Writing is then plain lookup-and-replace over the register: fast and deterministic. The same person gets the same substitute in every file, so relations across files survive for the analysis.
2. **Structure before AI.** A column called `Assignee`, a `From:` header, a salutation, a legal suffix or a valid IBAN identifies personal data with certainty and at almost no cost. The AI model only classifies what is left: unknown words that may be names in running text.
3. **When unsure, mask.** Uncertain candidates that the user is not asked about are masked by default. The check renders the masked text with placeholders, whatever style the user chose. Any real-looking name left in that rendering is therefore a finding, not a substitute.
4. **Rewrite what is known, drop what can leak, fail what is unknown.** Every format handler has a policy for every part of a file:
   - Text parts are rewritten.
   - Parts that can leak and are not needed (thumbnails, custom properties, mail transport headers) are dropped.
   - Embedded files are processed recursively.
   - Parts known to be inert (styles, themes) are copied.
   - An unknown part fails the file and is named in the report.

   Every written file is then verified.

## The flow: each choice right before the step it affects

The clickdummy shows the flow. The rules behind it:

- Every choice comes right before the step it affects.
- No question interrupts a running step.
- The end screen only informs.
- Nothing is fixed after writing, because the check runs before writing.

| Step | What the user sees | What the user does |
|---|---|---|
| 1. Add | A large drop zone for a folder or files, with **Choose folder**. Small links below it: example folder, paste text instead, restore names, export guides for Jira, Azure DevOps, SharePoint, Confluence, Outlook and MS Project | Drops or picks a folder |
| 2. Set up | Left: the folder as a familiar tree, each folder marked "will be masked" or "skipped" (images, video). Right: **What to mask**: checkboxes for people with their emails and phone numbers, companies, addresses, bank and ID numbers, and amounts (off by default); below them one field, **Also mask these words**, for project codenames and internal names. **Detection**: Thorough (recommended, needs the AI model) or Basic (no download; names in running text can remain). **Names become**: realistic names or placeholders. **Advanced**, closed by default (see below). One line with the time, estimated from file count and types | **Continue**, or **Try a sample first** |
| 3. Model | Only for Thorough, and only the first time: what the model is (bardsai EU PII model, open source, runs on this computer, nothing is sent to anyone), its size, a Download button, then progress with megabytes, speed and time left. Afterwards an optional demo: "Turn off your network now; everything keeps working." A link to use Basic instead | Downloads, then **Start scan** |
| 4. Scan | A checklist with progress and time left: read files; find names in tables, mail headers, greetings and signatures; classify unknown words with the model; check the masked result | Nothing. Leaves the tab open and can work in other apps |
| 5. Review | Announced: "4 questions, then a preview." Questions one at a time, each with its text snippet, and **Skip, use the defaults**. Then the preview: any file from the folder (pick one, or a random one), before and after, next to "What happens to your data", one line per kind of data with count, rule and example. "See all entries" lists every register entry with Mask or Keep | Answers or skips, checks a few files, **Continue** |
| 6. Save | Location for the masked copy, restore file on or off (it downloads separately), optional password. Then progress: files written and verified, files per second, current file, time left (measured from the first seconds of writing) | Picks a folder, **Save masked copy** |
| Done | Information only: files masked, replacements, files not copied with the reason per group (including files that could not be masked safely, with details in the report), images inside documents that were kept unchecked, where the restore file is | Saves the report, or starts over |
| Restore | From the start page or Done: drop an AI result (Markdown, Word, Excel) and the restore file; substitutes turn back into real names | Two drops, password if one was set |

**Try a sample first** scans about 50 files across all types in under a minute. It shows the questions and the preview, and it measures the time for the whole folder on this computer. Answers carry over to the full run, so nothing is asked twice.

**Paste text** is a secondary entry for a quick look. Pasted text is masked on the spot with the same rules. A second box takes the AI's answer and puts the real names back from the same in-memory register. Nothing is stored.

**Advanced settings** (closed by default):

| Setting | Default |
|---|---|
| Keep first names (`Max Müller` → `Max Becker`) | Off |
| Ask at most this many questions (0: never ask, defaults decide) | 20 |
| Ask only about names mentioned at least this often | 3 |
| Mask a candidate when the model is at least this sure | 50% |
| Never mask these words | IT vendors and products (SAP, Microsoft, Azure, Jira, ServiceNow, …), city names |

UX rules:

- **Entities, not occurrences.** "Max Müller, 1,284 mentions in 412 files" is one decision, not 1,284.
- **Few questions, scaled to the job.** A question is asked only when a candidate is both uncertain and frequent. Typical candidates are low-confidence model hits, common words that may be names ("Mark", "Weiß") and leftovers found by the check. Codenames are not guessed: the user knows them and lists them in Set up. Questions are ordered by mentions and never exceed 20. A folder of a few hundred files usually gets none to five. Below the threshold the default decides, and every decision stays changeable in "See all entries".
- **Settings are stated as outcomes.** "214 people: realistic names, e.g. Max Müller → Jonas Becker".
- **Familiar patterns.** Folder tree, before/after view, progress with time left. It should feel like Explorer and a file sync tool, not like a data science workbench.
- **Honest about limits.** If the time is very long, or a feature is blocked on this machine, the app says so before the scan and suggests what to do (split the folder, use Basic).
- **The source folder is read-only.** Output always goes to a new folder.
- **English UI**, German as second language.

## Browser-only is the right runtime for DACH enterprises

The deciding constraint is not compute. A business user at a large German enterprise usually cannot install software, and the data protection officer must be able to check the privacy claim.

| Option | Privacy proof | Effort to start at a customer | Power | Maintenance | Verdict |
|---|---|---|---|---|---|
| **Static web app in Edge or Chrome** | Strong: no server accepts data, the browser blocks other hosts, works offline | None: a URL. IT can also host a release internally | Enough, with Web Workers and WebAssembly threads | Lowest | **Build this** |
| Desktop app (Tauri) | Strong | Needs install rights, usually an IT ticket | Highest | Code signing, updates per OS | Later, as a wrapper around the same code |
| Docker or CLI | Strong | Business users have neither | High | Medium | Later, as the privacy proxy for our connectors |
| Hosted SaaS | Weak: data leaves the machine | None | High | High, plus a data processing agreement | Reject |

Constraints we accept, and how the app handles them:

- **Chromium only.** Folder read and write (`showDirectoryPicker`) exists in Edge and Chrome, not in Firefox or Safari. Other browsers can use paste mode and single files with a ZIP download.
- **Some folders cannot be picked.** Chromium refuses the roots of Documents, Desktop and Downloads (subfolders work). The Save step suggests a subfolder such as `Documents/Masking`.
- **Admins can block folder access** through Edge policies such as `DefaultFileSystemWriteGuardSetting`. The system check detects this. The app then reads through drag and drop (or the folder upload input, after explaining Chrome's "Upload 18,422 files to this site?" prompt: nothing is uploaded) and writes one streamed ZIP file.
- **The model runs on the graphics card when it can, on the processor always.** A system check in the set up, before anything downloads, tests WebGPU, 16-bit numbers and buffer size and offers the graphics card first (about ten times faster). Virtual desktops (Citrix) and machines without a usable card get the processor (WebAssembly, up to four threads); only speed differs. A card that fails to start or misreads a test sentence hands over to the processor.

The prior art leaves the gap open. Presidio is a Python library and service. Tonic Textual and Limina (formerly Private AI) run as hosted APIs or in your own containers. The browser demos of OpenAI's Privacy Filter (montevive, textsift) are text boxes. None takes a folder in and gives a folder back, handles Office, Outlook and Jira exports, keeps a restore file, and needs no installation.

## A register makes it fast, consistent and reviewable

A register entry is one real-world thing:

```ts
interface Entity {
  id: string                 // "Person_001": stable id, also the placeholder in placeholder style
  type: EntityType           // person | org | email | phone | address | amount | account | project | ...
  canonical: string          // "Max Müller"
  variants: Variant[]        // "M. Müller", "Max", "Herr Müller", "Müllers", "MÜLLER", "@max.mueller", "max.mueller@helix-logistik.de"
  decision: 'mask' | 'keep'  // set by rules, the model, or the user's answer
  confidence: number         // with mention count, decides which entries become questions
  sources: Provenance[]      // column "Assignee" in Jira-Export.csv, model hit in Protokoll_03.docx, ...
  stats: { occurrences: number; files: number }
}
// Substitutes are not stored per entity: they come from two name maps (see "Substitutes").
```

The pipeline: **inventory, discover, check, questions, write**, plus restore. Only discover is expensive.

Our own sample data shows why the register matters. The Linear export in `antasar-cli-poc/samples/dingberg` has 1,867 issues:

- 39 distinct people fill 3,407 `Creator` and `Assignee` cells. They come in as email addresses, so the register knows them before any AI runs.
- Their first names appear in 147 issue descriptions, and there are 606 `@mentions`. A model reading descriptions one by one would rediscover these people each time and miss some. A lookup of known variants finds them all.
- The descriptions contain 2,262 URLs. Workspace and tenant names in URLs (`linear.app/<company>/…`, `sharepoint.com/personal/<name>`) and user paths (`C:\Users\max.mueller\…`) are classic leaks, so the lookup also covers URLs, paths, file names and metadata.

**Variants** are generated from what we know. From `max.mueller@helix-logistik.de` and `Max Müller` we derive `Max Mueller`, `M. Müller`, `Müller`, `Max`, `Herr Müller`, `Müllers`, `@max.mueller` and `max.mueller`. Umlauts are folded (`ü`/`ue`, `ß`/`ss`), and matching ignores case.

Variants have a strength:

- Full names, emails and handles always match.
- A first name or surname alone matches unless it is also a common word (`Mark`, `Will`, `Frank`, `Wolf`, `Koch`, `Weiß`). Then case and context decide, and unclear cases become question candidates.

**One matcher**, an Aho-Corasick automaton over all variants, finds every occurrence in a single pass. Its speed does not depend on how many entries the register holds. Discovery uses it to count mentions; writing uses it to replace them.

## Detection: three detectors feed one register

| Detector | Finds | How |
|---|---|---|
| Structure | People and companies where the file's structure says what a value is | Exports are mostly tables and headers. A column called `Assignee`, `Reporter`, `Verantwortlich` or `Bearbeiter`, a `From:` header, or a document author marks a person with certainty and no AI. It also teaches the register the spellings that later appear in running text. A short list of column names in German and English covers Jira, Azure DevOps, Linear and typical Excel trackers. Fixed text shapes add salutations and titles (`Herr`, `Frau`, `Dr.`) with the following name, greetings ("Hallo Max,"), signature lines after "Viele Grüße" or "Best regards", tokens before legal suffixes (`GmbH`, `AG`, `SE`, `KG`, `e.V.`, `Inc`, `Ltd`), and street and postcode shapes |
| Patterns with validators | Emails, phone numbers (DE, AT, CH), IBAN (mod-97), card numbers (Luhn), German tax ID, Swiss AHV number, Austrian social security number, IP addresses, amounts with currency | About 12 patterns, each with a validator and tests. No regex for names. A value found by its cue word (`Tel.`, `Personalnummer`, `Passwort:`) is replaced everywhere, also where no cue precedes it; one found by its shape alone is found again wherever it stands. After `Passwort:` only what looks like a secret counts (a digit, a symbol or a capital inside), never "siehe Keepass" |
| Model (Thorough only) | Names, companies and addresses in running text | bardsai EU PII model in a Web Worker on WebAssembly; reads files whole up to a budget, then classifies candidates, see below. A birth date it finds is replaced only when its year lies at least 14 years back, so project dates stay |

**Companies need less rigour.** Company names are rarely personal data. Legal suffixes, mail domains (`helix-logistik.de` → Helix Logistik) and columns such as `Kunde` or `Lieferant` find most of them. The most frequent remaining candidates appear in "See all entries". A company named after a person (`Elektro Müller e.K.`) is caught by the person rules anyway.

In **Basic** mode, the structure detector, the patterns and the check run. Names that appear only in running text, without a salutation, greeting, signature or known variant, can remain. The UI says so next to the option.

### The bardsai EU PII model is the default model

| | bardsai EU PII model (`bardsai/eu-pii-anonimization-multilang-v3`) |
|---|---|
| What it is | ModernBERT token classifier, 307M parameters, trained on EU languages including German, Apache 2.0 |
| Labels | 37 types, among them person, organisation, postal address, email, phone, URL, date of birth, IDs and secrets |
| Browser | transformers.js with one ONNX Runtime build: int8 (309 MB) on WebAssembly with threads, or fp16 (616 MB, made by `scripts/make-gpu-model.py`) on WebGPU. Measured in Chrome on a laptop: 1,100 and 11,000 characters a second, the same names found |
| Measured | Labelled sentences, rules + model + masker: persons masked 97.6% (German) and 95.1% (English), organisations 100%, 2–4% of replacements outside a label. Synthetic project folders: no leaks |

It replaced OpenAI's Privacy Filter (772 MB, WebGPU only, primarily English). The swap halved leaks on our German probe texts and made the graphics card optional.

The model reads its spans word by word, as the model card describes: per-word label probabilities, one label per word, neighbouring words of one label merged unless a new entity starts. A span the model is very sure of may contain a word that is also an ordinary word (Stein, a lowercase name in a chat); a less sure one may not.

The model card, like every other, disclaims anonymisation guarantees. That is why the structure detector, the questions and the check exist.

**No generative LLM in v1.** For marking spans of text, a token classifier is far cheaper per token and easier to calibrate.

### Files are read whole up to a budget, then by candidate

A name is easier to see with the page around it: "- Okonkwo hat die Matrix abgestimmt" alone reads as nothing, in the status report it reads as a person. So the model gets each file as one text, and the spans go back to the paragraph or cell they fall in. A text seen before (a status value, a repeated cell, a quoted mail) is read once. The budget is 20 million characters of distinct text, files in order, and it is a ceiling for memory, not for time: the model reads every file whole however long that takes, and the scan shows the time left. A browser on a 2025 laptop reads about 1,000 characters a second with four threads on the processor (up to about 5.5 hours) and about 11,000 on the graphics card (up to about 30 minutes). A 121-file sample folder takes 2.5 minutes in the browser; 15 real project files (1.3 million characters, 0.4 million distinct) about 6.

Then the model gets a narrower job, for every candidate, also those the full read covered: a short context is a second look that finds names a long text hid (20 more of 895 on GermEval). When the full read covered the whole folder, three contexts per candidate are enough; when the budget cut it short, six. A context two candidates share is read once.

1. **Find candidates:** two or more adjacent capitalised tokens ("Deutsche Bank"), and single capitalised tokens that are not explained by the register, the never-mask list or a German and English word-frequency list. German capitalises every noun, so the word list is what filters out `Lastenheft` and `Freigabe`.
2. **Group by surface form.** "Krause-Bau" appears 31 times, so it is one candidate.
3. **Classify each candidate from 3 to 6 sample contexts**, most frequent first.
4. **Add confirmed names to the register**; the matcher then finds every occurrence.

The cost scales with the number of distinct unknown words (thousands), not with the size of the export (millions of sentences).

## Names get realistic substitutes; everything else follows fixed rules

| Names become | Max Müller | "der Max" | Helix Logistik GmbH | anna.schmidt@helix-logistik.de |
|---|---|---|---|---|
| **Realistic names** (default) | Jonas Becker | der Jonas | Corvana Logistik GmbH | lea.hoffmann@corvana-logistik.example |
| Placeholders | Person_001 | Person_001 | Org_001 | person-002@org-001.example |
| Realistic, with "keep first names" (Advanced) | Max Becker | der Max | Corvana Logistik GmbH | anna.hoffmann@corvana-logistik.example |

| Data | Rule | Example |
|---|---|---|
| Phone, IBAN, card, tax and staff IDs | Removed | `+49 89 123456-78` → `[phone]` |
| Street address | Street and number substituted; postcode and city stay | `Leopoldstraße 12` → `Lindenweg 7` |
| Amounts | **Kept by default.** When selected: rounded to two significant digits | `2.450.000 €` → `2.500.000 €` |
| Dates | Kept | |
| Document metadata | Authors and editors rewritten through the register; thumbnails and custom properties dropped | |
| File and folder names | Rewritten through the register | `Protokoll_Müller.docx` → `Protokoll_Becker.docx` |
| Images, video, unknown binaries | Not copied, listed with the reason | |

### Substitutes come from two maps: first names and surnames

Every real first name maps to one substitute first name, and every real surname to one substitute surname, across the whole run:

- `Max Müller` → `Jonas Becker`, `Sabine Müller` → `Lea Becker`, and a bare `Müller` is always `Becker`. A lone surname needs no question about which Müller is meant.
- Variants follow from the parts: `Herr Müller` → `Herr Becker`, `Müllers` → `Beckers`, `max.mueller@…` → `jonas.becker@…`.
- Reversal is unambiguous part by part.

Rules for the substitute pools:

- **Unique and safe to restore.** Each substitute is used once per run. Pools are screened against the full German and English dictionary, the never-mask list and the input data. So no substitute is `Winter`, `Klein` or `Aurora`, and restoring an AI answer never turns "im Sommer" into "im Müller".
- **Gender and title.** First-name substitutes keep the gender of the real first name (from a first-name lexicon; unknown → neutral names such as Kim or Alex). Titles such as `Dr.` stay.
- **Companies keep their legal form and industry word** (`… Logistik GmbH`). Codenames come from a screened list of neutral words. Generated email and web addresses use the reserved `.example` domain.
- **Bare initials** (`MM`) are replaced only in structured fields such as handles, never in running text, where they collide with acronyms.

### Amounts are kept unless the user selects them

Budgets are confidential business data rather than personal data, and the risk analysis needs them. So amounts stay as they are by default. When the user selects amounts, they are rounded to two significant digits. That hides exact contract values while keeping magnitude. The UI states the limits next to the option:

- Values that are already round stay unchanged.
- Sums no longer add up exactly.
- Rounded values cannot be restored.

Only values with currency evidence are changed, never quantities.

### The output is "masked"; the restore file decides what that means legally

The UI never says "anonymous". Both outputs are "masked", and the one choice is **Keep a restore file**.

- **With a restore file**, the data is pseudonymised for whoever holds the file (GDPR Art. 4(5)). For a recipient *without* the file, the CJEU (EDPS v SRB, C-413/23 P, September 2025) accepted that pseudonymised data may not count as personal data for that recipient.
- **Without one**, the substitutes cannot be reversed from the output. The source folder still exists, though, and context can sometimes identify a person.

Legal counsel should confirm the wording before we use it in sales material.

### The restore file

- **Contents:** a JSON file with format version, style, the two name maps, the register (types, real names, decisions), the always-mask list and hashes of the written files. In other words, every real name. The UI says so: "Keep it. Never send it with the masked folder."
- **Delivered as a normal browser download**, so it lands in `Downloads`, physically apart from the masked folder. A user who zips the output folder cannot send the names along by accident.
- **Password optional.** With a password, the file is encrypted with AES-256-GCM and a key derived with PBKDF2-SHA-256 at 600,000 iterations, both native in WebCrypto. Without a password it is plain JSON, holding the same personal data that already sits on this machine in the source folder. The app recommends a password and never requires one.
- **Uses:** restoring names in AI results, continuing a later batch with the same substitutes and always-mask list, and audit.

## Writing back: rewrite, drop, recurse, copy, or fail

Every format handler turns a file into a stream of **segments**: a piece of text, its location and its context. It writes back replacements by location. Detection never sees file formats; handlers never see detection. Discovery and writing use the same traversal.

```ts
interface Segment {
  text: string
  loc: string                 // "xl/worksheets/sheet1.xml#C42", "word/document.xml#p[37]", "__substg1.0_0037001F", "$.issues[3].fields.description"
  ctx: {
    kind: 'cell' | 'paragraph' | 'mail-header' | 'metadata' | 'file-name' | 'attribute' | 'body' | 'pdf-text'
    field?: string            // column header, JSON key or mail header name
  }
}

type Rewrite = (seg: Segment) => string | undefined   // undefined: leave unchanged

type PartPolicy = 'rewrite' | 'drop' | 'recurse' | 'copy'   // an unknown part fails the file

interface FormatHandler {
  id: string
  accepts(file: FileMeta, head: Uint8Array): boolean   // extension plus magic bytes
  policy(partName: string): PartPolicy | undefined
  process(input: ReadableStream<Uint8Array>, rewrite: Rewrite, ctx: HandlerContext): ReadableStream<Uint8Array>
  verify(output: Blob, ctx: HandlerContext): Promise<VerifyResult>
}
```

The part policy is what makes "edit in place" safe. Untouched bytes are where leaks hide: thumbnails, custom properties, template paths, mail transport headers, older PDF revisions. So nothing is copied unless it is known to be inert. The policies are seeded from an inventory of real Microsoft 365 files (see the build order), because those contain parts that rarely appear in test files: `xl/metadata.xml` for dynamic arrays, `xl/richData/`, slicers, and add-in parts from think-cell or SAP. An unknown part fails the file, and the report names the part, so a failure is easy to diagnose and to add to the policy.

| Format | Rewrite | Drop | Recurse | Details that matter |
|---|---|---|---|---|
| Excel (.xlsx) | Shared and inline strings, sheet names (and the formulas that reference them), comments, threaded comments with `persons.xml`, cached formula results (strings through the register, numbers by the amount rule), string literals in formulas, pivot and chart caches, core and app properties, external link paths | `docProps/thumbnail.*`, `docProps/custom.xml`, `customXml/` (SharePoint columns, sensitivity labels with tenant IDs) | Embedded objects | **Copy-on-write for shared strings:** one shared string can be used by a masked `Assignee` cell and a kept `Notes` cell. When cells that share a string need different results, we append a new shared string and repoint those cells. Cached values are rewritten rather than dropped, because AI tools read cached values without recalculating |
| Word (.docx) | Paragraphs (runs joined for detection, replacement written into the first run), headers, footers, footnotes, comments and their authors, tracked changes and their authors, `people.xml`, hyperlink targets (`mailto:`), field codes, core and app properties | Thumbnail, custom properties, `customXml/`, the attached-template relationship (`C:\Users\…\Normal.dotm`) | Embedded charts and their workbooks | |
| PowerPoint (.pptx) | Slides, notes, comments, `commentAuthors.xml`, chart text, core and app properties | Thumbnail, custom properties, `customXml/` | Chart workbooks, embedded objects | Similar-length substitutes keep text boxes from reflowing |
| CSV, TSV | Every field | | | Encoding (UTF-8 with BOM or Windows-1252), delimiter (`;` from German Excel) and quoting detected and kept. The browser only encodes UTF-8 natively, so we ship a small Windows-1252 encoder |
| JSON, NDJSON (Jira, Azure DevOps, Linear) | Keys and values, key-aware | | | Streaming tokenizer; indentation kept |
| XML (Jira XML, MS Project XML, Confluence) | Text and attributes | | | Streaming SAX parser (`DOMParser` does not exist in Web Workers) |
| Email (.eml) | `From`, `To`, `Cc`, `Reply-To`, `Subject` including encoded words; text and HTML bodies | `Received`, `DKIM-Signature`, `Return-Path`, `Message-ID` and `X-` headers | Attachments | MIME parser (postal-mime) |
| Outlook (.msg) | String properties (subject, display names, addresses), the plain, HTML and RTF bodies; recipient and attachment substorages | Transport headers, entry IDs, search keys (binary, they contain addresses) | Attachments, including embedded .msg | Compound file via the `cfb` library, written back as .msg. The HTML body is a binary property in the message code page. The RTF body is compressed (LZFu) and escapes umlauts (`M\'fcller`, `\u252?`): we decompress, rewrite and store it uncompressed. Sizes in `__properties_version1.0` are updated, and the bodies stay consistent with each other and with `PR_RTF_IN_SYNC`, or Outlook shows an empty body. A file that fails verification is written as .eml instead and listed in the report |
| PDF (text layer) | Page text, form field values, bookmarks, title | Info dictionary authors, XMP metadata, annotations | Embedded files | MuPDF.js `applyRedactions` removes the matched text without drawing boxes. We then draw the substitute in Helvetica at the same position, scaled to the removed width. On dark backgrounds or across line breaks this looks rough, which is acceptable: the redaction is real. The file is saved in full with garbage collection, so older revisions from incremental saves are gone. Scanned pages without a text layer are skipped |
| Text, Markdown, HTML | Text nodes, `href` and `mailto:` attributes | | | |
| ZIP | | | Every entry | Written back with Zip64 (zip.js). Password-protected archives are skipped |

**Images inside documents** (screenshots in slides, photos in PDFs) are kept, because removing them breaks layouts, and they are not checked. The Done screen counts them.

**Every written file is verified before it counts.** Three checks, each independent of the others:

1. **The handler's own check.** The container is intact (ZIP or compound file directory), every XML part parses (for .msg, every property stream matches its declared size), and the output holds exactly the parts the policy expects.
2. **Masking again changes nothing.** The output goes through the same masker a second time; any replacement it would still make is a value the first pass missed.
3. **Raw search.** Without the handlers: every part is decompressed and searched as text for strong variants of every masked value (surnames, pairs, company words, the user's words, street spellings, mail addresses, phones, IDs). The names of files inside a ZIP and the output path are searched too, also with glued words split (ProtokollMueller). A part it cannot open fails the check. In a PDF it reads what is stored as plain text; the page text is compressed and checked by step 2.

If any check fails, the file is not written and is listed as "could not be masked safely", with what failed shown on screen. The output never contains a broken or half-masked file.

## The check comes before writing

After the scan and before anything is written, the check screen shows sample files before and after, side by side, with every stand-in marked, and the list of every name found. A name the scan missed is typed in once and masked wherever it occurs, also in the part of a large folder the model did not read whole. If someone finds a missed name later, they add it to the words to hide and run the folder again with the restore file: the substitutes stay the same, in realistic and in placeholder style.

## Large folders: stream, deduplicate, measure

- **Inventory first.** Most of a SharePoint export is images, video and PDFs. The tree in Set up shows what will be read and what is skipped.
- **Stream everything.** One file at a time per worker, never a whole folder in memory. Worker pool of CPU cores minus one; the main thread only draws the UI.
- **Deduplicate.** The segment store keeps each unique text once. Mail threads quote each other, Jira exports repeat descriptions, and Excel shares strings, so the model sees far less text than the folder holds.
- **Guard memory.** Large XML parts are parsed as streams. Files above a size limit (for example a single XML part over 1 GB) are skipped with a reason.
- **Cloud placeholders.** With OneDrive Known Folder Move, source files are often online-only placeholders, so reading them downloads them. The first reads detect this, and the app tells the user to choose "Always keep on this device".
- **Survive the tab lifecycle.** The work runs in Web Workers, so the user can work in other apps. A screen wake lock keeps the laptop awake while the tab is visible. The register, the segment store and the list of processed files are checkpointed in OPFS. If the browser pauses the tab or the laptop sleeps, the job resumes on reload; folder access is re-granted with one click.
- **Protect what is stored.** The segment store is encrypted with a non-extractable WebCrypto key and wiped when a job ends. A leftover job from a crash shows "Resume or wipe" on the next visit. The app requests persistent storage so the browser does not evict a checkpoint mid-job.
- **Files written by the browser are marked as downloaded.** Office may open them in Protected View; the Done screen says that this is expected.

### Time is estimated three times, each more exact

1. **Set up:** a formula from file count, sizes and types, with per-type constants calibrated by the probes in CI. It is labelled as an estimate.
2. **Sample run:** about 50 files across all types, measured on this machine, extrapolated to the folder.
3. **Save:** the first seconds of writing measure the real write speed, including antivirus scanning, and the time left updates from then on.

### Where WebAssembly helps, and where it does not

| Stage | What makes it fast |
|---|---|
| Model inference, usually the largest share in Thorough | ONNX Runtime as WebAssembly with SIMD and up to four threads (threads need the cross-origin isolation headers we set anyway). Large jobs classify candidates instead of all text |
| Unzipping and zipping Office files | The browser's native `CompressionStream`, which runs compiled code and beats a WebAssembly inflater |
| XML tokenizing and matching | JavaScript first. The matcher and the XML tokenizer are the two hot loops; if profiling shows a clear gain, they move to Rust compiled to WebAssembly behind the same interface |
| PDF | MuPDF.js is already WebAssembly |
| Writing files | Disk and antivirus scanning, which no code change speeds up. Writes run in parallel across workers |

The Tauri build runs the same core with native file access, for jobs where the browser is too slow.

## Users can check the privacy claim themselves

1. **No server accepts data.** The site is static files plus one Worker route that returns model chunks to GET requests. Nothing stores or accepts uploads, and Cloudflare's request counts are the only analytics.
2. **The browser blocks other hosts.** The Content-Security-Policy allows connections only to our own origin (`connect-src 'self'`) and no form submissions (`form-action 'none'`). All code, fonts and the model come from our own origin. This stops a compromised dependency from sending data elsewhere by `fetch`. It does not close every channel (navigating the page away is one), so dependencies are pinned and reviewed and the build is reproducible.
3. **Releases are pinned.** Each release is tagged in the open repository with a published hash of its files. For sign-off, IT can host a release internally, so nothing loads from antasar at all.
4. **Anyone can watch it.** The browser's network tab shows no requests after the folder is picked. Turning off the network after the model download is a good demo; it is not proof on its own, since code could wait for the connection to return.
5. **Nothing stays behind.** The encrypted segment store and checkpoints are wiped when a job ends, and a "wipe now" button exists.

Because antasar never receives data, using the tool needs no data processing agreement with antasar. The AI analysis that later runs on the masked data is a separate processing step with its own assessment. The report contains no original values and documents the masking for accountability under GDPR Art. 5(2).

Remaining risks, stated openly: browser extensions with page access can read what the page shows, so for very sensitive exports we recommend a clean browser profile.

## Code: a reusable core, open source from the start

```
antasar-mask/
  packages/core/   Apache-2.0  pure TypeScript, no DOM: register, variants, name maps, matcher, detectors,
                               check, restore file, pipeline, and all format handlers except PDF.
                               Runs in browser workers, Node, Deno and Bun.
  packages/pdf/    AGPL-3.0    PDF handler on MuPDF.js, an optional plugin behind core's FormatHandler interface
  apps/web/        Apache-2.0  UI (React, Vite, Tailwind, shadcn/ui), workers, file system adapter,
                               encrypted OPFS store, model runtime, system check, export guides
  fixtures/                    corpus generator, held-out name lists, golden files, labelled evaluation set
  probes/                      model, precision and part-inventory probes
```

The split lets us bundle the core elsewhere later: a Node privacy proxy, a desktop build, a CLI. The compiler enforces the boundary, because `core` builds without the DOM library.

**Two builds, because MuPDF.js is AGPL-3.0:**

| Build | Contents | Licence |
|---|---|---|
| Public site | Web app with the PDF plugin | The combined build is AGPL-3.0 |
| Enterprise build | Web app without the PDF plugin, for IT departments that self-host and ban AGPL | Apache-2.0 |

An Artifex commercial licence would let PDF into the enterprise build (see D9).

Ready for open source from the first commit:

- no secrets or customer data in the repository; fixtures are generated
- a README with the privacy model, plus SECURITY.md and CONTRIBUTING.md
- reproducible builds and a third-party licence file

Stack (proposal): TypeScript strict, Vite, React, Tailwind, shadcn/ui (as in the main app), Zustand for UI state, Comlink for worker calls. Libraries: zip.js, `cfb`, postal-mime, a streaming SAX parser (saxes or htmlparser2), PapaParse, MuPDF.js, libphonenumber-js, ibantools, transformers.js. Fonts are self-hosted.

Tests, in order of importance:

1. **Leak benchmark.** A generator builds a German and English corpus with known injected personal data: status reports, Jira and Azure DevOps exports, mail threads as .eml and .msg, budget sheets, slide decks and PDFs. Names come from **held-out lists** that the detectors never see, so the benchmark is not circular. CI reports recall and precision per data type, per detector and per format, and fails the build when recall drops. The acceptance set is hand-labelled real antasar sample data.
2. **Fidelity.** Golden files per format, plus four checks:
   - A round trip with an empty register leaves every rewritten part byte-identical.
   - LibreOffice and the Open XML SDK validator open every Office output.
   - A structural check covers every .msg output, which LibreOffice cannot open.
   - A planted-leak test puts names in every droppable part and asserts they are gone.
3. **Unit tests** for variants, name maps (uniqueness, dictionary screening, reversibility), matcher, rounding and the restore file.
4. **End-to-end** with Playwright in Chromium on a fixture folder, including the ZIP fallback and resume after a forced reload.
5. **Throughput** on the fixture corpus in CI, failing on large regressions.

Code rules:

- one concept per module, pure functions in `core`, one folder per format handler
- all defaults in one `defaults.ts`
- all UI text in English and German resource files

## Hosting

- A subdomain (proposal: `mask.antasar.com`) on Cloudflare Workers with static assets, plus content pages: export guides per source system, how it works, FAQ.
- Static assets are capped at 25 MiB per file, so the model lives in R2, served through a Worker route on the **same origin**. That keeps the security policy at `'self'`. Wrangler uploads at most 300 MiB a file: the processor's model is one file of 294 MiB, the graphics card's comes in three parts (its 393 MB word table is stored as two halves joined at load). The ONNX Runtime with WebGPU (27 MB) ships gzipped as a static asset (6.6 MB). The UI reads the download size from the files' `Content-Length`.
- Security headers (CSP, the two cross-origin isolation headers, CORP) are set in Worker code, because the `_headers` file does not apply to Worker responses.
- Running cost is static hosting plus R2, which does not charge for egress. No servers, no stored data, no on-call.

## The same core later becomes the privacy proxy

- **Privacy proxy (Docker).** `core` runs in Node with the native ONNX runtime. It sits between antasar's connectors (Jira, SharePoint, Outlook) and the analysis. It uses the customer's restore file, so it produces the same substitutes, and it restores names in the results on the way back.
- **Desktop build (Tauri)** around the same web code, for very large exports or machines where folder access is blocked.
- **Later formats and features:** OCR for images and scanned PDFs, Outlook `.pst` archives, binary MS Project files, a shared register for a whole programme.

## Build order

This order is for an AI coding agent building the tool now. It reaches a tool a person can use in step 4: pick a folder in Edge or Chrome, mask it with Thorough detection, save the copy. Later steps add formats and scale behind the same flow. Every step ends with checks that run automatically, so the next step starts on verified ground. Four steps add a short manual check where only real files, Office or Windows can tell.

The targets below are proposals for the founder to confirm. Recall is measured on held-out names the detectors never saw:

| Measure | Proposed target |
|---|---|
| People in structured fields (columns, mail headers, signatures) | 99% |
| People, emails, phones, IBANs in running text, Thorough | 95% |
| Planted values left in dropped or rewritten parts | 0 |
| Files that open after masking | 100%, or the file is named in the report |

1. **Skeleton.** Git repository in this folder, pnpm workspace with `core`, `web` and `pdf`, TypeScript strict, Vitest, Playwright, licences, CI on Linux and Windows. *Check:* CI green; `core` fails to compile if it touches the DOM; the enterprise build contains no MuPDF code.
2. **Test corpus and leak checker.** A generator writes a German and English fixture folder in every format, with names from held-out lists and a ground-truth file per document. The leak checker extracts the text of any output folder and counts planted values that survived. *Check:* the checker reports every planted value against a masker that changes nothing, and none against one that blanks every character.
3. **Probes that could change the architecture.** Each is a script with a stored result.
   - *Model:* the default model on the labelled German and English set, in Node and in Chromium with WASM. *Check:* recall per type and tokens per second are recorded. Done: the OpenAI model fell short on German and was replaced by bardsai's EU PII model.
   - *Writing:* Playwright on the Windows runner, Defender on, writes 10,000 small files through the File System Access API. *Check:* files per second is recorded. If it is too slow for 20 GB, the desktop build moves up.
4. **First usable tool: text formats, end to end.**
   - `core`: register, variants, the two name maps, matcher, dictionary screen, rounding, restore file.
   - Detectors: structure, patterns, candidate finder with the model, the check.
   - Formats: TXT, Markdown, CSV, JSON.
   - `web`: the clickdummy flow. Add a folder or files, Set up, model download with progress, scan in workers, questions that can be skipped, preview of any file, save to a folder, restore file as a download. Paste mode and the restore view use the same core.

   *Check:*
   - unit tests, including unique substitutes, the dictionary screen, and a restore that returns the input exactly
   - the leak checker on the text fixtures meets the targets
   - Playwright runs the whole flow in Chromium. The folder goes in through the folder input, because no test can click the native picker. The output goes to a directory in the browser's private storage. The test asserts the same folder tree, the leak targets, a working restore file, and no request leaving the origin except the model download

   *Manual check:* the founder opens the local build in Edge, picks a real Jira or Azure DevOps CSV export, and reads the preview and three output files.
5. **Office: Word, Excel, PowerPoint.** It starts with the part inventory: a script lists the part names in a folder of real Microsoft 365 files on this machine, without reading their text. Every part gets a policy, then the XLSX, DOCX and PPTX handlers follow. *Check:*
   - golden files
   - a run that changes nothing writes every part byte-identical
   - a planted-leak test for every dropped part
   - LibreOffice and the Open XML SDK open every output
   - the leak checker per format meets the targets

   *Manual check:* ten masked files open in Word, Excel and PowerPoint without a repair prompt. After this step the main case works: a SharePoint export folder.
6. **Mail: EML and MSG.** *Check:* the .msg structural check (property sizes, `__properties_version1.0`, RTF body in sync); every output parses again; planted values in headers, bodies and attachments are gone. *Manual check:* ten masked .msg files open in Outlook on Windows. A file that fails is written as .eml.
7. **ZIP and the PDF plugin.** *Check:* nested ZIPs round-trip; text extracted from masked PDFs contains no planted value and every page renders; the enterprise build still builds without the plugin.
8. **Large folders.** Worker pool, encrypted checkpoints and resume, the three time estimates, the ZIP download for browsers without folder access. *Check:* a generated folder of 50,000 files runs to the end with flat memory; a forced reload mid-run resumes without missing or duplicate files; the estimate formula uses the Windows write rate from step 3.
9. **Hosting and privacy proof.** Cloudflare Worker with static assets, the model in R2 behind a same-origin route, headers, offline service worker, release hashes. *Check:* a test asserts that no request leaves the origin during a job and that the app works offline after the model download.
10. **Real data.** A real antasar export on a Windows laptop with antivirus and OneDrive. *Check:*
    - every name in the restore file is searched in the output, so missed spellings of found names show up automatically
    - estimate against actual time
    - outputs open in Word, Excel, PowerPoint and Outlook

    *Manual check:* a person reads 30 masked files for names no detector found.

## What changed after review

Three reviews: the staff engineer's review of draft 1, an independent second opinion on draft 2, and the founder's and another reviewer's notes on draft 3.

| Feedback | Decision |
|---|---|
| Cut the format list in half | Not taken. All formats stay, including .msg and PDF. Every handler passes the same gate instead |
| "Leave every other byte alone" leaks through thumbnails, custom properties, template paths, transport headers, cached values, older PDF revisions | Taken. Part policy per format; unknown parts fail the file and are named in the report |
| The design fails open | Taken. When unsure, mask; the check renders placeholders; Basic is labelled honestly |
| Why not the OpenAI model? Companies can be found with rules and are not personal data | Taken, then revised: the German probe showed the OpenAI model short on German, so bardsai's EU PII model is the default; it also labels companies, which the rules check |
| 20 questions suit large folders only | Taken. Questions only for uncertain and frequent names; usually none to five; skippable; limits in Advanced |
| Let users choose what to hunt for, and set thresholds | Taken. "What to mask" checkboxes; Advanced settings for thresholds |
| Amounts: keep by default | Taken. Kept by default; rounding when selected. Scaling was cut earlier |
| Do not over-engineer names | Taken. Two name maps; "keep first names" moved to Advanced; initials only in structured fields |
| Folder first, paste secondary, less clutter, model download as its own step, Save-to at the end, estimate from logic then measured | Taken. This moves location and restore file back to Save, still before any writing |
| Unique per-person substitutes run out | Taken. Two name maps, screened against the full dictionary so restore cannot corrupt prose |
| Restore file next to the output gets shared by accident | Taken. It is a separate browser download |
| Model, write speed and Microsoft 365 parts are tested too late | Taken. Model and Windows write speed are probed in step 3; the part inventory opens the Office step, before any Office handler |
| Why detect project codenames? | Taken. They are not personal data and a detector can only guess them. The user lists them in "Also mask these words"; one question type is gone |
| Which steps lead to a tool I can use, and how is that verified? | Taken. The build order reaches a usable tool in step 4, with Thorough detection; every step names its automated check and, where needed, a short manual check |
| .msg is not validated by LibreOffice | Taken. Structural check in CI, Outlook as a manual check in the mail step, .eml fallback per file |
| AGPL blocks enterprise self-hosting | Taken. PDF is an optional plugin; an Apache-2.0 enterprise build exists |
| "Anonymise" mode and "key file" mislead; privacy claims overstated | Taken. "Masked" and "restore file"; claims rewritten; pinned releases |
| Cut "Try on 5 files" | Not taken. It became the sample run, which also measures the time |
| Offer "mask again" after Done | Not taken. Done only reports; a missed name goes into the always-mask list for the next run |

## Decisions to confirm

| # | Decision | Proposed default |
|---|---|---|
| D1 | Runtime | Static web app, Edge and Chrome; paste mode and ZIP fallback elsewhere |
| D2 | Names | Realistic names; option: placeholders |
| D3 | What to mask | People with emails and phones, companies, addresses, bank and ID numbers on; amounts off (rounded when on); codenames only when the user lists them |
| D4 | Questions | Only uncertain names with at least 3 mentions, at most 20, skippable |
| D5 | Detection | Thorough recommended; the model downloads in its own step, only on click; Basic labelled "names in running text can remain" |
| D6 | Model | bardsai EU PII model: fp16 on WebGPU where the system check allows, int8 on WebAssembly otherwise; it replaced OpenAI Privacy Filter after the German probe |
| D7 | Formats in v1 | All listed above, including .msg written back as .msg and PDF with true redaction |
| D8 | Restore file | On by default, separate browser download, password optional; AES-256-GCM with PBKDF2-SHA-256 at 600,000 iterations |
| D9 | Licences | `core` and web app Apache-2.0; PDF plugin AGPL-3.0; Apache enterprise build without PDF; ask Artifex for a quote before the first enterprise wants PDF self-hosted |
| D10 | Name | Working name "antasar Mask", subdomain `mask.antasar.com` |
| D11 | Legal framing | "Masked" in the UI; "pseudonymised" with restore file in the documentation; counsel confirms sales wording |
| D12 | UI language | English first, German second |

## Constraints in v1

- Images and text inside images are not checked: image files are not copied, and images inside documents are kept and counted.
- Scanned PDFs without a text layer are skipped.
- Office files encrypted with sensitivity labels (Microsoft Purview) or passwords are skipped; the report asks for an unprotected copy.
- Outlook `.pst` archives and binary MS Project (`.mpp`) files are not read; the export guides explain how to export `.msg` and MS Project XML instead.
- Folder mode needs Edge or Chrome.
- Single files above the memory limit are skipped with a reason.

## Sources

Checked on 9 December 2026. Self-reported model scores are marked as such above.

- bardsai EU PII model: https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3
- OpenAI Privacy Filter (the first default): https://huggingface.co/openai/privacy-filter
- Browser demo: https://github.com/montevive/openai-privacy-filter
- OpenMed German PII model: https://huggingface.co/OpenMed/OpenMed-PII-German-BigMed-Large-278M-v1
- transformers.js v4: https://huggingface.co/blog/transformersjs-v4; WebGPU embedding benchmark: https://huggingface.co/spaces/Xenova/webgpu-embedding-benchmark/discussions/4
- File System Access support: https://caniuse.com/native-filesystem-api; Edge policy: https://learn.microsoft.com/en-us/deployedge/microsoft-edge-browser-policies/defaultfilesystemwriteguardsetting
- Chromium blocked folders: https://chromium.googlesource.com/chromium/src/+/2d8d6a6937f2c6462dc183e80bdb9fe6f8f4fb03/chrome/browser/file_system_access/chrome_file_system_access_permission_context.cc
- Chromium quarantine of written files: https://chromium.googlesource.com/chromium/src/+/d728320e/content/browser/file_system_access/safe_move_helper.cc
- SharedArrayBuffer and cross-origin isolation: https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/SharedArrayBuffer
- Compression Streams API: https://developer.mozilla.org/en-US/docs/Web/API/Compression_Streams_API
- Cloudflare limits: https://developers.cloudflare.com/workers/platform/limits/; headers: https://developers.cloudflare.com/workers/static-assets/headers/
- MuPDF.js PDFPage (redactions): https://mupdf.readthedocs.io/en/1.27.0/reference/javascript/types/PDFPage.html; MuPDF licence: https://mupdf.readthedocs.io/en/1.27.0/license.html
- Presidio: https://github.com/microsoft/presidio; Tonic Textual: https://tonic.ai/textual; Limina: https://getlimina.ai/en
- zip.js: https://github.com/gildas-lormeau/zip.js; postal-mime: https://github.com/postalsys/postal-mime
