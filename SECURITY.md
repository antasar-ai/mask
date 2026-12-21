# Security

antasar Mask masks personal data in a folder of project files inside your browser. This page explains what it guarantees, what it does not, and how to report a problem.

## Your files stay on your computer

- No uploads: files are read and written inside the browser tab. The Content-Security-Policy restricts network requests to the app's own origin (`connect-src 'self'`), fetching only app code, word lists and the AI model.
- Local AI model: the model downloads once from the same origin and stays in the browser cache. Setup picks WebGPU (FP16) or WebAssembly (INT8) before scanning. Each inference call includes a check sentence to catch empty predictions; if inference fails after retrying on the same build, the scan stops before saving. No data is sent to an AI service.
- Offline support: once the page and model are cached, you can disconnect from the network, reload and mask folders. A service worker ([`apps/web/src/sw.ts`](apps/web/src/sw.ts)) caches only app code, word lists and runtimes, never your files or the model.
- Isolated execution: the page runs cross-origin isolated (COOP `same-origin`, COEP `require-corp`) and cannot be framed (`frame-ancestors 'none'`). These headers live in [`apps/web/security.ts`](apps/web/security.ts) and apply in development, preview and production.

## What is stored locally

- App files and model: Cache Storage holds the app code, word lists and runtimes (about 20 MB, cached when you pick a folder) plus the AI model. None of this contains your data. You can remove the model under Local AI, Details, or after saving.
- Restore file: plain JSON mapping original names to substitutes, and each saved file's path in the copy to its original path and modified date. Anyone with this file can recover the real names. It downloads separately and is never written into the masked copy; protect it like the originals.
- Kept recovery key: the browser also keeps a copy of the latest restore file (IndexedDB, this site only), so a later batch gets the same substitutes without you finding the file. A new batch uses it by default; untick Keep replacements to start with new ones (the app asks first). It holds the real names, never leaves the device and is removed with Forget on the start, set up and done pages, 90 days after it was saved, or when you clear the site's data. On a shared computer, remove it when you finish. Turn off Create recovery key to store nothing.
- Output ZIP and folders: ZIPs stream to browser private storage where available (in-memory fallback caps at 512 MiB). The app cleans up temporary ZIPs when you start over or revisit, though a browser crash can leave partial data on disk. Folder output writes directly to a new subfolder, which a synced drive may upload automatically.
- Audit CSV: uses input numbers instead of file paths and omits free-form diagnostics. File names and error details stay visible inside the app.

## What is checked before output

Office packages use explicit rules to rewrite, drop, copy or open nested parts, and unknown parts can block the file. Both folder and ZIP output run four checks:

1. Marked names: checks that no words remain from marked person or company spans, respecting exceptions and review decisions.
2. Format checks: verifies the rewritten file is structurally valid (rendering may still vary across apps).
3. Idempotence: re-running the same replacement rules on the output must produce no further changes.
4. Residual values: scans file contents and paths for strong variants of known originals, including rereading compressed PDF text. Ambiguous common words and opaque data are out of scope.

Files that fail are left out of the automatic copy. Save anyway downloads a held file separately and bypasses that block.

## What it cannot promise

- Missed names: names that neither the model nor the rules recognise remain in the output. Spot-check the copy before sharing, including when saving automatically.
- Unsupported files: standalone images, scanned PDFs, audio, video, encrypted files, macro-enabled Office files and files over the size limit are skipped.
- Image contents: there is no OCR. By default the app blanks supported PNG, GIF and JPEG images in Office files and mail attachments, and excludes files with other detected pictures. Kept pictures retain their pixels and some metadata, and drawings, encoded content or unrecognized images can still identify people.
- Indirect identification: masking replaces names, companies, addresses, phone numbers, email addresses and IDs. It cannot remove context that identifies someone indirectly, such as a unique role, a project codename or a specific date. File dates stay too: dates inside documents, and each file's original modified date in the ZIP download.

## Reporting a problem

Send a description and, if possible, a small reproduction file with **made-up data only** to the maintainers of this repository. Never attach real personal data.
