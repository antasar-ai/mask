// ZIP extraction and folder output share a namespace on common Windows/macOS
// filesystems. Leave room for a numeric suffix and keep the extension intact.
const encoder = new TextEncoder();
export function safePart(part: string, folder: boolean): string {
  const clean = part.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/[. ]+$/, '') || '_';
  if (encoder.encode(clean).length > 230) return folder ? 'Folder' : 'File' + (/\.[a-z0-9]{1,12}$/i.exec(clean)?.[0] ?? '');
  return /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(clean) ? '_' + clean : clean;
}

const key = (path: string) => path.normalize('NFC').toUpperCase();

export class OutputPaths {
  private readonly folders = new Map<string, string>();
  private readonly taken = new Map<string, number>();

  /** Directories stay together by original path. Files always get a fresh slot. */
  claim(original: string, target: string): string {
    const source = original.split('/');
    const parts = target.split('/');
    let parent = '';
    let from = '';
    for (const [i, part] of parts.entries()) {
      const folder = i < parts.length - 1;
      // a directory entry (d/) ends in an empty part; a file renamed to nothing still gets a name
      if (!source[i] && !folder) return parent;
      from += source[i] + '/';
      const known = folder && this.folders.get(key(from));
      if (known) {
        parent = known;
        continue;
      }
      const name = safePart(part, folder);
      const base = key(parent + name);
      let n = this.taken.get(base) ?? 1;
      let out = parent + name;
      const dot = folder ? -1 : name.lastIndexOf('.');
      while (this.taken.has(key(out))) {
        const suffix = ' (' + ++n + ')';
        out = parent + (dot > 0 ? name.slice(0, dot) + suffix + name.slice(dot) : name + suffix);
      }
      this.taken.set(base, n);
      this.taken.set(key(out), 1);
      if (!folder) return out;
      parent = out + '/';
      this.folders.set(key(from), parent);
    }
    return parent;
  }
}
