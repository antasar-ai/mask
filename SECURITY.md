# Security

antasar Mask masks personal data in a folder of project files, in the browser. This page says what it guarantees, what it
does not, and how to report a problem.

## Your files stay on your computer

- Files are read and written inside the browser tab. The page sends nothing about them anywhere: its
  Content-Security-Policy allows network requests to its own site only (`connect-src 'self'`), and the only requests it
  makes are for its own code, word lists and the AI model.
- The AI model (309 MB) is downloaded once from the same site and kept in the browser's cache. It runs on the processor
  through WebAssembly; no data goes to an AI service.
- The page is cross-origin isolated (COOP `same-origin`, COEP `require-corp`) and may not be framed
  (`frame-ancestors 'none'`). The headers are set in `apps/web/security.ts`, the same in development, preview and on
  Cloudflare.

## What is stored

- The restore file holds every real value next to its stand-in. With a password it is encrypted with AES-256-GCM; the
  key comes from the password through PBKDF2-SHA256 with 600,000 iterations, a random 16-byte salt and a random 12-byte
  IV. Without a password it is plain JSON: treat it like the original files.
- The ZIP of masked files is written to the browser's private file storage (OPFS) while it is built, so its size is not
  limited by memory. It holds only masked files. It stays there while the download reads it, and is deleted when you
  choose new files, save again or start over. A ZIP left by a closed tab is deleted on the next visit, an hour after it
  was made.

## What is checked

Every written file is checked three ways before you get it: the format opens and is well formed, masking it again changes
nothing, and a raw search of its bytes, of the names of files inside it and of its path finds none of the real values. A
part the raw search cannot open fails the check. In a PDF the raw search reads what is stored as plain text (document
properties, bookmarks, form fields); the page text is compressed and is checked by reading the written PDF again. A file
that fails a check is left out and listed with the reason.

## What it cannot promise

- Names the model and the rules do not recognise stay in the output. The check after the scan shows sample files side by
  side; read them before you share the output.
- Images, scanned PDFs, video and files over the size limit are left out, not masked.
- Masking replaces names, companies, addresses, phone numbers, e-mail addresses and IDs. It does not remove what the
  content itself reveals: a unique role, a project code name, a date that identifies someone.

## Reporting a problem

Send a description and, if you can, a small file that shows it, with made-up data only, to the maintainers of this
repository. Do not attach real personal data.
