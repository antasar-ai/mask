# Security

antasar Mask masks personal data in a folder of project files inside your browser. This page explains what it guarantees, what it does not, and how to report a problem.

## Your files stay on your computer

- **No uploads.** Files are read and written inside the browser tab. The page's Content-Security-Policy restricts network requests to its own origin (`connect-src 'self'`), and it only fetches its own code, word lists and AI model.
- **Local AI model.** The model is downloaded once from the same origin and cached in the browser. It runs on WebGPU (420 MB) where available and falls back to WebAssembly (309 MB). No data is sent to an AI service.
- **Works offline.** Once the page and model are cached, you can disconnect from the network and still mask folders, and reload the page. A service worker ([`apps/web/src/sw.ts`](apps/web/src/sw.ts)) keeps the app's own files for this; it handles only the app's code, word lists and runtimes, never your files or the model.
- **Isolated execution.** The page is cross-origin isolated (COOP `same-origin`, COEP `require-corp`) and cannot be framed (`frame-ancestors 'none'`). These headers are defined in [`apps/web/security.ts`](apps/web/security.ts) and applied in development, preview and production.

## What is stored locally

- **App files and AI model.** Cache Storage holds the app's code, word lists and runtimes (about 20 MB, stored once you choose a folder) and the AI model. Neither contains any of your data. The model can be removed under Local AI, Details, or after a save.
- **Restore file.** Maps every real value to its substitute, as plain JSON with no password: anyone who has the file can read the real names. It is downloaded separately and never written into the masked copy. Treat it with the same care as the original files.
- **Output ZIP.** Written to the browser's Origin Private File System (OPFS) while being built so large folders are not limited by RAM. It contains only masked files. It is deleted when you pick new files, save again or start over; if a tab is closed mid-session, any leftover ZIP is deleted on the next visit, one hour after creation.

## What is checked before output

Every Office file part must match an explicit rule (rewrite, drop or recurse); any unknown part fails the file. Before any masked file is included in the output ZIP, it is verified four ways:

1. **Every marked name replaced.** Each word of a person or company the AI model marked in the file was replaced, unless a word list or a decision in the review keeps it.
2. **Valid format.** The written file opens and parses cleanly.
3. **Idempotent masking.** Running the mask pass a second time changes nothing.
4. **No raw leaks.** A raw search of the file's bytes, inner file names and path finds none of the original values. Any part the raw search cannot open fails the check. In PDFs, the raw search inspects plain-text structures (document properties, bookmarks, form fields), while compressed page text is verified by re-reading the written PDF.

Any file that fails a check is left out of the ZIP and listed with the reason.

## What it cannot promise

- **Missed names.** Names that neither the model nor the rules recognise stay in the output. Review the side-by-side sample files shown after scanning before sharing the output.
- **Unsupported files.** Standalone images, scanned PDFs, audio, video, encrypted files, macro-enabled Office files and files over the size limit are skipped, not masked.
- **Image contents.** Embedded images inside documents have their metadata (EXIF, XMP, PNG text) stripped, but what appears in the image itself is not inspected.
- **Indirect identification.** Masking replaces names, companies, addresses, phone numbers, email addresses and IDs. It cannot remove facts that identify someone from context, such as a unique role, a project codename or a specific date.

## Reporting a problem

Send a description and, if possible, a small reproduction file containing **made-up data only** to the maintainers of this repository. Never attach real personal data.
