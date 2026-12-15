// files-open — a Herdr mod, derived from the shipped `files` mod (Apache-2.0).
// Differences: colour type icons, a right-click menu (preview, open, open with…,
// download to…, copy path, delete), markdown rendered in place, files dropped onto the
// panel uploaded into the folder shown, and double-click opening with the OS app.
//
// A lazy file browser for the focused pane's folder, with bounded read-only previews.
// Text, markdown, html and common images preview in the panel. Files the editor
// can't draw (pdf, avif, heic, office, archives) open with the system default app
// instead — locally at once, or after downloading from that machine.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, Input, InputState } from "gpui-base";
import { spaces, panes, focused, exec, readTextFile, writeTextFile, watchFolder, theme, settings, window, home, appHome, notify,
  props, openOverlay, closeOverlay, pickFolder, setShared, shared } from "herdr";
import { bytesFromBase64, cacheFileName, cacheRelative, fitImage, imagePixels, imageSizeError, isPreviewImage } from "./image-preview.js";

// Extensions that are far better in a real viewer than as syntax-highlighted text.
// png/jpg/gif/webp/svg and the other formats in image-preview.js are drawn here.
// avif and heic stay external: nothing in this host path is known to decode them.
const EXTERNAL = new Set([
  "pdf",
  "avif", "heic",
  "mp4", "webm", "mov", "mkv", "mp3", "wav", "flac", "ogg",
  "docx", "doc", "xlsx", "xls", "pptx", "ppt", "odt", "ods", "odp", "rtf", "epub",
  "zip", "7z", "rar", "gz", "tgz", "bz2", "xz", "tar", "exe", "msi", "iso", "dmg",
]);
// Rendered by TextView instead of a code editor.
const MARKDOWN = new Set(["md", "markdown", "mdx", "rst"]);
const HTML = new Set(["html", "htm", "xhtml"]);
const extOf = (p) => (p.includes(".") ? p.split(".").pop().toLowerCase() : "");
const isExternal = (p) => EXTERNAL.has(extOf(p));
const isMarkdown = (p) => MARKDOWN.has(extOf(p));
const isHtml = (p) => HTML.has(extOf(p));
const base = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() ?? "";
const platform = () => window()?.platform;
const winpath = (p) => (platform() === "windows" ? p.replace(/\//g, "\\") : p);

// One coloured icon per file family. `image()` keeps an icon's own colours, unlike
// `svg()` which is a theme-tinted mask — so a glance is enough to tell a .py from a
// .pdf. Regenerate the set with gen_file_icons.py if you want a different palette.
const ICON_DIR = "mods/files-open/ftypes";
const EXT_ICON = new Map();
for (const [kind, exts] of Object.entries({
  js: "js jsx mjs cjs",
  ts: "ts tsx mts cts",
  py: "py pyi ipynb",
  code: "go rs c h cc cpp cxx hpp hxx cs java kt kts swift m mm rb php lua pl pm scala sc clj cljs ex exs erl hrl hs elm dart zig nim v sol graphql gql proto r jl",
  web: "html htm xhtml css scss sass less vue svelte astro",
  data: "json jsonc json5 yaml yml toml ini cfg conf properties plist xml example",
  md: "md markdown mdx rst",
  shell: "sh bash zsh fish ps1 psm1 bat cmd",
  db: "sql sqlite sqlite3 db mysql pgsql",
  pdf: "pdf",
  doc: "doc docx odt rtf pages",
  sheet: "xls xlsx xlsm csv tsv ods numbers",
  slides: "ppt pptx odp pps key",
  image: "png jpg jpeg gif webp svg ico bmp tif tiff avif heic psd ai",
  audio: "mp3 wav flac ogg m4a aac opus",
  video: "mp4 webm mov mkv avi m4v",
  archive: "zip 7z rar gz tgz bz2 xz tar zst jar war",
  bin: "exe msi dll so dylib iso dmg bin img deb rpm apk class wasm o a lib",
  lock: "pem key crt cer pfx p12 pub gpg asc keystore env",
  git: "gitignore gitattributes gitmodules",
  text: "txt log text",
})) for (const ext of exts.split(" ")) EXT_ICON.set(ext, kind);
// Names that say more than their (missing) extension.
const NAME_ICON = {
  makefile: "shell", dockerfile: "code", "cmakelists.txt": "code", "go.mod": "code", "go.sum": "code",
  license: "text", readme: "text", procfile: "shell", gemfile: "code", vagrantfile: "code",
};
// A path or a bare name both work: only the last segment carries the extension.
const iconOf = (path) => {
  const name = path.split(/[\\/]/).pop().toLowerCase();
  return NAME_ICON[name]
    ?? EXT_ICON.get(name.includes(".") ? name.split(".").pop() : "")
    ?? "text";
};
const iconSvg = (kind) =>
  kind.startsWith("folder") ? `${ICON_DIR}/${kind}.svg` : `${ICON_DIR}/file-${kind}.svg`;

// Header controls. One icon set (Tabler, MIT) for the things you can click, kept apart
// from the coloured file-type artwork above: `svg()` is a theme-coloured mask, so each
// file is written once and takes the colour of the button it sits in.
const UI_ICONS = "mods/files-open/icons";
const icon = (name, size = 14) => svg(`${UI_ICONS}/${name}.svg`).size(size).flex_none();

// A theme colour at partial alpha, for a pill's soft fill. `theme()` hands out
// `#rrggbb` (sometimes `#rgb`); anything else falls back to the caller's neutral.
const tint = (hex, aa) => {
  const h = String(hex ?? "").replace("#", "");
  const full = h.length === 3 ? h.replace(/./g, (c) => c + c) : h;
  return /^[0-9a-f]{6}$/i.test(full) ? `#${full}${aa}` : null;
};

// One pill: an icon, an optional label, and a press that never reaches the card behind
// it. `small` is the same shape at the progress row's height.
function pillBtn(t, { id, name, label, tip, color, bg, border, small, onClick }) {
  return h_flex().id(id).flex_none().h(small ? 20 : 26).px(!label ? 6 : (small ? 7 : 9))
    .gap(small ? 4 : 5).rounded_full().items_center().cursor_pointer()
    .text_size(small ? 11 : 11.5).text_color(color)
    .when(Boolean(bg), (el) => el.bg(bg))
    .when(Boolean(border), (el) => el.border_1().border_color(border))
    .hover((el) => el.opacity(0.85))
    .tooltip(tip ?? label).accessibility_label(tip ?? label)
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(icon(name, small ? 10 : 14))
    .when(Boolean(label), (el) => el.child(div().flex_none().child(label)));
}

// A borderless square for the arrows: no text, so the tooltip and the screen-reader
// label are the only names it has. A disabled one keeps the muted grey and no hover.
function iconBtn(t, { id, name, tip, color, disabled, onClick }) {
  return h_flex().id(id).flex_none().w(26).h(26).rounded(6).items_center().justify_center()
    .cursor_pointer().text_color(disabled ? t.border : (color ?? t.muted))
    .tooltip(tip).accessibility_label(tip)
    .when(!disabled, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
    .on_click((_e, cx) => { if (!disabled) onClick(cx); })
    .child(icon(name, 15));
}


async function launch(local) {
  if (platform() === "windows") await exec("explorer.exe", [winpath(local)]);
  else if (platform() === "macos") await exec("open", [local]);
  else await exec("xdg-open", [local]);
}

// The OS "Open with…" chooser. Only Windows has one on the command line; elsewhere
// the default app is the only reasonable answer.
async function launchWith(local) {
  if (platform() === "windows") await exec("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", winpath(local)]);
  else await launch(local);
}

// Show a download where it landed. On Windows that is the containing folder only:
// `/select,<path>` needs the switch and the path on one command line, and handed over
// as a single argv token Explorer rejects it and falls back to its default folder —
// Documents or Desktop, which is what people saw instead of the download. A plain
// folder path is the one form that always lands. macOS can still select the file.
async function showInFileManager(local) {
  try {
    if (platform() === "windows") {
      const p = winpath(local);
      await exec("explorer.exe", [p.replace(/[\\/][^\\/]*$/, "") || p]);
    } else if (platform() === "macos") await exec("open", ["-R", local]);
    else await exec("xdg-open", [String(local).replace(/[\\/][^\\/]*$/, "") || "/"]);
  } catch {}
}

// A path as typed in the header box: `~`, a relative name, or an absolute path with
// either separator. `..` is folded here so the tree never shows a `../..` root.
function resolvePath(text, root) {
  const raw = String(text ?? "").trim().replace(/^["'](.*)["']$/, "$1");
  if (!raw) return null;
  let p = raw.replace(/\\/g, "/");
  if (p === "~") p = home();
  else if (p.startsWith("~/")) p = `${home()}/${p.slice(2)}`;
  else if (!/^([A-Za-z]:)?\//.test(p)) p = `${String(root ?? "").replace(/[\\/]+$/, "")}/${p}`;
  const drive = /^[A-Za-z]:/.exec(p)?.[0] ?? "";
  const parts = [];
  for (const seg of p.replace(drive, "").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return `${drive}/${parts.join("/")}` || "/";
}

// Where downloads land: `mods/files-open/config.json`
// {"downloadDir": "D:/Downloads"} — any absolute folder. Unset means the OS
// Downloads folder; `cacheDir` is the older name for the same setting and still
// works, so an existing config keeps pointing where it did.
// Read on every download, so editing the file applies without reloading the mod.
const CONFIG_FILE = `${appHome()}/mods/files-open/config.json`;
const trimDir = (p) => String(p).trim().replace(/[\\/]+$/, "");
async function readConfig() {
  try { return JSON.parse((await readTextFile(CONFIG_FILE)) ?? "{}") ?? {}; } catch { return {}; }
}
// `{"reveal": false}` in the same file keeps the file manager closed after a download.
async function revealWanted() {
  const cfg = await readConfig();
  return cfg?.reveal !== false && cfg?.revealAfterDownload !== false;
}
async function saveDir() {
  const cfg = await readConfig();
  for (const k of ["downloadDir", "cacheDir"]) {
    if (typeof cfg?.[k] === "string" && cfg[k].trim()) return trimDir(cfg[k]);
  }
  return `${home()}/Downloads`;
}
// Remember where a file was just saved, so the next save can say where it goes.
async function rememberSaveDir(dir) {
  try {
    const before = (await readTextFile(CONFIG_FILE)) ?? null;
    const cfg = before ? (JSON.parse(before) ?? {}) : {};
    cfg.downloadDir = trimDir(dir);
    await writeTextFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", before);
  } catch {}
}

// ── Updates ─────────────────────────────────────────────────────────────────
// One GitHub request, only when a repo is configured: no `updates.repo` (or
// `updates.feed`) means no request at all.
//
//   "updates":  { "repo": "me/files-open", "check": true, "intervalHours": 6 }
//
// A private repo reads its token from `updates.token`, or `tokenEnv` /
// `tokenFile` so the token itself never sits in the config.
const STATE_FILE = `${appHome()}/mods/files-open/state.json`;

async function readState() {
  try { return JSON.parse((await readTextFile(STATE_FILE)) ?? "{}") ?? {}; } catch { return {}; }
}
async function writeState(patch) {
  try {
    const before = (await readTextFile(STATE_FILE)) ?? null;
    const state = before ? (JSON.parse(before) ?? {}) : {};
    await writeTextFile(STATE_FILE, JSON.stringify({ ...state, ...patch }, null, 2) + "\n", before);
  } catch {}
}

async function tokenOf(cfg) {
  if (typeof cfg?.token === "string" && cfg.token.trim()) return cfg.token.trim();
  if (typeof cfg?.tokenEnv === "string" && cfg.tokenEnv.trim()) return String((await env(cfg.tokenEnv.trim())) ?? "").trim() || null;
  if (typeof cfg?.tokenFile === "string" && cfg.tokenFile.trim()) {
    try { return ((await readTextFile(cfg.tokenFile.trim())) ?? "").split(/\r?\n/)[0].trim() || null; } catch { return null; }
  }
  return null;
}
async function env(name) {
  try {
    if (window()?.platform === "windows") {
      const r = await exec("powershell", ["-NoProfile", "-Command", `[Environment]::GetEnvironmentVariable('${name}')`]);
      return (r.stdout || "").trim();
    }
    const r = await exec("sh", ["-c", `printf %s "$${name}"`]);
    return (r.stdout || "").trim();
  } catch { return ""; }
}

// One request, through curl: it is on Windows 10+ and on every unix, and a body
// written to a file never meets a shell that could mangle its quotes or newlines.
// The status line comes back through --write-out so an HTTP 422 is not a silent 0.
async function httpJson(method, url, { token, body } = {}) {
  const args = ["-sS", "--max-time", "25", "-X", method, url,
    "-H", "Accept: application/vnd.github+json", "-H", "User-Agent: herdr-files-open",
    "-w", "\n%{http_code}"];
  if (token) args.push("-H", `Authorization: Bearer ${token}`);
  let tmp = null;
  if (body !== undefined) {
    tmp = `${appHome()}/mods/files-open/.request.json`;
    try { await writeTextFile(tmp, JSON.stringify(body), null); } catch { tmp = null; }
    if (tmp) args.push("-H", "Content-Type: application/json", "--data-binary", `@${tmp}`);
  }
  let out;
  try { out = await exec("curl", args); }
  catch (e) { return { ok: false, status: 0, error: `curl 起不来：${e}` }; }
  const text = String(out?.stdout ?? "");
  const at = text.lastIndexOf("\n");
  const status = Number((at >= 0 ? text.slice(at + 1) : text).trim()) || 0;
  const payload = at >= 0 ? text.slice(0, at) : "";
  if (out?.code !== 0) return { ok: false, status, error: (out?.stderr || "").trim() || "网络请求失败" };
  let json = null;
  try { json = payload.trim() ? JSON.parse(payload) : null; } catch {}
  // A file:// feed answers with no HTTP status at all; a parsed body is the answer.
  const ok = (status >= 200 && status < 300) || (status === 0 && json !== null);
  return { ok, status, json, text: payload };
}

// The version the panel reports: mod.json when it carries one, else config "version".
async function localVersion() {
  try {
    const m = JSON.parse((await readTextFile(`${appHome()}/mods/files-open/mod.json`)) ?? "{}");
    if (m?.version) return String(m.version);
  } catch {}
  return String((await readConfig())?.version ?? "");
}

// 1.2.10 > 1.2.9: a plain string compare would put them the other way round.
function versionNewer(a, b) {
  const parse = (v) => String(v ?? "").replace(/^v/i, "").split(/[.\-+]/).map((n) => Number.parseInt(n, 10) || 0);
  const x = parse(a), y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}


async function makeDir(dir) {
  if (platform() === "windows") {
    const q = String(winpath(dir)).replace(/'/g, "''");
    await exec("powershell", ["-NoProfile", "-Command", `New-Item -ItemType Directory -Force -Path '${q}' | Out-Null`]);
  } else await exec("mkdir", ["-p", dir]);
}

// A folder takes everything under it. Roots are refused here so a bad join can
// never wipe a drive — the tree only ever names children, and this is the backstop.
function deletionTarget(root, rel) {
  const relN = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!relN || relN === "." || relN.split("/").includes("..")) return null;
  const raw = String(root ?? "").replace(/\\/g, "/");
  const basePath = raw.replace(/\/+$/, "");
  // `/` is a real root; stripping its only slash would refuse every delete under it.
  if (!basePath && raw !== "/") return null;
  const full = `${basePath}/${relN}`.replace(/\/{2,}/g, "/");
  const bare = full.replace(/\/+$/, "");
  if (!bare || bare === "/" || /^[A-Za-z]:$/.test(bare)) return null;
  return full;
}

// Nested picks go with their parent: deleting the folder already removes them,
// and a second pass would only report a missing path.
function topLevelDeletes(items) {
  const batch = (items ?? [])
    .filter((it) => it && it.path)
    .map((it) => ({ path: String(it.path).replace(/\\/g, "/").replace(/\/+$/, ""), dir: !!it.dir }))
    .filter((it) => it.path && it.path !== "." && !it.path.split("/").includes(".."));
  const dirs = batch.filter((it) => it.dir).map((it) => it.path);
  return batch.filter((it) => !dirs.some((d) => d !== it.path && it.path.startsWith(`${d}/`)));
}

async function removePath(path, on, isDir) {
  const windowsRemove = async (target) => {
    const q = String(winpath(target)).replace(/'/g, "''");
    const ps = "$ErrorActionPreference = 'Stop'; "
      + `Remove-Item -LiteralPath '${q}' -Force${isDir ? " -Recurse" : ""}`;
    return exec("powershell", ["-NoProfile", "-Command", ps], { on, timeout: TRANSFER_TIMEOUT });
  };
  if (!on && platform() === "windows") {
    commandFailed(await windowsRemove(path), "Delete");
    return;
  }
  try {
    const r = await exec("sh", ["-c", `${isDir ? "rm -rf --" : "rm -f --"} ${shellQuote(path)}`], { on, timeout: TRANSFER_TIMEOUT });
    commandFailed(r, "Delete");
  } catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) {
      commandFailed(await windowsRemove(path), "Delete");
      return;
    }
    throw e;
  }
}

// A size for the progress line: 812 KB, 22.4 MB, 1.3 GB.
const fmtBytes = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e9) return `${(v / 1e9).toFixed(1)} GB`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)} MB`;
  if (v >= 1e3) return `${Math.round(v / 1e3)} KB`;
  return `${Math.round(v)} B`;
};

// How many bytes sit under `path` right now — the running destination of a copy, or
// its source to know what 100% is. One process per answer, so the bar samples it at
// a slow beat rather than every frame. Negative means "cannot tell": no bar, just a
// moving highlight.
async function bytesUnder(path, on = null) {
  try {
    if (on) {
      const r = await exec("ssh", [on, `du -sk '${String(path).replace(/'/g, "'\\''")}' 2>/dev/null || echo 0`]);
      const kb = parseInt((r.stdout || "").trim(), 10);
      return Number.isFinite(kb) ? kb * 1024 : -1;
    }
    if (platform() === "windows") {
      const q = String(winpath(path)).replace(/'/g, "''");
      const ps = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); $p='" + q + "'; "
        + "if (-not (Test-Path -LiteralPath $p)) { 0 } "
        + "elseif (Test-Path -LiteralPath $p -PathType Container) { $s=[long]0; "
        + "foreach ($f in [IO.DirectoryInfo]::new($p).EnumerateFiles('*', [IO.SearchOption]::AllDirectories)) { $s += $f.Length }; $s } "
        + "else { (Get-Item -LiteralPath $p).Length }";
      const r = await exec("powershell", ["-NoProfile", "-Command", ps]);
      const n = parseInt((r.stdout || "").trim(), 10);
      return Number.isFinite(n) ? n : -1;
    }
    const r = await exec("du", ["-sk", path]);
    const kb = parseInt((r.stdout || "").trim().split(/\s+/)[0], 10);
    return Number.isFinite(kb) ? kb * 1024 : -1;
  } catch { return -1; }
}


// A transfer may run for minutes. Herdr's default exec limit is 30s, which kills a
// large scp and used to be reported as success because the exit code was ignored.
const TRANSFER_TIMEOUT = 600000;

// `exec` resolves on a non-zero exit. Callers that copy a file have to look
// themselves, or a failed scp still becomes "Downloaded to …".
function commandText(r) {
  const lines = String(r?.stderr || r?.stdout || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  // "Connection closed" is what scp prints after the real reason, usually
  // "Permission denied". The line above it is the one that says why.
  const useful = lines.filter(l => !/^scp: Connection closed$/i.test(l) && !/lost connection/i.test(l));
  return (useful[0] || lines[0] || "").replace(/^scp:\s*/i, "");
}

function commandFailed(r, what) {
  if (!r || r.code === 0) return;
  const why = commandText(r);
  throw new Error(why ? `${what}: ${why.slice(0, 180)}` : `${what} failed`);
}

// Batch scp cannot ask for a password. login02 and login07 are reached by
// Herdr through its own command, not by this ssh config, so scp is refused
// and then says the connection closed. Those still answer exec(..., { on }).
function scpNeedsCore(r) {
  const t = `${r?.stderr || ""}\n${r?.stdout || ""}`;
  return /permission denied|connection closed|connection reset|connection refused|could not resolve|no route|network is unreachable|broken pipe/i.test(t);
}

async function localExists(path) {
  if (platform() === "windows") {
    const q = String(winpath(path)).replace(/'/g, "''");
    const r = await exec("powershell", ["-NoProfile", "-Command",
      `if (Test-Path -LiteralPath '${q}') { exit 0 } else { exit 1 }`]);
    return r.code === 0;
  }
  const r = await exec("sh", ["-c", '[ -e "$1" ]', "exists", path]);
  return r.code === 0;
}

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// A file scp cannot log in to fetch, read through the same channel that
// listed the folder. Bytes come back base64 so a binary file survives exec's
// text pipe. Each piece stays under 1 MiB: that is writeTextFile's limit,
// and base64 is a third larger than the bytes it carries.
async function pullFileThrough(machine, remote, local, token) {
  const q = shellQuote(remote);
  const sizeR = await exec("sh", ["-c", `stat -c %s ${q}`], { on: machine, timeout: 60000 });
  commandFailed(sizeR, "Download");
  const size = parseInt(String(sizeR.stdout).trim(), 10);
  if (!Number.isFinite(size) || size < 0) throw new Error("Download failed: cannot tell the file size");
  const dest = winpath(local).replace(/'/g, "''");
  const created = await exec("powershell", ["-NoProfile", "-Command",
    `New-Item -ItemType File -Force -Path '${dest}' | Out-Null`]);
  commandFailed(created, "Download");
  const chunk = 512 * 1024;
  const tmp = `${appHome()}/mods/files-open/.chunk.b64`;
  for (let offset = 0; offset < size; offset += chunk) {
    if (token?.stopped) throw new Error("Stopped");
    const r = await exec("sh", ["-c",
      `dd if=${q} bs=${chunk} skip=${Math.floor(offset / chunk)} count=1 2>/dev/null | base64 | tr -d '\\n'`],
      { on: machine, timeout: TRANSFER_TIMEOUT });
    commandFailed(r, "Download");
    const b64 = String(r.stdout || "").replace(/\s+/g, "");
    if (!b64) throw new Error("Download failed: the file stopped arriving");
    const expected = await readTextFile(tmp);
    await writeTextFile(tmp, b64, expected);
    const src = winpath(tmp).replace(/'/g, "''");
    const mode = offset === 0 ? "Create" : "Append";
    const ps = `$b = [IO.File]::ReadAllText('${src}').Trim(); `
      + `$bytes = [Convert]::FromBase64String($b); `
      + `$fs = [IO.File]::Open('${dest}', '${mode}'); `
      + `$fs.Write($bytes, 0, $bytes.Length); $fs.Close()`;
    const w = await exec("powershell", ["-NoProfile", "-Command", ps]);
    commandFailed(w, "Download");
  }
  if (!(await localExists(local))) throw new Error(`Download failed: ${local} is not on this computer`);
}

async function pullThroughCore(machine, remote, local, recursive, token) {
  if (token?.stopped) throw new Error("Stopped");
  // A single file packed as a tar and extracted with --strip-components=1
  // loses its only path piece, so the destination is left an empty folder.
  // Ask the machine: only a real directory takes the pack path.
  let isDir = false;
  if (recursive) {
    const kind = await exec("sh", ["-c", `[ -d ${shellQuote(remote)} ] && echo dir || echo file`], { on: machine, timeout: 60000 });
    commandFailed(kind, "Download");
    isDir = String(kind.stdout || "").includes("dir");
  }
  if (!isDir) {
    await pullFileThrough(machine, remote, local, token);
    return;
  }
  const made = await exec("sh", ["-c",
    `t=$(mktemp /tmp/herdr-dl-XXXXXX.tar 2>/dev/null || mktemp "$HOME/herdr-dl-XXXXXX.tar"); `
    + `tar -cf "$t" -C ${shellQuote(remote.replace(/\/[^/]*$/, "") || "/")} -- ${shellQuote(remote.split("/").pop())}; `
    + `printf %s "$t"`], { on: machine, timeout: TRANSFER_TIMEOUT });
  commandFailed(made, "Download");
  const tarRemote = String(made.stdout || "").trim().split(/\s+/).pop();
  if (!tarRemote) throw new Error("Download failed: could not pack the folder");
  const tarLocal = `${winpath(local)}.tar`;
  try {
    await pullFileThrough(machine, tarRemote, tarLocal, token);
    await makeDir(local);
    const extracted = await exec("tar", ["-xf", tarLocal, "-C", local, "--strip-components=1"], { timeout: TRANSFER_TIMEOUT });
    commandFailed(extracted, "Download");
  } finally {
    await exec("sh", ["-c", `rm -f ${shellQuote(tarRemote)}`], { on: machine, timeout: 60000 });
    await exec("powershell", ["-NoProfile", "-Command",
      `Remove-Item -LiteralPath '${tarLocal.replace(/'/g, "''")}' -Force -ErrorAction SilentlyContinue`]);
  }
}

// End the copy the bar is showing. scp keeps running after the script moves on,
// so Stop has to kill that process, not only forget the progress row. The child
// ssh is in the same tree. The search is the destination path, which the Stop
// script itself does not put in a Copy-Item or scp command.
async function killTransfer(dest) {
  if (!dest) return;
  const needle = String(dest).replace(/\\/g, "/");
  if (platform() === "windows") {
    const n = needle.replace(/'/g, "''");
    const ps = "$n='" + n + "'; "
      + "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine -like ('*' + $n + '*') -and ("
      + "$_.Name -eq 'scp.exe' -or ($_.Name -eq 'powershell.exe' -and $_.CommandLine -like '*Copy-Item*')) } | "
      + "ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }";
    try { await exec("powershell", ["-NoProfile", "-Command", ps]); } catch {}
    return;
  }
  try { await exec("sh", ["-c", "pkill -f -- \"$1\" || true", "kill", needle]); } catch {}
}

// System scp first (`-r` only when the source is a folder). When that ssh
// login is refused, read the file through Herdr's own connection instead.
async function scpDown(machine, remote, local, recursive = false, token = null) {
  if (token?.stopped) throw new Error("Stopped");
  const args = ["-B"];
  if (recursive) args.push("-r");
  args.push(`${machine}:${remote}`, String(local).replace(/\\/g, "/"));
  const r = await exec("scp", args, { timeout: TRANSFER_TIMEOUT });
  if (token?.stopped) throw new Error("Stopped");
  if (r.code === 0 && await localExists(local)) return;
  if (scpNeedsCore(r)) {
    await pullThroughCore(machine, remote, local, recursive, token);
    return;
  }
  commandFailed(r, "Download");
  if (!(await localExists(local))) throw new Error(`Download failed: ${local} is not on this computer`);
}

// Pull a remote file into the local download folder so the OS can open it.
async function fetchHere(machine, remote, name) {
  const dir = await saveDir();
  await makeDir(dir);
  const local = `${dir}/${name}`;
  await scpDown(machine, remote, local);
  return local;
}

// A name in `dir` that leaves whatever is already there alone: a.txt, a (1).txt, …
async function freeName(dir, name) {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, tail = dot > 0 ? name.slice(dot) : "";
  if (platform() === "windows") {
    const q = (s) => s.replace(/'/g, "''");
    const ps = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); & { param($d, $n, $s, $e) "
      + "if (-not (Test-Path -LiteralPath (Join-Path $d $n))) { Join-Path $d $n; return } "
      + "for ($i = 1; $i -lt 200; $i++) { $c = Join-Path $d ('{0} ({1}){2}' -f $s, $i, $e); "
      + "if (-not (Test-Path -LiteralPath $c)) { $c; return } } } '"
      + q(dir) + "' '" + q(name) + "' '" + q(stem) + "' '" + q(tail) + "'";
    const r = await exec("powershell", ["-NoProfile", "-Command", ps]);
    return (r.stdout || "").trim() || `${winpath(dir)}\\${name}`;
  }
  const script = 'p="$1/$2"; [ -e "$p" ] || { printf %s "$p"; exit; }; i=1; '
    + 'while [ $i -lt 200 ]; do p="$1/$3 ($i)$4"; [ -e "$p" ] || { printf %s "$p"; exit; }; i=$((i+1)); done; '
    + 'printf %s "$1/$2"';
  const r = await exec("sh", ["-c", script, "name", dir, name, stem, tail]);
  return (r.stdout || "").trim() || `${dir}/${name}`;
}

// Copy a local file or folder into `dir`, never overwriting; returns where it landed.
// `dest` is where it should land, when the caller already picked the free name so a
// progress bar can watch that path while the copy runs. Powershell rather than
// `cmd /c copy`: a destination with a space or a bracket in it makes cmd re-read its
// own quotes and copy nothing.
async function copyInto(src, dir, dest) {
  const to = dest ?? await freeName(dir, base(src));
  if (platform() === "windows") {
    const q = (s) => String(s).replace(/'/g, "''");
    const ps = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); & { param($s, $t) "
      + "$p = Split-Path -Parent $t; "
      + "if (-not (Test-Path -LiteralPath $p)) { New-Item -ItemType Directory -Force -Path $p | Out-Null } "
      + "Copy-Item -LiteralPath $s -Destination $t -Force -Recurse; $t } '"
      + q(winpath(src)) + "' '" + q(winpath(to)) + "'";
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { timeout: TRANSFER_TIMEOUT });
    commandFailed(r, "Download");
    const landed = (r.stdout || "").trim() || winpath(to);
    if (!(await localExists(landed))) throw new Error(`Download failed: ${landed} is not on this computer`);
    return landed;
  }
  const script = 'd=${2%/*}; [ -d "$d" ] || mkdir -p "$d"; cp -Rp "$1" "$2"; printf %s "$2"';
  const r = await exec("sh", ["-c", script, "cp", src, to], { timeout: TRANSFER_TIMEOUT });
  commandFailed(r, "Download");
  const landed = (r.stdout || "").trim() || to;
  if (!(await localExists(landed))) throw new Error(`Download failed: ${landed} is not on this computer`);
  return landed;
}

// `image()` resolves against the Herdr application root, not the file the user
// clicked, so a preview is a copy under data/ (outside this mod: a write inside
// the mod folder reloads it). The copy is skipped when that name is already there.
async function fileStamp(abs, on) {
  let text = "";
  if (on) {
    const r = await exec("sh", ["-c", `stat -c '%s %Y' ${shellQuote(abs)}`], { on, timeout: 60000 });
    commandFailed(r, "Preview");
    text = r.stdout;
  } else if (platform() === "windows") {
    const q = String(winpath(abs)).replace(/'/g, "''");
    // Ticks, not a parsed date: zh-CN PowerShell rejects '1970-01-01Z'.
    const ps = "$i = Get-Item -LiteralPath '" + q + "'; '{0} {1}' -f $i.Length, $i.LastWriteTimeUtc.Ticks";
    const r = await exec("powershell", ["-NoProfile", "-Command", ps]);
    commandFailed(r, "Preview");
    text = r.stdout;
  } else {
    const r = await exec("sh", ["-c", 'stat -c "%s %Y" "$1" 2>/dev/null || stat -f "%z %m" "$1"', "stamp", abs]);
    commandFailed(r, "Preview");
    text = r.stdout;
  }
  const [size, mtime] = String(text || "").trim().split(/\s+/).map((n) => Number(n));
  if (!Number.isFinite(size)) throw new Error("Cannot preview this image");
  return { size, mtime: Number.isFinite(mtime) ? mtime : 0 };
}

async function readHead(abs) {
  let b64 = "";
  if (platform() === "windows") {
    const q = String(winpath(abs)).replace(/'/g, "''");
    const ps = "$fs = [IO.File]::OpenRead('" + q + "'); "
      + "try { $n = [Math]::Min(65536, [int]$fs.Length); $buf = New-Object byte[] $n; "
      + "[void]$fs.Read($buf, 0, $n); [Convert]::ToBase64String($buf) } finally { $fs.Close() }";
    const r = await exec("powershell", ["-NoProfile", "-Command", ps]);
    commandFailed(r, "Preview");
    b64 = r.stdout;
  } else {
    const r = await exec("sh", ["-c", 'dd if="$1" bs=65536 count=1 2>/dev/null | base64 | tr -d "\\n\\r"', "head", abs]);
    commandFailed(r, "Preview");
    b64 = r.stdout;
  }
  return bytesFromBase64(b64);
}

async function stagePreviewImage(abs, on) {
  const stamp = await fileStamp(abs, on);
  const why = imageSizeError(stamp.size);
  if (why) throw new Error(why);
  const name = cacheFileName(abs, stamp.size, stamp.mtime);
  const dir = `${appHome()}/data/files-open-cache`;
  const dest = `${dir}/${name}`;
  await makeDir(dir);
  if (!(await localExists(dest))) {
    if (on) await scpDown(on, abs, dest, false, null);
    else await copyInto(abs, dir, dest);
  }
  const pixels = imagePixels(await readHead(dest), extOf(abs));
  return { rel: cacheRelative(name), width: pixels?.width ?? 0, height: pixels?.height ?? 0 };
}

// scp a remote file or folder down to `dir`, never overwriting; returns the local path.
async function pullInto(machine, remote, dir, dest, token, recursive = false) {
  const to = dest ?? await freeName(dir, base(remote));
  await makeDir(dir);
  await scpDown(machine, remote, to, recursive, token);
  return to;
}

// scp a local file or folder up into a folder on `machine`, also without overwriting.
async function pushUp(machine, local, remoteDir) {
  const dest = await freeNameRemote(machine, remoteDir, base(local));
  const r = await exec("scp", ["-B", "-r", local, `${machine}:${dest}`], { timeout: TRANSFER_TIMEOUT });
  commandFailed(r, "Upload");
  return dest;
}

// The same free name, asked of the machine itself in one round trip.
async function freeNameRemote(machine, dir, name) {
  const folder = dir.replace(/\/+$/, "");
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name, tail = dot > 0 ? name.slice(dot) : "";
  const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
  const cmd = `d=${q(folder)}; n=${q(name)}; s=${q(stem)}; e=${q(tail)}; t="$d/$n"; `
    + `[ -e "$t" ] || { printf %s "$t"; exit 0; }; i=1; `
    + `while [ $i -lt 200 ]; do t="$d/$s ($i)$e"; [ -e "$t" ] || { printf %s "$t"; exit 0; }; i=$((i+1)); done; `
    + `printf %s "$d/$n"`;
  try {
    const r = await exec("ssh", [machine, cmd]);
    const made = (r.stdout || "").trim();
    if (made) return made;
  } catch {}
  return `${folder}/${name}`;
}

// The system's file picker: several files at once, empty when cancelled.
// `pickFolder` only answers with a folder, and a drop already covers the rest.
async function pickFiles(title) {
  try {
    if (platform() === "windows") {
      const ps = "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); "
        + "Add-Type -AssemblyName System.Windows.Forms; "
        + "$o = New-Object System.Windows.Forms.Form; $o.TopMost = $true; "
        + "$d = New-Object System.Windows.Forms.OpenFileDialog; $d.Multiselect = $true; "
        + "$d.Title = '" + String(title).replace(/'/g, "''") + "'; "
        + "if ($d.ShowDialog($o) -eq [System.Windows.Forms.DialogResult]::OK) { $d.FileNames }; $o.Dispose()";
      const r = await exec("powershell", ["-NoProfile", "-STA", "-Command", ps], { timeout: 300000 });
      return split(r.stdout);
    }
    if (platform() === "macos") {
      const r = await exec("osascript", ["-e",
        'set f to choose file with multiple selections allowed\nset o to ""\nrepeat with x in f\nset o to o & (POSIX path of x) & linefeed\nend repeat\nreturn o'], { timeout: 300000 });
      return split(r.stdout);
    }
    const r = await exec("sh", ["-c", "command -v zenity >/dev/null && zenity --file-selection --multiple --separator='\\n'"], { timeout: 300000 });
    return split(r.stdout);
  } catch { return []; }
}
const split = (s) => String(s ?? "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", toml: "yaml", jsonc: "json", svelte: "html", vue: "html", md: "markdown" };
const PER_FOLDER = 500, TOTAL = 5000;

// Ordering. Folders always come first, then the field a column header picked, then
// the name as a tie-break — so a size sort still reads alphabetically inside a
// run of equal sizes. Lists are re-sorted from the stored entries rather than from a
// second listing, which is what keeps the order across a refresh or a jump.
const SORT_FIELDS = ["name", "date", "type", "size"];

// Natural order: `file2` before `file10`, and case never decides the winner.
function nlCompare(a, b) {
  const ax = String(a).toLowerCase(), bx = String(b).toLowerCase();
  const an = ax.match(/\d+|\D+/g) ?? [], bn = bx.match(/\d+|\D+/g) ?? [];
  const n = Math.min(an.length, bn.length);
  for (let i = 0; i < n; i++) {
    const x = an[i], y = bn[i];
    if (x === y) continue;
    if (/^\d/.test(x) && /^\d/.test(y)) {
      const d = Number(x) - Number(y);
      if (d) return d < 0 ? -1 : 1;
      continue;
    }
    return x < y ? -1 : 1;
  }
  if (an.length !== bn.length) return an.length - bn.length;
  return ax === bx ? 0 : ax < bx ? -1 : 1;
}

// Type is the extension: a folder sorts as its own kind, before every extension.
const typeOf = (e) => (e.dir ? "" : extOf(e.name));

function compareBy(key, a, b) {
  if (key === "date") return (a.ms ?? 0) - (b.ms ?? 0);
  if (key === "size") return (a.dir ? -1 : a.size ?? 0) - (b.dir ? -1 : b.size ?? 0);
  if (key === "type") return nlCompare(typeOf(a), typeOf(b));
  return nlCompare(a.name, b.name);
}

// The three right-hand columns: fixed widths, so a header cell and the value under it
// line up at every depth of the tree. `Name` is not among them — it is the row — but it
// can still be sorted by, and the rest can be hidden or moved, from the columns menu.
const COL_W = { date: 74, type: 46, size: 54 };
const COL_DEFS = ["date", "type", "size"];
const COL_LABEL = { name: "Name", date: "Modified", type: "Type", size: "Size" };
const colText = (e, k) =>
  k === "date" ? fmtWhen(e.ms)
    : k === "type" ? (e.dir ? "folder" : (extOf(e.name) || "—"))
      : e.dir ? "" : fmtBytes(e.size);

// Time for something from this year, date for anything older — narrow enough to sit
// in a panel that is often half a screen wide.
function fmtWhen(ms) {
  if (!ms) return "";
  const d = new Date(ms), now = new Date(), p = (n) => String(n).padStart(2, "0");
  const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  if (d.getFullYear() !== now.getFullYear()) return `${d.getFullYear()}-${md}`;
  return `${md} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// The folder one level up, spelled the way this path already is. Null at a root, so
// the ↑ button knows there is nowhere left to go.
function parentOf(p) {
  const s = String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  if (!s) return null;
  const cut = s.replace(/\/[^/]*$/, "");
  if (cut === s) return null;
  if (/^[A-Za-z]:$/.test(cut)) return `${cut}/`;
  return cut || "/";
}

// Why a folder could not be listed, in words that say what to do about it. The sh
// script exits 2/3/4 and PowerShell exits the same way, so the kind is usually known
// before the message is read.
function folderError(kind, msg) {
  const e = new Error(msg);
  e.kind = kind;
  return e;
}
function errText(e, target) {
  const raw = String(e?.stderr || e?.message || e || "").trim();
  const kind = e?.kind
    ?? (/denied|permission|拒绝访问|没有访问|EACCES|EPERM/i.test(raw) ? "denied"
      : /not a directory|ENOTDIR/i.test(raw) ? "notdir"
      : /cannot find|does not exist|not found|找不到|不存在|ENOENT/i.test(raw) ? "missing"
      : "other");
  if (kind === "denied") return `Permission denied: ${target}`;
  if (kind === "missing") return `Not found: ${target}`;
  if (kind === "notdir") return `Not a folder: ${target}`;
  const why = raw.split("\n")[0].slice(0, 120);
  return why ? `Cannot open ${target} · ${why}` : `Cannot open ${target}`;
}

async function directory(path, on) {
  const windowsDirectory = async () => {
    // Windows PowerShell otherwise uses the console code page; exec decodes UTF-8.
    // Links keep directory attributes even when dangling; check their target.
    // Other reparse points (OneDrive's folders) have no LinkType and are folders.
    // PowerShell reads curly single quotes as quotes too, so they're doubled like '.
    // A file path would otherwise list itself as one entry, so it is reported as
    // "not a folder" (4) and the caller can preview it instead of navigating into it.
    const ps = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); & { param($p) "
      + "if (-not (Test-Path -LiteralPath $p -PathType Container)) { if (Test-Path -LiteralPath $p) { exit 4 } else { exit 2 } } "
      + "@(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 "
      + "| ForEach-Object { @{ name=$_.Name; size=[long]$_.Length; "
      + "ms=[long]($_.LastWriteTimeUtc - [datetime]::new(1970,1,1,0,0,0,[System.DateTimeKind]::Utc)).TotalMilliseconds; "
      + "dir=($_.PSIsContainer -and (-not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $_.LinkType "
      + "-or ($_.Target -and [IO.Directory]::Exists(([IO.Path]::Combine([IO.Path]::GetDirectoryName($_.FullName), $_.Target[0])))))) } }) "
      + "| ConvertTo-Json -Compress } '" + path.replace(/['‘’‚‛]/g, "$&$&") + "'";
    const r = await exec("powershell", ["-NoProfile", "-Command", ps], { on });
    if (r.code === 2) throw folderError("missing", "Not found");
    if (r.code === 4) throw folderError("notdir", "Not a folder");
    if (r.code !== 0) throw folderError(null, r.stderr || "Cannot list this folder");
    const result = JSON.parse(r.stdout || "[]");
    return Array.isArray(result) ? result : [result];
  };
  if (!on && window()?.platform === "windows") return windowsDirectory();
  // 2 = missing, 3 = unreadable, 4 = a file. `stat` has two dialects: GNU (Linux, and
  // a remote machine) takes -c, the BSD one on macOS takes -f; probed once per listing
  // rather than once per entry.
  const script = 'd=$1; [ -e "$d" ] || [ -L "$d" ] || exit 2; [ -d "$d" ] || exit 4; '
    + '{ [ -r "$d" ] && [ -x "$d" ]; } || exit 3; '
    + 'if stat -c %Y / >/dev/null 2>&1; then G=1; else G=0; fi; n=0; '
    + 'for p in "$d"/* "$d"/.[!.]* "$d"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; '
    + '[ "$name" = .git ] && continue; if [ -d "$p" ]; then kind=d; else kind=f; fi; '
    + 'if [ $G -eq 1 ]; then set -- $(stat -c \'%Y %s\' "$p" 2>/dev/null); else set -- $(stat -f \'%m %z\' "$p" 2>/dev/null); fi; '
    + 'mt=${1:-0}; if [ "$kind" = d ]; then sz=0; else sz=${2:-0}; fi; '
    + 'printf "%s\\0%s\\0%s\\0%s\\0" "$kind" "$name" "$mt" "$sz"; '
    + 'n=$((n+1)); [ "$n" -gt 500 ] && break; done';
  let r;
  try { r = await exec("sh", ["-c", script, "files", path], { on }); }
  catch (e) {
    if (on && String(e).includes("cannot start sh: program not found")) return windowsDirectory();
    throw e;
  }
  if (r.code === 2) throw folderError("missing", "Not found");
  if (r.code === 3) throw folderError("denied", "Permission denied");
  if (r.code === 4) throw folderError("notdir", "Not a folder");
  if (r.code !== 0) throw folderError(null, r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 3 < fields.length; i += 4) {
    out.push({ name: fields[i + 1], dir: fields[i] === "d", ms: Number(fields[i + 2]) * 1000 || 0, size: Number(fields[i + 3]) || 0 });
  }
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    // The same mod draws its context and column menus as popups; those copies hold
    // no file tree of their own.
    if (props()?.fileMenu || props()?.colMenu || props()?.deleteAsk) return;
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    // A newer version, once found, stays found: the banner sits until it is dealt with.
    this.update = null;
    this.checkUpdate(cx);
    // When this view appeared: a menu's note is left in shared state, and a view that
    // starts later must not act on one an earlier view was asked to do.
    this.bornAt = Date.now();
    // Sort lives on the view, not on the listing: a refresh, a jump or a walk up the
    // tree re-lists entries but keeps the order the person chose. A layout may pick a
    // starting order with `"props": {"sort": "date", "sortDesc": true}`.
    this.sortKey = SORT_FIELDS.includes(props()?.sort) ? props().sort : "name";
    this.sortDesc = typeof props()?.sortDesc === "boolean" ? props()?.sortDesc : false;
    // Which of the three value columns are on screen, and in what order. Name is the
    // row itself, so it is always first; the rest come from config.json.
    this.colOrder = COL_DEFS.slice();
    this.colHidden = new Set();
    this.loadCols(cx);
    // Dragging a column header: the one in hand, and the one under the pointer that
    // it would land on. Both clear on release; the timestamp swallows the click that
    // the same release would otherwise read as "sort by this column".
    this.dragCol = null;
    this.overCol = null;
    this.dragX = 0;
    this.droppedAt = 0;
    // Ctrl/Shift selection. `picked` is the group a Download acts on; `anchor`
    // is the row a Shift-click extends from. One download runs at a time.
    this.picked = [];
    this.anchor = null;
    // Whether the header has room for labels, measured from the card's own width: a
    // narrow panel keeps the same pills and drops only the words.
    this.tight = false;
    this.queue = [];
    this.pumping = false;
    this.active = null;
    // The header path doubles as an address bar: click it, type, Enter.
    this.editing = false;
    this.input = InputState.new({ placeholder: "path — Enter to go, empty Enter to cancel" });
    this.input.on("submit", (_e, cx) => this.jumpTo(this.input.value(), cx));
    this.input.on("blur", (_e, cx) => { if (this.editing) { this.editing = false; cx.notify(); } });
    this.refresh(cx);
    cx.timer.every(10000, cx => this.refresh(cx));
    // A popup cannot outlive its own press, so the menu only records what was
    // asked for and this view does it: at most a beat later.
    cx.timer.every(300, cx => this.takeIntent(cx));
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try { while (this.context === context) { await watchFolder(root); if (this.current(context)) this.refresh(cx); } }
      catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && key() === context.key;
  }

  // Folders first, then the chosen field, then the name — the one order every path
  // through this view uses, so a fresh listing and a re-sort agree.
  sorted(list) {
    const key = SORT_FIELDS.includes(this.sortKey) ? this.sortKey : "name";
    const sign = this.sortDesc ? -1 : 1;
    return list.slice().sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      const c = compareBy(key, a, b);
      return c ? c * sign : nlCompare(a.name, b.name);
    });
  }

  // Re-order what is already in hand: no second listing for a header click.
  resortAll() {
    for (const [p, list] of this.entries) this.entries.set(p, this.sorted(list));
  }

  // The column header is the whole control: sort by it, or reverse what it already did.
  setSort(key, cx) {
    if (this.sortKey === key) this.sortDesc = !this.sortDesc;
    else { this.sortKey = key; this.sortDesc = false; }
    this.resortAll();
    cx.notify();
  }

  // Which value columns show, and in what order — `{"columns": ["size","date"],
  // "hiddenColumns": ["type"]}` in config.json, so it survives a restart.
  async loadCols(cx) {
    const cfg = await readConfig();
    const order = (Array.isArray(cfg?.columns) ? cfg.columns : []).filter(k => COL_DEFS.includes(k));
    for (const k of COL_DEFS) if (!order.includes(k)) order.push(k);
    const hidden = (Array.isArray(cfg?.hiddenColumns) ? cfg.hiddenColumns : []).filter(k => COL_DEFS.includes(k));
    this.colOrder = order;
    this.colHidden = new Set(hidden);
    cx.notify();
  }

  async saveCols() {
    try {
      const before = (await readTextFile(CONFIG_FILE)) ?? null;
      const cfg = before ? (JSON.parse(before) ?? {}) : {};
      cfg.columns = this.colOrder;
      cfg.hiddenColumns = [...this.colHidden];
      await writeTextFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", before);
    } catch {}
  }

  visibleCols() {
    return this.colOrder.filter(k => !this.colHidden.has(k));
  }

  toggleCol(key, cx) {
    if (this.colHidden.has(key)) this.colHidden.delete(key);
    else this.colHidden.add(key);
    this.saveCols();
    cx.notify();
  }

  // Move one column past its visible neighbour. The hidden ones keep their relative
  // order at the tail, so showing one later puts it back among the columns, not after.
  moveCol(key, dir, cx) {
    const vis = this.visibleCols(), i = vis.indexOf(key), j = i + (dir < 0 ? -1 : 1);
    if (i < 0 || j < 0 || j >= vis.length) return;
    const swap = vis[i];
    vis[i] = vis[j]; vis[j] = swap;
    this.colOrder = [...vis, ...this.colOrder.filter(k => this.colHidden.has(k))];
    this.saveCols();
    cx.notify();
  }

  // Where the dragged column would land. The pointer stops being reported over the
  // column it was pressed on as soon as it leaves it, and the cells it passes are not
  // hover targets during the drag, so hover tells nothing: the travel from the press
  // point, measured against the widths it crosses, is the only honest input. The half
  // width threshold means the column goes over only once its neighbour's centre is.
  dragIndexAt(x) {
    const vis = this.visibleCols(), from = vis.indexOf(this.dragCol);
    if (from < 0) return -1;
    const GAP = 7;
    let dx = x - this.dragX, i = from;
    while (i < vis.length - 1 && dx > (COL_W[vis[i]] + GAP) / 2) { dx -= COL_W[vis[i]] + GAP; i++; }
    while (i > 0 && dx < -(COL_W[vis[i - 1]] + GAP) / 2) { dx += COL_W[vis[i - 1]] + GAP; i--; }
    return i;
  }

  // Dragged onto another header: the column lands where that one was, on the side it
  // came from, and the hidden ones stay behind in the tail of the order.
  dropCol(to, cx) {
    const from = this.dragCol;
    this.dragCol = null; this.overCol = null;
    const vis = this.visibleCols(), a = vis.indexOf(from), b = vis.indexOf(to);
    if (a < 0 || b < 0 || a === b) { cx.notify(); return; }
    const list = vis.filter(k => k !== from);
    list.splice(list.indexOf(to) + (a < b ? 1 : 0), 0, from);
    this.colOrder = [...list, ...this.colOrder.filter(k => this.colHidden.has(k))];
    this.droppedAt = Date.now();
    this.saveCols();
    cx.notify();
  }

  colMenu(cx) {
    openOverlay({
      mod: "files-open", kind: "popup", at: "pointer", width: 214,
      props: { colMenu: { cols: this.visibleCols(), hidden: [...this.colHidden], key: this.sortKey } },
    });
    cx.notify();
  }

  // One menu for both jobs: ✓ shows or hides a column, ← → moves it. Name is the row
  // itself, so it stays: no ✓ and no arrows on its line.
  renderColMenu(t) {
    const m = props()?.colMenu;
    if (!m) return div();
    const vis = m.cols ?? [];
    const row = (k) => {
      const fixed = k === "name", shown = fixed || vis.includes(k), at = vis.indexOf(k);
      const arrow = (glyph, dir, off) => div().w(15).flex_none().text_center().text_size(12)
        .text_color(off ? t.border : t.muted)
        .when(!off, el => el.cursor_pointer().hover(s => s.text_color(t.foreground))
          .on_click((_e, _cx) => { this.ask({ what: "colmove", key: k, dir }); closeOverlay(props().overlay); }))
        .child(glyph);
      return h_flex().id(`fc-${k}`).h(28).px(6).rounded(7).gap(1).items_center().cursor_pointer()
        .when(k === m.key, el => el.bg(t.selected))
        .hover(el => el.bg(k === m.key ? t.selected : t.hover))
        .child(div().w(16).flex_none().text_center().text_size(11).text_color(shown ? t.ansi2 : t.border)
          .when(!fixed, el => el.on_click((_e, _cx) => { this.ask({ what: "coltoggle", key: k }); closeOverlay(props().overlay); }))
          .child(shown ? "✓" : "·"))
        .child(div().flex_1().min_w(0).truncate().text_color(shown ? t.foreground : t.dim).child(COL_LABEL[k]))
        .when(!fixed, el => el.child(arrow("←", -1, at <= 0)).child(arrow("→", 1, at < 0 || at === vis.length - 1)));
    };
    return v_flex().id("files-col-menu").w_full().p(4).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(div().px(7).pt(3).pb(5).text_size(11).text_color(t.dim).child("Columns · ✓ shows · drag a header to move"))
      .children(["name", ...COL_DEFS].map(row));
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path).reduce((n, [, e]) => n + e.length, 0);
    // Sorted first, then cut: the entries kept are the first ones as displayed.
    this.entries.set(path, this.sorted(entries).slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }


  refresh(cx) {
    const { cwd, on } = location(), next = key();
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, file: this.file });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.baseCwd = cwd;
      this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.copied = null; this.copiedRow = null; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.selected = null; this.selectedDir = null; this.picked = []; this.anchor = null; this.status = null; this.hint = null; this.failed = false;
      this.loading = false;
      if (saved?.file) this.show(saved.file, cx);
    }
    if (!cwd || this.loading) return;
    const context = this.context;
    this.loading = true;
    this.limited = false;
    cx.spawn(async cx => {
      try {
        for (const path of ["", ...this.folders]) {
          if (!this.current(context)) return;
          await this.loadFolder(path, context);
        }
      } catch (e) { if (this.current(context)) this.error = errText(e, this.root); }
      finally { if (this.context === context) this.loading = false; cx.notify(); }
    });
    this.watch(this.root ?? cwd, cx);
  }

  toggle(path, cx) {
    const had = this.folders.has(path);
    if (had) this.folders.delete(path);
    else {
      this.folders.add(path);
      const context = this.context;
      this.pending.add(path);
      cx.spawn(async cx => {
        try { await this.loadFolder(path, context); }
        catch (e) { if (this.current(context)) { this.status = errText(e, `${this.root}/${path}`); this.failed = true; this.fade(cx); } }
        finally { this.pending.delete(path); cx.notify(); }
      });
    }
    cx.notify();
  }

  // The header path is also an address bar. A folder moves the tree there; a path to a
  // file moves to its folder and previews it, since that is what a pasted path means.
  beginJump(cx) {
    this.input.set_value(this.file ? `${this.root}/${this.file}` : this.root ?? "");
    // Starting from the current path and selected, so typing replaces it and Enter
    // without typing is a no-op.
    this.input.set_selected_range({ start: 0, end: this.input.value().length });
    this.editing = true;
    this.input.focus();
    cx.notify();
  }

  // `~` means the home of the machine the panel is looking at, so a remote panel asks
  // that machine once and remembers the answer instead of pasting this computer's home
  // onto a path the far side will never have. Asked through the same channel the
  // listings use, so `~` lands where a listing would (a container's home can differ
  // from the one `ssh` reports).
  async remoteHome(on) {
    if (!on) return home();
    if (!this.homes) this.homes = new Map();
    if (this.homes.has(on)) return this.homes.get(on);
    try {
      const r = await exec("sh", ["-c", 'printf %s "$HOME"'], { on });
      const h = (r.stdout || "").trim();
      if (h) this.homes.set(on, h);
      return h || null;
    } catch { return null; }
  }

  jumpTo(text, cx, opts = {}) {
    this.editing = false;
    const context = this.context, on = this.on;
    const land = (root, file, entries) => {
      this.context = { ...context, cwd: root };
      this.root = root;
      this.folders = new Set(); this.pending = new Set(); this.marks = {};
      this.selected = opts.expand ?? null; this.selectedDir = opts.expand ? true : null;
      this.picked = opts.expand ? [{ path: opts.expand, dir: true }] : [];
      this.anchor = opts.expand ?? null;
      this.entries = new Map([["", this.sorted(entries).slice(0, PER_FOLDER)]]);
      this.watched = null; this.error = null; this.status = null; this.failed = false;
      this.limited = entries.length > PER_FOLDER;
      this.show(file ?? null, cx);
      this.watch(root, cx);
      // Walking up from a folder re-opens the one just left, so the move is visible.
      if (opts.expand) this.toggle(opts.expand, cx);
    };
    this.status = null; this.failed = false;
    cx.spawn(async cx => {
      let raw = String(text ?? "");
      if (/^\s*~(?=$|[\\/])/.test(raw)) {
        const h = await this.remoteHome(on);
        if (!this.current(context)) return;
        if (!h) { this.status = "Cannot resolve ~ on this machine"; this.failed = true; this.fade(cx); cx.notify(); return; }
        raw = raw.replace(/^\s*~/, h);
      }
      const target = resolvePath(raw, this.root);
      if (!target) { cx.notify(); return; }
      if (target === this.root) { this.status = null; this.failed = false; cx.notify(); return; }
      try {
        const entries = await directory(target, on);
        if (!this.current(context)) return;
        land(target, null, entries);
      } catch (e) {
        // A path to a file is a reasonable thing to paste: land on its folder and
        // preview it. A folder that refused to list stays the error it was.
        const cut = target.replace(/[\\/][^\\/]*$/, ""), name = target.split("/").pop();
        let entries = null;
        if (cut && cut !== target) { try { entries = await directory(cut, on); } catch {} }
        if (!this.current(context)) return;
        const hit = entries?.find(x => x.name === name);
        if (hit && !hit.dir) land(cut, name, entries);
        else { this.status = errText(e, target); this.failed = true; this.fade(cx); }
      } finally { cx.notify(); }
    });
  }

  // Walk into a folder: it becomes the root of the tree, and ↑ leads back out. A
  // relative path, so it is read against the folder on screen like any typed name.
  enter(path, cx) {
    this.jumpTo(path, cx);
  }

  // One level up, with the folder just left re-opened and selected. At a drive root
  // or `/` there is nowhere to go, and it says so rather than doing nothing.
  goUp(cx) {
    const up = parentOf(this.root);
    if (!up) { this.status = `Already at the top: ${this.root}`; this.failed = true; cx.notify(); this.fade(cx); return; }
    this.jumpTo(up, cx, { expand: base(this.root) });
  }

  // `name` while the tree sits on the pane's own folder, `…/name` once it has been
  // moved somewhere else — enough to tell a jump happened without reading the path.
  rootLabel() {
    const root = this.root ?? "", name = base(root) || root || "/";
    return this.baseCwd && root && root !== this.baseCwd ? `…/${name}` : name;
  }

  pathLine(t, cx) {
    if (this.editing) {
      return Input.new(this.input).flex_1().min_w(0).h(24).px(6).rounded(6).border_1()
        .border_color(t.accent).bg(t.background).text_size(12).text_color(t.foreground);
    }
    const label = this.copied
      ? `✓ ${this.copied.split(/[\\/]/).pop() || this.copied}`
      : this.file ?? this.rootLabel();
    // Drawn as a field, not as a label: the border is the hint that this is where a
    // path can be typed. Right-click copies it instead.
    return h_flex().id("files-path").flex_1().min_w(0).h(24).px(7).items_center().rounded(6)
      .border_1().border_color(t.border).bg(t.background).cursor_pointer()
      .hover(s => s.border_color(t.accent).text_color(t.foreground))
      .on_click((_e, cx) => this.beginJump(cx))
      .on_mouse_down("right", (_e, cx) => this.copyPath(this.file ?? "", cx))
      .child(div().flex_1().min_w(0).truncate().text_right().text_size(12)
        .text_color(this.copied ? t.ansi2 : t.dim).child(label));
  }

  // Hand the file to the OS: local paths straight away, remote ones after an scp.
  handOff(path, cx, withChooser = false) {
    const context = this.context, root = this.root, on = this.on;
    this.hint = on ? `Downloading from ${on}…` : (withChooser ? "Choosing an app…" : "Opening…");
    cx.notify();
    cx.spawn(async cx => {
      try {
        const full = `${root}/${path}`;
        const name = path.split("/").pop();
        const local = on ? await fetchHere(on, full, name) : full;
        if (!(await localExists(local))) throw new Error(`${local} is not on this computer`);
        if (withChooser) await launchWith(local);
        else await launch(local);
        if (this.current(context)) {
          this.failed = false;
          this.statusTitle = null;
          this.status = on ? `Downloaded to ${local}` : (withChooser ? "Opened with the app you picked" : "Opened in the default app");
          this.hint = null;
        }
      } catch (e) {
        if (this.current(context)) this.reportFailure("Open", e, on);
      } finally { cx.notify(); this.fade(cx, this.failed ? 12000 : 4200); }
    });
  }

  // Rows in the order the tree draws them, so Shift-click and a batch download
  // follow the screen rather than the order the clicks happened.
  visibleItems() {
    const out = [];
    const walk = (prefix, depth) => {
      if (out.length >= TOTAL || depth > 40) return;
      for (const entry of this.entries.get(prefix) ?? []) {
        if (out.length >= TOTAL) break;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        out.push({ path, dir: !!entry.dir });
        if (entry.dir && this.folders.has(path)) walk(path, depth + 1);
      }
    };
    walk("", 0);
    return out;
  }

  togglePicked(path, dir) {
    if (!this.picked) this.picked = [];
    const i = this.picked.findIndex((p) => p.path === path);
    if (i >= 0) this.picked.splice(i, 1);
    else this.picked.push({ path, dir: !!dir });
    this.anchor = path;
    this.selected = path;
    this.selectedDir = !!dir;
  }

  rangePicked(path, dir) {
    const vis = this.visibleItems();
    const a = vis.findIndex((p) => p.path === (this.anchor ?? path));
    const b = vis.findIndex((p) => p.path === path);
    if (a < 0 || b < 0) this.picked = [{ path, dir: !!dir }];
    else {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      this.picked = vis.slice(lo, hi + 1);
    }
    this.anchor = this.anchor ?? path;
    this.selected = path;
    this.selectedDir = !!dir;
  }

  // One file, or the current selection. `choose` asks for a folder once for the batch.
  download(path, cx, choose = false, isDir = false) {
    this.downloadMany([{ path, dir: !!isDir }], cx, choose);
  }

  downloadMany(items, cx, choose = false) {
    const batch = (items ?? []).filter((it) => it && it.path);
    if (!batch.length) return;
    const label = batch.length === 1 ? base(batch[0].path) : `${batch.length} items`;
    cx.spawn(async cx => {
      const dir = choose ? await pickFolder({ prompt: `Download ${label} to…` }) : await saveDir();
      if (!dir) return;
      const root = this.root, on = this.on, context = this.context;
      if (!on) {
        const norm = (s) => String(s).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
        const dst = norm(winpath(dir));
        for (const it of batch) {
          if (!it.dir) continue;
          const src = norm(winpath(`${root}/${it.path}`));
          if (dst === src || dst.startsWith(src + "/")) {
            this.status = `Pick a folder outside ${base(it.path)}`;
            cx.notify();
            this.fade(cx);
            return;
          }
        }
      }
      if (choose) await rememberSaveDir(dir);
      if (!this.queue) this.queue = [];
      for (const it of batch) {
        this.queue.push({ path: it.path, isDir: !!it.dir, name: base(it.path), saveDir: dir, root, on, context });
      }
      this.status = null; this.hint = null; this.failed = false;
      if (this.job) this.job.waiting = Math.max(0, this.queue.length - 1);
      cx.notify();
      this.pump(cx);
    });
  }

  // First item downloads; the rest wait. A second request only appends, so the
  // shared chunk file is never written by two transfers at once.
  async pump(cx) {
    if (this.pumping) return;
    this.pumping = true;
    this.queueStopped = false;
    try {
      while (this.queue.length && !this.queueStopped) {
        const item = this.queue[0];
        try { await this.runOne(item, cx); }
        catch (e) {
          if (this.queueStopped || item.stopped) break;
          if (this.current(item.context)) { this.reportFailure("Download", e, item.on); this.fade(cx, 12000); }
        }
        if (this.queue[0] === item) this.queue.shift();
      }
    } finally {
      const dest = this.job?.dest, where = this.queue[0]?.saveDir;
      if (this.queueStopped) {
        this.queue = [];
        this.job = null;
        this.active = null;
        this.queueStopped = false;
        this.failed = false;
        this.statusTitle = null;
        this.status = `Stopped · partial copy left at ${dest || where || "the download folder"}`;
        this.fade(cx, 4200);
      } else if (!this.queue.length) {
        if (this.job && this.active == null) this.job = null;
      }
      this.pumping = false;
      cx.notify();
    }
  }

  async runOne(item, cx) {
    if (this.queueStopped) throw new Error("Stopped");
    const { path, isDir, name, saveDir: dir, root, on, context } = item;
    const full = `${root}/${path}`;
    const waiting = () => Math.max(0, (this.queue?.length || 1) - 1);
    const job = { label: `Preparing ${name}…`, unit: "bytes", done: 0, total: 0, waiting: waiting(), saveDir: dir };
    this.job = job;
    this.active = job;
    item.stopped = false;
    cx.notify();
    const saved = await freeName(dir, name);
    if (this.queueStopped || job.stopped) throw new Error("Stopped");
    const size = await bytesUnder(full, on);
    if (this.queueStopped || job.stopped) throw new Error("Stopped");
    job.label = `Downloading ${name}`;
    job.total = size > 0 ? size : 0;
    job.dest = saved;
    job.waiting = waiting();
    cx.notify();
    const stop = this.sampleBytes(saved, job, cx);
    try {
      await (on ? pullInto(on, full, dir, saved, job, isDir) : copyInto(full, dir, saved));
    } finally { stop(); if (this.active === job) this.active = null; }
    if (job.stopped || this.queueStopped) throw new Error("Stopped");
    if (this.current(context)) { this.status = `Saved to ${saved}`; this.fade(cx); }
    notify({ title: "Downloaded", body: saved, level: "success", timeout: 2400 });
    if (this.queue.length === 1 && await revealWanted()) showInFileManager(saved);
  }

  // Stop ends the current transfer and drops everything still waiting.
  stopJob(cx) {
    const jobs = [this.job, this.active].filter(Boolean);
    if (!jobs.length && !(this.queue?.length)) return;
    this.queueStopped = true;
    for (const job of jobs) {
      if (job.stopped) continue;
      job.stopped = true;
      job.label = "Stopping…";
      job.waiting = 0;
    }
    const dests = [...new Set(jobs.map((job) => job.dest).filter(Boolean))];
    if (this.queue?.length) this.queue = this.active ? this.queue.slice(0, 1) : [];
    cx.notify();
    cx.spawn(async () => { for (const dest of dests) await killTransfer(dest); });
  }

  // Watch a copy in flight: every beat, ask how big the destination has grown and move
  // the bar. Returns the stop function; a stale job (or a failed sample) is ignored.
  sampleBytes(dest, job, cx) {
    const tick = async () => {
      if (this.job !== job) return;
      const n = await bytesUnder(dest);
      if (this.job !== job) return;
      job.waiting = Math.max(0, (this.queue?.length || 1) - 1);
      if (n >= 0) job.done = n;
      cx.notify();
    };
    const task = cx.timer.every(700, () => { tick(); });
    return () => task.cancel();
  }

  // The bar itself: a filled groove once the size is known, a sliding highlight while
  // it is not. Both animations run natively, so a render is only spent when a sample
  // actually moves the number.
  jobRow(t) {
    const job = this.job, total = job.total > 0 ? job.total : 0;
    const done = total ? Math.min(job.done, total) : job.done;
    const pct = total ? Math.min(100, (done / total) * 100) : null;
    const detail = total ? (job.unit === "items" ? `${done} of ${total}` : `${fmtBytes(done)} of ${fmtBytes(total)}`) : "";
    const wait = job.waiting > 0 ? ` · ${job.waiting} waiting` : "";
    const fill = pct === null
      ? div().absolute().top(0).left(0).h_full().w(96).rounded_full().bg(t.ansi2)
          .loop("left", { from: -96, to: 336, period: 1400, easing: "ease-in-out" })
      : div().h_full().rounded_full().bg(t.ansi2).w(`${pct.toFixed(1)}%`).transition("width", { duration: 240, easing: "ease-out" });
    return v_flex().flex_none().px(12).py(6).gap(5).border_b(1).border_color(t.border)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate().child(detail ? `${job.label}${wait} · ${detail}` : `${job.label}${wait}`))
        .child(pillBtn(t, {
          id: "files-job-stop", name: "square-filled", label: "Stop", small: true,
          color: t.ansi1, bg: tint(t.ansi1, "2a") ?? t.hover,
          onClick: (cx) => this.stopJob(cx),
        })))
      .child(div().h(3).w_full().rounded_full().relative().overflow_hidden().bg(t.border).child(fill));
  }

  // Files from outside (a drop, or the system picker) land in the folder on screen.
  upload(paths, cx, into = "") {
    if (!paths?.length) return;
    const context = this.context, root = this.root, on = this.on;
    const remoteDir = `${(root ?? "").replace(/\/+$/, "")}${into ? "/" + into : ""}`;
    const localDir = into ? `${root}/${into}` : root;
    const where = into || base(root) || root;
    const total = paths.length;
    // Item by item is free to count, so uploads get a bar without sampling anything.
    const job = this.job = { label: `Uploading to ${where}`, unit: "items", done: 0, total };
    this.failed = false;
    cx.notify();
    cx.spawn(async cx => {
      const done = [];
      try {
        for (const p of paths) {
          if (job.stopped) throw new Error("Stopped");
          job.dest = p;
          if (on) await pushUp(on, p, remoteDir);
          else await copyInto(p, localDir);
          done.push(base(p));
          job.done = done.length;
          if (this.current(context)) cx.notify();
        }
        if (job.stopped) throw new Error("Stopped");
        if (this.current(context)) {
          this.failed = false;
          this.status = `Uploaded ${done.length} → ${where}`;
          notify({ title: "Uploaded", body: `${done.slice(0, 3).join(", ")}${done.length > 3 ? "…" : ""} → ${where}`, level: "success", timeout: 2400 });
        }
      } catch (e) {
        if (this.current(context)) {
          if (job.stopped) {
            this.failed = false;
            this.statusTitle = null;
            this.status = `Stopped after ${done.length} of ${total}`;
          } else {
            this.reportFailure("Upload", e, on);
            if (done.length) this.status = `Stopped after ${done.length} of ${total}. ${this.status}`;
          }
        }
      } finally {
        this.hint = null;
        if (this.job === job) this.job = null;
        if (this.current(context)) this.refresh(cx);
        cx.notify(); this.fade(cx);
      }
    });
  }

  startUpload(cx, into = "") {
    const context = this.context;
    cx.spawn(async cx => {
      const paths = await pickFiles(`Upload to ${into || base(this.root) || "this computer"}`);
      if (paths.length && this.current(context)) this.upload(paths, cx, into);
    });
  }

  // The menu only records the ask. The confirm popup is drawn here, and the
  // removal runs on this view after Delete is pressed — a popup closes before
  // a long rm would finish.
  confirmDelete(items, cx) {
    const batch = topLevelDeletes(items);
    if (!batch.length) return;
    openOverlay({
      mod: "files-open", kind: "popup", at: "pointer", width: 300,
      props: { deleteAsk: { items: batch, root: this.root, on: this.on ?? null } },
    });
    cx.notify();
  }

  renderDeleteAsk(t) {
    const m = props()?.deleteAsk;
    if (!m) return div();
    const items = m.items ?? [];
    const n = items.length;
    const only = n === 1 ? items[0] : null;
    const name = only ? base(only.path) : "";
    const title = only ? `Delete ${only.dir ? "folder " : ""}${name}?` : `Delete ${n} items?`;
    const detail = only?.dir
      ? "The folder and everything inside it will be removed. This cannot be undone."
      : n > 1
        ? "The selected files and folders will be removed. This cannot be undone."
        : "This cannot be undone.";
    const close = () => closeOverlay(props().overlay);
    const btn = (id, label, color, run) => h_flex().id(id).h(28).px(8).rounded(7).cursor_pointer()
      .flex_1().items_center().justify_center().text_size(12.5).text_color(color)
      .hover(el => el.bg(t.hover).text_color(t.foreground))
      .on_click((_e, _cx) => run())
      .child(label);
    return v_flex().id("files-delete-ask").w_full().p(8).gap(8).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(div().px(4).pt(2).font_semibold().child(title))
      .child(div().px(4).text_size(11.5).text_color(t.dim).child(detail))
      .child(h_flex().gap(6).pt(2)
        .child(btn("files-delete-cancel", "Cancel", t.muted, close))
        .child(btn("files-delete-confirm", "Delete", t.ansi1, () => {
          this.ask({ what: "deleteGo", items, root: m.root, on: m.on });
          close();
        })));
  }

  forgetDeleted(paths) {
    const hit = (p) => paths.some((d) => p === d || p.startsWith(`${d}/`));
    if (this.file && hit(this.file)) this.show(null);
    this.picked = (this.picked ?? []).filter((p) => !hit(p.path));
    if (!this.picked.length) this.anchor = null;
    if (this.selected && hit(this.selected)) { this.selected = null; this.selectedDir = null; }
    for (const p of [...this.folders]) if (hit(p)) this.folders.delete(p);
  }

  removeListed(items, root, on, cx) {
    if (!this.root || root !== this.root || (on ?? null) !== (this.on ?? null)) {
      this.status = "Delete cancelled — the folder on screen changed";
      this.failed = true;
      cx.notify();
      this.fade(cx);
      return;
    }
    const batch = topLevelDeletes(items);
    if (!batch.length) return;
    const context = this.context;
    const label = batch.length === 1 ? base(batch[0].path) : `${batch.length} items`;
    this.hint = `Deleting ${label}…`;
    this.status = null;
    this.failed = false;
    cx.notify();
    cx.spawn(async cx => {
      const done = [];
      try {
        for (const it of batch) {
          const full = deletionTarget(root, it.path);
          if (!full) throw new Error(`Refusing to delete ${it.path || "that path"}`);
          await removePath(full, on, it.dir);
          done.push(it.path);
        }
        if (this.current(context)) {
          this.forgetDeleted(done);
          this.failed = false;
          this.statusTitle = null;
          this.hint = null;
          this.status = batch.length === 1 ? `Deleted ${base(batch[0].path)}` : `Deleted ${done.length} items`;
          notify({ title: "Deleted", body: this.status, level: "success", timeout: 2400 });
        }
      } catch (e) {
        if (this.current(context)) {
          this.forgetDeleted(done);
          this.reportFailure("Delete", e, on);
          if (done.length) this.status = `Deleted ${done.length} of ${batch.length}. ${this.status}`;
        }
      } finally {
        this.hint = null;
        if (this.current(context)) this.refresh(cx);
        cx.notify();
        this.fade(cx, this.failed ? 12000 : 4200);
      }
    });
  }

  // The context menu itself: a popup drawn by this same mod, one row per action.
  menuFor(path, dir, cx) {
    const group = (this.picked ?? []).some((p) => p.path === path) && this.picked.length > 1;
    if (!group) {
      this.picked = [{ path, dir: !!dir }];
      this.anchor = path;
    }
    this.selected = path;
    this.selectedDir = dir;
    const items = (group ? this.picked : [{ path, dir: !!dir }]).map((p) => ({ path: p.path, dir: !!p.dir }));
    openOverlay({
      mod: "files-open", kind: "popup", at: "pointer", width: 236,
      props: { fileMenu: { path, name: base(path), dir, root: this.root, on: this.on, items, count: items.length } },
    });
    cx.notify();
  }

  renderMenu(t) {
    const m = props()?.fileMenu;
    if (!m) return div();
    const item = (id, label, what, color) => h_flex().id(`fm-${id}`).h(30).px(9).rounded(7).items_center().cursor_pointer()
      .hover(el => el.bg(t.hover))
      .on_click((_e, _cx) => { this.ask({ what, path: m.path, dir: m.dir, items: m.items, root: m.root, on: m.on }); closeOverlay(props().overlay); })
      .child(div().flex_1().min_w(0).truncate().when(Boolean(color), el => el.text_color(color)).child(label));
    const n = m.count > 1 ? m.count : 0;
    return v_flex().id("files-menu").w_full().p(4).bg(t.popover).text_color(t.foreground).text_size(12.5)
      .child(div().px(9).pt(3).pb(6).text_size(11).text_color(t.dim).truncate().child(n ? `${n} items` : m.name))
      .when(!n && !m.dir && !isExternal(m.path), el => el.child(item("preview", "Preview", "preview")))
      .when(!n && !m.dir, el => el.child(item("open", "Open with default app", "open")))
      .when(!n && !m.dir, el => el.child(item("openwith", platform() === "windows" ? "Open with…" : "Open in another app", "openwith")))
      .child(item("download", n ? `Download ${n} items` : (m.dir ? "Download folder" : "Download"), "download"))
      .child(item("downloadto", n ? `Download ${n} items to…` : (m.dir ? "Download folder to…" : "Download to…"), "downloadto"))
      .when(!n && m.dir, el => el.child(item("upload", "Upload files here…", "upload")))
      .when(!n, el => el.child(item("copy", "Copy path", "copy")))
      .child(item("delete", n ? `Delete ${n} items` : (m.dir ? "Delete folder" : "Delete"), "delete", t.ansi1));
  }

  // A popup cannot finish an scp or a picker after it closes, and it draws in a
  // different view, so it leaves a note for this one instead.
  ask(intent) { setShared("files-open.intent", { ...intent, at: Date.now() }); }

  takeIntent(cx) {
    const it = shared("files-open.intent");
    if (!it?.at || it.at === this.intentAt || !this.root) return;
    if (it.at < (this.bornAt ?? 0)) { this.intentAt = it.at; return; }
    this.intentAt = it.at;
    const path = it.path ?? "";
    if (it.what === "preview") this.show(path, cx);
    else if (it.what === "open") this.handOff(path, cx);
    else if (it.what === "openwith") this.handOff(path, cx, true);
    else if (it.what === "download") this.downloadMany(it.items?.length ? it.items : [{ path, dir: !!it.dir }], cx, false);
    else if (it.what === "downloadto") this.downloadMany(it.items?.length ? it.items : [{ path, dir: !!it.dir }], cx, true);
    else if (it.what === "upload") this.startUpload(cx, path);
    else if (it.what === "copy") this.copyPath(path, cx);
    else if (it.what === "delete") this.confirmDelete(it.items?.length ? it.items : [{ path, dir: !!it.dir }], cx);
    else if (it.what === "deleteGo") this.removeListed(it.items, it.root, it.on, cx);
    else if (it.what === "coltoggle" && COL_DEFS.includes(it.key)) this.toggleCol(it.key, cx);
    else if (it.what === "colmove" && COL_DEFS.includes(it.key)) this.moveCol(it.key, it.dir, cx);
  }

  fade(cx, ms = 4200) {
    const at = Date.now();
    this.statusAt = at;
    cx.timer.after(ms, (acx) => { if (this.statusAt === at) { this.status = null; this.statusTitle = null; acx.notify(); } });
  }

  // Failures used to be one dim, truncated line under the path, gone in a few
  // seconds. A lost connection needs the red bar and a toast, or it reads as
  // nothing having happened.
  reportFailure(action, e, machine) {
    const detail = String(e?.message || e || "Unknown error")
      .replace(/^Error:\s*/i, "")
      .replace(/^(Download|Upload|Delete):\s*/i, "")
      .replace(/^scp:\s*/i, "")
      .trim()
      .split(/\r?\n/)[0]
      .slice(0, 200);
    const lost = /connection closed|connection reset|timed out|connection refused|no route|could not resolve|network is unreachable|broken pipe/i.test(detail);
    const title = lost && machine ? `${action} failed · lost connection to ${machine}` : `${action} failed`;
    this.failed = true;
    this.hint = null;
    this.statusTitle = title;
    this.status = detail || title;
    notify({ title, body: detail && detail !== title ? detail : undefined, level: "error", timeout: 12000 });
  }

  show(path, cx) {
    this.code?.release(); this.code = null; this.md = null; this.html = null; this.image = null; this.imageNat = null;
    this.file = path; this.fileError = null; this.hint = null;
    if (!path || !cx) return;
    const context = this.context, root = this.root, on = this.on;
    if (isExternal(path)) {
      // A pdf, avif, heic or other external type is not opened by merely landing
      // on it; a double-click or the menu does that, and the tree stays where it is.
      this.file = null;
      return;
    }
    if (isPreviewImage(path)) {
      this.hint = on ? `Downloading from ${on}…` : "Loading image…";
      cx.notify();
      cx.spawn(async cx => {
        try {
          const staged = await stagePreviewImage(`${root}/${path}`, on);
          if (this.file !== path || !this.current(context)) return;
          this.image = staged.rel;
          this.imageNat = { w: staged.width, h: staged.height };
          this.hint = null;
        } catch (e) {
          if (this.file === path && this.current(context)) {
            const msg = String(e?.message || e).replace(/^Error:\s*/i, "").split(/\r?\n/)[0].slice(0, 180);
            this.fileError = /too large/i.test(msg) ? "Image is too large to preview · double-click to open it" : (msg || "Cannot preview this image");
            this.hint = null;
          }
        } finally { cx.notify(); }
      });
      return;
    }
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(`${root}/${path}`, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        if (isMarkdown(path)) { this.md = text.length > 400000 ? text.slice(0, 400000) + "\n\n… (file truncated)" : text; return; }
        if (isHtml(path)) { this.html = text.length > 400000 ? text.slice(0, 400000) + "\n\n… (file truncated)" : text; return; }
        const t = theme(), ext = path.includes(".") ? path.split(".").pop() : "txt";
        this.code = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
          value: text.length > 400000 ? text.slice(0, 400000) + "\n… (file truncated)" : text,
          font_family: settings().font_family, font_size: 12,
          syntax: { keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, type: t.ansi3, number: t.ansi1, constant: t.ansi6 } });
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  // The path as that machine spells it: what you would paste into a terminal there.
  absolute(path) {
    const root = (this.root ?? "").replace(/[\\/]+$/, ""), full = path ? `${root}/${path}` : root;
    return /\\/.test(root) ? full.replace(/\//g, "\\") : full || "/";
  }

  copyPath(path, cx) {
    const full = this.absolute(path);
    cx.write_to_clipboard(full);
    notify({ title: "Copied path", body: full, level: "success", timeout: 1400 });
    // Nobody sees a toast in every layout, and the header clips on a narrow panel,
    // so the row itself says it: a ✓ on the name for a moment.
    this.copied = full;
    this.copiedRow = path;
    cx.notify();
    cx.timer.after(1400, (acx) => {
      if (this.copiedRow === path) { this.copied = null; this.copiedRow = null; acx.notify(); }
    });
  }

  // A table header: the columns the rows are made of, and the place a click sorts by —
  // clicking the column already sorted reverses it. The ⋮ sits first, before the name,
  // because the name is the one cell that flexes: put it last and every column would
  // shift left by its width and stop lining up with the values under it. A value column
  // can be dragged onto another and lands on the side it came from; the name stays put,
  // since it is the row itself.
  headerRow(t) {
    const active = (k) => this.sortKey === k;
    const col = (k, label, w, right = false) => {
      const dragged = this.dragCol === k, target = Boolean(this.dragCol) && this.overCol === k && !dragged;
      const cell = h_flex().id(`files-col-${k}`).relative().h_full().flex_none().items_center().gap(3).truncate().cursor_pointer()
        .text_size(10.5).text_color(active(k) ? t.accent : t.dim)
        .hover(s => s.text_color(t.foreground))
        .on_click((_e, cx) => { if (Date.now() - this.droppedAt > 250) this.setSort(k, cx); })
        .on_mouse_down("right", (_e, cx) => this.colMenu(cx))
        .when(dragged, el => el.opacity(0.45))
        .when(target, el => el.bg(t.hover))
        .when(right, el => el.justify_end())
        .child(div().truncate().child(label))
        .when(active(k), el => el.child(div().text_size(8).child(this.sortDesc ? "▼" : "▲")));
      if (!w) return cell.flex_1().min_w(0);
      return cell.w(w)
        .tooltip("Click to sort · drag onto another column to move it")
        .when(dragged, el => el.cursor_grabbing())
        .when(!dragged, el => el.cursor_grab())
        .when(target, el => el.child(div().absolute().top(0).bottom(0).left(-4).w(2).rounded(1).bg(t.accent)))
        .on_mouse_down("left", (e, cx) => { this.dragCol = k; this.overCol = k; this.dragX = e.position.x; cx.notify(); })
        .on_mouse_up("left", (_e, cx) => { if (this.dragCol) { cx.stop_propagation(); this.dropCol(this.overCol, cx); } });
    };
    return h_flex().id("files-head").flex_none().h(21).px(14).gap(7).items_center().border_b(1).border_color(t.border)
      .child(div().id("files-cols").flex_none().w(14).text_center().cursor_pointer().text_size(12).text_color(t.muted)
        .hover(s => s.text_color(t.foreground)).on_click((_e, cx) => this.colMenu(cx)).child("⋮"))
      .child(col("name", COL_LABEL.name))
      .children(this.visibleCols().map(k => col(k, COL_LABEL[k], COL_W[k], k === "size")));
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    const cell = (w, text, right = false) => h_flex().flex_none().h_full().items_center().w(w).when(right, el => el.justify_end())
      .child(div().truncate().text_size(10.5).text_color(t.dim).child(text));
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path), mark = this.marks[`${this.root}/${path}`];
      const external = !entry.dir && isExternal(entry.name);
      const copied = this.copiedRow === path, chosen = (this.picked ?? []).some((p) => p.path === path);
      out.push(h_flex().id(`file-${path}`).h(28).flex_none().pl(8 + depth * 18).pr(8).gap(7).items_center().rounded(7).cursor_pointer()
        .when(chosen, el => el.bg(t.selected))
        .hover(s => s.bg(chosen ? t.selected : t.hover))
        .on_click((e, cx) => {
          cx.stop_propagation();
          this.pickAt = Date.now();
          const mods = e.modifiers ?? {};
          if (mods.shift) { this.rangePicked(path, entry.dir); cx.notify(); return; }
          if (mods.control) { this.togglePicked(path, entry.dir); cx.notify(); return; }
          this.picked = [{ path, dir: !!entry.dir }];
          this.anchor = path;
          this.selected = path; this.selectedDir = entry.dir;
          // A single click on a folder opens it in place; a double click walks into
          // it — the same gesture as a file manager, and ↑ leads back out.
          if (entry.dir) { if (e.click_count >= 2) this.enter(path, cx); else this.toggle(path, cx); return; }
          if (e.click_count >= 2) this.handOff(path, cx);
          else if (!external) this.show(path, cx);
          else cx.notify();
        })
        .on_mouse_down("right", (_e, cx) => this.menuFor(path, entry.dir, cx))
        .child(entry.dir ? svg(`mods/files-open/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.dim) : div().w(12).flex_none())
        .child(image(iconSvg(entry.dir ? (open ? "folder-open" : "folder") : iconOf(entry.name))).w(15).h(15).flex_none())
        .child(div().flex_1().min_w(0).truncate().when(copied, el => el.text_color(t.ansi2).child("✓ ")).child(entry.name))
        // Badges sit before the value columns: anything after them would push those
        // columns left and break the alignment with the header.
        .when(external, el => el.child(div().text_size(10).text_color(t.dim).child("↗")))
        .when(Boolean(mark), el => el.child(div().text_size(11).text_color(mark === "A" ? t.ansi2 : mark === "D" || mark === "U" ? t.ansi1 : t.blocked).child(mark)))
        .children(this.visibleCols().map(k => cell(COL_W[k], colText(entry, k), k === "size"))));
      if (entry.dir && open) this.rows(path, depth + 1, out, t);
    }
    return out;
  }

  // ── Update banner ────────────────────────────────────────────────────────
  // Asks GitHub once per `intervalHours`; what it learned is kept in state.json so a
  // restart inside the window neither asks again nor forgets the banner it earned.
  // No `updates.repo` (or `updates.feed`) means it never runs at all.
  async checkUpdate(cx) {
    const cfg = await readConfig();
    const up = cfg?.updates ?? {};
    if (up.check === false) return;
    const repo = String(up.repo ?? "").trim();
    const url = String(up.feed ?? "").trim()
      || (repo ? `https://api.github.com/repos/${repo}/releases/latest` : "");
    if (!url) return;
    const state = await readState();
    const every = Math.max(1, Number(up.intervalHours) || 6) * 3600000;
    let latest = state.latest ?? null;
    if (!latest || !state.checkedAt || Date.now() - Number(state.checkedAt) > every) {
      const r = await httpJson("GET", url, { token: await tokenOf(cfg?.updates) });
      if (r.ok && r.json) {
        const next = {
          version: String(r.json.version ?? r.json.tag_name ?? "").replace(/^v/i, "").trim(),
          notes: String(r.json.notes ?? r.json.body ?? "").slice(0, 600),
          url: String(r.json.url ?? r.json.html_url ?? ""),
        };
        if (next.version) {
          latest = next;
          await writeState({ latest: next, checkedAt: Date.now() });
        }
      }
    }
    if (!latest?.version) return;
    const local = await localVersion();
    if (!local || !versionNewer(latest.version, local)) return;
    if (state.dismissedVersion === latest.version) return;
    if (Number(state.snoozeUntil) > Date.now()) return;
    this.update = { ...latest, local };
    cx.notify();
  }

  // Later: quiet for a day. ✕: this version is not news any more.
  async dismissUpdate(cx, snooze) {
    const v = this.update?.version;
    this.update = null;
    cx.notify();
    if (!v) return;
    if (snooze) await writeState({ snoozeUntil: Date.now() + 24 * 3600000 });
    else await writeState({ dismissedVersion: v, snoozeUntil: 0 });
  }

  renderUpdate(t, cx) {
    const u = this.update;
    if (!u) return div();
    const act = (id, text, run, accent = false) => div().id(id).flex_none().cursor_pointer().text_size(11)
      .text_color(accent ? t.accent : t.muted).hover(s => s.text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); run(cx); }).child(text);
    return h_flex().id("files-update").flex_none().h(26).px(12).gap(9).items_center()
      .bg(t.selected).border_b(1).border_color(t.border).text_size(11)
      .child(div().flex_none().text_color(t.ansi2).child("↑"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.foreground)
        .child(`v${u.version} available · you have ${u.local}`))
      .when(Boolean(u.url), el => el.child(act("files-update-notes", "What's new", () => launch(u.url), true)))
      .child(act("files-update-later", "Later", (cx) => this.dismissUpdate(cx, true)))
      .child(act("files-update-close", "✕", (cx) => this.dismissUpdate(cx, false)));
  }

  render(cx) {
    const t = theme();
    if (props()?.fileMenu) return this.renderMenu(t);
    if (props()?.colMenu) return this.renderColMenu(t);
    if (props()?.deleteAsk) return this.renderDeleteAsk(t);
    if (key() !== this.context?.key) this.refresh(cx);
    return v_flex().id("files").size_full().min_h(0).rounded(10).overflow_hidden().bg(t.background).border_1().border_color(t.border).text_color(t.foreground).text_size(13)
      // The pill labels are the first thing to go when the panel is narrow: measured on
      // the card itself, which is the only element that knows how wide the pane is.
      .on_size_change((s, cx) => {
        const tight = s.width < 300;
        const paneW = s.width;
        if (tight !== this.tight || paneW !== this.paneW) { this.tight = tight; this.paneW = paneW; cx.notify(); }
      })
      .on_drop((event, cx) => this.upload(event.paths, cx, this.selectedDir ? this.selected ?? "" : ""))
      // A header drag released anywhere else in the card is dropped, not left holding
      // a column: the next hover would otherwise move it again.
      // The pointer keeps bubbling its moves here while a column is in hand, which is
      // the only place that sees the whole header: each cell goes quiet as soon as the
      // pointer leaves it.
      .on_mouse_move((e, cx) => {
        if (!this.dragCol) return;
        const k = this.visibleCols()[this.dragIndexAt(e.position.x)];
        if (k && this.overCol !== k) { this.overCol = k; cx.notify(); }
      })
      .on_mouse_up("left", (_e, cx) => {
        if (!this.dragCol) return;
        const to = this.overCol;
        if (to && to !== this.dragCol) this.dropCol(to, cx);
        else { this.dragCol = null; this.overCol = null; cx.notify(); }
      })
      .child(h_flex().h(42).flex_none().px(10).gap(6).items_center().border_b(1).border_color(t.border)
        .when(Boolean(this.file), el => el.child(iconBtn(t, {
          id: "files-back", name: "arrow-left", tip: "Back", color: t.muted,
          onClick: (cx) => { this.show(null); cx.notify(); },
        })))
        .when(Boolean(this.file), el => el.child(image(iconSvg(iconOf(this.file))).w(15).h(15).flex_none()))
        // The cat is the panel's mark; the word still says what it is, and both fit in
        // the 42 px header at a panel that is often half a screen wide.
        .child(div().id("files-logo").flex_none().child(image("mods/files-open/logo.png").w(24).h(24)))
        .child(div().font_semibold().child("Files"))
        .when(Boolean(this.baseCwd) && this.root !== this.baseCwd, el => el.child(iconBtn(t, {
          id: "files-home", name: "home", tip: "Back to start folder",
          onClick: (cx) => this.jumpTo(this.baseCwd, cx),
        })))
        .when(!this.file, el => el.child(iconBtn(t, {
          id: "files-up", name: "arrow-up", tip: "Up one level",
          disabled: !parentOf(this.root),
          onClick: (cx) => this.goUp(cx),
        })))
        .child(this.pathLine(t, cx))
        // Labels vanish before the path box does: below 300 px the pills keep their
        // colour and icon, and the tooltip carries the word.
        .when(!this.file && (this.picked?.length > 0), el => el.child(pillBtn(t, {
          id: "files-download", name: "download", tip: "Download",
          label: this.tight ? "" : (this.picked.length > 1 ? `Download ${this.picked.length}` : "Download"),
          color: t.accent, bg: tint(t.accent, "2e") ?? t.hover,
          onClick: (cx) => this.downloadMany(this.picked.map((p) => ({ path: p.path, dir: !!p.dir })), cx, false),
        })))
        .when(!this.file && (this.picked?.length > 0), el => el.child(pillBtn(t, {
          id: "files-delete", name: "trash", tip: "Delete",
          label: this.tight ? "" : (this.picked.length > 1 ? `Delete ${this.picked.length}` : "Delete"),
          color: t.ansi1, bg: tint(t.ansi1, "2e") ?? t.hover,
          onClick: (cx) => this.confirmDelete(this.picked, cx),
        })))
        .when(!this.file, el => el.child(pillBtn(t, {
          id: "files-upload", name: "upload", tip: "Upload",
          label: this.tight ? "" : "Upload",
          color: t.muted, border: t.border,
          onClick: (cx) => this.startUpload(cx),
        })))
        .when(Boolean(this.file), el => el.child(iconBtn(t, {
          id: "files-open-ext", name: "external-link", tip: "Open in default app",
          onClick: (cx) => this.handOff(this.file, cx),
        }))))
      .when(Boolean(this.update), el => el.child(this.renderUpdate(t, cx)))
      .when(Boolean(this.status || this.hint), el => el.child(this.failed
        ? v_flex().id("files-failure").px(12).py(8).gap(2).flex_none().border_b(2).border_color(t.ansi1).bg(t.raised)
            .child(div().text_size(13).font_semibold().text_color(t.ansi1).child(this.statusTitle || "Failed"))
            .child(div().text_size(12).text_color(t.foreground).child(this.status || this.hint))
        : div().px(12).py(5).flex_none().border_b(1).border_color(t.border).text_size(11)
            .text_color(t.dim).truncate().child(this.status || this.hint)))
      .when(Boolean(this.job), el => el.child(this.jobRow(t)))
      .when(!this.file && Boolean(this.entries.get("")?.length), el => el.child(this.headerRow(t)))
      .when(!this.file, el => el.child(v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().p(6)
        .on_click((_e, cx) => {
          if (Date.now() - (this.pickAt || 0) < 50) return;
          if (!this.picked?.length) return;
          this.picked = []; this.anchor = null; this.selected = null; this.selectedDir = null;
          cx.notify();
        })
        .children(this.rows("", 0, [], t))
        .when(Boolean(this.error) || !this.entries.get("")?.length, el => el.child(div().id("files-empty").p(8).text_size(12)
          .text_color(this.error ? t.ansi1 : t.dim)
          .child(this.error || (this.loading ? "Loading files…" : !this.root ? "No folder" : "This folder is empty"))))
        .when(this.limited, el => el.child(div().p(8).text_size(11).text_color(t.dim).child("File list limited to 500 entries per folder and 5,000 total")))))
      .when(Boolean(this.file), el => {
        if (this.image) {
          const fitted = fitImage(this.imageNat?.w, this.imageNat?.h, this.paneW);
          return el.child(v_flex().id("files-image").flex_1().min_h(0).overflow_y_scrollbar().items_center().justify_center().p(12)
            .child(image(this.image).w(fitted.w).h(fitted.h).flex_none()));
        }
        return el.child(this.html != null
          ? div().id("files-html").flex_1().min_h(0).overflow_y_scrollbar()
              .child(TextView.html(`files-html:${this.file}`, this.html).selectable(true).scrollable(true))
          : this.md != null
          ? div().id("files-md").flex_1().min_h(0).overflow_y_scrollbar().px(14).py(10).text_size(13)
              .child(TextView.markdown(`files-md:${this.file}`, this.md).selectable(true).scrollable(true))
          : this.code ? Editor.new(this.code).flex_1().min_h(0)
          : div().p(12).text_color(t.dim).child(this.hint || this.fileError || "Loading file…"));
      });
  }
}
