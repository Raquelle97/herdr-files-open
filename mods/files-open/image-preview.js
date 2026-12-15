// Pure decisions for in-panel image preview. `image()` only loads a path relative
// to the Herdr application root, so a user file is copied into `data/files-open-cache`
// (outside this mod, so writing it does not reload the panel) and that relative
// path is what gets drawn. The name includes size and mtime: the host caches an
// image by path, and a new name is how an edited file shows up.

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tif", "tiff", "svg"];
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;

const IMAGE = new Set(IMAGE_EXTS);

export function extOf(path) {
  const name = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function isPreviewImage(path) {
  return IMAGE.has(extOf(path));
}

function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function cacheFileName(path, size, mtime) {
  const ext = extOf(path).replace(/[^a-z0-9]/g, "") || "img";
  return `img-${fnv1a(`${path}\0${size}\0${mtime}`)}.${ext}`;
}

export function cacheRelative(name) {
  return `data/files-open-cache/${name}`;
}

export function imageSizeError(size) {
  if (!Number.isFinite(size) || size <= 0) return "Cannot preview this image";
  if (size > IMAGE_MAX_BYTES) return "Image is too large to preview · double-click to open it";
  return null;
}

function positive(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  const w = Math.round(width);
  const h = Math.round(height);
  if (w <= 0 || h <= 0 || w > 100000 || h > 100000) return null;
  return { width: w, height: h };
}

function u16(bytes, at, le) {
  if (at < 0 || at + 1 >= bytes.length) return null;
  return le ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
}

function u32(bytes, at, le) {
  if (at < 0 || at + 3 >= bytes.length) return null;
  const value = le
    ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0
    : ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
  return value;
}

function startsWith(bytes, at, text) {
  if (at < 0 || at + text.length > bytes.length) return false;
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function pngSize(bytes) {
  if (!startsWith(bytes, 0, "\x89PNG\r\n\x1a\n") || !startsWith(bytes, 12, "IHDR")) return null;
  return positive(u32(bytes, 16, false), u32(bytes, 20, false));
}

function gifSize(bytes) {
  if (!startsWith(bytes, 0, "GIF87a") && !startsWith(bytes, 0, "GIF89a")) return null;
  return positive(u16(bytes, 6, true), u16(bytes, 8, true));
}

function bmpSize(bytes) {
  if (!startsWith(bytes, 0, "BM") || bytes.length < 26) return null;
  const width = u32(bytes, 18, true);
  const raw = u32(bytes, 22, true);
  if (width == null || raw == null) return null;
  // A top-down BMP stores height as a negative int32.
  const height = raw > 0x7fffffff ? 0x100000000 - raw : raw;
  return positive(width, height);
}

function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    while (i < bytes.length && bytes[i] === 0xff) i++;
    if (i >= bytes.length) return null;
    const marker = bytes[i++];
    if (marker === 0xd9 || marker === 0xda) return null;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (i + 1 >= bytes.length) return null;
    const len = (bytes[i] << 8) | bytes[i + 1];
    if (len < 2 || i + len > bytes.length) return null;
    const sof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (sof) return positive((bytes[i + 5] << 8) | bytes[i + 6], (bytes[i + 3] << 8) | bytes[i + 4]);
    i += len;
  }
  return null;
}

function webpSize(bytes) {
  if (!startsWith(bytes, 0, "RIFF") || !startsWith(bytes, 8, "WEBP") || bytes.length < 30) return null;
  if (startsWith(bytes, 12, "VP8X")) {
    return positive(
      1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16),
    );
  }
  if (startsWith(bytes, 12, "VP8L") && bytes[20] === 0x2f) {
    const bits = (bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24)) >>> 0;
    return positive((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
  }
  if (startsWith(bytes, 12, "VP8 ") && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
    return positive((bytes[26] | (bytes[27] << 8)) & 0x3fff, (bytes[28] | (bytes[29] << 8)) & 0x3fff);
  }
  return null;
}

function icoSize(bytes) {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0 || bytes[2] !== 1 || bytes[3] !== 0) return null;
  const count = u16(bytes, 4, true);
  if (!count) return null;
  return positive(bytes[6] === 0 ? 256 : bytes[6], bytes[7] === 0 ? 256 : bytes[7]);
}

function tiffSize(bytes) {
  if (bytes.length < 8) return null;
  const le = bytes[0] === 0x49 && bytes[1] === 0x49;
  const be = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if ((!le && !be) || u16(bytes, 2, le) !== 42) return null;
  const ifd = u32(bytes, 4, le);
  if (ifd == null || ifd + 2 > bytes.length) return null;
  const count = u16(bytes, ifd, le);
  if (count == null) return null;
  let width = 0;
  let height = 0;
  for (let n = 0; n < count; n++) {
    const at = ifd + 2 + n * 12;
    if (at + 12 > bytes.length) break;
    const tag = u16(bytes, at, le);
    const type = u16(bytes, at + 2, le);
    const nvals = u32(bytes, at + 4, le);
    let value = null;
    if (type === 3 && nvals === 1) value = u16(bytes, at + 8, le);
    else if (type === 4 && nvals === 1) value = u32(bytes, at + 8, le);
    if (tag === 256 && value) width = value;
    if (tag === 257 && value) height = value;
  }
  return positive(width, height);
}

function svgSize(bytes) {
  let text = "";
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) text += String.fromCharCode(bytes[i]);
  const tag = text.match(/<svg\b[^>]*>/i);
  if (!tag) return null;
  const num = (name) => {
    const found = tag[0].match(new RegExp(String.raw`${name}\s*=\s*["']([0-9]*\.?[0-9]+)\s*(?:px)?["']`, "i"));
    return found ? Number(found[1]) : Number.NaN;
  };
  let width = num("width");
  let height = num("height");
  if (!(width > 0) || !(height > 0)) {
    const box = tag[0].match(/viewBox\s*=\s*["']\s*[-+0-9.eE]+\s+[-+0-9.eE]+\s+([0-9]*\.?[0-9]+)\s+([0-9]*\.?[0-9]+)/i);
    if (!box) return null;
    width = Number(box[1]);
    height = Number(box[2]);
  }
  return positive(width, height);
}

const PARSERS = {
  png: pngSize,
  gif: gifSize,
  bmp: bmpSize,
  jpg: jpegSize,
  jpeg: jpegSize,
  webp: webpSize,
  ico: icoSize,
  tif: tiffSize,
  tiff: tiffSize,
  svg: svgSize,
};

export function imagePixels(bytes, ext) {
  if (!bytes || typeof bytes.length !== "number") return null;
  const parse = PARSERS[String(ext || "").toLowerCase()];
  return parse ? parse(bytes) : null;
}

// Fit inside the pane. Unknown dimensions get a 4:3 box of the same width so the
// element still has a size; GPUI does not infer one from the file.
export function fitImage(width, height, paneW) {
  const maxW = Math.max(80, Math.floor((Number(paneW) || 360) - 36));
  if (!(width > 0) || !(height > 0)) return { w: maxW, h: Math.round(maxW * 0.75) };
  let scale = width > maxW ? maxW / width : 1;
  let w = Math.max(1, Math.round(width * scale));
  let h = Math.max(1, Math.round(height * scale));
  const maxH = 2400;
  if (h > maxH) {
    const down = maxH / h;
    w = Math.max(1, Math.round(w * down));
    h = maxH;
  }
  return { w, h };
}

export function bytesFromBase64(b64) {
  const clean = String(b64 ?? "").replace(/\s+/g, "");
  if (!clean || clean.length % 4 !== 0) return new Uint8Array();
  const table = new Uint8Array(128);
  table.fill(255);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let i = 0; i < alphabet.length; i++) table[alphabet.charCodeAt(i)] = i;
  const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  const len = (clean.length / 4) * 3 - pad;
  if (len < 0) return new Uint8Array();
  const out = new Uint8Array(len);
  let at = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c2 = clean[i + 2];
    const c3 = clean[i + 3];
    const a = table[clean.charCodeAt(i)];
    const b = table[clean.charCodeAt(i + 1)];
    const c = c2 === "=" ? 0 : table[clean.charCodeAt(i + 2)];
    const d = c3 === "=" ? 0 : table[clean.charCodeAt(i + 3)];
    if (a === 255 || b === 255 || (c2 !== "=" && c === 255) || (c3 !== "=" && d === 255)) return new Uint8Array();
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    if (at < len) out[at++] = (n >> 16) & 255;
    if (at < len) out[at++] = (n >> 8) & 255;
    if (at < len) out[at++] = n & 255;
  }
  return out;
}
