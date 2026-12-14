# Third-party notices

antasar Mask is licensed under FSL-1.1-ALv2 ([LICENSE](LICENSE)). The app ships the components below. Each keeps its
own licence.

## AI model

| Component | Licence | Use |
|---|---|---|
| [bardsai/eu-pii-anonimization-multilang-v3](https://huggingface.co/bardsai/eu-pii-anonimization-multilang-v3) (ModernBERT architecture) | Apache-2.0 | Finds names, companies and addresses in text. The processor uses the published int8 file unchanged; the graphics card version is converted to fp16 by [`scripts/make-gpu-model.py`](scripts/make-gpu-model.py). |

## Libraries in the app

| Library | Licence | Use |
|---|---|---|
| [Transformers.js](https://github.com/huggingface/transformers.js) | Apache-2.0 | Runs the model |
| [ONNX Runtime Web](https://github.com/microsoft/onnxruntime) | MIT | Model runtime (WebAssembly, WebGPU) |
| [EmbedPDF PDFium build](https://github.com/embedpdf/embed-pdf-viewer) | Apache-2.0 | Reads and redacts PDF text. Derived from [PDFium](https://pdfium.googlesource.com/pdfium/) (BSD-3-Clause) and the libraries it builds with (see below). |
| [pdf-lib](https://github.com/Hopding/pdf-lib) with `@pdf-lib/standard-fonts` and `@pdf-lib/upng` | MIT | Rewrites PDF metadata, bookmarks, forms and attachments |
| [pako](https://github.com/nodeca/pako) | MIT and Zlib | Compression, through pdf-lib |
| [cfb](https://github.com/SheetJS/js-cfb) | Apache-2.0 | Reads and writes Outlook .msg files |
| [fflate](https://github.com/101arrowz/fflate) | MIT | ZIP and Office files |
| [React](https://github.com/facebook/react) | MIT | User interface |
| [tslib](https://github.com/microsoft/tslib) | 0BSD | TypeScript runtime helpers |
| [Inter and Inter Tight](https://github.com/rsms/inter), via [Fontsource](https://fontsource.org) | SIL OFL 1.1 | Fonts |

PDFium builds with Anti-Grain Geometry, BigInt, Dragonbox, fast_float, FP16, FreeType, HarfBuzz, Highway, Little
CMS, libjpeg-turbo, libpng, LibTIFF, LLVM libc, OpenJPEG, zlib, Abseil and ICU.

- Portions of this software are copyright © The FreeType Project (www.freetype.org). All rights reserved.
- This software is based in part on the work of the Independent JPEG Group.

The app serves the full text of every licence above, and of each library's own notices, at `/licenses.txt`. The
texts not included in npm packages are in [`apps/web/licenses/`](apps/web/licenses/).

## Word lists

The app loads these from `/data/`. How each was built: [packages/core/data/SOURCES.md](packages/core/data/SOURCES.md).

| File | Source and attribution | Licence |
|---|---|---|
| `surnames.json`, `substitutes.json`, `tools/fixtures/data/test-surnames.json` | Wiktionary contributors, [*Verzeichnis:Deutsch/Namen/die häufigsten Nachnamen Deutschlands*](https://de.wiktionary.org/wiki/Verzeichnis:Deutsch/Namen/die_h%C3%A4ufigsten_Nachnamen_Deutschlands). Changed: counts removed, surnames added by hand, word flag added, substitutes screened and generated. | [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) |
| `dictionary-de.txt` | *Leipzig Corpora Collection: German news corpus based on material from 2023. Leipzig Corpora Collection, Universität Leipzig.* Changed: lowercased, filtered, top 60,000 words. | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| `dictionary-en.txt` | SCOWL, copyright Kevin Atkinson and contributors, <http://wordlist.aspell.net/>; ordered by the *Leipzig Corpora Collection: English news corpus based on material from 2023*. | SCOWL licence; CC BY 4.0 |
| `cities.json`, `tools/fixtures/data/test-cities.json` | [GeoNames](https://www.geonames.org/). Changed: DACH places and large cities selected, spellings added. | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| All other files in `packages/core/data/` | Written for this project | Apache-2.0 |
