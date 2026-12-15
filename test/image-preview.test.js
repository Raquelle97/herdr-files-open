import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  IMAGE_EXTS,
  bytesFromBase64,
  cacheFileName,
  cacheRelative,
  fitImage,
  imagePixels,
  imageSizeError,
  isPreviewImage,
} from "../mods/files-open/image-preview.js";

test("common images preview in the panel and container formats stay out", () => {
  for (const ext of IMAGE_EXTS) assert.equal(isPreviewImage(`shot.${ext}`), true);
  assert.equal(isPreviewImage("Shot.PNG"), true);
  assert.equal(isPreviewImage("dir/a.b/photo.jpeg"), true);
  for (const ext of ["pdf", "avif", "heic", "mp4", "zip", "docx", "txt", "svgz"]) {
    assert.equal(isPreviewImage(`file.${ext}`), false);
  }
  assert.equal(isPreviewImage("README"), false);
});

test("a cache name is one segment and changes when the bytes do", () => {
  const a = cacheFileName("/pic/a.png", 1200, 10);
  const b = cacheFileName("/pic/a.png", 1200, 11);
  const c = cacheFileName("/pic/a.png", 1201, 10);
  assert.equal(a, cacheFileName("/pic/a.png", 1200, 10));
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^img-[0-9a-f]{8}\.png$/);
  assert.equal(cacheRelative(a), `data/files-open-cache/${a}`);
});

test("size gate refuses an empty or oversized image and keeps a 20 MB file", () => {
  assert.equal(imageSizeError(0), "Cannot preview this image");
  assert.equal(imageSizeError(Number.NaN), "Cannot preview this image");
  assert.equal(imageSizeError(20 * 1024 * 1024), null);
  assert.match(imageSizeError(20 * 1024 * 1024 + 1), /too large/);
});

test("png, gif, bmp and jpeg headers report pixel size", () => {
  const png = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x01, 0x40, 0x00, 0x00, 0x00, 0xf0,
    0x08, 0x02, 0x00, 0x00, 0x00,
  ]);
  assert.deepEqual(imagePixels(png, "png"), { width: 320, height: 240 });

  const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x10, 0x00, 0x08, 0x00]);
  assert.deepEqual(imagePixels(gif, "gif"), { width: 16, height: 8 });

  const bmp = new Uint8Array(26);
  bmp[0] = 0x42; bmp[1] = 0x4d;
  bmp[18] = 40; bmp[22] = 30;
  assert.deepEqual(imagePixels(bmp, "bmp"), { width: 40, height: 30 });

  const jpeg = new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x01, 0x01, 0x11, 0x00,
  ]);
  assert.deepEqual(imagePixels(jpeg, "jpeg"), { width: 400, height: 300 });
  assert.deepEqual(imagePixels(jpeg, "jpg"), { width: 400, height: 300 });
});

test("webp, ico and tiff headers report pixel size", () => {
  const webp = new Uint8Array(30);
  webp.set([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x58], 0);
  webp[24] = 9; webp[27] = 4; // 10 x 5
  assert.deepEqual(imagePixels(webp, "webp"), { width: 10, height: 5 });

  const ico = new Uint8Array(22);
  ico[2] = 1; ico[4] = 1; ico[6] = 32; ico[7] = 16;
  assert.deepEqual(imagePixels(ico, "ico"), { width: 32, height: 16 });
  ico[6] = 0; ico[7] = 0;
  assert.deepEqual(imagePixels(ico, "ico"), { width: 256, height: 256 });

  const t = new Uint8Array(8 + 2 + 24);
  t.set([0x49, 0x49, 42, 0, 8, 0, 0, 0, 2, 0], 0);
  const entry = (tag, value, at) => {
    t[at] = tag & 255; t[at + 1] = tag >> 8;
    t[at + 2] = 3; // short
    t[at + 4] = 1; // count
    t[at + 8] = value & 255; t[at + 9] = value >> 8;
  };
  entry(256, 64, 10);
  entry(257, 48, 22);
  assert.deepEqual(imagePixels(t, "tiff"), { width: 64, height: 48 });
  assert.deepEqual(imagePixels(t, "tif"), { width: 64, height: 48 });
});

test("svg uses numeric width and height, otherwise the viewBox", () => {
  const px = new TextEncoder().encode('<svg width="100px" height="40"></svg>');
  assert.deepEqual(imagePixels(px, "svg"), { width: 100, height: 40 });
  const box = new TextEncoder().encode('<svg width="100%" height="100%" viewBox="0 0 200 80"></svg>');
  assert.deepEqual(imagePixels(box, "svg"), { width: 200, height: 80 });
  assert.equal(imagePixels(new Uint8Array([1, 2, 3]), "png"), null);
});

test("a wide image fits the pane width and keeps its shape", () => {
  assert.deepEqual(fitImage(4000, 2000, 360), { w: 324, h: 162 });
  assert.deepEqual(fitImage(100, 50, 360), { w: 100, h: 50 });
  assert.deepEqual(fitImage(0, 0, 360), { w: 324, h: 243 });
});

test("base64 round-trips a header", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff]);
  assert.deepEqual(bytesFromBase64(Buffer.from(png).toString("base64")), png);
  assert.deepEqual(bytesFromBase64("not base64!!!"), new Uint8Array());
});

test("main.js previews those images instead of handing them straight to the OS", () => {
  const src = readFileSync(new URL("../mods/files-open/main.js", import.meta.url), "utf8");
  const external = src.match(/const EXTERNAL = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(external, "EXTERNAL set");
  for (const ext of IMAGE_EXTS) assert.equal(external[1].includes(`"${ext}"`), false, ext);
  assert.match(external[1], /"pdf"/);
  assert.match(external[1], /"avif"/);
  assert.match(external[1], /"heic"/);
  assert.match(src, /from "\.\/image-preview\.js"/);
  assert.match(src, /id\("files-image"\)/);
  assert.match(src, /isPreviewImage\(path\)/);
});
