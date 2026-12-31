// Ctrl/Cmd-click on a terminal link. Local files stay with Herdr's own opener.
// A file or folder on another machine has no opener, so the files panel jumps
// there instead: a folder becomes the tree root, a file is previewed in its folder.

import { layout, run, setShared, notify } from "herdr";

function decode(text) {
  try { return decodeURIComponent(text); } catch { return text; }
}

// `link.path` is null for a remote file, so the address is read from the
// original text. `file://host/path` drops the scheme and the host. A plain
// path may end in `:line` or `:line:column`, which the panel cannot list.
function linkPath(link, cwd) {
  let raw = String(link?.raw ?? "").trim().replace(/^["'](.*)["']$/, "$1");
  if (!raw) return null;
  let path;
  if (/^file:/i.test(raw)) {
    const body = raw.replace(/^file:\/\//i, "");
    const slash = body.indexOf("/");
    path = decode(slash < 0 ? "/" : body.slice(slash));
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  } else {
    path = /%[0-9A-Fa-f]{2}/.test(raw) ? decode(raw) : raw;
    if (link?.line) path = path.replace(/:\d+(?::\d+)?$/, "");
  }
  path = path.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  if (path === "~" || path.startsWith("~/")) return path;
  if (/^(?:[A-Za-z]:)?\//.test(path)) return path;
  const base = String(cwd ?? "").replace(/[\\/]+$/, "");
  return base ? `${base}/${path}` : path;
}

// The panel is a layout block, not a model pane, so panes() never lists it.
// Walk the tree: show a hidden ancestor and select its stack page when the
// block is the one currently covered.
function pathTo(node, name, trail = []) {
  if (!node || typeof node !== "object") return null;
  const next = trail.concat(node);
  if (node.content?.mod === name) return next;
  for (const child of node.children ?? []) {
    const hit = pathTo(child, name, next);
    if (hit) return hit;
  }
  return null;
}

function reveal(name) {
  const trail = pathTo(layout(), name);
  if (!trail) return false;
  for (let i = 0; i < trail.length; i++) {
    const node = trail[i];
    if (node.hidden && node.id) run("layout.show", { id: node.id });
    const child = trail[i + 1];
    if (node.type === "stack" && child?.id && node.active !== child.id) {
      run("layout.select", { stack: node.id, child: child.id });
    }
  }
  return true;
}

export async function handleLink({ link, source }) {
  if (!source?.machine) return "pass";
  const path = linkPath(link, source.cwd);
  if (!path) return "pass";
  if (!reveal("files-open")) {
    notify({
      title: "This layout has no Files panel",
      body: "Add files-open to the layout, then click the link again.",
      level: "info",
    });
    return "handled";
  }
  setShared("files-open.intent", { what: "goto", path, on: source.machine, at: Date.now() });
  return "handled";
}
