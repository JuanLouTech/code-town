/**
 * Dropping (or pasting) files into a chat box puts their absolute paths in the text, like the
 * Claude Code terminal does. Browsers never reveal where a dropped file lives, so unless the
 * source hands over file:// URLs, the file is uploaded to the server and the copy's path is used.
 */

function quote(p: string) {
  return /\s/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p;
}

async function upload(file: File): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`/api/upload?name=${encodeURIComponent(file.name || 'pasted-file')}`, { method: 'POST', body: file });
  } catch {
    throw new Error('Upload failed: could not reach the island.');
  }
  const body = (await res.json().catch(() => ({}))) as { path?: string; error?: string };
  if (!res.ok || !body.path) throw new Error(body.error ?? `Upload failed (${res.status})`);
  return body.path;
}

function fileUrls(dt: DataTransfer): string[] {
  return dt.getData('text/uri-list').split(/\r?\n/)
    .filter((l) => l.startsWith('file://'))
    .map((l) => decodeURIComponent(new URL(l).pathname));
}

/** The files in `files` plus any file items it left out (some sources only fill one of them). */
function collectFiles(files: FileList | null | undefined, items: DataTransferItemList | null | undefined): File[] {
  const out: File[] = [];
  const seen = new Set<string>();
  const add = (f: File | null) => {
    if (!f) return;
    const key = `${f.name}|${f.size}|${f.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(f);
  };
  for (const f of files ?? []) add(f);
  for (const it of items ?? []) if (it.kind === 'file') add(it.getAsFile());
  return out;
}

const EXT: Record<string, string> = { jpeg: 'jpg', 'svg+xml': 'svg', 'x-icon': 'ico' };

/** An image pasted as HTML (`<img src="data:…">`, e.g. copied from some apps) as a File. */
function dataImage(html: string): File | null {
  const q = /<img\b[^>]*?\bsrc\s*=\s*(?:"(data:[^"]+)"|'(data:[^']+)'|(data:[^\s>]+))/i.exec(html);
  const src = q && (q[1] ?? q[2] ?? q[3]).replace(/\s+/g, '');
  const m = src && /^data:([^;,]*)((?:;[^;,]*)*),(.*)$/.exec(src);
  if (!m) return null;
  const type = m[1] || 'application/octet-stream';
  try {
    let bytes: Uint8Array<ArrayBuffer>;
    if (/;base64/i.test(m[2])) {
      const bin = atob(decodeURIComponent(m[3]));
      bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    } else bytes = new TextEncoder().encode(decodeURIComponent(m[3]));
    const sub = type.split('/')[1] || 'bin';
    return new File([bytes], `pasted-image.${EXT[sub] ?? sub}`, { type });
  } catch {
    return null;
  }
}

function carriesFiles(dt: DataTransfer | null) {
  return Boolean(dt && (dt.types.includes('Files') || dt.types.includes('text/uri-list')));
}

function insertAtCursor(ta: HTMLTextAreaElement, text: string) {
  const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? start;
  const before = ta.value.slice(0, start), after = ta.value.slice(end);
  const pre = before && !/\s$/.test(before) ? ' ' : '';
  const post = after && !/^\s/.test(after) ? ' ' : '';
  ta.value = before + pre + text + post + after;
  const caret = (before + pre + text).length;
  ta.focus();
  ta.setSelectionRange(caret, caret);
  ta.dispatchEvent(new Event('input'));
}

type TextareaRef = () => HTMLTextAreaElement | null | undefined;

/**
 * Uploads `files` (unless file:// `urls` already name them) and inserts the paths into the
 * textarea `textarea()` gives *after* the upload: the chat box may have been rebuilt meanwhile.
 */
async function insertFiles(textarea: TextareaRef, files: File[], urls: string[], onError: (msg: string) => void) {
  let paths = urls;
  if (!paths.length && files.length) {
    const busy = textarea();
    busy?.classList.add('uploading');
    try {
      paths = await Promise.all(files.map(upload));
    } catch (err) {
      onError(`📎 ${(err as Error)?.message || 'Upload failed.'}`);
      return;
    } finally {
      busy?.classList.remove('uploading');
    }
  }
  if (!paths.length) return;
  const text = paths.map(quote).join(' ');
  const ta = textarea();
  if (!ta || !ta.isConnected) onError(`📎 The chat box closed before the upload finished. Path: ${text}`);
  else insertAtCursor(ta, text);
}

/** Makes `zone` accept dropped files, inserting their paths into `textarea()` (when there is one). */
export function fileDrop(zone: HTMLElement, textarea: TextareaRef, onError: (msg: string) => void) {
  // The zone and, when the textarea sits in an inline composer (the speech bubble), that block too.
  const lit = new Set<HTMLElement>();
  const highlight = (ta: HTMLTextAreaElement) => {
    const compose = ta.closest<HTMLElement>('.dialog-compose');
    for (const t of [zone, compose]) if (t && !lit.has(t)) {
      t.classList.add('drop-over');
      lit.add(t);
    }
  };
  const unhighlight = () => {
    for (const t of lit) t.classList.remove('drop-over');
    lit.clear();
  };
  // Some browsers (Safari) only allow the drop if dragenter is cancelled as well as dragover.
  const accept = (e: DragEvent) => {
    const ta = textarea();
    if (!carriesFiles(e.dataTransfer) || !ta) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = 'copy';
    highlight(ta);
  };
  zone.addEventListener('dragenter', accept);
  zone.addEventListener('dragover', accept);
  zone.addEventListener('dragleave', (e) => {
    if (!zone.contains(e.relatedTarget as Node | null)) unhighlight();
  });
  zone.addEventListener('drop', (e) => {
    unhighlight();
    const ta = textarea();
    const dt = e.dataTransfer;
    if (!ta || !dt) return;
    const files = dt.files.length ? [...dt.files] : collectFiles(null, dt.items), urls = fileUrls(dt);
    if (!files.length && !urls.length) {
      if (dt.types.includes('Files')) {
        // Advertised files but handed none over (e.g. a file promise the page can't read).
        e.preventDefault();
        e.stopPropagation();
        onError("📎 That drop didn't contain a file I can use.");
        return;
      }
      // A plain link or some text: let the browser drop it as usual.
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    void insertFiles(textarea, files, urls, onError);
  });
}

/** Pasting a file or screenshot (Cmd+V) into `ta` inserts the uploaded copy's path. */
export function filePaste(ta: HTMLTextAreaElement, onError: (msg: string) => void) {
  ta.addEventListener('paste', (e) => {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = collectFiles(cd.files, cd.items);
    if (!files.length) {
      const img = cd.types.includes('text/html') ? dataImage(cd.getData('text/html')) : null;
      if (img) files.push(img);
    }
    if (!files.length) return; // plain text: the browser pastes it as usual
    e.preventDefault();
    void insertFiles(() => ta, files, [], onError);
  });
}
