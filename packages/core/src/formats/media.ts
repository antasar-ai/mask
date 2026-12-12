// Files that are left out: pictures, audio, video, fonts, system files and very large files. One list for
// the job, the ZIP handler, Office packages, the raw sweep and the app's count before the scan.

/** Pictures. SVG is not here: it is XML and goes through the XML handler. */
export const IMAGE_EXT: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'jpe', 'jfif', 'gif', 'bmp', 'dib', 'tif', 'tiff', 'webp', 'ico', 'heic', 'heif',
  'emf', 'wmf', 'emz', 'wmz', 'wdp', 'jxr', 'hdp', 'pict', 'pct',
]);

/** Audio and video. */
export const VIDEO_EXT: ReadonlySet<string> = new Set(['mp4', 'mov', 'avi', 'mkv', 'wmv', 'mp3', 'wav', 'm4a', 'webm']);

/** Pictures that keep their text as text records; the raw sweep searches them as UTF-16 and as Windows-1252. */
export const VECTOR_EXT: ReadonlySet<string> = new Set(['emf', 'wmf']);

/** Everything the raw sweep never decompresses or searches (VECTOR_EXT aside): media, fonts and opaque binary parts. */
export const BINARY_EXT: ReadonlySet<string> = new Set([...IMAGE_EXT, ...VIDEO_EXT, 'bin', 'ttf', 'otf', 'odttf', 'fntdata']);

/** Files an operating system leaves in folders, and Office lock files (~$Bericht.docx); never content. */
export const SYSTEM_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|~\$[^/]*|\._[^/]*)$|(?:^|\/)__MACOSX\//i;

export function isSystemFile(path: string): boolean {
  return SYSTEM_FILE.test(path);
}

/** Pictures, audio and video: left out, and counted apart before the scan. */
export function isMedia(path: string): boolean {
  const ext = (/\.([^./]+)$/.exec(path)?.[1] ?? '').toLowerCase();
  return IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext);
}

/** Files over this size are left out. */
export const MAX_FILE_SIZE = 512 * 1024 * 1024;
