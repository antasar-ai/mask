# Licence texts the build ships

The build writes `licenses.txt` next to the app (linked from the footer and the About dialog). It holds
[THIRD-PARTY-NOTICES.md](../../../THIRD-PARTY-NOTICES.md), the licence and notice files of every npm package in the
bundle (found through the source maps; the build fails when one has none), and the texts in this folder, for
components whose npm package does not include them.

Taken unchanged from upstream on 2026-12-14:

| File | Source |
|---|---|
| `onnxruntime/LICENSE.txt` | <https://github.com/microsoft/onnxruntime/blob/main/LICENSE> |
| `onnxruntime/ThirdPartyNotices.txt` | <https://github.com/microsoft/onnxruntime/blob/main/ThirdPartyNotices.txt> |
| `pdfium/pdfium.txt` | <https://pdfium.googlesource.com/pdfium/+/refs/heads/main/LICENSE> |
| `pdfium/agg23.txt`, `bigint.txt`, `fp16.txt`, `highway.txt` | `third_party/<name>/` in the PDFium repository |
| `pdfium/dragonbox-*.txt` | <https://github.com/jk-jeon/dragonbox> |
| `pdfium/fast_float.txt` | <https://github.com/fastfloat/fast_float> |
| `pdfium/freetype.txt` | <https://github.com/freetype/freetype/blob/master/docs/FTL.TXT> |
| `pdfium/harfbuzz.txt` | <https://github.com/harfbuzz/harfbuzz/blob/main/COPYING> |
| `pdfium/lcms2.txt` | <https://github.com/mm2/Little-CMS> |
| `pdfium/openjpeg.txt` | <https://github.com/uclouvain/openjpeg> |
| `pdfium/libtiff.txt` | <https://gitlab.com/libtiff/libtiff> |
| `pdfium/llvm-libc.txt` | <https://github.com/llvm/llvm-project/blob/main/libc/LICENSE.TXT> |
| `pdfium/libpng.txt` | <https://github.com/pnggroup/libpng> |
| `pdfium/libjpeg-turbo.txt` | <https://github.com/libjpeg-turbo/libjpeg-turbo/blob/main/LICENSE.md> |
| `pdfium/zlib.txt` | <https://github.com/madler/zlib> |
| `pdfium/abseil.txt` | <https://github.com/abseil/abseil-cpp> |
| `pdfium/icu.txt` | <https://github.com/unicode-org/icu> |

The `pdfium/` list is every library PDFium's `third_party/README.pdfium` files mark as shipped, plus the ones it
takes from Chromium (libpng, libjpeg-turbo, zlib, abseil, ICU). EmbedPDF's build may leave some out; listing one
too many is harmless.
