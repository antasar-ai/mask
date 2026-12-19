# Security

antasar Mask masks personal data in a folder of project files inside your browser. This page explains what it guarantees, what it does not, and how to report a problem.

## Your files stay on your computer

- **No uploads.** Files are read and written inside the browser tab. The page's Content-Security-Policy restricts network requests to its own origin (`connect-src 'self'`), and it only fetches its own code, word lists and AI model.
- **Local AI model.** The model is downloaded once from the same origin and cached in the browser. Setup selects WebGPU (FP16) or WebAssembly (INT8) before the scan. Each inference call includes an independent test sentence to catch empty predictions. Inference retries use the same build. A failed scan cannot proceed to save. No data is sent to an AI service.
- **Works offline.** Once the page and model are cached, you can disconnect from the network and still mask folders, and reload the page. A service worker ([`apps/web/src/sw.ts`](apps/web/src/sw.ts)) keeps the app's own files for this; it handles only the app's code, word lists and runtimes, never your files or the model.
- **Isolated execution.** The page is cross-origin isolated (COOP `same-origin`, COEP `require-corp`) and cannot be framed (`frame-ancestors 'none'`). These headers are defined in [`apps/web/security.ts`](apps/web/security.ts) and applied in development, preview and production.

## What is stored locally

- **App files and AI model.** Cache Storage holds the app's code, word lists and runtimes (about 20 MB, stored once you choose a folder) and the AI model. Neither contains any of your data. The model can be removed under Local AI, Details, or after a save.
- **Restore file.** Contains original names and their substitutes as plain JSON. Anyone with it can read the real names. It is downloaded separately and never written into the masked copy. Treat it with the same care as the original files.
- **Output ZIP.** Streamed to browser private storage where available. The in-memory fallback is limited to 512 MiB. The app attempts to delete temporary ZIPs when the user starts over or on a subsequent visit. Browser crashes can leave partial output on disk. Folder output goes directly into a new subfolder. A synced destination may upload it automatically.
- **Audit CSV.** Uses input numbers instead of paths and omits free-form diagnostics. File names and error details remain visible in the app.

## What is checked before output

Office packages use explicit rules for rewriting, dropping, copying or opening nested parts. Unknown parts can block the document. The same checks apply to folder and ZIP output.

1. **Marked names.** The writer checks for words left behind in marked person and company spans, accounting for exceptions and review decisions.
2. **Format checks.** The handler checks the result for structural problems. This does not guarantee identical rendering in every application.
3. **Idempotence.** Applying the same replacement rules to the output should make no further changes.
4. **Residual values.** A separate search looks for strong variants of known originals in file contents and paths. Compressed PDF page text is checked by rereading the PDF. Ambiguous common words and opaque data are outside the scope of the raw search.

Files that fail are left out of the automatic copy. **Save anyway** downloads a held file separately and bypasses that protection.

## What it cannot promise

- **Missed names.** Names that neither the model nor the rules recognise stay in the output. Spot-check the output before sharing, including when you choose to save automatically.
- **Unsupported files.** Standalone images, scanned PDFs, audio, video, encrypted files, macro-enabled Office files and files over the size limit are skipped, not masked.
- **Image contents.** There is no OCR. By default the app blanks supported PNG, GIF and JPEG attachments and Office images, and excludes files with other detected pictures. If you keep pictures, their pixels and some metadata may remain. Drawings, encoded content and unrecognized images can still identify people.
- **Indirect identification.** Masking replaces names, companies, addresses, phone numbers, email addresses and IDs. It cannot remove facts that identify someone from context, such as a unique role, a project codename or a specific date.

## Reporting a problem

Send a description and, if possible, a small reproduction file containing **made-up data only** to the maintainers of this repository. Never attach real personal data.
