// File types that hold no text we can check: pictures, audio, video, fonts. One list for the job,
// the ZIP handler, Office packages and the raw sweep.

/** Pictures. SVG is not here: it is XML and goes through the XML handler. */
export const IMAGE_EXT: ReadonlySet<string> = new Set([
  'png', 'jpg', 'jpeg', 'jpe', 'jfif', 'gif', 'bmp', 'dib', 'tif', 'tiff', 'webp', 'ico', 'heic', 'heif',
  'emf', 'wmf', 'emz', 'wmz', 'wdp', 'jxr', 'hdp', 'pict', 'pct',
]);

/** Audio and video. */
export const VIDEO_EXT: ReadonlySet<string> = new Set(['mp4', 'mov', 'avi', 'mkv', 'wmv', 'mp3', 'wav', 'm4a', 'webm']);

/** Everything the raw sweep never decompresses or searches: media, fonts and opaque binary parts. */
export const BINARY_EXT: ReadonlySet<string> = new Set([...IMAGE_EXT, ...VIDEO_EXT, 'bin', 'ttf', 'otf', 'odttf', 'fntdata']);

/** Files an operating system leaves in folders; never content. */
export const SYSTEM_FILE = /(?:^|\/)(?:\.DS_Store|Thumbs\.db|desktop\.ini|\._[^/]*)$|(?:^|\/)__MACOSX\//i;

export function isSystemFile(path: string): boolean {
  return SYSTEM_FILE.test(path);
}
