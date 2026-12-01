/* Magik RefMods — frontend
 * On-node panel listing the picked RefMods with a weight per channel, a
 * thumbnail library to pick from and create in, and a readout of the labels
 * Magik RefMod Text Encode will assign.
 */
import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

export const STACK_NAME = "MagikRefModStack";
export const STACK_NAMES = new Set(["MagikRefModStack", "MagikRefModMegaStack", "MagikRefModJumboStack"]);
export const ENCODE_NAMES = new Set(["MagikRefModTextEncode"]);
export const MAX_WEIGHT = 10;
export const MAX_COPIES = 10;
export const KIND = {
  image: { label: "Picture", cls: "pic", short: "IMG" },
  video: { label: "Video", cls: "vid", short: "VID" },
  audio: { label: "Audio", cls: "aud", short: "AUD" },
};
/* The node holds a fixed number of slots and one fixed size. Adding or
   removing RefMods never resizes it: only the Size control or the resize
   handle do. The stack variants differ in slot count, grid columns and
   panel height, so every card is visible with no scrollbar. */
const STACK_VARIANTS = {
  MagikRefModStack:     { slots: 12, cols: 2, panelH: 620 },
  MagikRefModMegaStack: { slots: 30, cols: 5, panelH: 700 },
  MagikRefModJumboStack:{ slots: 50, cols: 5, panelH: 1040 },
};
const SLOTS = STACK_VARIANTS.MagikRefModStack.slots;
const NODE_W = 600;
const PANEL_H = STACK_VARIANTS.MagikRefModStack.panelH;

/* Node, library window and text scale, remembered per user. */
const STACK_SCALE_KEY = "magik.stackScale";
const LIBRARY_SCALE_KEY = "magik.libraryScale";
const SCALE_MIN = 1.0;
const SCALE_MAX = 3.0;          // node
const TEXT_SCALE_MAX = 2.0;     // type gets unwieldy past this

function clampScale(v, max = SCALE_MAX) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 1.0;
  return Math.min(max, Math.max(SCALE_MIN, Math.round(n * 100) / 100));
}

/** 'name [input]' or 'sub/name' -> ComfyUI /view URL, for source previews. */
function viewURL(annotated) {
  let name = String(annotated || ""), type = "input";
  const m = name.match(/^(.*)\s\[(input|output|temp)\]$/);
  if (m) { name = m[1]; type = m[2]; }
  let sub = "";
  const slash = name.lastIndexOf("/");
  if (slash >= 0) { sub = name.slice(0, slash); name = name.slice(slash + 1); }
  return api.apiURL(`/view?filename=${encodeURIComponent(name)}` +
    `&subfolder=${encodeURIComponent(sub)}&type=${type}`);
}

/** Subject names are one word (letters, digits, - and _, up to 40). Call
 *  first thing in a name field's input handler: anything else — a space
 *  typed, or text pasted — is dropped as it arrives, keeping the caret. */
function keepNameChars(e) {
  const inp = e?.target;
  if (!inp) return;
  const v = inp.value, bad = /[^A-Za-z0-9_-]/g;
  const clean = v.replace(bad, "").slice(0, 40);
  if (clean === v) return;
  const caret = inp.selectionStart ?? v.length;
  const pos = Math.min(clean.length, v.slice(0, caret).replace(bad, "").length);
  inp.value = clean;
  try { inp.setSelectionRange(pos, pos); } catch (err) { /* not focusable */ }
}

/* Every state-changing route wants the session token the server minted at
   startup, sent as a header. Fetch it once from the same origin and reuse
   it; a page on another origin cannot read that GET, which is the whole
   defence. If the server restarts while this page stays open the token
   goes stale and the first POST comes back 403 — refetch and retry once. */
const TOKEN_HEADER = "X-Magik-Token";
let tokenPromise = null;
function sessionToken(fresh = false) {
  if (fresh || !tokenPromise) {
    tokenPromise = api.fetchApi("/magik/token")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`token ${r.status}`))))
      .then((j) => j.token || Promise.reject(new Error("no token in response")))
      .catch((err) => { tokenPromise = null; throw err; });
  }
  return tokenPromise;
}

/** POST to one of this pack's routes with the session token attached.
 *  `init` is the usual fetch init minus `method`. */
async function postApi(path, init = {}) {
  const send = async (token) => api.fetchApi(path, {
    ...init, method: "POST",
    headers: { ...(init.headers || {}), [TOKEN_HEADER]: token },
  });
  let resp = await send(await sessionToken());
  if (resp.status === 403) {
    const data = await resp.clone().json().catch(() => ({}));
    if (data.token_required) resp = await send(await sessionToken(true));
  }
  if (resp.status === 403) {
    const data = await resp.clone().json().catch(() => ({}));
    if (data.token_required) {
      console.warn(`[Magik] ${path} refused the session token twice; see the ComfyUI console ` +
        `for whether the ${TOKEN_HEADER} header arrived.`);
    }
  }
  return resp;
}

/** Files pasted from the clipboard, for the Create tab to take as a drop:
 *  none while you type in a field. A screenshot arrives as "image.png";
 *  it's named for the time instead, so several don't all read the same. */
function pastedFiles(e) {
  if (e.target?.isContentEditable || e.target?.closest?.("input, textarea, select")) return [];
  const files = [...(e.clipboardData?.files || [])];
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "-");
  return files.map((f, i) => (/^image\.\w+$/i.test(f.name)
    ? new File([f], `pasted ${stamp}${files.length > 1 ? `-${i + 1}` : ""}.${f.name.split(".").pop()}`, { type: f.type })
    : f));
}

/* Graph walkers: reroute-transparent node/origin/target lookups, shared by
   the stack chain. */
/** Every node in the workflow, the ones inside subgraphs too. */
function allNodes() {
  return [app.graph, ...app.graph.subgraphs.values()].flatMap((g) => g._nodes);
}

function gettersOf(setNode) {
  const name = setNode?.widgets?.[0]?.value;
  if (!name) return [];
  const graphs = [setNode.graph];
  for (const g of graphs) for (const n of g._nodes) if (n.subgraph && !graphs.includes(n.subgraph)) graphs.push(n.subgraph);
  return graphs.flatMap((g) => g._nodes).filter((n) => n.type === "GetNode" && n.widgets?.[0]?.value === name);
}

function setterOf(getNode) {
  const name = getNode?.widgets?.[0]?.value;
  if (!name) return null;
  for (let g = getNode.graph; g; g = allNodes().find((n) => n.subgraph === g)?.graph) {
    const set = g._nodes.find((n) => n.type === "SetNode" && n.widgets?.[0]?.value === name);
    if (set) return set;
  }
  return null;
}

/** The node behind an input, looked through reroutes, KJNodes' Get/Set pairs
 *  (a Get node stands in for whatever feeds its Set node) and subgraph edges:
 *  a subgraph's input stands in for what feeds the subgraph node (the first
 *  one, when the subgraph is used more than once), and a subgraph node's
 *  output for what feeds it inside. */
function originNode(node, slot) {
  const feed = (x, i) => x?.graph?.getLink(x.inputs?.[i]?.link);
  const path = [];
  let g = node.graph, link = feed(node, slot), n = null;
  for (let guard = 0; link && guard < 32; guard++) {
    if (link.origin_id === g.inputNode?.id) {
      const holder = path.pop() || allNodes().find((x) => x.subgraph === g);
      g = holder?.graph;
      link = feed(holder, link.origin_slot);
      continue;
    }
    n = g.getNodeById(link.origin_id);
    if (n?.subgraph) {
      path.push(n);
      g = n.subgraph;
      link = g.getLink(g.outputs[link.origin_slot]?.linkIds[0]);
    } else if (/reroute/i.test(n?.type || "")) link = feed(n, 0);
    else if (n?.type === "GetNode") {
      const set = setterOf(n);
      if (set && set.graph !== g) path.splice(path.findIndex((h) => h.subgraph === set.graph) + 1);
      g = set?.graph;
      link = feed(set, 0);
    } else break;
  }
  return n;
}

function outputTargets(node, slot) {
  return linkTargets(node.graph, node.outputs?.[slot]?.links, []);
}

function linkTargets(g, ids, path, depth = 0) {
  const out = [];
  if (depth > 32) return out;
  for (const id of ids || []) {
    const link = g?.getLink(id);
    if (!link) continue;
    if (link.target_id === g.outputNode?.id) {
      for (const holder of path.length ? path.slice(-1) : allNodes().filter((x) => x.subgraph === g))
        out.push(...linkTargets(holder.graph, holder.outputs[link.target_slot]?.links, path.slice(0, -1), depth + 1));
      continue;
    }
    const t = g.getNodeById(link.target_id);
    if (t?.subgraph) out.push(...linkTargets(t.subgraph, t.subgraph.inputs[link.target_slot]?.linkIds, [...path, t], depth + 1));
    else if (/reroute/i.test(t?.type || "")) out.push(...linkTargets(g, t.outputs[0]?.links, path, depth + 1));
    else if (t?.type === "SetNode") {
      for (const get of gettersOf(t)) out.push(...linkTargets(get.graph, get.outputs[0]?.links, get.graph === g ? path : [], depth + 1));
    } else if (t) out.push(t);
  }
  return out;
}

/** The stored scale under `key`: { [size]: factor, text: factor }, where
 *  `size` is "node" for the stack and "window" for the library. */
function loadScale(key, size) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || "{}");
    return { [size]: clampScale(v[size] ?? 1), text: clampScale(v.text ?? 1, TEXT_SCALE_MAX) };
  } catch (e) { return { [size]: 1, text: 1 }; }
}

function saveScale(key, prefs) {
  try { localStorage.setItem(key, JSON.stringify(prefs)); } catch (e) { /* private mode */ }
}

/** The popover under a ⤡ Size button: a size slider and a text-size slider.
 *  Sliders and typed numbers set pending values, and nothing moves until
 *  Apply or Reset. `prefs` holds the applied values under `size` and
 *  `text`; `commit(s, t)` saves and applies them. */
function sizeMenu(prefs, size, sizeLabel, note, commit) {
  const pending = { [size]: prefs[size], text: prefs.text };
  const inputs = {}, outs = {};
  const dirty = () => applyBtn.classList.toggle("primary", pending[size] !== prefs[size] || pending.text !== prefs.text);
  const maxFor = (key) => key === "text" ? TEXT_SCALE_MAX : SCALE_MAX;
  const slider = (key, label) => {
    const out = el("input", { type: "number", class: "mgk-scaleval",
      min: String(Math.round(SCALE_MIN * 100)), max: String(Math.round(maxFor(key) * 100)), step: "5",
      value: String(Math.round(pending[key] * 100)),
      onchange: (e) => {
        pending[key] = clampScale(Number(e.target.value) / 100, maxFor(key));
        const shown = Math.round(pending[key] * 100);
        e.target.value = String(shown); input.value = String(shown); dirty();
      },
      onkeydown: (e) => { if (e.key === "Enter") e.target.blur(); } });
    const input = el("input", { type: "range", class: "mgk-scalerange",
      min: String(Math.round(SCALE_MIN * 100)), max: String(Math.round(maxFor(key) * 100)), step: "5",
      value: String(Math.round(pending[key] * 100)),
      oninput: (e) => {
        pending[key] = clampScale(Number(e.target.value) / 100, maxFor(key));
        out.value = String(Math.round(pending[key] * 100)); dirty();
      } });
    inputs[key] = input; outs[key] = out;
    return el("label", { class: "mgk-scalerow" }, el("span", { class: "mgk-scalelabel" }, label), input, out,
      el("span", { class: "mgk-scalepct" }, "%"));
  };
  const set = (s, t) => {
    prefs[size] = s; prefs.text = t; pending[size] = s; pending.text = t;
    inputs[size].value = outs[size].value = String(Math.round(s * 100));
    inputs.text.value = outs.text.value = String(Math.round(t * 100));
    commit(s, t);
    applyBtn.classList.remove("primary");
  };
  const applyBtn = el("button", { class: "mgk-btn mgk-sm", onclick: (e) => { e.stopPropagation(); set(pending[size], pending.text); } }, "Apply");
  return el("div", { class: "mgk-scalemenu", onmousedown: (e) => e.stopPropagation() },
    slider(size, sizeLabel), slider("text", "Text size"),
    el("div", { class: "mgk-scalefoot" },
      el("span", {}, note),
      el("button", { class: "mgk-btn mgk-sm", onclick: (e) => { e.stopPropagation(); set(1, 1); } }, "Reset"),
      applyBtn));
}

/** Size the node to a scale factor. With growOnly (workflow load) a node
 *  the user dragged larger keeps its size; otherwise the size is exact. */
function applyStackSize(node, factor, { growOnly = false } = {}) {
  const f = clampScale(factor);
  const v = STACK_VARIANTS[node?.type] || STACK_VARIANTS.MagikRefModStack;
  const w = Math.round(NODE_W * f), h = Math.round(v.panelH * f);
  try {
    const widget = node._mmrWidget;
    if (widget) {
      widget.computedHeight = h;
      widget.computeSize = () => [w, h];
      const elx = widget.element || widget.inputEl;
      if (elx?.style) { elx.style.height = `${h}px`; elx.style.minHeight = `${h}px`; }
    }
    if (node._mmrPanel?.root?.style) {
      node._mmrPanel.root.style.height = `${h}px`;
      node._mmrPanel.root.style.minHeight = `${h}px`;
    }
    const min = node.computeSize?.();
    if (growOnly) {
      node.size[0] = Math.max(w, node.size[0] || 0);
      node.size[1] = Math.max(min?.[1] || 0, h, node.size[1] || 0);
    } else {
      const target = [w, Math.max(min?.[1] || 0, h)];
      if (typeof node.setSize === "function") node.setSize(target);
      else { node.size[0] = target[0]; node.size[1] = target[1]; }
      node.onResize?.(node.size);
    }
    node.setDirtyCanvas?.(true, true);
    node.graph?.setDirtyCanvas?.(true, true);
  } catch (e) { /* Vue owns layout in Nodes 2.0; the panel's CSS keeps it usable */ }
}

/** Text size on this panel only: the variable is set on the panel's root,
 *  so the library window's own value wins inside it. */
function applyStackText(panel, factor) {
  try { panel?.root?.style.setProperty("--magik-fs", String(clampScale(factor, TEXT_SCALE_MAX))); } catch (e) { /* nothing */ }
}

function applyStoredStackScale(node, { force = false } = {}) {
  const sp = loadScale(STACK_SCALE_KEY, "node");
  applyStackText(node._mmrPanel, sp.text);
  applyStackSize(node, sp.node, { growOnly: !force });
}

/* The chain: stacks wired in series through their mods input and output. */

function stackAbove(node) {
  const i = (node.inputs || []).findIndex((x) => x.name === "mods");
  if (i < 0 || node.inputs[i].link == null) return null;
  return originNode(node, i);
}

/** { up: stacks before this one (farthest first), down: stacks after it,
 *  partial: something that isn't a stack heads the chain }. */
function chainOf(node) {
  const up = [];
  let n = stackAbove(node), guard = 0, partial = false;
  while (n && guard++ < 32) {
    if (!STACK_NAMES.has(n.type)) { partial = true; break; }
    up.unshift(n);
    n = stackAbove(n);
  }
  const down = [];
  let cur = node;
  guard = 0;
  while (cur && guard++ < 32) {
    const slot = (cur.outputs || []).findIndex((o) => o.name === "mods");
    const next = slot < 0 ? null : outputTargets(cur, slot).find((t) => t && STACK_NAMES.has(t.type));
    if (!next || down.includes(next)) break;
    down.push(next);
    cur = next;
  }
  return { up, down, partial };
}

/** Redraw every connected stack panel: wiring around the chain changed. */
export function refreshStackLabels() {
  for (const p of StackPanel.all) {
    if (p.root.isConnected) p.render();
  }
}

/* Presets: a saved stack. */

async function refmodPresetApi(path, body) {
  const resp = body
    ? await postApi("/magik/refmod_presets" + path, { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } })
    : await api.fetchApi("/magik/refmod_presets" + path, { cache: "no-store" });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data.error || `request failed (${resp.status})`);
  return data;
}

/** What the model receives from a set of picks, for telling a loaded
 *  preset from one that has since been edited. */
function picksKey(picks) {
  return JSON.stringify((picks || []).filter((p) => p && p.on !== false).map((p) =>
    [p.name, ...["visual", "audio"].map((k) => p[k] ? [p[k].file, channelStrengths(p[k])] : null)]));
}

/* ---------------------------------------------------------------- utils */

function el(tag, props = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null) continue;
    if (k === "style" && typeof v === "object") Object.assign(e.style, v);
    else if (k === "class") e.className = v;
    else if (k === "dataset") Object.assign(e.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") e.addEventListener(k.slice(2), v);
    else if (k in e && k !== "list") { try { e[k] = v; } catch (_) { e.setAttribute(k, v); } }
    else e.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    e.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
  return e;
}

/** replaceChildren that flattens arrays and drops null/false, like el(). */
function setChildren(parent, ...kids) {
  parent.replaceChildren(...kids.flat(Infinity).filter((c) => c != null && c !== false)
    .map((c) => c.nodeType ? c : document.createTextNode(String(c))));
}

export function previewURL(name) {
  return api.apiURL(`/magik/refmods/preview?name=${encodeURIComponent(name)}`);
}

function toast(msg, ms = 2200) {
  const t = el("div", { class: "mgk-toast" }, msg);
  document.body.append(t);
  requestAnimationFrame(() => t.classList.add("show"));
  setTimeout(() => { t.classList.remove("show"); setTimeout(() => t.remove(), 250); }, ms);
}

const fmt = (n) => Number(n || 0).toLocaleString("en-US");
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

/* ----------------------------------------------------- pure helpers */

/** 2.7 -> [1, 1, 0.7]: whole units are full copies, the rest a softer one. */
export function expandWeight(w) {
  w = clamp(Number(w) || 0, 0, MAX_WEIGHT);
  if (w <= 0) return [];
  const whole = Math.floor(w + 1e-9);
  const rem = +(w - whole).toFixed(4);
  const out = Array(whole).fill(1);
  if (rem > 1e-6) out.push(rem);
  return out;
}

export function channelStrengths(ch) {
  if (!ch || typeof ch !== "object") return [];
  if (ch.mode === "sc") {
    const s = clamp(Number(ch.s) || 0, 0, 1);
    const c = clamp(Math.round(Number(ch.c) || 1), 1, MAX_COPIES);
    return s > 0 ? Array(c).fill(s) : [];
  }
  return expandWeight(ch.w ?? 1);
}

export function readStack(node) {
  const w = node?.widgets?.find((x) => x.name === "stack_state");
  let state = null;
  try { state = JSON.parse(w?.value || "{}"); } catch (e) { state = null; }
  if (Array.isArray(state)) state = { picks: state };
  if (!state || typeof state !== "object") state = {};
  return { picks: Array.isArray(state.picks) ? state.picks : [],
           budget: Math.max(0, parseInt(state.budget, 10) || 0) };
}

/** Bundle entries in send order: for each pick that is on, its look then
 *  its voice, each channel expanded to its strengths. */
export function deriveEntries(picks) {
  const out = [];
  for (const p of picks || []) {
    if (!p || p.on === false) continue;
    for (const key of ["visual", "audio"]) {
      const ch = p[key];
      if (!ch || !ch.file) continue;
      const strengths = channelStrengths(ch);
      out.push({ uid: p.uid, key, name: p.label || p.name, file: ch.file,
        kind: ch.kind || (key === "audio" ? "audio" : "image"),
        tokens: ch.tokens || 0, preview: p.preview || null,
        strengths, on: strengths.length > 0 });
    }
  }
  return out;
}

/** Number the entries the way Text Encode does: one counter per kind, in
 *  bundle order, every copy numbered. */
export function labelGroups(entries) {
  const count = { image: 0, video: 0, audio: 0 };
  return entries.map((e) => {
    const k = count[e.kind] == null ? "image" : e.kind;
    const nums = e.strengths.map(() => ++count[k]);
    return { ...e, kind: k, nums };
  });
}

export const tagOf = (kind, n) => `<${KIND[kind].label} ${n}>`;

export function rangeText(g) {
  if (!g.nums.length) return "";
  const a = g.nums[0], b = g.nums[g.nums.length - 1];
  return a === b ? tagOf(g.kind, a) : `<${KIND[g.kind].label} ${a}–${b}>`;
}

function readout(g, ch) {
  if (!g.strengths.length) return "0 · skipped";
  const n = g.strengths.length;
  const ent = `${n} ${n === 1 ? "entry" : "entries"}`;
  const tok = `${fmt(n * g.tokens)} tok`;
  if (ch.mode === "sc") return `${Number(ch.s).toFixed(2)} × ${n} · ${ent} · ${tok}`;
  if (n === 1) return `${g.strengths[0].toFixed(2)} · ${ent} · ${tok}`;
  const whole = g.strengths.filter((x) => x === 1).length;
  const rem = g.strengths.find((x) => x < 1);
  return `×${whole}${rem ? ` + ${rem.toFixed(2)}` : ""} · ${ent} · ${tok}`;
}

/* ------------------------------------------------------------- CSS */

const CSS = `
.mgk-panel{font-family:system-ui,sans-serif;color:#d7dbe2;font-size:calc(12px * var(--magik-fs, 1));
  background:#191c22;border:1px solid #2a2f3a;border-radius:8px;
  display:flex;flex-direction:column;gap:6px;height:620px;min-height:620px;box-sizing:border-box;padding:8px;
  position:relative;overflow:hidden;}
.mgk-panel *{box-sizing:border-box;}
.mgk-btn{background:#2b3140;border:1px solid #3a4252;color:#d7dbe2;border-radius:6px;
  padding:4px 10px;font-size:calc(11px * var(--magik-fs, 1));cursor:pointer;white-space:nowrap;font-family:inherit;}
.mgk-btn:hover{background:#333b4d;}
.mgk-btn.primary{background:#1f4f7d;border-color:#3d7fbf;color:#dbeafe;}
.mgk-btn.primary:hover{background:#265d92;}
.mgk-btn.on{border-color:#6f86b8;}
.mgk-btn.danger{border-color:#7a3a3a;color:#f0a0a0;} .mgk-btn.danger:hover{background:#3a2020;}
.mgk-btn:disabled{opacity:.45;cursor:default;}
.mgk-btn.mgk-sm{padding:3px 8px;font-size:calc(10px * var(--magik-fs, 1));}
.mgk-toolbar{display:flex;align-items:center;gap:5px;flex:0 0 auto;flex-wrap:nowrap;min-width:0;}
.mgk-count{font-size:calc(10px * var(--magik-fs, 1));color:#8a93a3;font-variant-numeric:tabular-nums;white-space:nowrap;
  font-family:ui-monospace,monospace;}
.mgk-count.over{color:#e3a64a;}
.mgk-chainpos{color:#9db4dc;}
.mgk-dim{color:#6b7484;}
.mgk-warn{color:#e3a64a;font-size:calc(10px * var(--magik-fs, 1));}
/* the grid: every slot visible at once (columns set per stack variant),
   scrolling only as a fallback inside the fixed panel */
.mgk-slots{flex:1 1 auto;min-height:0;overflow:auto;display:grid;grid-template-columns:1fr 1fr;
  grid-auto-rows:minmax(calc(72px * var(--magik-fs, 1)), 1fr);gap:6px;align-content:stretch;padding-right:2px;}
.mgk-slot{height:auto;min-height:calc(72px * var(--magik-fs, 1));display:flex;flex-direction:column;gap:calc(3px * var(--magik-fs, 1));background:#12151b;border:1px solid #2e3440;border-radius:6px;
  padding:5px 7px 5px 4px;min-width:0;overflow:hidden;}
.mgk-slot.empty{align-items:center;justify-content:center;border:1px dashed #2b313d;background:#141820;color:#5c6472;
  font-size:calc(11px * var(--magik-fs, 1));cursor:pointer;}
.mgk-slot.empty:hover,.mgk-slot.empty:focus-visible{border-color:#59637a;color:#8a93a3;outline:none;}
.mgk-slot.pic{border-color:#6d5527;} .mgk-slot.vid{border-color:#255c6b;} .mgk-slot.aud{border-color:#4c3d6e;}
.mgk-slot.off{opacity:.45;}
.mgk-slot.dragging{outline:1px dashed #6f86b8;background:#1b2230;}
.mgk-slot.dropinto{box-shadow:inset 0 0 0 2px #6f86b8;}
.mgk-panel.mgk-dragging, .mgk-panel.mgk-dragging *{cursor:grabbing !important;user-select:none;}
.mgk-slot.missing{border-color:#7a4a3a;}
.mgk-slothead{display:flex;align-items:center;gap:5px;min-width:0;}
.mgk-grip{border:0;background:none;color:#6b7484;cursor:grab;padding:0;font-size:calc(13px * var(--magik-fs, 1));
  line-height:1;font-family:inherit;flex:0 0 auto;}
.mgk-sthumb{width:calc(28px * var(--magik-fs, 1));height:calc(28px * var(--magik-fs, 1));border-radius:4px;background:#0d1015;object-fit:cover;display:flex;flex:0 0 auto;
  align-items:center;justify-content:center;font-family:ui-monospace,monospace;font-size:calc(8px * var(--magik-fs, 1));
  font-weight:600;color:#6b7484;overflow:hidden;}
.mgk-slotname{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;line-height:1.2;}
.mgk-slot .mgk-open{cursor:pointer;}
.mgk-slot .mgk-open:hover .mgk-name{text-decoration:underline;}
.mgk-sthumb.mgk-open:hover{outline:1px solid #5a6478;}
.mgk-slot .mgk-open:focus-visible{outline:1px solid #6f86b8;outline-offset:1px;}
.mgk-name{font-weight:600;font-size:calc(11.5px * var(--magik-fs, 1));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.mgk-path{font-family:ui-monospace,monospace;font-size:calc(8.5px * var(--magik-fs, 1));color:#6b7484;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}
.mgk-sw{position:relative;width:calc(26px * var(--magik-fs, 1));height:calc(15px * var(--magik-fs, 1));display:inline-block;cursor:pointer;flex:0 0 auto;}
.mgk-sw input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer;}
.mgk-sw span{position:absolute;inset:0;background:#2a2f3a;border:1px solid #3a4252;border-radius:9px;}
.mgk-sw span::after{content:"";position:absolute;top:calc(2px * var(--magik-fs, 1));left:calc(2px * var(--magik-fs, 1));width:calc(9px * var(--magik-fs, 1));height:calc(9px * var(--magik-fs, 1));border-radius:50%;background:#8a93a3;
  transition:transform .15s;}
.mgk-sw input:checked+span{background:#2a4a2e;border-color:#5a9a5a;}
.mgk-sw input:checked+span::after{transform:translateX(calc(11px * var(--magik-fs, 1)));background:#7ec87e;}
.mgk-more,.mgk-x{border:0;background:none;color:#6b7484;cursor:pointer;line-height:1;padding:0 2px;font-family:inherit;flex:0 0 auto;}
.mgk-more{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;
  font-size:calc(13px * var(--magik-fs, 1));} .mgk-more:hover{color:#d7dbe2;}
.mgk-pos{font-family:ui-monospace,monospace;font-weight:600;font-size:calc(8.5px * var(--magik-fs, 1));
  color:#ffb84d;line-height:1;font-variant-numeric:tabular-nums;}
.mgk-dots{line-height:.7;}
.mgk-x{font-size:calc(15px * var(--magik-fs, 1));} .mgk-x:hover{color:#e07a6a;}
.mgk-chrow{display:grid;grid-template-columns:calc(28px * var(--magik-fs, 1)) minmax(0, calc(88px * var(--magik-fs, 1))) minmax(calc(64px * var(--magik-fs, 1)), 1fr);
  gap:4px;align-items:center;height:calc(16px * var(--magik-fs, 1));}
.mgk-kind{font-family:ui-monospace,monospace;font-weight:600;font-size:calc(8.5px * var(--magik-fs, 1));letter-spacing:.05em;
  text-align:center;border-radius:4px;padding:1px 0;border:1px solid;line-height:1.2;}
.mgk-kind.pic{color:#e0a94c;border-color:#8a6a2c;} .mgk-kind.vid{color:#4cc3e0;border-color:#2c6f81;}
.mgk-kind.aud{color:#b48ce8;border-color:#5d4a86;}
button.mgk-kind{background:transparent;cursor:pointer;}
.mgk-kind.off{opacity:.45;text-decoration:line-through;}
.mgk-chtag{font-family:ui-monospace,monospace;font-size:calc(10px * var(--magik-fs, 1));white-space:nowrap;overflow:hidden;
  text-overflow:ellipsis;min-width:0;}
.mgk-tag{font-family:ui-monospace,monospace;}
.mgk-tag.pic{color:#e0a94c;} .mgk-tag.vid{color:#4cc3e0;} .mgk-tag.aud{color:#b48ce8;}
.mgk-ctl{display:flex;align-items:center;gap:4px;min-width:0;overflow:hidden;}
/* The frontend styles bare inputs; the card's controls set every size
   themselves so the knob and the number box stay inside the card. */
.mgk-chrow{--mgk-knob:#8a93a3;}
.mgk-chrow.pic{--mgk-knob:#e0a94c;} .mgk-chrow.vid{--mgk-knob:#4cc3e0;} .mgk-chrow.aud{--mgk-knob:#b48ce8;}
.mgk-panel .mgk-ctl input[type=range]{-webkit-appearance:none;appearance:none;flex:1 1 auto;min-width:calc(18px * var(--magik-fs, 1));
  height:calc(12px * var(--magik-fs, 1));margin:0;padding:0;background:transparent;border:0;box-shadow:none;cursor:pointer;}
.mgk-panel .mgk-ctl input[type=range]:focus{outline:none;}
.mgk-panel .mgk-ctl input[type=range]::-webkit-slider-runnable-track{height:3px;background:#2a2f3a;border-radius:2px;border:0;}
.mgk-panel .mgk-ctl input[type=range]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:calc(10px * var(--magik-fs, 1));height:calc(10px * var(--magik-fs, 1));
  margin-top:calc(1.5px - 5px * var(--magik-fs, 1));border-radius:50%;background:var(--mgk-knob);border:0;box-shadow:none;}
.mgk-panel .mgk-ctl input[type=range]::-moz-range-track{height:3px;background:#2a2f3a;border-radius:2px;border:0;}
.mgk-panel .mgk-ctl input[type=range]::-moz-range-thumb{width:calc(10px * var(--magik-fs, 1));height:calc(10px * var(--magik-fs, 1));border-radius:50%;background:var(--mgk-knob);
  border:0;box-shadow:none;}
.mgk-panel .mgk-ctl input[type=range]:focus-visible::-webkit-slider-thumb{box-shadow:0 0 0 2px rgba(111,134,184,.6);}
.mgk-panel .mgk-num{-moz-appearance:textfield;appearance:textfield;width:calc(42px * var(--magik-fs, 1));height:calc(16px * var(--magik-fs, 1));min-height:0;box-sizing:border-box;
  background:#12151b;border:1px solid #2e3440;border-radius:4px;padding:0 4px;margin:0;line-height:calc(14px * var(--magik-fs, 1));
  font-size:calc(10px * var(--magik-fs, 1));font-variant-numeric:tabular-nums;color:#d7dbe2;font-family:inherit;text-align:right;}
.mgk-panel .mgk-num::-webkit-inner-spin-button,.mgk-panel .mgk-num::-webkit-outer-spin-button{-webkit-appearance:none;margin:0;}
.mgk-panel .mgk-num:focus{outline:none;border-color:#4a5568;}
.mgk-panel .mgk-num.sm{width:calc(38px * var(--magik-fs, 1));}
.mgk-popmenu .mgk-num{width:calc(72px * var(--magik-fs, 1));}
/* popovers: card options, the token limit */
.mgk-popmenu{position:absolute;z-index:32;min-width:230px;max-width:calc(100% - 8px);background:#1e222a;border:1px solid #3a4252;
  border-radius:8px;padding:6px;box-shadow:0 16px 40px rgba(0,0,0,.55);display:flex;flex-direction:column;gap:5px;}
.mgk-pophead{font-weight:600;font-size:calc(11px * var(--magik-fs, 1));padding:0 2px 2px;border-bottom:1px solid #2a2f3a;}
.mgk-poprow{display:flex;align-items:center;gap:6px;font-size:calc(10.5px * var(--magik-fs, 1));}
.mgk-popread{flex:1 1 auto;min-width:0;color:#8a93a3;font-variant-numeric:tabular-nums;font-size:calc(10px * var(--magik-fs, 1));}
.mgk-popnote{font-size:calc(10px * var(--magik-fs, 1));line-height:1.35;}
.mgk-mode{display:inline-flex;border:1px solid #2e3440;border-radius:4px;overflow:hidden;flex:0 0 auto;}
.mgk-mode button{border:0;background:#12151b;color:#8a93a3;font-size:calc(10px * var(--magik-fs, 1));padding:2px 6px;
  cursor:pointer;font-family:inherit;}
.mgk-mode button.on{background:#3a2f56;color:#e2d6f8;}
/* footer: every label, upstream first */
.mgk-foot{flex:0 0 auto;display:flex;flex-direction:column;gap:4px;border-top:1px solid #303642;padding-top:5px;}
.mgk-over{color:#e3a64a;font-size:calc(10.5px * var(--magik-fs, 1));}
.mgk-labels{background:#1a2230;border:1px solid #2b3a52;border-radius:6px;padding:4px 8px;
  font-family:ui-monospace,monospace;font-size:calc(10px * var(--magik-fs, 1));line-height:1.5;color:#9db4dc;}
.mgk-labels .lh{font-family:system-ui,sans-serif;font-weight:500;font-size:calc(9px * var(--magik-fs, 1));
  letter-spacing:.07em;text-transform:uppercase;color:#6f86b8;margin-bottom:1px;}
.mgk-lablist{display:flex;flex-wrap:wrap;gap:1px 12px;max-height:48px;overflow:auto;}
.mgk-lab{white-space:nowrap;} .mgk-lab.up{color:#5c6472;} .mgk-lab.up .mgk-tag{opacity:.7;}
/* size popover: never scales with the text setting */
.mgk-scalewrap{position:relative;display:inline-block;flex:0 0 auto;}
.mgk-scalemenu{--magik-fs:1;position:absolute;right:0;top:100%;margin-top:6px;z-index:30;display:none;width:268px;
  background:#1e222a;border:1px solid #3a4252;border-radius:9px;padding:8px;box-shadow:0 16px 40px rgba(0,0,0,.55);}
.mgk-scalemenu.on{display:block;}
.mgk-scalerow{display:flex;align-items:center;gap:8px;padding:5px 4px;}
.mgk-scalelabel{font-size:calc(10px * var(--magik-fs, 1));color:#8a93a3;width:62px;flex:0 0 auto;white-space:nowrap;}
.mgk-scalerange{flex:1;min-width:0;}
.mgk-scaleval{font-size:calc(10px * var(--magik-fs, 1));color:#d7dbe2;font-family:ui-monospace,monospace;width:58px;text-align:right;flex:0 0 auto;
  background:#12151b;border:1px solid #2e3440;border-radius:5px;padding:2px 4px;}
.mgk-scalepct{font-size:calc(10px * var(--magik-fs, 1));color:#6b7484;flex:0 0 auto;margin-left:-2px;}
.mgk-scalefoot{display:flex;align-items:center;gap:6px;border-top:1px solid #2a2f3a;margin-top:6px;padding-top:7px;
  font-size:calc(9px * var(--magik-fs, 1));color:#6b7484;}
.mgk-scalefoot span{flex:1;min-width:0;line-height:1.25;}
/* presets */
.mgk-presetrow{flex:0 0 auto;display:flex;align-items:center;gap:5px;min-width:0;flex-wrap:nowrap;height:24px;}
.mgk-presetlbl{flex:0 0 auto;white-space:nowrap;font-size:calc(9px * var(--magik-fs, 1));text-transform:uppercase;
  letter-spacing:.07em;color:#6b7484;}
.mgk-presetname,.mgk-presetcatnew{flex:1;min-width:0;background:#12151b;color:#dde2ea;border:1px solid #4a5568;border-radius:6px;
  padding:3px 7px;font-size:calc(11px * var(--magik-fs, 1));font-family:inherit;}
.mgk-presetname:focus,.mgk-presetcatnew:focus{outline:none;border-color:#6f86b8;}
.mgk-presetwarn{flex:1;min-width:0;font-size:calc(10px * var(--magik-fs, 1));color:#e0a94c;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;}
.mgk-presetwrap{position:relative;flex:1 1 0;min-width:0;display:flex;}
.mgk-presetbtn{flex:1 1 0;min-width:0;text-align:left;background:#12151b;color:#c9cfda;border:1px solid #2e3440;border-radius:6px;
  padding:3px 22px 3px 7px;font-size:calc(11px * var(--magik-fs, 1));font-family:inherit;cursor:pointer;position:relative;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.mgk-presetbtn:after{content:"\\25be";position:absolute;right:7px;top:50%;transform:translateY(-50%);color:#6b7484;}
.mgk-presetbtn:hover,.mgk-presetbtn.on,.mgk-presetbtn:focus{border-color:#4a5568;outline:none;}
.mgk-presetmenu{display:none;position:absolute;left:0;right:0;top:100%;margin-top:4px;background:#161a21;border:1px solid #2e3440;
  border-radius:6px;z-index:40;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,.5);}
.mgk-presetmenu.on{display:block;}
.mgk-presetbar{display:flex;gap:5px;align-items:center;padding:6px 7px;border-bottom:1px solid #2e3440;background:#12151b;}
.mgk-presetfilter{flex:1 1 auto;min-width:0;background:#191c22;color:#dde2ea;border:1px solid #2e3440;border-radius:6px;
  padding:4px 7px;font-size:calc(11px * var(--magik-fs, 1));font-family:inherit;}
.mgk-presetrenamerow{display:flex;gap:5px;align-items:center;padding:0 7px;}
.mgk-presetrenamerow:not(:empty){padding:6px 7px;border-bottom:1px solid #2e3440;}
.mgk-presetlist{max-height:200px;overflow:auto;}
.mgk-presethead{padding:5px 8px 2px;color:#6b7484;letter-spacing:.05em;text-transform:uppercase;font-size:calc(9px * var(--magik-fs, 1));
  position:sticky;top:0;background:#161a21;}
.mgk-presetitem{display:flex;align-items:baseline;gap:6px;padding:4px 8px;font-size:calc(11px * var(--magik-fs, 1));color:#c9cfda;
  cursor:pointer;overflow:hidden;white-space:nowrap;}
.mgk-presetitem:hover{background:#232a35;} .mgk-presetitem.on{color:#fff;}
.mgk-presetitemname{flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;}
.mgk-presetitemn{flex:0 0 auto;color:#5c6472;font-size:calc(9px * var(--magik-fs, 1));}
.mgk-presetcatbtn{flex:0 0 auto;background:none;border:0;color:#4a5568;cursor:pointer;padding:0 2px;font-size:calc(10px * var(--magik-fs, 1));}
.mgk-presetitem:hover .mgk-presetcatbtn{color:#8a93a3;} .mgk-presetcatbtn:hover{color:#dde2ea;}
.mgk-presetitem.editing{background:#1d2430;gap:5px;align-items:center;}
.mgk-presetitem.editing .mgk-presetitemname{flex:0 1 auto;max-width:38%;}
.mgk-presetitem.editing .mgk-sel{flex:0 1 150px;min-width:0;}
.mgk-presetitem.editing .mgk-presetcatnew{flex:1 1 90px;min-width:0;}
.mgk-presetempty{padding:8px;color:#6b7484;font-size:calc(11px * var(--magik-fs, 1));}
.mgk-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(12px);opacity:0;pointer-events:none;
  background:#2b3140;border:1px solid #4a5568;color:#fff;font:calc(12px * var(--magik-fs, 1)) system-ui,sans-serif;
  padding:7px 14px;border-radius:7px;transition:opacity .2s,transform .2s;z-index:10200;}
.mgk-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}

/* library */
.mgk-overlay{position:fixed;inset:0;z-index:10050;background:rgba(8,10,14,.62);display:flex;align-items:center;
  justify-content:center;font-family:system-ui,sans-serif;color:#d7dbe2;font-size:calc(12px * var(--magik-fs, 1));}
.mgk-overlay *{box-sizing:border-box;}
.mgk-modal{width:min(1100px,95vw);height:min(760px,92vh);display:flex;flex-direction:column;background:#191c22;
  border:1px solid #303642;border-radius:10px;box-shadow:0 24px 64px rgba(0,0,0,.55);overflow:hidden;}
.mgk-head{display:flex;align-items:center;gap:10px;padding:9px 13px;background:#1e222a;border-bottom:1px solid #2a2f3a;}
.mgk-head strong{font-size:calc(13.5px * var(--magik-fs, 1));font-weight:600;}
.mgk-head small{color:#8a93a3;font-size:calc(11px * var(--magik-fs, 1));}
.mgk-grow{flex:1;}
.mgk-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 13px;border-bottom:1px solid #23272f;background:#171a20;}
.mgk-search{flex:1 1 200px;background:#12151b;border:1px solid #3a4252;border-radius:6px;padding:4px 9px;
  font-size:calc(12px * var(--magik-fs, 1));color:#d7dbe2;font-family:inherit;}
.mgk-seg{display:inline-flex;border:1px solid #3a4252;border-radius:6px;overflow:hidden;}
.mgk-seg button{border:0;border-right:1px solid #3a4252;background:#12151b;color:#8a93a3;padding:3px 9px;
  font-size:calc(11px * var(--magik-fs, 1));cursor:pointer;font-family:inherit;}
.mgk-seg button:last-child{border-right:0;}
.mgk-seg button.on{background:#2b3140;color:#d7dbe2;}
.mgk-sel{background:#12151b;border:1px solid #3a4252;border-radius:6px;padding:3px 6px;
  font-size:calc(11px * var(--magik-fs, 1));color:#d7dbe2;font-family:inherit;}
.mgk-body{display:grid;grid-template-columns:180px minmax(0,1fr);flex:1;min-height:0;}
.mgk-folders{border-right:1px solid #23272f;padding:8px 6px;display:flex;flex-direction:column;gap:1px;background:#16191e;
  overflow:auto;}
.mgk-fh{font-weight:600;font-size:calc(9px * var(--magik-fs, 1));letter-spacing:.07em;text-transform:uppercase;color:#6b7484;padding:4px 8px 6px;}
.mgk-folders button{display:flex;justify-content:space-between;gap:6px;border:0;background:none;color:#8a93a3;text-align:left;
  padding:4px 8px;border-radius:5px;font-size:calc(11.5px * var(--magik-fs, 1));cursor:pointer;font-family:inherit;}
.mgk-folders button:hover{background:#1f232b;}
.mgk-folders button.on{background:#232a38;color:#d7dbe2;}
.mgk-folders button span:last-child{font-variant-numeric:tabular-nums;color:#6b7484;}
.mgk-roots{font-family:ui-monospace,monospace;font-size:calc(9.5px * var(--magik-fs, 1));color:#6b7484;padding:10px 8px 0;
  border-top:1px solid #23272f;margin-top:8px;overflow-wrap:anywhere;}
.mgk-grid{padding:10px;display:grid;grid-template-columns:repeat(auto-fill,minmax(168px,1fr));grid-auto-rows:max-content;gap:9px;align-content:start;overflow:auto;}
.mgk-card{display:flex;flex-direction:column;background:#1d2027;border:1px solid #303642;border-radius:8px;overflow:hidden;}
.mgk-card.instack{border-color:#4d6ea6;}
.mgk-cthumb{width:100%;height:120px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;background:#101217;
  color:#6b7484;font-family:ui-monospace,monospace;font-size:calc(11px * var(--magik-fs, 1));font-weight:600;overflow:hidden;}
.mgk-cthumb img{width:100%;height:100%;object-fit:cover;display:block;}
.mgk-cbody{padding:7px 8px 8px;display:flex;flex-direction:column;gap:5px;flex:0 0 auto;}
.mgk-cname{font-weight:600;font-size:calc(12px * var(--magik-fs, 1));display:flex;gap:6px;align-items:baseline;min-width:0;}
.mgk-cname span:first-child{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.mgk-cfolder{font-family:ui-monospace,monospace;font-size:calc(9.5px * var(--magik-fs, 1));color:#6b7484;margin-left:auto;flex:0 0 auto;}
.mgk-badges{display:flex;flex-wrap:wrap;gap:4px;}
.mgk-b{font-family:ui-monospace,monospace;font-size:calc(9.5px * var(--magik-fs, 1));border:1px solid #3a4252;border-radius:4px;
  padding:0 5px;color:#8a93a3;font-variant-numeric:tabular-nums;}
.mgk-b.pic{color:#e0a94c;border-color:#8a6a2c;} .mgk-b.vid{color:#4cc3e0;border-color:#2c6f81;} .mgk-b.aud{color:#b48ce8;border-color:#5d4a86;}
.mgk-b.pair{color:#d7dbe2;} .mgk-b.warn{color:#e3a64a;border-color:#7a5a2c;}
.mgk-cdesc{font-size:calc(11px * var(--magik-fs, 1));color:#8a93a3;line-height:1.4;flex:1;}
.mgk-cfiles{font-family:ui-monospace,monospace;font-size:calc(9.5px * var(--magik-fs, 1));color:#6b7484;overflow-wrap:anywhere;}
.mgk-status{grid-column:1/-1;color:#8a93a3;padding:24px;text-align:center;}
.mgk-status.err{color:#e07a6a;}
/* library: tabs, inspector, create */
.mgk-tabs{display:inline-flex;border:1px solid #3a4252;border-radius:6px;overflow:hidden;margin-left:8px;}
.mgk-tab{border:0;border-right:1px solid #3a4252;background:#12151b;color:#8a93a3;padding:3px 11px;
  font-size:calc(11px * var(--magik-fs, 1));cursor:pointer;font-family:inherit;}
.mgk-tab:last-child{border-right:0;} .mgk-tab.on{background:#2b3140;color:#d7dbe2;}
.mgk-pane{display:flex;flex-direction:column;flex:1;min-height:0;}
.mgk-pane[hidden]{display:none;}
.mgk-body.withinspector{grid-template-columns:180px minmax(0,1fr) 300px;}
.mgk-card.selected{border-color:#7fa3dd;box-shadow:0 0 0 1px #7fa3dd inset;}
.mgk-card.new{border-color:#3fb2a8;}
.mgk-card{cursor:pointer;}
.mgk-cactions{display:flex;gap:5px;}
.mgk-cactions .mgk-btn{flex:1 1 0;min-width:0;text-align:center;padding:4px 6px;overflow:hidden;text-overflow:ellipsis;}
.mgk-inspector{border-left:1px solid #23272f;background:#16191e;padding:10px;display:flex;flex-direction:column;gap:8px;overflow:auto;}
/* An explicit display beats the hidden attribute, so hide it by hand — or a
   deselected panel wraps into the grid's next row under the folder list. */
.mgk-inspector[hidden]{display:none;}
.mgk-inspector>*{flex:0 0 auto;}
.mgk-ithumb{width:100%;height:150px;flex:0 0 auto;background:#101217;border-radius:6px;display:flex;align-items:center;justify-content:center;
  color:#6b7484;font-family:ui-monospace,monospace;font-size:calc(11px * var(--magik-fs, 1));overflow:hidden;}
.mgk-ithumb img{width:100%;height:100%;object-fit:contain;display:block;}
.mgk-iactions{display:flex;gap:6px;flex-wrap:wrap;} .mgk-iactions .mgk-btn{flex:1;}
.mgk-btn.danger{border-color:#7a4a3a;color:#e0a090;} .mgk-btn.danger:hover{background:#3a2622;}
.mgk-ilabel{display:flex;flex-direction:column;gap:3px;font-size:calc(10px * var(--magik-fs, 1));letter-spacing:.05em;
  text-transform:uppercase;color:#6b7484;font-weight:600;}
.mgk-ilabel input,.mgk-ilabel select,.mgk-ilabel textarea{text-transform:none;letter-spacing:0;font-weight:400;width:100%;flex:0 0 auto;}
.mgk-srcmain .mgk-search,.mgk-inspector .mgk-search{flex:0 0 auto;}
.mgk-ta{background:#12151b;border:1px solid #3a4252;border-radius:6px;padding:4px 8px;color:#d7dbe2;font-family:inherit;
  font-size:calc(12px * var(--magik-fs, 1));resize:vertical;}
.mgk-idetails{display:flex;flex-direction:column;gap:4px;font-size:calc(10.5px * var(--magik-fs, 1));color:#8a93a3;
  border-top:1px solid #23272f;padding-top:8px;}
.mgk-irow{display:grid;grid-template-columns:44px minmax(0,1fr);gap:8px;} .mgk-irow>span:first-child{color:#6b7484;}
.mgk-irow .mgk-cfiles{white-space:pre-wrap;}
.mgk-isection{display:flex;flex-direction:column;gap:6px;border-top:1px solid #23272f;padding-top:8px;}
.mgk-isection .mgk-seg{align-self:flex-start;}
.mgk-isection .mgk-btn{align-self:flex-start;}
.mgk-isection input[type=range]{flex:1;accent-color:#4d6ea6;margin:0;}
.mgk-isection .mgk-inline{width:100%;}
.mgk-isub{font-size:calc(10.5px * var(--magik-fs, 1));}
.mgk-istored{display:flex;flex-direction:column;gap:6px;}
.mgk-iframes{display:grid;grid-template-columns:repeat(auto-fill,minmax(72px,1fr));gap:5px;}
.mgk-iframe{position:relative;aspect-ratio:1;background:#101217;border-radius:5px;overflow:hidden;cursor:zoom-in;}
.mgk-iframe img{width:100%;height:100%;object-fit:contain;display:block;}
.mgk-iframe span{position:absolute;left:3px;bottom:2px;font-size:calc(9px * var(--magik-fs, 1));color:#d7dbe2;
  background:rgba(8,10,14,.7);border-radius:3px;padding:0 4px;}
.mgk-iframe.new{outline:1px dashed #6b8fd6;}
.mgk-iframe .mgk-ftools{position:absolute;right:2px;top:2px;display:none;gap:2px;}
.mgk-iframe:hover .mgk-ftools,.mgk-iframe:focus-within .mgk-ftools{display:flex;}
.mgk-ftools button{background:rgba(8,10,14,.8);color:#d7dbe2;border:1px solid #3a4252;border-radius:3px;
  width:18px;height:18px;line-height:16px;padding:0;font-size:calc(11px * var(--magik-fs, 1));cursor:pointer;}
.mgk-ftools button:hover{background:#343b4c;} .mgk-ftools button.x:hover{background:#5a2a24;color:#fff;}
.mgk-iframe.drag{opacity:.4;} .mgk-iframe.over{outline:2px solid #6b8fd6;}
.mgk-iclip{width:100%;border-radius:6px;background:#101217;display:block;}
.mgk-iaudio{width:100%;height:30px;}
.mgk-err{color:#e07a6a;font-size:calc(11px * var(--magik-fs, 1));}
.mgk-istatus{font-size:calc(11px * var(--magik-fs, 1));color:#8fcf8f;min-height:16px;} .mgk-istatus.err{color:#e07a6a;}
.mgk-inline{display:inline-flex;align-items:center;gap:6px;font-size:calc(11px * var(--magik-fs, 1));color:#8a93a3;}
.mgk-cbar{display:flex;align-items:center;gap:10px;padding:8px 13px;border-bottom:1px solid #23272f;background:#171a20;}
.mgk-createbody{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:12px;padding:10px 13px;flex:1;min-height:0;overflow:auto;}
.mgk-ccol{display:flex;flex-direction:column;gap:8px;min-width:0;}
.mgk-drop{border:1px dashed #3a4252;border-radius:8px;padding:18px;text-align:center;color:#8a93a3;cursor:pointer;}
.mgk-drop.over{border-color:#4d6ea6;background:#1b2130;color:#d7dbe2;}
.mgk-modal{position:relative;}
.mgk-stackmodal{width:min(720px,94vw);height:min(640px,90vh);display:flex;flex-direction:column;background:#191c22;
  border:1px solid #303642;border-radius:10px;box-shadow:0 24px 64px rgba(0,0,0,.55);overflow:hidden;}
.mgk-stackbody{flex:1;min-height:0;display:flex;flex-direction:column;}
.mgk-stackbody .mgk-panel{flex:1;height:auto;min-height:0;padding:10px 12px 12px;border:0;border-radius:0;}
.mgk-modal.dropping::after{content:"Drop to add to Create";position:absolute;inset:6px;z-index:5;pointer-events:none;
  display:flex;align-items:center;justify-content:center;border:2px dashed #4d6ea6;border-radius:8px;
  background:rgba(27,33,48,.82);color:#d7dbe2;font-size:calc(15px * var(--magik-fs, 1));font-weight:600;}
.mgk-sources{display:flex;flex-direction:column;gap:6px;}
.mgk-src{display:grid;grid-template-columns:14px auto 160px minmax(0,1fr) auto;gap:10px;align-items:start;background:#191c22;
  border:1px solid #303642;border-radius:7px;padding:7px 8px;}
.mgk-src.off{opacity:.5;} .mgk-src>input{margin-top:5px;}
.mgk-srcleft{display:flex;flex-direction:column;gap:5px;align-items:stretch;}
.mgk-srcleft .mgk-kind{align-self:flex-start;padding:2px 8px;}
.mgk-srckindrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;}
.mgk-srcpos{font-family:ui-monospace,monospace;font-weight:600;font-size:calc(9.5px * var(--magik-fs, 1));color:#ffb84d;white-space:nowrap;}
.mgk-sprev{position:relative;width:160px;height:100px;background:#101217;border-radius:6px;overflow:hidden;display:flex;
  flex-direction:column;align-items:center;justify-content:center;gap:4px;}
.mgk-sprev img,.mgk-sprev video{width:100%;height:100%;object-fit:contain;display:block;}
.mgk-sprev canvas{width:100%;height:56px;display:block;}
.mgk-sprev canvas[width="320"]{height:100%;}
.mgk-sprev audio{width:100%;height:26px;}
.mgk-sprevtag{position:absolute;right:5px;bottom:4px;font-size:calc(9px * var(--magik-fs, 1));color:#d7dbe2;
  background:rgba(8,10,14,.7);border-radius:4px;padding:1px 5px;pointer-events:none;}
.mgk-srcmain{display:flex;flex-direction:column;gap:4px;min-width:0;}
.mgk-subjrows{display:flex;flex-direction:column;gap:4px;}
.mgk-subjrow{display:flex;align-items:center;gap:6px;min-width:0;}
.mgk-subjrow span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-transform:none;letter-spacing:normal;font-weight:400;font-size:calc(12px * var(--magik-fs, 1));}
.mgk-subjrow .mgk-search{flex:0 0 120px;width:120px;}
.mgk-descfields{display:flex;flex-direction:column;gap:8px;}
.mgk-subjitem{display:flex;flex-direction:column;gap:4px;padding:0 0 6px;border-bottom:1px solid #262b35;}
.mgk-subjitem:last-child{border-bottom:0;padding-bottom:0;}
.mgk-subjitem > .mgk-search{width:100%;box-sizing:border-box;}
.mgk-form{display:flex;flex-direction:column;gap:8px;background:#191c22;border:1px solid #303642;border-radius:8px;padding:10px;}
.mgk-grid2{display:grid;grid-template-columns:1fr 1fr;gap:8px;}
.mgk-note{display:flex;flex-direction:column;gap:6px;background:#12151b;border:1px solid #23272f;border-radius:6px;
  padding:7px 9px;font-size:calc(11px * var(--magik-fs, 1));line-height:1.45;color:#8a93a3;}
.mgk-noterow{opacity:.55;} .mgk-noterow.on{opacity:1;color:#c3c9d3;}
.mgk-notehead{display:flex;justify-content:space-between;gap:8px;margin-bottom:1px;}
.mgk-notehead b{font-weight:600;color:#d7dbe2;} .mgk-notehead i{font-style:normal;color:#8a93a3;} .mgk-notehead span{font-variant-numeric:tabular-nums;color:#7fa3dd;}
.mgk-notefoot{border-top:1px solid #23272f;padding-top:6px;font-size:calc(10.5px * var(--magik-fs, 1));color:#6b7484;}
.mgk-grid2 .mgk-num{width:100%;}
.mgk-crow{display:flex;gap:6px;} .mgk-crow .mgk-btn{flex:1;padding:7px 10px;font-size:calc(12px * var(--magik-fs, 1));}
.mgk-srcbar{display:flex;flex-direction:column;gap:7px;}
.mgk-srcbar .mgk-seg{align-self:flex-start;}
.mgk-srchint{font-size:calc(11px * var(--magik-fs, 1));color:#8a93a3;line-height:1.45;}
.mgk-numhint{display:block;font-size:calc(10px * var(--magik-fs, 1));margin-top:2px;}
.mgk-srchint.warn,.mgk-fitcap.warn{color:#e3a64a;}
.mgk-fitcap{font-size:calc(10.5px * var(--magik-fs, 1));color:#8a93a3;}
.mgk-srcacts{display:flex;gap:6px;margin-top:2px;}
.mgk-subjline{display:flex;flex-direction:column;gap:2px;}
.mgk-subjline .mgk-dim{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:calc(10.5px * var(--magik-fs, 1));}
.mgk-subjsec{display:flex;flex-direction:column;gap:6px;}
.mgk-subjsec .mgk-search{flex:0 0 auto;} .mgk-subjsec .mgk-maskall{align-self:flex-start;}
.mgk-subjctls{display:flex;flex-direction:column;gap:4px;}
.mgk-subjctl{display:flex;align-items:center;gap:6px;font-size:calc(11px * var(--magik-fs, 1));color:#8a93a3;}
.mgk-subjctl input[type=range]{flex:1;min-width:60px;accent-color:#4d6ea6;margin:0;}
.mgk-subjctl .mgk-subjnum{width:calc(48px * var(--magik-fs, 1));flex:0 0 auto;background:#12151b;border:1px solid #3a4252;
  border-radius:4px;color:#d7dbe2;padding:1px 4px;font:inherit;}
.mgk-srcacts .mgk-btn{padding:2px 9px;}
.mgk-src .mgk-grip{align-self:center;}
.mgk-src.dragging{outline:1px dashed #4d6ea6;}
.mgk-src.drop-before{box-shadow:0 -2px 0 #4d6ea6;}
.mgk-srctitle{display:flex;align-items:center;gap:8px;min-width:0;}
.mgk-srctitle b{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.mgk-framechip{font-size:calc(9.5px * var(--magik-fs, 1));border:1px solid #4d6ea6;color:#b9cdef;border-radius:10px;padding:0 7px;flex:0 1 auto;line-height:1.5;}
.mgk-srctitle{flex-wrap:wrap;}
.mgk-sprev{cursor:zoom-in;}
.mgk-peekbig{position:fixed;z-index:10070;background:#1e222a;border:1px solid #3a4252;border-radius:10px;padding:6px;
  box-shadow:0 18px 48px rgba(0,0,0,.6);pointer-events:none;display:flex;flex-direction:column;gap:5px;
  font-family:system-ui,sans-serif;}
.mgk-peekstage{width:440px;height:330px;max-width:60vw;max-height:60vh;background:#101217;border-radius:6px;overflow:hidden;
  display:flex;align-items:center;justify-content:center;}
.mgk-peekcanvas,.mgk-peekvideo{width:100%;height:100%;object-fit:contain;display:block;}
.mgk-peekcap{font-size:calc(11px * var(--magik-fs, 1));color:#c3c9d3;padding:0 2px;max-width:440px;}
.mgk-budgetline{font-size:calc(11px * var(--magik-fs, 1));color:#8a93a3;line-height:1.45;font-variant-numeric:tabular-nums;}
.mgk-budgetline.over{color:#e3a64a;}
.mgk-jobs{display:flex;flex-direction:column;gap:6px;}
.mgk-job{background:#191c22;border:1px solid #303642;border-radius:7px;padding:6px 9px;font-size:calc(11px * var(--magik-fs, 1));}
.mgk-job.done{border-color:#2e6b5f;} .mgk-job.error{border-color:#7a4a3a;} .mgk-job.error .mgk-dim{color:#e07a6a;}
.mgk-jobhead{display:flex;justify-content:space-between;gap:8px;}
.mgk-bar2{height:4px;background:#12151b;border-radius:2px;margin-top:5px;overflow:hidden;}
.mgk-bar2>div{height:100%;background:#4d6ea6;transition:width .2s;}
`;

function injectCSS() {
  if (document.getElementById("mgk-css")) return;
  document.head.append(el("style", { id: "mgk-css", textContent: CSS }));
}

/* ------------------------------------------------------ the panel */

/** Give every pick a uid no other pick on the page has. Saved picks keep
 *  theirs; one that has none, or repeats another's (a workflow edited by
 *  hand, a pick pasted in), gets the next number. */
function fixUids(picks) {
  StackPanel.seq = Math.max(StackPanel.seq, ...picks.map((p) => +p.uid || 0));
  const seen = new Set();
  let changed = false;
  for (const p of picks) {
    if (!p || typeof p !== "object") continue;
    if (p.uid == null || seen.has(p.uid)) { p.uid = ++StackPanel.seq; changed = true; }
    seen.add(p.uid);
  }
  return changed;
}

class StackPanel {
  constructor(node) {
    this.node = node;
    const v = STACK_VARIANTS[node.type] || STACK_VARIANTS.MagikRefModStack;
    this.slots = v.slots;
    this.cols = v.cols;
    this.state = readStack(node);
    const renumbered = fixUids(this.state.picks);
    injectCSS();
    this.root = el("div", { class: "mgk-panel" });
    this.dragUid = null;
    this.presets = [];
    this.presetCats = [];
    this.presetName = "";
    this.presetSnapshot = null;
    this.presetPrompt = null;      // "save" | "delete" while confirming inline
    this._catFilter = "";
    this._catRename = false;
    this._catEdit = null;
    // Menus the panel owns close on a click anywhere else in it.
    this.root.addEventListener("mousedown", (e) => {
      if (!e.target.closest(".mgk-scalewrap")) this.closeScaleMenu();
      if (!e.target.closest(".mgk-presetwrap")) this.closePresetMenu();
      if (!e.target.closest(".mgk-popmenu, .mgk-popanchor")) this.closePop();
    });
    this.root.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      const t = e.target;
      if (t && (t.tagName === "BUTTON" || t.closest("label.mgk-sw") || t.closest("[role='button']")
                || (t.tagName === "INPUT" && /^(checkbox|radio)$/i.test(t.type || "")))) e.preventDefault();
    }, true);
    this.root.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      const t = e.target;
      if (!t || t === this.root) return;
      if (t.isContentEditable || t.tagName === "TEXTAREA" || t.tagName === "SELECT"
          || (t.tagName === "INPUT" && !/^(checkbox|radio|button|range)$/i.test(t.type || ""))) return;
      if ((e.key === "Enter" || e.key === " ") && (t.tagName === "BUTTON"
          || (t.tagName === "INPUT" && /^(checkbox|radio|button)$/i.test(t.type || "")))) return;
      const cv = app.canvas?.canvas;
      if (!cv) return;
      e.preventDefault();
      e.stopPropagation();
      cv.dispatchEvent(new KeyboardEvent("keydown", {
        key: e.key, code: e.code, bubbles: true, cancelable: true,
        ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey, altKey: e.altKey,
      }));
    });
    // A press anywhere outside the panel — the canvas included, which
    // never bubbles to the panel — closes every menu it owns.
    this._outside = (e) => {
      if (this.root.contains(e.target)) return;
      this.closePop(); this.closeScaleMenu(); this.closePresetMenu();
    };
    window.addEventListener("pointerdown", this._outside, true);
    applyStackText(this, loadScale(STACK_SCALE_KEY, "node").text);
    StackPanel.all.add(this);
    if (renumbered) this.write();
    this.render();
    this.refreshPresets();
  }

  /** Drop the panel's global listeners and registry entry. */
  destroy() {
    this.closePop();
    window.removeEventListener("pointerdown", this._outside, true);
    StackPanel.all.delete(this);
  }

  widget() { return this.node.widgets?.find((w) => w.name === "stack_state"); }

  write() {
    const w = this.widget();
    if (w) w.value = JSON.stringify(this.state);
    try { this.node.setDirtyCanvas?.(true, true); app.graph?.setDirtyCanvas?.(true, true); } catch (e) { /* Vue */ }
    // A stack further down the chain numbers its labels after ours, and a
    // second panel on this node (the modal) shows the same picks.
    for (const p of StackPanel.all) {
      if (p === this || !p.root.isConnected) continue;
      if (p.node === this.node) p.reload(); else p.render();
    }
  }

  reload() {
    this.state = readStack(this.node);
    fixUids(this.state.picks);
    this.render();
  }

  /** Add a library item. Both channels start at weight 1. */
  add(item) {
    if (this.state.picks.length >= this.slots) {
      toast(`All ${this.slots} slots are full — remove a RefMod first`, 4000);
      return;
    }
    const chan = (c) => c ? { file: c.file, kind: c.kind, tokens: c.tokens || 0,
      seconds: c.seconds, mode: "weight", w: 1, s: 1, c: 1,
      embedded_audio_ignored: !!c.embedded_audio_ignored } : undefined;
    const p = { uid: ++StackPanel.seq, name: item.name, label: item.label || item.name,
      on: true, preview: item.preview || null };
    if (item.visual) p.visual = chan(item.visual);
    if (item.audio) p.audio = chan(item.audio);
    this.state.picks.push(p);
    this.write(); this.render();
    toast(`Added ${p.label} to the stack`);
  }

  /** Re-sync cached kinds, costs and previews with a fresh library scan. */
  refreshFrom(items) {
    const byFile = new Map();
    for (const it of items) for (const k of ["visual", "audio"]) if (it[k]) byFile.set(it[k].file, { it, ch: it[k] });
    for (const p of this.state.picks) {
      p.missing = [];
      for (const k of ["visual", "audio"]) {
        const ch = p[k]; if (!ch) continue;
        const hit = byFile.get(ch.file);
        if (!hit) { p.missing.push(ch.file); continue; }
        ch.kind = hit.ch.kind; ch.tokens = hit.ch.tokens || 0; ch.seconds = hit.ch.seconds;
        ch.embedded_audio_ignored = !!hit.ch.embedded_audio_ignored;
        p.preview = hit.it.preview || null;
      }
      if (!p.missing.length) delete p.missing;
    }
    this.write(); this.render();
  }

  /* ---- the chain: stacks wired before and after this one */

  chain() { return chainOf(this.node); }

  /** Every entry Text Encode will see, numbered in send order: upstream
   *  stacks (from = their position in the chain), then this node's own picks
   *  (from = 0). */
  allGroups(chain = this.chain(), start = { image: 0, video: 0, audio: 0 }) {
    const entries = [];
    chain.up.forEach((st, i) => {
      for (const e of deriveEntries(readStack(st).picks)) entries.push({ ...e, from: i + 1 });
    });
    for (const e of deriveEntries(this.state.picks)) entries.push({ ...e, from: 0 });
    return labelGroups(entries).map((g) => ({ ...g, nums: g.nums.map((n) => n + start[g.kind]) }));
  }

  groups() { return this.allGroups().filter((g) => g.from === 0); }

  /* ---- render */

  render() {
    const { picks, budget } = this.state;
    const chain = this.chain();
    const start = { image: 0, video: 0, audio: 0 };
    const all = this.allGroups(chain, start);
    const own = all.filter((g) => g.from === 0);
    const tokens = own.reduce((n, g) => n + g.strengths.length * g.tokens, 0);
    this.closePop();

    // A re-render swaps the whole grid, which would throw a scrolled grid
    // back to the top and drop focus from the control being used — so put
    // both back where they were.
    const grid0 = this.root.querySelector(".mgk-slots");
    const scrolled = grid0 ? grid0.scrollTop : 0;
    const focused = document.activeElement, focusSlot = focused && focused.closest ? focused.closest(".mgk-slot") : null;
    const focusKey = focusSlot && this.root.contains(focusSlot) ? {
      uid: focusSlot.dataset.uid, ch: focused.closest(".mgk-chrow")?.dataset.ch || "",
      sel: `${focused.tagName.toLowerCase()}${focused.className ? "." + String(focused.className).trim().split(/\s+/).join(".") : ""}` +
        (focused.type ? `[type="${focused.type}"]` : ""),
      title: focused.title || "" } : null;

    const cards = [];
    for (let i = 0; i < this.slots; i++) cards.push(i < picks.length ? this.card(picks[i], i, own) : this.emptySlot(i));

    setChildren(this.root,
      this.toolbar(picks, tokens, budget, chain),
      this.presetRow(),
      el("div", { class: "mgk-slots",
        style: { gridTemplateColumns: `repeat(${this.cols}, minmax(0, 1fr))` } }, cards),
      this.foot(all, chain, tokens, budget));

    const grid = this.root.querySelector(".mgk-slots");
    if (grid && scrolled) grid.scrollTop = scrolled;
    if (focusKey) {
      const slot = this.root.querySelector(`.mgk-slot[data-uid="${focusKey.uid}"]`);
      const scope = focusKey.ch ? slot?.querySelector(`.mgk-chrow[data-ch="${focusKey.ch}"]`) : slot;
      let again = null;
      try {
        const cands = scope ? [...scope.querySelectorAll(focusKey.sel)] : [];
        again = cands.find((c) => (c.title || "") === focusKey.title) || cands[0] || null;
      } catch (e) { again = null; }
      if (again) again.focus({ preventScroll: true });
    }
  }

  toolbar(picks, tokens, budget, chain) {
    const pos = chain.up.length + 1, total = chain.up.length + 1 + chain.down.length;
    const over = budget > 0 && tokens > budget;
    return el("div", { class: "mgk-toolbar" },
      el("button", { class: "mgk-btn primary", onclick: () => openLibrary(this) }, "Browse library…"),
      el("button", { class: "mgk-btn", title: "Make a RefMod from a picture, clip or voice",
        onclick: () => openLibrary(this, { tab: "create" }) }, "Create…"),
      el("button", { class: "mgk-btn", title: "Re-read the RefMod folder", onclick: () => this.refresh() }, "Refresh"),
      el("span", { class: "mgk-grow" }),
      el("span", { class: "mgk-count", title: "RefMods in this node's slots" }, `${picks.length} / ${this.slots}`),
      el("span", { class: "mgk-count" + (over ? " over" : ""),
        title: over ? `Over the ${fmt(budget)}-token limit` : "Reference tokens this node adds, copies included" },
        `${fmt(tokens)} tok`),
      total > 1 ? el("span", { class: "mgk-count mgk-chainpos",
        title: `${chain.up.length} stack${chain.up.length === 1 ? "" : "s"} wired before this one, ` +
          `${chain.down.length} after. Labels number through the whole chain.` }, `stack ${pos} / ${total}`) : null,
      this.scaleControl(),
      el("button", { class: "mgk-btn mgk-sm mgk-popanchor", title: "Token limit", "aria-label": "More settings",
        onclick: (e) => { e.stopPropagation(); this.settingsMenu(e.currentTarget); } }, "⋯"));
  }

  emptySlot(i) {
    return el("div", { class: "mgk-slot empty", role: "button", tabindex: 0,
      title: "Add a RefMod from the library",
      onclick: () => openLibrary(this),
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openLibrary(this); } } },
      `refmod ${i + 1}`);
  }

  card(p, i, groups) {
    const chans = [];
    for (const key of ["visual", "audio"]) {
      if (!p[key]) continue;
      chans.push(this.channelRow(p, key, groups.find((x) => x.uid === p.uid && x.key === key)));
    }
    const files = [p.visual?.file, p.audio?.file].filter(Boolean).map((f) => f.split("/").pop()).join(" + ");
    const folder = (p.name || "").includes("/") ? p.name.slice(0, p.name.lastIndexOf("/")) + "/" : "";
    const thumb = p.preview
      ? el("img", { class: "mgk-sthumb", src: previewURL(p.preview), alt: "", draggable: false })
      : el("div", { class: "mgk-sthumb" }, KIND[p.visual?.kind || "audio"]?.short || "REF");
    const kindCls = p.visual ? (KIND[p.visual.kind] || KIND.image).cls : "aud";
    // Thumbnail and name are a way into the library: the same RefMod, open
    // on its details pane.
    const details = (e) => {
      e.stopPropagation();
      if (Date.now() - (this.dragEnded || 0) < 300) return;      // that click ended a drag
      openLibrary(this, { select: p.name });
    };
    const opens = (node, title) => {
      node.classList.add("mgk-open");
      node.setAttribute("title", title);
      node.setAttribute("role", "button");
      node.tabIndex = 0;
      node.addEventListener("click", details);
      node.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); details(e); } });
      return node;
    };
    const nameBlock = el("div", { class: "mgk-slotname" },
      el("span", { class: "mgk-name" }, p.label || p.name),
      el("span", { class: "mgk-path", title: `${folder}${files}` }, `${folder}${files}`));
    const openTip = p.missing ? `Not found on disk: ${p.missing.join(", ")} — look for it in the library`
      : `Open ${p.label || p.name} in the library`;
    opens(thumb, openTip); opens(nameBlock, openTip);
    const card = el("div", { class: `mgk-slot ${kindCls}` + (p.on === false ? " off" : "") + (p.missing ? " missing" : ""),
      dataset: { uid: String(p.uid) }, title: p.missing ? `Not found on disk: ${p.missing.join(", ")}` : null },
      el("div", { class: "mgk-slothead" },
        el("button", { class: "mgk-grip", title: "Drag to reorder (or arrow keys)",
          onkeydown: (e) => this.keyMove(e, p) }, "⠇"),
        thumb,
        nameBlock,
        el("label", { class: "mgk-sw", title: p.on === false ? "Off: sends nothing" : "On",
          onmousedown: (e) => { if (e.button === 0) e.preventDefault(); } },
          el("input", { type: "checkbox", checked: p.on !== false,
            onmousedown: (e) => { if (e.button === 0) { e.preventDefault(); this._swPointer = true; } },
            onchange: (e) => {
              p.on = e.target.checked; this.write(); this.render();
              if (this._swPointer) {
                this._swPointer = false;
                document.activeElement?.blur?.();
                app.canvas?.canvas?.focus?.();
              }
            } }),
          el("span")),
        el("button", { class: "mgk-more mgk-popanchor",
          title: `RefMod ${i + 1} of ${this.state.picks.length} in this stack · strength and copies, details`,
          "aria-label": `Options for ${p.label || p.name}, RefMod ${i + 1} of ${this.state.picks.length}`,
          onclick: (e) => { e.stopPropagation(); this.cardMenu(e.currentTarget, p); } },
          el("span", { class: "mgk-pos" }, `${i + 1}/${this.state.picks.length}`),
          el("span", { class: "mgk-dots" }, "⋯")),
        el("button", { class: "mgk-x", title: "Remove", onclick: () => {
          this.state.picks = this.state.picks.filter((x) => x !== p); this.write(); this.render();
        } }, "×")),
      chans);
    this.reorderable(card, p);
    return card;
  }

  /** Reorder by pointer rather than by HTML5 drag: the panel lives in a
   *  canvas widget, where a native drag starts but its drop never arrives,
   *  and this works with a pen or a finger too. The handle, the thumbnail
   *  and the name all grab the card; the drag only begins once the pointer
   *  has moved a few pixels, so a plain click still opens the library.
   *  Drop it on another card to take that place, or on an empty slot to go
   *  last; Escape puts it back. */
  reorderable(card, p) {
    const grabbable = ".mgk-grip, .mgk-sthumb, .mgk-slotname";
    card.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !e.target.closest(grabbable)) return;
      const x0 = e.clientX, y0 = e.clientY;
      const grid = card.parentElement;
      let live = false, over = null;
      const clear = () => grid?.querySelectorAll(".mgk-slot.dropinto").forEach((c) => c.classList.remove("dropinto"));
      const move = (ev) => {
        if (!live) {
          if (Math.abs(ev.clientX - x0) + Math.abs(ev.clientY - y0) < 5) return;
          live = true;
          card.classList.add("dragging");
          this.root.classList.add("mgk-dragging");
          card.setPointerCapture?.(e.pointerId);
        }
        ev.preventDefault();
        // Walking off either end of a scrolling grid pulls it along.
        if (grid) {
          const r = grid.getBoundingClientRect();
          if (ev.clientY < r.top + 24) grid.scrollTop -= 14;
          else if (ev.clientY > r.bottom - 24) grid.scrollTop += 14;
        }
        clear();
        const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".mgk-slot");
        over = under && under !== card && grid?.contains(under) ? under : null;
        if (over) over.classList.add("dropinto");
      };
      const finish = (drop) => {
        window.removeEventListener("pointermove", move, true);
        window.removeEventListener("pointerup", up, true);
        window.removeEventListener("pointercancel", cancel, true);
        window.removeEventListener("keydown", key, true);
        if (!live) return;
        card.classList.remove("dragging");
        this.root.classList.remove("mgk-dragging");
        clear();
        this.dragEnded = Date.now();          // the click that follows isn't a click
        const from = this.state.picks.indexOf(p);
        let to = -1;
        if (drop && over) to = over.classList.contains("empty")
          ? this.state.picks.length - 1
          : this.state.picks.findIndex((x) => String(x.uid) === over.dataset.uid);
        if (drop && from >= 0 && to >= 0 && to !== from) {
          this.state.picks.splice(to, 0, this.state.picks.splice(from, 1)[0]);
          this.write();
        }
        this.render();
      };
      const up = () => finish(true);
      const cancel = () => finish(false);
      const key = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); finish(false); } };
      window.addEventListener("pointermove", move, true);
      window.addEventListener("pointerup", up, true);
      window.addEventListener("pointercancel", cancel, true);
      window.addEventListener("keydown", key, true);
    });
  }

  keyMove(e, p) {
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    const i = this.state.picks.indexOf(p);
    const j = i + (e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 1);
    if (j < 0 || j >= this.state.picks.length) return;
    [this.state.picks[i], this.state.picks[j]] = [this.state.picks[j], this.state.picks[i]];
    this.write(); this.render();
    this.root.querySelector(`.mgk-slot[data-uid="${p.uid}"] .mgk-grip`)?.focus();
  }

  /** One channel of a card: kind, the label it gets, and its weight. */
  channelRow(p, key, g) {
    const ch = p[key];
    const k = KIND[ch.kind] || KIND.image;
    const upd = () => { this.write(); this.render(); };
    const tag = el("span", { class: "mgk-chtag", dataset: { uid: String(p.uid), ch: key } });
    this.fillTag(tag, p, key, g);
    let ctl;
    if (ch.mode === "sc") {
      ctl = el("span", { class: "mgk-ctl" },
        el("input", { class: "mgk-num sm", type: "number", min: 0, max: 1, step: 0.05,
          value: Number(ch.s ?? 1).toFixed(2), title: "Strength",
          onchange: (e) => { ch.s = clamp(parseFloat(e.target.value) || 0, 0, 1); upd(); } }),
        el("span", { class: "mgk-dim" }, "×"),
        el("input", { class: "mgk-num sm", type: "number", min: 1, max: MAX_COPIES, step: 1,
          value: ch.c ?? 1, title: "Copies",
          onchange: (e) => { ch.c = clamp(Math.round(parseFloat(e.target.value) || 1), 1, MAX_COPIES); upd(); } }));
    } else {
      const num = el("input", { class: "mgk-num", type: "number", min: 0, max: MAX_WEIGHT, step: 0.05,
        value: Number(ch.w ?? 1).toFixed(2), title: "Weight: up to 1 is strength, above 1 adds copies" });
      const range = el("input", { type: "range", min: 0, max: MAX_WEIGHT, step: 0.05, value: ch.w ?? 1,
        title: "Weight: up to 1 is strength, above 1 adds copies" });
      const set = (v, commit) => {
        ch.w = clamp(parseFloat(v) || 0, 0, MAX_WEIGHT);
        num.value = ch.w.toFixed(2); range.value = ch.w;
        this.write();
        if (commit) this.render(); else this.paintTags();
      };
      range.addEventListener("input", (e) => set(e.target.value, false));
      range.addEventListener("change", (e) => set(e.target.value, true));
      num.addEventListener("change", (e) => set(e.target.value, true));
      ctl = el("span", { class: "mgk-ctl" }, range, num);
    }
    return el("div", { class: `mgk-chrow ${key === "audio" ? "aud" : k.cls}`, dataset: { ch: key } },
      el("button", { class: `mgk-kind ${k.cls}` + (p.names === false ? " off" : ""), type: "button",
        title: p.names === false ? "Off: this card's name stays out of the Names output"
                                 : "On: this card's name goes to the Names output - click to hide it",
        onclick: (e) => { e.stopPropagation(); p.names = p.names === false; this.write(); this.render(); } },
        key === "audio" ? "AUD" : k.short),
      tag, ctl);
  }

  fillTag(tag, p, key, g) {
    const ch = p[key];
    const on = p.on !== false && g && g.nums.length;
    tag.className = "mgk-chtag" + (on ? ` mgk-tag ${KIND[g.kind].cls}` : " mgk-dim");
    tag.textContent = on ? rangeText(g) : (p.on === false ? "off" : "skipped");
    tag.title = (p.on === false ? "Row off: sends nothing" : readout(g, ch)) +
      (ch.embedded_audio_ignored ? " · embedded audio ignored" : "");
  }

  /** Live slider drag: refresh the labels without a full re-render (which
   *  would drop the slider mid-drag). */
  paintTags() {
    const groups = this.groups();
    this.root.querySelectorAll(".mgk-chtag").forEach((t) => {
      const p = this.state.picks.find((x) => String(x.uid) === t.dataset.uid);
      if (!p) return;
      this.fillTag(t, p, t.dataset.ch, groups.find((x) => x.uid === p.uid && x.key === t.dataset.ch));
    });
  }

  foot(all, chain, tokens, budget) {
    const live = all.filter((g) => g.nums.length);
    const own = new Set(this.state.picks.map((p) => p.uid));
    const item = (g) => {
      const pick = g.from === 0 ? this.state.picks.find((p) => p.uid === g.uid) : null;
      return el("span", { class: "mgk-lab" + (g.from ? " up" : ""),
        title: g.from ? `From stack ${g.from} in the chain` : "" },
        el("span", { class: `mgk-tag ${KIND[g.kind].cls}` }, rangeText(g)), ` ${g.name}`,
        g.key === "audio" && (pick ? pick.visual : true) && g.kind === "audio" && pick?.visual ? " (voice)" : "",
        g.nums.length > 1 ? el("span", { class: "mgk-dim" }, ` ·${g.nums.length - 1} ${g.nums.length === 2 ? "copy" : "copies"}`) : null,
        g.from ? el("span", { class: "mgk-dim" }, ` (stack ${g.from})`) : null);
    };
    return el("div", { class: "mgk-foot" },
      el("div", { class: "mgk-labels" },
        el("div", { class: "lh" }, "Labels Text Encode will assign" + (chain.up.length ? " · upstream first" : "")),
        live.length ? el("div", { class: "mgk-lablist" }, live.map(item))
          : el("div", { class: "mgk-dim" }, chain.partial ? "Entries from another pack come first; only this node's are shown."
                                                       : "Nothing is being sent.")),
      budget > 0 && tokens > budget
        ? el("div", { class: "mgk-over" }, `⚠ ${fmt(tokens)} tokens is over the ${fmt(budget)} limit — the queue will refuse this bundle.`)
        : null);
  }

  /* ---- popovers: card options and the token limit */

  closePop() {
    this._pop?.remove(); this._pop = null; this._popAnchor = null;
    if (this._popDoc) { document.removeEventListener("mousedown", this._popDoc, true); this._popDoc = null; }
  }

  /** A popover anchored under (or above, near the bottom) an element in the
   *  panel. Clicking the same anchor again closes it. */
  openPop(anchor, body) {
    if (this._pop && this._popAnchor === anchor) { this.closePop(); return null; }
    this.closePop();
    this._popAnchor = anchor;
    const pop = el("div", { class: "mgk-popmenu", onmousedown: (e) => e.stopPropagation() }, ...[].concat(body).flat(Infinity));
    this.root.append(pop);
    const rr = this.root.getBoundingClientRect(), ar = anchor.getBoundingClientRect();
    const scale = rr.width / (this.root.offsetWidth || rr.width) || 1;
    const left = Math.max(4, Math.min((ar.left - rr.left) / scale, this.root.offsetWidth - pop.offsetWidth - 4));
    let top = (ar.bottom - rr.top) / scale + 4;
    if (top + pop.offsetHeight > this.root.offsetHeight - 4) top = Math.max(4, (ar.top - rr.top) / scale - pop.offsetHeight - 4);
    pop.style.left = `${left}px`; pop.style.top = `${top}px`;
    this._popDoc = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) this.closePop(); };
    document.addEventListener("mousedown", this._popDoc, true);
    this._pop = pop;
    return pop;
  }

  cardMenu(anchor, p) {
    const groups = this.groups();
    const rows = [];
    for (const key of ["visual", "audio"]) {
      const ch = p[key]; if (!ch) continue;
      const g = groups.find((x) => x.uid === p.uid && x.key === key);
      const mode = (sc) => {
        if (sc && ch.mode !== "sc") {
          const e2 = expandWeight(ch.w ?? 1); ch.s = e2.length ? Math.min(1, e2[0]) : 1; ch.c = Math.max(1, e2.length); ch.mode = "sc";
        } else if (!sc && ch.mode === "sc") { ch.w = +((ch.s ?? 1) * (ch.c ?? 1)).toFixed(2); ch.mode = "weight"; }
        this.write(); this.render();
      };
      rows.push(el("div", { class: "mgk-poprow" },
        el("span", { class: `mgk-kind ${(KIND[ch.kind] || KIND.image).cls}` }, key === "audio" ? "AUD" : (KIND[ch.kind] || KIND.image).short),
        el("span", { class: "mgk-popread" }, p.on === false ? "off · sends nothing" : readout(g, ch)),
        el("span", { class: "mgk-mode" },
          el("button", { class: ch.mode !== "sc" ? "on" : "", title: "One weight: up to 1 is strength, above 1 adds copies",
            onclick: () => mode(false) }, "Weight"),
          el("button", { class: ch.mode === "sc" ? "on" : "", title: "Strength × copies", onclick: () => mode(true) }, "S × C"))));
      if (ch.embedded_audio_ignored) rows.push(el("div", { class: "mgk-warn" },
        "This file carries audio inside the visual file (fork format); only the visual latent is read."));
    }
    if (p.missing) rows.push(el("div", { class: "mgk-warn" }, `⚠ Not found on disk: ${p.missing.join(", ")}`));
    this.openPop(anchor, [el("div", { class: "mgk-pophead" }, p.label || p.name), rows]);
  }

  settingsMenu(anchor) {
    const budget = this.state.budget;
    const input = el("input", { class: "mgk-num", type: "number", min: 0, step: 256, value: budget,
      onchange: (e) => { this.state.budget = Math.max(0, parseInt(e.target.value, 10) || 0); this.write(); this.render(); } });
    this.openPop(anchor, [
      el("div", { class: "mgk-pophead" }, "Token limit"),
      el("label", { class: "mgk-poprow" }, el("span", {}, "max_total_tokens"), input, el("span", { class: "mgk-dim" }, "0 = no limit")),
      el("div", { class: "mgk-dim mgk-popnote" }, "The queue refuses a bundle over this many reference tokens, copies included.")]);
  }

  /* ---- node and text size, remembered per user */

  scaleControl() {
    const prefs = this.scalePrefs || (this.scalePrefs = loadScale(STACK_SCALE_KEY, "node"));
    const menu = sizeMenu(prefs, "node", "Node size", "Remembered for new nodes. Adding RefMods never resizes the node.",
      (n, t) => {
        saveScale(STACK_SCALE_KEY, prefs);
        applyStackText(this, t);
        applyStackSize(this.node, n);        // last: this moves the popover
      });
    const btn = el("button", { class: "mgk-btn mgk-sm", title: "Node and text size",
      onclick: (e) => { e.stopPropagation(); const open = menu.classList.toggle("on"); btn.classList.toggle("on", open); } },
      "⤡ Size");
    this._scaleMenu = menu; this._scaleBtn = btn;
    return el("span", { class: "mgk-scalewrap" }, btn, menu);
  }

  closeScaleMenu() { this._scaleMenu?.classList.remove("on"); this._scaleBtn?.classList.remove("on"); }

  /* ---- presets: a saved stack, picks with their weights and switches */

  get presetDrifted() { return !!this.presetName && this.presetSnapshot !== picksKey(this.state.picks); }

  async refreshPresets({ keepOpen = false } = {}) {
    try {
      const data = await refmodPresetApi("");
      this.presets = (data.presets || []).map((p) => typeof p === "string" ? { name: p, category: "" } : p);
      this.presetCats = data.categories || [];
      if (!this.root.isConnected) return;
      this.render();
      if (keepOpen) {
        this._presetMenu?.classList.add("on"); this._presetBtn?.classList.add("on");
        this._presetMenu?.querySelector(".mgk-presetfilter")?.focus();
      }
    } catch (e) { /* routes unavailable; the row stays empty */ }
  }

  /** A preset saved, deleted or filed on one panel shows on every panel. */
  static async refreshAllPresets(except) {
    for (const p of StackPanel.all) if (p !== except && p.root.isConnected) await p.refreshPresets();
  }

  async savePreset(name, category) {
    if (!this.state.picks.length) { toast("Nothing in the stack to save.", 3000); return; }
    if (!name) { toast("Give the preset a name.", 3000); return; }
    try {
      const body = { name, picks: this.state.picks };
      if (category !== undefined) body.category = category;
      const res = await refmodPresetApi("/save", body);
      this.presetName = res.name;
      this.presetSnapshot = picksKey(this.state.picks);
      this.presetPrompt = null;
      toast(`Saved "${res.name}" (${res.count} RefMod${res.count === 1 ? "" : "s"})`);
      await this.refreshPresets();
      StackPanel.refreshAllPresets(this);
    } catch (err) { toast(`Save failed: ${err.message}`, 5000); }
  }

  async loadPreset(name) {
    if (!name) return;
    try {
      const res = await refmodPresetApi("/load", { name });
      const picks = (res.picks || []).slice(0, this.slots).map((p) => ({ ...p, uid: ++StackPanel.seq, on: p.on !== false }));
      this.state.picks = picks;
      this.presetName = res.name;
      this.presetSnapshot = picksKey(picks);
      this.closePresetMenu();
      this.write(); this.render();
      if (res.missing?.length) toast(`Loaded "${res.name}" — ${res.missing.length} file(s) are no longer on disk: ${res.missing.join(", ")}`, 6000);
      else toast(`Loaded "${res.name}"`);
    } catch (err) { toast(`Load failed: ${err.message}`, 5000); }
  }

  async deletePreset() {
    try {
      const res = await refmodPresetApi("/delete", { name: this.presetName });
      toast(`Deleted "${res.deleted}"`);
      this.presetName = ""; this.presetSnapshot = null; this.presetPrompt = null;
      await this.refreshPresets();
      StackPanel.refreshAllPresets(this);
    } catch (err) { toast(`Delete failed: ${err.message}`, 5000); }
  }

  closePresetMenu() {
    this._catEdit = null;
    this._presetMenu?.classList.remove("on");
    this._presetBtn?.classList.remove("on");
  }

  presetRow() {
    if (this.presetPrompt === "save") {
      const input = el("input", { type: "text", class: "mgk-presetname", placeholder: "Preset name",
        value: this.presetName || `stack ${new Date().toISOString().slice(0, 10)}` });
      const known = [...(this.presetCats || [])];
      const current = (this.presets.find((p) => p.name === this.presetName) || {}).category || "";
      if (current && !known.includes(current)) known.unshift(current);
      const catNew = el("input", { type: "text", class: "mgk-presetcatnew", placeholder: "new category", style: { display: "none" } });
      const cat = el("select", { class: "mgk-sel", onchange: () => {
        const isNew = cat.value === "\u0000new"; catNew.style.display = isNew ? "" : "none"; if (isNew) catNew.focus(); } },
        el("option", { value: "" }, "no category"),
        known.map((c) => el("option", { value: c, selected: c === current }, c)),
        el("option", { value: "\u0000new" }, "(new category…)"));
      cat.value = current;
      const categoryValue = () => cat.value === "\u0000new" ? catNew.value.trim() : cat.value;
      const go = () => this.savePreset(input.value.trim(), categoryValue());
      const keys = (e) => { if (e.key === "Enter") go(); if (e.key === "Escape") { this.presetPrompt = null; this.render(); } };
      input.addEventListener("keydown", keys); catNew.addEventListener("keydown", keys);
      setTimeout(() => { input.focus(); input.select(); }, 0);
      return el("div", { class: "mgk-presetrow" }, el("span", { class: "mgk-presetlbl" }, "save as"), input, cat, catNew,
        el("button", { class: "mgk-btn mgk-sm", onclick: go }, "Save"),
        el("button", { class: "mgk-btn mgk-sm", onclick: () => { this.presetPrompt = null; this.render(); } }, "Cancel"));
    }
    if (this.presetPrompt === "delete") {
      return el("div", { class: "mgk-presetrow" },
        el("span", { class: "mgk-presetwarn" }, `Delete "${this.presetName}"? Your RefMod files are not removed.`),
        el("button", { class: "mgk-btn mgk-sm danger", onclick: () => this.deletePreset() }, "Delete"),
        el("button", { class: "mgk-btn mgk-sm", onclick: () => { this.presetPrompt = null; this.render(); } }, "Cancel"));
    }
    return el("div", { class: "mgk-presetrow" },
      el("span", { class: "mgk-presetlbl" }, "preset"),
      this.presetPicker(),
      el("button", { class: "mgk-btn mgk-sm", title: "Save this stack, with its weights, under a name",
        onclick: () => { this.presetPrompt = "save"; this.render(); } }, "Save"),
      el("button", { class: "mgk-btn mgk-sm", title: "Delete the selected preset",
        onclick: () => { if (!this.presetName) toast("Pick a preset first.", 3000); else { this.presetPrompt = "delete"; this.render(); } } }, "Delete"));
  }

  /** The pack's own picker: search, categories,
   *  rename or clear a category, file a preset from its row. */
  presetPicker() {
    const list = el("div", { class: "mgk-presetlist" });
    const stop = (e) => e.stopPropagation();
    const filter = el("input", { type: "text", class: "mgk-presetfilter", placeholder: "Search presets",
      onmousedown: stop, onclick: stop,
      onkeydown: (e) => { if (e.key === "Escape") this.closePresetMenu(); e.stopPropagation(); },
      oninput: () => paint() });
    const catSel = el("select", { class: "mgk-sel", title: "Show one category", onmousedown: stop, onclick: stop,
      onchange: () => { this._catFilter = catSel.value; this._catRename = false; paint(); } });
    const catBtn = el("button", { class: "mgk-btn mgk-sm", title: "Rename or clear the selected category", onmousedown: stop,
      onclick: (e) => { e.stopPropagation(); if (!this._catFilter || this._catFilter === "\u0000none") { toast("Pick a category to manage first.", 3000); return; }
        this._catRename = !this._catRename; paint(); } }, "✎");
    const renameRow = el("div", { class: "mgk-presetrenamerow" });
    const paintCats = () => {
      catSel.replaceChildren(el("option", { value: "" }, "All categories"),
        ...(this.presetCats || []).map((c) => el("option", { value: c }, c)),
        el("option", { value: "\u0000none" }, "Uncategorised"));
      catSel.value = this._catFilter || "";
      catBtn.classList.toggle("on", !!this._catRename);
    };
    const paintRename = () => {
      if (!this._catRename || !this._catFilter || this._catFilter === "\u0000none") { renameRow.replaceChildren(); return; }
      const input = el("input", { type: "text", class: "mgk-presetcatnew", value: this._catFilter, onmousedown: stop, onclick: stop,
        onkeydown: (e) => { e.stopPropagation(); if (e.key === "Enter") go(""); if (e.key === "Escape") { this._catRename = false; paint(); } } });
      const go = async (to) => {
        const from = this._catFilter, target = to === "" ? input.value.trim() : to;
        if (to === "" && !target) return;
        try {
          await refmodPresetApi("/category", { from, to: target });
          this._catFilter = to === null ? "" : target; this._catRename = false;
          await this.refreshPresets({ keepOpen: true });
          StackPanel.refreshAllPresets(this);
        } catch (err) { toast(`Couldn't update: ${err.message}`, 5000); }
      };
      renameRow.replaceChildren(input,
        el("button", { class: "mgk-btn mgk-sm", onmousedown: stop, onclick: (e) => { e.stopPropagation(); go(""); } }, "Rename"),
        el("button", { class: "mgk-btn mgk-sm danger", title: "Remove this category from its presets; the presets stay",
          onmousedown: stop, onclick: (e) => { e.stopPropagation(); this._catFilter = ""; go(null); } }, "Clear"));
    };
    const paint = () => {
      paintCats(); paintRename();
      const q = filter.value.trim().toLowerCase(), cf = this._catFilter || "";
      const hits = this.presets.filter((p) => {
        const cat = p.category || "";
        if (cf === "\u0000none" && cat) return false;
        if (cf && cf !== "\u0000none" && cat !== cf) return false;
        return !q || p.name.toLowerCase().includes(q) || cat.toLowerCase().includes(q);
      });
      if (!hits.length) {
        list.replaceChildren(el("div", { class: "mgk-presetempty" }, this.presets.length ? "Nothing matches that." : "No presets saved — use Save."));
        return;
      }
      const groups = new Map();
      for (const p of hits) { const k = p.category || ""; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(p); }
      const keys = [...groups.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
      if (groups.has("")) keys.push("");
      const out = [];
      for (const k of keys) {
        out.push(el("div", { class: "mgk-presethead" }, k || "Uncategorised"));
        for (const p of groups.get(k)) {
          if (this._catEdit === p.name) { out.push(this.catEditor(p, paint)); continue; }
          out.push(el("div", { class: "mgk-presetitem" + (p.name === this.presetName ? " on" : ""), onmousedown: stop,
            onclick: (e) => { e.stopPropagation(); this.loadPreset(p.name); } },
            el("span", { class: "mgk-presetitemname" }, p.name),
            el("span", { class: "mgk-presetitemn" }, String(p.on ?? p.count ?? "")),
            el("button", { class: "mgk-presetcatbtn", title: "Change this preset's category", onmousedown: stop,
              onclick: (e) => { e.stopPropagation(); this._catEdit = p.name; paint(); } }, "✎")));
        }
      }
      list.replaceChildren(...out);
    };
    paint();
    const menu = el("div", { class: "mgk-presetmenu" }, el("div", { class: "mgk-presetbar" }, filter, catSel, catBtn), renameRow, list);
    const btn = el("button", { class: "mgk-presetbtn", title: "Load a saved stack",
      onkeydown: (e) => { if (e.key === "Escape" && menu.classList.contains("on")) { this.closePresetMenu(); e.stopPropagation(); } },
      onclick: (e) => { e.stopPropagation(); const open = menu.classList.toggle("on"); btn.classList.toggle("on", open);
        if (open) { setTimeout(() => filter.focus(), 0); this.refreshPresets({ keepOpen: true }); } } },
      this.presetName ? this.presetName + (this.presetDrifted ? " (edited)" : "")
        : (this.presets.length ? "load preset…" : "no presets saved"));
    this._presetMenu = menu; this._presetBtn = btn;
    return el("div", { class: "mgk-presetwrap" }, btn, menu);
  }

  catEditor(p, paint) {
    const stop = (e) => e.stopPropagation();
    const known = [...(this.presetCats || [])];
    if (p.category && !known.includes(p.category)) known.unshift(p.category);
    const fresh = el("input", { type: "text", class: "mgk-presetcatnew", placeholder: "new category", style: { display: "none" },
      onmousedown: stop, onclick: stop, onkeydown: (e) => { e.stopPropagation(); if (e.key === "Enter") apply(); if (e.key === "Escape") { this._catEdit = null; paint(); } } });
    const sel = el("select", { class: "mgk-sel", onmousedown: stop, onclick: stop,
      onchange: () => { const isNew = sel.value === "\u0000new"; fresh.style.display = isNew ? "" : "none"; if (isNew) fresh.focus(); } },
      el("option", { value: "" }, "no category"),
      known.map((c) => el("option", { value: c, selected: c === (p.category || "") }, c)),
      el("option", { value: "\u0000new" }, "(new category…)"));
    sel.value = p.category || "";
    const apply = async () => {
      const category = sel.value === "\u0000new" ? fresh.value.trim() : sel.value;
      try {
        await refmodPresetApi("/meta", { name: p.name, category });
        this._catEdit = null;
        await this.refreshPresets({ keepOpen: true });
        StackPanel.refreshAllPresets(this);
      } catch (err) { toast(`Couldn't file it: ${err.message}`, 5000); }
    };
    return el("div", { class: "mgk-presetitem editing", onmousedown: stop, onclick: stop },
      el("span", { class: "mgk-presetitemname" }, p.name), sel, fresh,
      el("button", { class: "mgk-btn mgk-sm", onclick: (e) => { e.stopPropagation(); apply(); } }, "Set"),
      el("button", { class: "mgk-btn mgk-sm", onclick: (e) => { e.stopPropagation(); this._catEdit = null; paint(); } }, "Cancel"));
  }

  async refresh() {
    try {
      const resp = await api.fetchApi("/magik/refmods", { cache: "no-store" });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      this.refreshFrom(data.items || []);
      toast(`Rescanned · ${(data.items || []).length} RefMods on disk`);
    } catch (e) {
      toast(`Couldn't rescan RefMods: ${e.message}`, 5000);
    }
  }
}
StackPanel.seq = 0;
StackPanel.all = new Set();

/* ---------------------------------------------------------- library */

const CREATE_NAME = "MagikRefModCreate";
const CONCEPTS = ["generic", "identity", "pose_motion", "clothing", "background",
  "voice", "singing", "music_style", "sound_fx", "ambience", "style"];
const SETTINGS_KEY = "magik-create-settings";
const NAME_BAD = /[^A-Za-z0-9._ +()\-]+/g;
const cleanName = (t) => String(t || "").replace(NAME_BAD, "_").replace(/^[ ._]+|[ ._]+$/g, "").slice(0, 120);
// Appearance and voice descriptions are drafted into definition lines: one
// line (a break reads as a shot cut), no trailing full stop.
const oneLine = (s) => String(s || "").replace(/\s+/g, " ").trim().replace(/[\s.]+$/, "");
const DESC_LIMIT = 300;
const DESC_RULE = `Keep appearance, voice and retained attributes under ${DESC_LIMIT} characters each.`;
const APPEARANCE_TIP = "Optional. How the subject looks: Draft from RefMods writes it into their definition line. Saved inside the file.";
const VOICE_TIP = "Optional. How the voice sounds: Draft from RefMods adds it to the voice line, and the speaker buttons use it. " +
  "Saved inside the file.";
const RETAINED_TIP = "Optional. Specific small details the model should keep, like a tattoo or a scar: Draft from RefMods " +
  "adds them to the end of the subject's retention note. Saved inside the file.";
const RETAINED_HINT = "Specific small details that should be kept, such as tattoo descriptions, etc.";
const VOICE_SECONDS_TIP = "Seconds kept from the start of a voice you haven't trimmed. A trimmed voice keeps its whole trim. " +
  "A voice costs about 80 tokens a second.";
const stem = (f) => cleanName(String(f || "").split("/").pop().replace(/\.[^.]+$/, ""));

const SETTING_RANGES = { ref_resolution: [256, 2048], grid: [2, 64], latent_frames: [1, 1024],
  refinement_steps: [0, 5000], max_tokens: [0, 1048576], audio_max_seconds: [0.5, 600],
  subject_margin: [1.25, 3], subject_blur: [1, 256], subject_background: [0, 100] };
/** A numeric setting kept inside its range; anything unusable becomes the default. */
function clampSetting(key, value, fallback) {
  const r = SETTING_RANGES[key];
  const v = Number(value);
  if (!r || !Number.isFinite(v)) return fallback;
  return Math.min(r[1], Math.max(r[0], v));
}
function loadSettings() {
  const d = { mode: "Full Reference", ref_resolution: 768, grid: 16, latent_frames: 22,
    refinement_steps: 500, max_tokens: 5120, audio_max_seconds: 30, concept_type: "generic",
    subfolder: "", write_preview: true, videoVae: "", audioVae: "", combine: true,
    // Batch Masking; grow and edge stay null to follow the resolution
    subject_crop: true, subject_margin: 1.75, subject_blur_on: true, subject_blur: 24,
    subject_grow: null, subject_edge: null, subject_keep_all: false, subject_background: 0 };
  let st = d;
  try { st = { ...d, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}")) }; } catch (e) { st = d; }
  // Settings saved by 1.7.0 carry its Clip frames default of 16, which on
  // H3's real frame grid is cut to 5 and stores only 2 frames. Move that one
  // value to the new default once; a number the user chose is left alone.
  if (!(st.v >= 2)) { if (st.latent_frames === 16) st.latent_frames = 22; st.v = 2; }
  // Compressed was the default before and was saved along with every other
  // setting, picked or not. Move everyone to Full once; picking Compressed
  // again is remembered.
  if (!(st.v >= 3)) { st.mode = "Full Reference"; st.v = 3; }
  for (const k of Object.keys(SETTING_RANGES)) st[k] = clampSetting(k, st[k], d[k]);
  return st;
}
function saveSettings(st) { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(st)); } catch (e) { /* private mode */ } }

/** Queue a hidden prompt and resolve with each node's output once it has
 *  run. The live connection carries them; /history is asked every few
 *  seconds too, for a message missed in a reconnect. */
function runHidden(prompt) {
  return new Promise((resolve, reject) => {
    let pid = null, done = false;
    const outputs = {};
    const finish = (err) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      for (const [k, f] of Object.entries(on)) api.removeEventListener(k, f);
      if (err) reject(err); else resolve(outputs);
    };
    const on = {
      executed: (e) => { if (e.detail?.prompt_id === pid) outputs[e.detail.node] = e.detail.output || {}; },
      execution_success: (e) => { if (e.detail?.prompt_id === pid) finish(); },
      execution_error: (e) => {
        if (e.detail?.prompt_id === pid) finish(new Error(e.detail.exception_message || "the job failed; the ComfyUI console has the details"));
      },
      execution_interrupted: (e) => { if (e.detail?.prompt_id === pid) finish(new Error("the job was cancelled")); },
    };
    for (const [k, f] of Object.entries(on)) api.addEventListener(k, f);
    const timer = setInterval(async () => {
      if (!pid) return;
      try {
        const entry = (await (await api.fetchApi(`/history/${pid}`)).json())?.[pid];
        if (!entry?.status || entry.status.completed === undefined) return;
        Object.assign(outputs, entry.outputs || {});
        const err = (entry.status.messages || []).map((m) => m[0] === "execution_error" ? m[1]?.exception_message : "").find(Boolean);
        finish(entry.status.status_str === "success" ? null : new Error(err || "the job failed"));
      } catch (e) { /* server away: ask again */ }
    }, 4000);
    api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, client_id: api.clientId }) })
      .then(async (r) => {
        const d = await r.json();
        if (!r.ok || d.error) {
          const errs = Object.values(d.node_errors || {}).flatMap((n) => (n.errors || []).map((x) => x.details || x.message || ""));
          throw new Error((d.error?.message || d.error || `HTTP ${r.status}`) + (errs.length ? `: ${errs.join("; ")}` : ""));
        }
        pid = d.prompt_id;
      })
      .catch(finish);
  });
}

/** What the Create tab did around a RefMod's subject, from the record in
 *  its header, for the library badge and Details. */
function subjectText(r) {
  return [r.word ? `subject “${r.word}”` : "",
    r.crop ? `cropped to it, margin ${r.margin}×` : "",
    r.blur > 0 ? `background blurred ${r.blur} px (grow ${r.grow}, edge ${r.edge})` : "",
    r.background != null ? `stored frames blurred, ${Math.round(r.background * 100)}% of the background kept` : ""]
    .filter(Boolean).join("; ");
}

/** One uploaded file record -> a Create source. */
function sourceFromRec(rec, origin) {
  return { rec: { ...rec }, origin, name: stem(rec.name || rec.file), use: true,
    voice: rec.kind === "audio" || (rec.kind === "video" && !!rec.has_audio) };
}

const waveCache = new Map();
/** Peaks of an audio file drawn as bars; cached per URL, like the editor's. */
function drawWave(canvas, url) {
  const paint = (peaks) => {
    const w = canvas.width, h = canvas.height, ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, w, h); ctx.fillStyle = "#b48ce8";
    for (let x = 0; x < w; x++) {
      const v = peaks[Math.floor((x / w) * peaks.length)] || 0;
      const bar = Math.max(1, v * (h - 2));
      ctx.fillRect(x, (h - bar) / 2, 1, bar);
    }
  };
  const cached = waveCache.get(url);
  if (cached) { if (cached.then) cached.then(paint).catch(() => {}); else paint(cached); return; }
  const job = fetch(url).then((r) => r.arrayBuffer())
    .then((buf) => new (window.AudioContext || window.webkitAudioContext)().decodeAudioData(buf))
    .then((audio) => {
      const data = audio.getChannelData(0), buckets = 160, step = Math.floor(data.length / buckets) || 1, peaks = [];
      for (let i = 0; i < buckets; i++) {
        let peak = 0;
        for (let j = 0; j < step; j += 8) { const v = Math.abs(data[i * step + j] || 0); if (v > peak) peak = v; }
        peaks.push(peak);
      }
      waveCache.set(url, peaks); return peaks;
    });
  waveCache.set(url, job);
  job.then(paint).catch(() => waveCache.delete(url));
}

/* Per-frame token cost of a still under each mode, from the same rules the
 * encoder applies: scale the short edge down to `res` (never up), round to
 * /32, lift to a 320 px floor, then the VAE's 16x downsample and the DiT's
 * 2x2 patch. So Full = (H/32)*(W/32); Compressed is the pooled grid. */
/** Python's round(): halves go to the even neighbour. */
const pyRound = (x) => { const f = Math.floor(x), d = x - f; return d > 0.5 || (d === 0.5 && f % 2) ? f + 1 : f; };
function stillSize(w, h, res) {
  let s = Math.min(1, res / Math.min(w, h));
  let tw = Math.max(32, pyRound(w * s / 32) * 32), th = Math.max(32, pyRound(h * s / 32) * 32);
  if (Math.min(tw, th) < 320) {
    s = 320 / Math.min(tw, th);
    tw = Math.max(320, pyRound(tw * s / 32) * 32); th = Math.max(320, pyRound(th * s / 32) * 32);
  }
  return [tw, th];
}
function fullTokens(w, h, res) {
  const [tw, th] = stillSize(w, h, res);
  return (th / 32) * (tw / 32);
}
function compressedTokens(w, h, res, grid) {
  const aspect = h / w, even = (v) => Math.max(2, pyRound(v / 2) * 2);
  const [gh, gw] = aspect >= 1 ? [grid, grid / aspect] : [grid * aspect, grid];
  return (even(gh) / 2) * (even(gw) / 2);
}

/* ---- stack fit preview --------------------------------------------------
 * In a stack every frame takes the first source's shape. Full cover-crops
 * the others to it (edges cut off); Compressed pools them to the same grid
 * (edges trimmed to the first photo's shape). These draw exactly that, from the picture the
 * encoder will get: the loader's turn, mirror and crop applied first. */

const frameCache = new Map();
/** A drawable for a picture, or for a clip's frame at its trim start. */
function loadDrawable(rec) {
  const key = `${rec.file}|${rec.kind === "video" ? (Number(rec.trim?.start) || 0) : ""}`;
  if (frameCache.has(key)) return frameCache.get(key);
  const job = new Promise((resolve, reject) => {
    if (rec.kind === "picture") {
      const im = new Image();
      im.onload = () => resolve(im); im.onerror = reject; im.src = viewURL(rec.file);
    } else {
      const v = document.createElement("video");
      v.muted = true; v.preload = "auto"; v.playsInline = true;
      v.onloadeddata = () => { try { v.currentTime = (Number(rec.trim?.start) || 0) + 0.01; } catch (_) { resolve(v); } };
      v.onseeked = () => resolve(v); v.onerror = reject; v.src = viewURL(rec.file);
    }
  });
  frameCache.set(key, job);
  job.catch(() => frameCache.delete(key));
  return job;
}

/** The encoder's view of a source, as a canvas: turned, mirrored, cropped. */
function effectiveCanvas(src, rec, cap = 480) {
  const sw = src.naturalWidth || src.videoWidth, sh = src.naturalHeight || src.videoHeight;
  const turn = ((parseInt(rec.rotate, 10) || 0) % 360 + 360) % 360;
  const k = Math.min(1, cap / Math.max(sw, sh));
  const w = sw * k, h = sh * k;
  const rw = turn % 180 ? h : w, rh = turn % 180 ? w : h;
  const turned = document.createElement("canvas");
  turned.width = Math.max(1, Math.round(rw)); turned.height = Math.max(1, Math.round(rh));
  const g = turned.getContext("2d");
  g.translate(turned.width / 2, turned.height / 2);
  if (rec.mirror) g.scale(-1, 1);
  g.rotate((turn * Math.PI) / 180);
  g.drawImage(src, -w / 2, -h / 2, w, h);
  const c = rec.crop;
  if (!c) return turned;
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(turned.width * (c.w || 1)));
  out.height = Math.max(1, Math.round(turned.height * (c.h || 1)));
  out.getContext("2d").drawImage(turned, (c.x || 0) * turned.width, (c.y || 0) * turned.height,
    out.width, out.height, 0, 0, out.width, out.height);
  return out;
}

/** How a source fits the stack's frame: what share is cut (Full) or how
 *  along which axis. Both modes trim. */
function fitOf(aspect, target) {
  if (!target) return null;
  const A = target.aspect;
  // Both modes trim: the photo is scaled to cover the first one's frame and
  // the overhang is cut off. Nothing is squeezed any more.
  return aspect > A ? { kind: "trim", axis: "width", keep: A / aspect }
                    : { kind: "trim", axis: "height", keep: aspect / A };
}
function fitCaption(fit) {
  if (!fit || fit.keep > 0.97) return "Fits the frame";
  return `Edges trimmed: ${Math.round((1 - fit.keep) * 100)}% of the ${fit.axis}`;
}

/** Draw a source onto a canvas of any size. With a stack target the
 *  picture is shown as the stack will use it (trimmed parts shaded);
 *  without one, or for the first photo, it is shown
 *  whole. Always the encoder's view: turn, mirror and crop applied. */
function drawFit(cv, rec, target, isFirst) {
  return loadDrawable(rec).then((src) => {
    const img = effectiveCanvas(src, rec, Math.max(cv.width, cv.height));
    const g = cv.getContext("2d"), W = cv.width, H = cv.height, lw = Math.max(2, W / 160);
    g.fillStyle = "#101217"; g.fillRect(0, 0, W, H);
    const aspect = img.width / img.height;
    const fitBox = (a) => { const s = Math.min(W / a, H); const bw = s * a, bh = s; return [(W - bw) / 2, (H - bh) / 2, bw, bh]; };
    const outline = (x, y, w, h) => {
      g.save(); g.strokeStyle = "#7fa3dd"; g.lineWidth = lw; g.setLineDash([lw * 3, lw * 2]);
      g.strokeRect(x + lw / 2, y + lw / 2, w - lw, h - lw); g.restore();
    };
    if (isFirst || !target) {
      const [x, y, w, h] = fitBox(aspect);
      g.drawImage(img, x, y, w, h);
      if (isFirst && target) outline(x, y, w, h);
      return;
    }
    const fit = fitOf(aspect, target);
    const [x, y, w, h] = fitBox(aspect);
    g.drawImage(img, x, y, w, h);
    const kw = fit.axis === "width" ? w * fit.keep : w, kh = fit.axis === "height" ? h * fit.keep : h;
    const kx = x + (w - kw) / 2, ky = y + (h - kh) / 2;
    g.fillStyle = "rgba(8,10,14,.72)";
    if (fit.axis === "width") { g.fillRect(x, y, kx - x, h); g.fillRect(kx + kw, y, x + w - (kx + kw), h); }
    else { g.fillRect(x, y, w, ky - y); g.fillRect(x, ky + kh, w, y + h - (ky + kh)); }
    outline(kx, ky, kw, kh);
  }).catch(() => {
    const g = cv.getContext("2d"); g.fillStyle = "#6b7484"; g.font = `${Math.round(cv.width / 14)}px ui-monospace,monospace`;
    g.textAlign = "center"; g.fillText("no preview", cv.width / 2, cv.height / 2);
  });
}

/* ---- hover pop-up: a larger look at a tile ------------------------------ */
let peekEl = null, peekTimer = null;
function hidePeek() {
  clearTimeout(peekTimer); peekTimer = null;
  if (peekEl) { peekEl.querySelectorAll("video").forEach((v) => v.pause()); peekEl.remove(); peekEl = null; }
}
/** Show `fill(box)` in a pop-up beside `tile` after a short hover. */
function attachPeek(tile, fill, caption) {
  tile.addEventListener("mouseenter", () => {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => {
      hidePeek();
      const box = el("div", { class: "mgk-peekbig" });
      const stage = el("div", { class: "mgk-peekstage" });
      box.append(stage);
      const cap = typeof caption === "function" ? caption() : caption;
      if (cap) box.append(el("div", { class: "mgk-peekcap" }, cap));
      fill(stage);
      document.body.append(box);
      const r = tile.getBoundingClientRect(), b = box.getBoundingClientRect();
      const gap = 12;
      let left = r.right + gap;
      if (left + b.width > window.innerWidth - 8) left = r.left - gap - b.width;
      left = Math.max(8, left);
      const top = Math.max(8, Math.min(r.top + r.height / 2 - b.height / 2, window.innerHeight - b.height - 8));
      box.style.left = `${left}px`; box.style.top = `${top}px`;
      peekEl = box;
    }, 220);
  });
  tile.addEventListener("mouseleave", hidePeek);
  tile.addEventListener("mousedown", hidePeek);
}
const PEEK_W = 880, PEEK_H = 660;          // canvas backing; shown at half size

/** Tile for a stacked source, with a larger pop-up on hover. */
function fitPreview(rec, target, isFirst, caption) {
  const box = el("div", { class: "mgk-sprev" });
  const cv = el("canvas", { width: 320, height: 200 });
  box.append(cv);
  drawFit(cv, rec, target, isFirst);
  attachPeek(box, (stage) => {
    const big = el("canvas", { width: PEEK_W, height: PEEK_H, class: "mgk-peekcanvas" });
    stage.append(big); drawFit(big, rec, target, isFirst);
  }, caption);
  return box;
}

/** What a Create source looks like: the whole picture, a clip's frame at
 *  its trim start, or the waveform. Pictures and clips open a larger
 *  pop-up on hover (a clip plays there, from its trim). */
function sourcePreview(rec, caption) {
  const url = viewURL(rec.file);
  const box = el("div", { class: "mgk-sprev" });
  if (rec.kind === "picture") {
    const cv = el("canvas", { width: 320, height: 200 });
    box.append(cv); drawFit(cv, rec, null, false);
    attachPeek(box, (stage) => {
      const big = el("canvas", { width: PEEK_W, height: PEEK_H, class: "mgk-peekcanvas" });
      stage.append(big); drawFit(big, rec, null, false);
    }, caption);
  } else if (rec.kind === "video") {
    const start = Number(rec.trim?.start) || 0, end = rec.trim?.end != null ? Number(rec.trim.end) : null;
    const v = el("video", { src: url, muted: true, preload: "metadata", playsInline: true,
      onloadedmetadata: (e) => { try { e.target.currentTime = start + 0.01; } catch (_) {} } });
    box.append(v, el("span", { class: "mgk-sprevtag" }, "▶ hover"));
    attachPeek(box, (stage) => {
      const big = el("video", { src: url, muted: true, autoplay: true, loop: end == null, playsInline: true, class: "mgk-peekvideo",
        onloadedmetadata: (e) => { try { e.target.currentTime = start; } catch (_) {} },
        ontimeupdate: (e) => { if (end != null && e.target.currentTime >= end) { e.target.currentTime = start; e.target.play().catch(() => {}); } } });
      stage.append(big);
    }, caption);
  } else {
    const cv = el("canvas", { width: 220, height: 56 });
    box.append(cv, el("audio", { src: url, controls: true, preload: "none" }));
    setTimeout(() => drawWave(cv, url), 0);
  }
  return box;
}

/** Unfinished Create-tab work, held while the library is closed so that
 *  opening it again — Browse library…, Create…, an empty slot, a loader's
 *  menu — lands back where you left off. In memory for the session only:
 *  a page reload starts clean. */
let libDraft = null;

/**
 * The RefMod library: curate what is on disk, create new ones.
 * `panel` is the stack panel that opened it (null when opened from the
 * canvas); `opts.tab` picks the tab to open on, `opts.select` opens the
 * library on one RefMod's details.
 */
export function openLibrary(panel, opts = {}) {
  injectCSS();
  let items = [], roots = [], packInstalled = true;
  const resume = libDraft;       // work in progress from a library that was closed
  libDraft = null;
  // Asking for a RefMod's details opens the library; otherwise the caller's
  // own tab wins (Create…, a loader sending media), and an unfinished draft
  // brings you back to the tab you were on.
  const view = { folder: "all", kind: "all", q: "", sort: "name",
    tab: opts.select ? "library" : (opts.tab || resume?.tab || "library"), selected: null };
  const st = loadSettings();
  const sources = [];
  const highlight = new Set();
  let vaes = [];
  const jobs = [];               // { prompt_id, names, status, msg, progress }

  /* ---- chrome */
  const tabBtn = (id, label) => el("button", { class: "mgk-tab" + (view.tab === id ? " on" : ""),
    onclick: () => { view.tab = id; paintTabs(); } }, label);
  const tabs = el("div", { class: "mgk-tabs" });
  const summary = el("small", {}, "Loading…");
  const close = () => {
    window.removeEventListener("keydown", onKey); window.removeEventListener("paste", onPaste, true);
    unhook(); hidePeek(); overlay.remove(); keepDraft(); gone = true;
  };
  const onKey = (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation(); close();
  };
  window.addEventListener("keydown", onKey);
  // Ctrl+V adds pictures, clips and audio to Create, as a drop does; the
  // library is modal, so nothing pasted over it lands on the canvas behind
  const onPaste = (e) => {
    e.stopPropagation();
    const files = pastedFiles(e);
    if (!files.length) return;
    e.preventDefault();
    if (view.tab !== "create") { view.tab = "create"; paintTabs(); }
    addFiles(files);
  };
  window.addEventListener("paste", onPaste, true);
  const libraryPane = el("div", { class: "mgk-pane" });
  const createPane = el("div", { class: "mgk-pane" });
  // The library's own window and text size; its text size wins inside the window.
  const scale = loadScale(LIBRARY_SCALE_KEY, "window");
  const scaleMenu = sizeMenu(scale, "window", "Window size", "Remembered for the library",
    () => { saveScale(LIBRARY_SCALE_KEY, scale); applyScale(); });
  const scaleBtn = el("button", { class: "mgk-btn", title: "Window and text size",
    onclick: (e) => { e.stopPropagation(); scaleBtn.classList.toggle("on", scaleMenu.classList.toggle("on")); } }, "⤡ Size");
  const modal = el("div", { class: "mgk-modal", role: "dialog", "aria-label": "RefMod library",
      onmousedown: (e) => { if (!e.target.closest(".mgk-scalewrap")) { scaleMenu.classList.remove("on"); scaleBtn.classList.remove("on"); } } },
    el("div", { class: "mgk-head" }, el("strong", {}, "RefMod library"), summary, tabs, el("span", { class: "mgk-grow" }),
      el("span", { class: "mgk-scalewrap" }, scaleBtn, scaleMenu),
      el("button", { class: "mgk-btn", onclick: () => load(true) }, "Refresh"),
      el("button", { class: "mgk-btn", onclick: close }, "Close")),
    libraryPane, createPane);
  const applyScale = () => {
    modal.style.width = `min(${Math.round(1100 * scale.window)}px, 95vw)`;
    modal.style.height = `min(${Math.round(760 * scale.window)}px, 92vh)`;
    modal.style.setProperty("--magik-fs", String(scale.text));
  };
  applyScale();
  const overlay = el("div", { class: "mgk-overlay", onmousedown: (e) => { if (e.target === overlay) close(); } }, modal);
  document.body.append(overlay);
  overlay.addEventListener("scroll", hidePeek, true);

  // Files dropped anywhere on the dialog, or on the dimmed page around it,
  // go to the Create tab. Taking the event here also stops the browser from
  // opening the file and ComfyUI from reading a PNG as a workflow.
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  let dragDepth = 0;
  const setDropping = (on) => modal.classList.toggle("dropping", on);
  overlay.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    if (++dragDepth === 1) setDropping(true);
  });
  overlay.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    // A drag from a file manager can enter before it says it holds files,
    // so the enter above didn't count it: light up on the next move instead.
    if (!dragDepth) { dragDepth = 1; setDropping(true); }
  });
  overlay.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    e.stopPropagation();
    if (--dragDepth <= 0) { dragDepth = 0; setDropping(false); }
  });
  overlay.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault(); e.stopPropagation();
    dragDepth = 0; setDropping(false);
    const list = [...(e.dataTransfer?.files || [])];
    if (!list.length) return;
    if (view.tab !== "create") { view.tab = "create"; paintTabs(); }
    addFiles(list);
  });
  function paintTabs() {
    setChildren(tabs, tabBtn("library", "Library"),
      tabBtn("create", editing ? `Editing ${editing.it.label}` : `Create${sources.length ? ` (${sources.length})` : ""}`));
    libraryPane.hidden = view.tab !== "library";
    createPane.hidden = view.tab !== "create";
    if (view.tab === "create") paintCreate();
  }

  /* ---- library tab */
  const search = el("input", { class: "mgk-search", type: "search",
    placeholder: "Search names, folders and descriptions", "aria-label": "Search RefMods",
    oninput: (e) => { view.q = e.target.value; drawGrid(); } });
  const seg = el("div", { class: "mgk-seg", role: "group" },
    [["all", "All"], ["image", "Image"], ["video", "Video"], ["audio", "Audio"]].map(([k, t]) =>
      el("button", { class: k === "all" ? "on" : "", onclick: (e) => {
        view.kind = k; seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.target)); drawGrid();
      } }, t)));
  const sort = el("select", { class: "mgk-sel", onchange: (e) => { view.sort = e.target.value; drawGrid(); } },
    el("option", { value: "name" }, "Name"), el("option", { value: "tokens" }, "Token cost"),
    el("option", { value: "folder" }, "Folder"), el("option", { value: "new" }, "Newest"));
  const folders = el("nav", { class: "mgk-folders", "aria-label": "Folders" });
  const grid = el("div", { class: "mgk-grid" }, el("div", { class: "mgk-status" }, "Scanning RefMod folders…"));
  const inspector = el("aside", { class: "mgk-inspector", hidden: true });
  const body = el("div", { class: "mgk-body" }, folders, grid, inspector);
  const framesBtn = el("button", { class: "mgk-btn", hidden: true, onclick: async () => {
    framesBtn.disabled = true; await storeFrames(items.filter(needsFrames)); paintFramesBtn();
  } });
  setChildren(libraryPane, el("div", { class: "mgk-bar" }, search, seg, sort, framesBtn), body);

  const kindsOf = (it) => [it.visual?.kind, it.audio && "audio"].filter(Boolean);
  const tokensOf = (it) => (it.visual?.tokens || 0) + (it.audio?.tokens || 0);
  const files = (it) => [it.visual?.file, it.audio?.file].filter(Boolean);
  const filesShort = (it) => files(it).map((f) => f.split("/").pop()).join(" + ");
  const byName = (name) => items.find((i) => i.name === name);
  /** A RefMod already goes by this folder and name, ignoring case. */
  const nameTaken = (name) => items.some((i) => i.name.toLowerCase() === name.toLowerCase());

  function drawFolders() {
    const counts = {};
    items.forEach((it) => { counts[it.folder] = (counts[it.folder] || 0) + 1; });
    const names = Object.keys(counts).sort((a, b) => a.localeCompare(b));
    setChildren(folders,
      el("div", { class: "mgk-fh" }, "Folders"),
      [["all", items.length], ...names.map((n) => [n, counts[n]])].map(([n, c]) =>
        el("button", { class: view.folder === n ? "on" : "", onclick: () => { view.folder = n; drawFolders(); drawGrid(); } },
          el("span", {}, n === "all" ? "All RefMods" : (n || "(root)")), el("span", {}, String(c)))),
      el("div", { class: "mgk-roots" }, roots.length ? roots.map((r) => el("div", {}, r)) : "no RefMod folders registered"));
    const pairs = items.filter((it) => it.paired).length;
    summary.textContent = `${items.length} RefMods · ${pairs} pair${pairs === 1 ? "" : "s"}`;
  }

  function drawGrid() {
    const q = view.q.trim().toLowerCase();
    let list = items.filter((it) => (view.folder === "all" || it.folder === view.folder)
      && (view.kind === "all" || kindsOf(it).includes(view.kind))
      && (!q || [it.label, it.name, it.folder, it.desc, it.subject_name, it.appearance, it.voice_description, it.retained_attributes, filesShort(it)].join(" ").toLowerCase().includes(q)));
    list.sort((a, b) => view.sort === "tokens" ? tokensOf(a) - tokensOf(b)
      : view.sort === "folder" ? (a.folder + a.label).localeCompare(b.folder + b.label)
      : view.sort === "new" ? (b.mtime || 0) - (a.mtime || 0) : a.label.localeCompare(b.label));
    if (!list.length) {
      setChildren(grid, el("div", { class: "mgk-status" }, items.length
        ? `No RefMods match “${view.q}”${view.folder === "all" ? "" : ` in ${view.folder}`}.`
        : "No RefMods yet. Use the Create tab to make one from a picture, clip or voice."));
      return;
    }
    setChildren(grid, list.map((it) => card(it)));
  }

  function card(it) {
    const inStack = panel ? panel.state.picks.filter((p) => p.name === it.name).length : 0;
    const b = [];
    if (it.visual) b.push(el("span", { class: `mgk-b ${KIND[it.visual.kind]?.cls || "pic"}` }, `${it.visual.kind} · ${fmt(it.visual.tokens)} tok`));
    if (it.audio) b.push(el("span", { class: "mgk-b aud" }, `audio ${Number(it.audio.seconds || 0).toFixed(1)} s · ${fmt(it.audio.tokens)} tok`));
    if (it.audio && Number(it.audio.seconds || 0) < 0.5) b.push(el("span", { class: "mgk-b warn",
      title: "This voice is shorter than half a second — effectively silent. Recreate it and check the audio's trim." }, "voice empty"));
    if (it.paired) b.push(el("span", { class: "mgk-b pair" }, "pair"));
    if (it.subject_name) b.push(el("span", { class: "mgk-b", title: "Subject name used in prompts" }, `name \u00b7 ${it.subject_name}`));
    if (it.bundle) b.push(el("span", { class: "mgk-b pair", title: "A single-file bundle made by ComfyUI-MiniMaxH3Mod. " +
      "Its first look and first voice are used here. Editing it saves a copy; the bundle itself isn't changed." },
      `bundle · ${it.bundle} member${it.bundle === 1 ? "" : "s"}`));
    if (it.visual) b.push(el("span", { class: "mgk-b",
      title: it.visual.mode === "encode"
        ? "Full: keeps the most detail. Heavier to use."
        : "Compressed: keeps the overall look, not the fine detail. Lighter to use." },
      `${it.visual.mode === "encode" ? "full" : "compressed"} ${it.visual.t > 1 ? `${it.visual.t} fr · ` : ""}${it.visual.h}×${it.visual.w}`));
    const sb = it.visual?.subject_blur;
    if (sb && (sb.blur > 0 || sb.background != null || sb.crop)) b.push(el("span", { class: "mgk-b", title: subjectText(sb) },
      sb.blur > 0 || sb.background != null ? "bg blurred" : "subject crop"));
    if (it.visual?.embedded_audio_ignored) b.push(el("span", { class: "mgk-b warn",
      title: "Audio stored inside the visual file (fork format) is ignored." }, "embedded audio ignored"));
    const thumb = it.preview
      ? el("img", { src: previewURL(it.preview) + `&v=${it.mtime || 0}`, alt: "", loading: "lazy" })
      : `${KIND[it.visual?.kind || "audio"]?.short || "REF"} · no preview image`;
    const actions = [el("button", { class: "mgk-btn", onclick: (e) => { e.stopPropagation(); select(it.name); } }, "Details")];
    if (panel) actions.push(el("button", { class: "mgk-btn primary", onclick: (e) => { e.stopPropagation(); panel.add(it); drawGrid(); },
      title: inStack ? "Already in the stack — adds another copy" : "Add to the stack" },
      inStack ? "✓ Add again" : "Add"));
    return el("article", { class: "mgk-card" + (inStack ? " instack" : "") + (view.selected === it.name ? " selected" : "") + (highlight.has(it.name) ? " new" : ""),
      dataset: { name: it.name }, onclick: () => select(it.name) },
      el("div", { class: "mgk-cthumb" }, thumb),
      el("div", { class: "mgk-cbody" },
        el("div", { class: "mgk-cname" }, el("span", { title: it.name }, it.label), el("span", { class: "mgk-cfolder" }, it.folder)),
        el("div", { class: "mgk-badges" }, b),
        el("div", { class: "mgk-cdesc" }, it.desc || ""),
        el("div", { class: "mgk-cfiles" }, filesShort(it)),
        el("div", { class: "mgk-cactions" }, actions)));
  }

  function select(name) {
    view.selected = name == null || view.selected === name ? null : name;
    body.classList.toggle("withinspector", !!view.selected);
    inspector.hidden = !view.selected;
    drawGrid();
    if (view.selected) paintInspector();
  }

  /** Show one RefMod's details and scroll its card into view — a click on a
   *  stack card's thumbnail or name. Folder and search are cleared so the
   *  card is on the grid whatever the library was last filtered to. */
  function reveal(name) {
    if (!byName(name)) { toast(`${name.split("/").pop()} isn't in the library any more.`, 5000); return; }
    if (view.folder !== "all") { view.folder = "all"; drawFolders(); }
    if (view.q) { view.q = ""; search.value = ""; }
    if (view.kind !== "all") { view.kind = "all"; seg.querySelectorAll("button").forEach((b, i) => b.classList.toggle("on", i === 0)); }
    if (view.selected !== name) select(name); else drawGrid();
    const card = [...grid.children].find((c) => c.dataset?.name === name);
    card?.scrollIntoView({ block: "center" });
  }

  /* ---- inspector: rename / move / describe / preview / delete */
  function paintInspector() {
    const it = byName(view.selected);
    if (!it) { inspector.hidden = true; body.classList.remove("withinspector"); return; }
    const nameIn = el("input", { class: "mgk-search", value: it.label, "aria-label": "RefMod name" });
    const subjIn = el("input", { class: "mgk-search", value: it.subject_name || "", placeholder: "e.g. Bob",
      "aria-label": "Subject name", oninput: keepNameChars, title: "One word used in prompts: !Name stands for it, " +
        "and !Name stands for it. The RefMod's own name and description stay yours and never go into a prompt." });
    const appIn = el("input", { class: "mgk-search", value: it.appearance || "", placeholder: "auburn hair, a freckled face and a green coat",
      "aria-label": "Appearance", title: APPEARANCE_TIP });
    const keepIn = it.visual ? el("input", { class: "mgk-search", value: it.retained_attributes || "", placeholder: RETAINED_HINT,
      "aria-label": "Retained attributes", title: RETAINED_TIP }) : null;
    const voiceIn = it.audio ? el("input", { class: "mgk-search", value: it.voice_description || "",
      placeholder: "low, husky voice with a slow, warm pace", "aria-label": "Voice", title: VOICE_TIP }) : null;
    const folderIn = el("input", { class: "mgk-search", value: it.folder, placeholder: "(root)", "aria-label": "Folder" });
    const descIn = el("textarea", { class: "mgk-ta", rows: 3, "aria-label": "Description" }, it.desc || "");
    const conceptIn = el("select", { class: "mgk-sel" }, CONCEPTS.map((c) => el("option", { value: c, selected: c === it.concept }, c)));
    const status = el("div", { class: "mgk-istatus" });
    const say = (m, err) => { status.textContent = m; status.classList.toggle("err", !!err); };
    const chanRow = (label, c) => c ? el("div", { class: "mgk-irow" }, el("span", {}, label),
      el("span", {}, [c.kind, c.kind === "audio" ? `${Number(c.seconds || 0).toFixed(1)} s` : `${c.t > 1 ? `${c.t} fr · ` : ""}${c.h}×${c.w}`,
        `${fmt(c.tokens)} tok`, c.mode === "encode" ? "full" : c.mode ? "compressed" : "", c.pool ? `pool ${c.pool}` : "",
        c.steps ? `${c.steps} steps` : "", c.source_shape ? `from ${c.source_shape}` : ""].filter(Boolean).join(" · "))) : null;
    const pvInput = el("input", { type: "file", accept: "image/*", style: { display: "none" }, onchange: async (e) => {
      const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
      const fd = new FormData(); fd.append("stem", it.preview || it.name); fd.append("file", f);
      try {
        const r = await postApi("/magik/refmods/set_preview", { body: fd });
        const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        say("Preview replaced."); await load(true);
      } catch (err) { say(`Couldn't set the preview: ${err.message}`, true); }
    } });
    let confirmDel = false;
    const delBtn = el("button", { class: "mgk-btn danger", onclick: async () => {
      if (!confirmDel) { confirmDel = true; delBtn.textContent = `Really delete ${files(it).length} file${files(it).length === 1 ? "" : "s"}?`; return; }
      try {
        const r = await postApi("/magik/refmods/delete", { headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ files: files(it), preview: it.preview }) });
        const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        toast(`Deleted ${it.label}`);
        // Close the details panel along with the selection: clearing the
        // selection alone left the panel up, still asking to confirm.
        select(null);
        await load(true);
        if (panel) panel.refresh();
      } catch (err) { say(`Couldn't delete: ${err.message}`, true); confirmDel = false; delBtn.textContent = "Delete"; }
    } }, "Delete");
    const saveBtn = el("button", { class: "mgk-btn primary", onclick: async () => {
      const newName = cleanName(nameIn.value), newFolder = folderIn.value.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!newName) { say("Give it a name.", true); return; }
      const target = newFolder ? `${newFolder}/${newName}` : newName;
      try {
        let renamed = false;
        const subj = subjIn.value.trim();
        if (subj && !/^[A-Za-z][\w-]{0,39}$/.test(subj)) { say("A subject name is one word: letters, digits, - and _, starting with a letter.", true); return; }
        const app = oneLine(appIn.value), voi = voiceIn ? oneLine(voiceIn.value) : (it.voice_description || "");
        const kept = keepIn ? oneLine(keepIn.value) : (it.retained_attributes || "");
        if (app.length > DESC_LIMIT || voi.length > DESC_LIMIT || kept.length > DESC_LIMIT) { say(DESC_RULE, true); return; }
        if ((descIn.value || "") !== (it.desc || "") || conceptIn.value !== it.concept || subj !== (it.subject_name || "")
            || app !== (it.appearance || "") || voi !== (it.voice_description || "") || kept !== (it.retained_attributes || "")) {
          const r = await postApi("/magik/refmods/meta", { headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ files: files(it), description: descIn.value, concept_type: conceptIn.value, subject_name: subj,
              appearance: app, voice_description: voi, retained_attributes: kept }) });
          const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        }
        if (target !== it.name) {
          const r = await postApi("/magik/refmods/rename", { headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ files: files(it), preview: it.preview, new_name: target }) });
          const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
          renamed = true;
          if (panel) panel.state.picks.forEach((p) => {
            if (p.name !== it.name) return;
            p.name = target; p.label = newName;
            for (const k of ["visual", "audio"]) {
              if (!p[k]) continue;
              // a bundle member is "<file>#<index>": the file part moved
              const [base, idx] = String(p[k].file).split("#");
              if (d.moved[base]) p[k].file = d.moved[base] + (idx != null ? `#${idx}` : "");
            }
          });
        }
        say("Saved."); toast(`Saved ${newName}`);
        view.selected = renamed ? target : it.name;
        await load(true);
        if (panel) { panel.write(); panel.refresh(); }
      } catch (err) { say(`Couldn't save: ${err.message}`, true); }
    } }, "Save changes");
    setChildren(inspector,
      el("div", { class: "mgk-ithumb" }, it.preview
        ? el("img", { src: previewURL(it.preview) + `&v=${it.mtime || 0}`, alt: "" })
        : el("span", {}, `${KIND[it.visual?.kind || "audio"]?.short || "REF"} · no preview`)),
      el("div", { class: "mgk-iactions" },
        el("button", { class: "mgk-btn", onclick: () => pvInput.click() }, it.preview ? "Replace preview" : "Add preview"), pvInput,
        panel ? el("button", { class: "mgk-btn", onclick: () => { panel.add(it); drawGrid(); } }, "Add to stack") : null),
      el("label", { class: "mgk-ilabel" }, "RefMod name", nameIn),
      el("label", { class: "mgk-ilabel" }, "Folder", folderIn),
      el("label", { class: "mgk-ilabel" }, "Description", descIn),
      el("label", { class: "mgk-ilabel" }, "Concept", conceptIn),
      el("label", { class: "mgk-ilabel" }, "Subject name", subjIn,
        el("span", { class: "mgk-dim mgk-numhint" }, "Used in prompts \u2014 optional, one word")),
      el("label", { class: "mgk-ilabel", title: APPEARANCE_TIP }, "Appearance", appIn,
        el("span", { class: "mgk-dim mgk-numhint" }, "Drafted into the subject's line \u2014 optional")),
      keepIn ? el("label", { class: "mgk-ilabel", title: RETAINED_TIP }, "Retained attributes", keepIn,
        el("span", { class: "mgk-dim mgk-numhint" }, "Drafted into retention_analysis \u2014 optional")) : null,
      voiceIn ? el("label", { class: "mgk-ilabel", title: VOICE_TIP }, "Voice", voiceIn,
        el("span", { class: "mgk-dim mgk-numhint" }, "Drafted onto the voice line \u2014 optional")) : null,
      el("div", { class: "mgk-idetails" }, chanRow("Look", it.visual), chanRow("Voice", it.audio),
        it.visual?.subject_blur && subjectText(it.visual.subject_blur)
          ? el("div", { class: "mgk-irow" }, el("span", {}, "Subject"), el("span", {}, subjectText(it.visual.subject_blur))) : null,
        el("div", { class: "mgk-irow" }, el("span", {}, "Files"), el("span", { class: "mgk-cfiles" }, files(it).join("\n")))),
      storedSection(it),
      el("div", { class: "mgk-iactions" }, saveBtn, delBtn),
      status);
  }

  /* ---- inspect: decode what's stored, through the queue */
  const INSPECT_NAME = "MagikRefModInspect";
  const inspectJobs = new Map();          // prompt_id -> { name, images, audio, done }
  const inspectResults = new Map();       // item name -> last finished job
  const inspectView = new Map();          // item name -> "frames" | "video"
  const EDIT_NAME = "MagikRefModEdit";
  const SUBJECT_OK = /^[A-Za-z][\w-]{0,39}$/;
  const SUBJECT_RULE = "A subject name is one word: letters, digits, - and _, starting with a letter.";
  const SUBJECT_TIP = "Optional one word used in prompts: Draft from RefMods names the subject this, " +
    "and !Name stands for it. Saved inside the file.";
  let inspectStrength = 1;
  const tempURL = (f) => api.apiURL(`/view?filename=${encodeURIComponent(f.filename)}` +
    `&subfolder=${encodeURIComponent(f.subfolder || "")}&type=${f.type || "temp"}`);
  const tempRef = (f) => `${f.subfolder ? f.subfolder + "/" : ""}${f.filename} [${f.type || "temp"}]`;
  const guessVae = (key, re) => st[key] || vaes.find((v) => re.test(v)) || "";

  function storedSection(it) {
    const box = el("div", { class: "mgk-istored" });
    box.dataset.item = it.name;
    const clip = it.visual && it.visual.t > 1;
    if (!inspectView.has(it.name)) inspectView.set(it.name, it.visual?.source === "video" ? "video" : "frames");
    const seg = clip ? el("div", { class: "mgk-seg", role: "group", "aria-label": "How to show the frames" },
      [["frames", "Each frame"], ["video", "As a clip"]].map(([v, t]) => el("button", {
        class: inspectView.get(it.name) === v ? "on" : "",
        title: v === "frames" ? "Every stored frame on its own — right for a stack of photos"
                              : "The frames played together — right for a clip",
        onclick: (e) => { inspectView.set(it.name, v); seg.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === e.currentTarget)); } }, t))) : null;
    const sval = el("span", { class: "mgk-dim" }, inspectStrength.toFixed(2));
    const slider = el("input", { type: "range", min: 0, max: 1, step: 0.05, value: inspectStrength,
      oninput: (e) => { inspectStrength = +e.target.value; sval.textContent = inspectStrength.toFixed(2); } });
    const btn = el("button", { class: "mgk-btn", onclick: () => queueInspect(it, { box, btn }) }, "Show what's stored");
    const last = inspectResults.get(it.name);
    if (last) paintStored(box, last);
    return el("div", { class: "mgk-isection" },
      el("div", { class: "mgk-fh" }, "What's stored"),
      el("div", { class: "mgk-dim mgk-isub" }, "Decodes the RefMod so you can see what the model is given."),
      seg,
      el("label", { class: "mgk-inline", title: "Preview at a lower weight: the same softening a weight below 1 applies" },
        "Strength", slider, sval),
      btn, box,
      it.bundle
        ? el("div", { class: "mgk-dim mgk-isub" }, "A single-file bundle from ComfyUI-MiniMaxH3Mod. Editing it saves a copy " +
            "as standalone files; the bundle itself isn't changed.")
        : null,
      el("div", { class: "mgk-iactions" },
        el("button", { class: "mgk-btn primary", title: "Drop, reorder or add frames and change the voice on the Create tab",
          onclick: () => startEdit(it) }, "Edit frames & voice…"),
        needsFrames(it) ? el("button", { class: "mgk-btn", disabled: framesPending(it.name), title: FRAMES_TIP,
          onclick: async (e) => {
            const b = e.currentTarget; b.disabled = true;
            if (await storeFrames([it])) b.textContent = "Storing encoder frames…"; else b.disabled = false;
          } },
          framesPending(it.name) ? "Storing encoder frames…" : "Store encoder frames") : null));
  }

  /* ---- encoder frames: RefMods saved before they carried the frames the
   *      text encoder is shown get them added, one decode each */
  const FRAMES_NAME = "MagikRefModStoreFrames";
  const FRAMES_TIP = "Saved without the frames H3's text encoder is shown, so the RefMod Text Encode decodes it " +
    "(once, then keeps them in the cache). Storing them in the file decodes it once, through the queue with the H3 video VAE.";
  const needsFrames = (it) => !it.bundle && !!it.visual && !it.visual.frames;
  const framesJob = () => jobs.find((j) => j.frames && j.status !== "done" && j.status !== "error");
  const framesPending = (name) => jobs.some((j) => j.frames?.includes(name) && j.status !== "done" && j.status !== "error");
  function paintFramesBtn() {
    const j = framesJob(), n = items.filter(needsFrames).length;
    framesBtn.hidden = !j && !n;
    framesBtn.disabled = !!j;
    framesBtn.textContent = !j ? `Store encoder frames (${n})`
      : j.status === "running" ? `Storing encoder frames… ${Math.round(j.progress * 100)}%` : "Storing encoder frames (queued)";
    framesBtn.title = `${n} RefMod${n === 1 ? " was" : "s were"} saved without the frames H3's text encoder is shown, so the ` +
      "RefMod Text Encode decodes them. This stores them in each file: one decode each, through the queue with the H3 video VAE.";
  }
  async function storeFrames(list) {
    const vae = guessVae("videoVae", /minimax.*video|h3.*video/i);
    if (!vae) { toast("Choose the H3 video VAE on the Create tab first", 4000); return false; }
    const prompt = { 1: { class_type: "VAELoader", inputs: { vae_name: vae } },
      2: { class_type: FRAMES_NAME, inputs: { files: list.map((it) => it.visual.file).join("\n"), vae: ["1", 0] } } };
    try {
      const r = await api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, client_id: api.clientId }) });
      const d = await r.json();
      if (!r.ok || d.error) {
        const errs = Object.values(d.node_errors || {}).flatMap((n) => (n.errors || []).map((e) => e.message || e.details || ""));
        throw new Error((d.error && (d.error.message || d.error)) + (errs.length ? ": " + errs.join("; ") : ""));
      }
      const what = list.length === 1 ? list[0].label : `${list.length} RefMods`;
      jobs.unshift({ prompt_id: d.prompt_id, names: [`Encoder frames for ${what}`], status: "queued", msg: `#${d.number} in the queue`,
        progress: 0, saved: [], frames: list.map((it) => it.name) });
      hook(); watchJob(d.prompt_id); paintJobs();
      toast(`Queued encoder frames for ${what}`);
      return true;
    } catch (err) {
      toast(`Couldn't queue: ${err.message}`, 6000);
      return false;
    }
  }

  /** Decode a RefMod through the queue. `opts.forEdit` asks for full-strength
   *  frames to seed the Create tab's edit mode; otherwise the Details panel's
   *  view and strength are used and the result lands in its box. */
  async function queueInspect(it, opts = {}) {
    const { box, btn, forEdit } = opts;
    const videoVae = it.visual ? guessVae("videoVae", /minimax.*video|h3.*video/i) : "";
    const audioVae = it.audio ? guessVae("audioVae", /minimax.*audio|h3.*audio/i) : "";
    const fail = (msg) => { if (box) setChildren(box, el("div", { class: "mgk-dim" }, msg)); else toast(msg, 5000); };
    if ((it.visual && !videoVae) || (it.audio && !audioVae)) { fail("Choose the H3 VAEs on the Create tab first."); return false; }
    const prompt = {}; let id = 1;
    const vid = videoVae ? String(id++) : null, aid = audioVae ? String(id++) : null;
    if (vid) prompt[vid] = { class_type: "VAELoader", inputs: { vae_name: videoVae } };
    if (aid) prompt[aid] = { class_type: "VAELoader", inputs: { vae_name: audioVae } };
    const base = forEdit ? { view: "frames", strength: 1, audio_seconds: 600 }
      : { view: inspectView.get(it.name) || "frames", strength: inspectStrength, audio_seconds: 30 };
    if (it.visual) prompt[String(id++)] = { class_type: INSPECT_NAME, inputs: { ...base, file: it.visual.file, vae: [vid, 0] } };
    if (it.audio) prompt[String(id++)] = { class_type: INSPECT_NAME, inputs: { ...base, file: it.audio.file, audio_vae: [aid, 0] } };
    if (btn) btn.disabled = true;
    if (box) setChildren(box, el("div", { class: "mgk-dim" }, "Decoding… (in the queue)"));
    try {
      const r = await api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, client_id: api.clientId }) });
      const d = await r.json();
      if (!r.ok || d.error) {
        const errs = Object.values(d.node_errors || {}).flatMap((n) => (n.errors || []).map((e) => e.message || e.details || ""));
        throw new Error((d.error && (d.error.message || d.error)) + (errs.length ? ": " + errs.join("; ") : ""));
      }
      inspectJobs.set(d.prompt_id, { name: it.name, images: [], audio: [], strength: base.strength, view: base.view, forEdit: !!forEdit });
      hook(); watchJob(d.prompt_id);
      return true;
    } catch (err) {
      fail(`Couldn't queue: ${err.message}`);
      return false;
    } finally { if (btn) btn.disabled = false; }
  }

  function paintStored(box, job) {
    const kids = [];
    const imgs = job.images || [];
    if (imgs.length === 1 && /\.webp$/i.test(imgs[0].filename)) {
      kids.push(el("img", { class: "mgk-iclip", src: tempURL(imgs[0]), alt: "" }));
    } else if (imgs.length) {
      kids.push(el("div", { class: "mgk-iframes" }, imgs.map((f, i) => {
        const tile = el("div", { class: "mgk-iframe" }, el("img", { src: tempURL(f), alt: "" }), el("span", {}, String(i + 1)));
        attachPeek(tile, (stage) => stage.append(el("img", { class: "mgk-peekcanvas", src: tempURL(f), alt: "" })),
          `Frame ${i + 1} of ${imgs.length}` + (job.strength < 1 ? ` · at strength ${job.strength.toFixed(2)}` : ""));
        return tile;
      })));
    }
    (job.audio || []).forEach((f) => kids.push(el("audio", { class: "mgk-iaudio", controls: true, src: tempURL(f) })));
    if (job.strength < 1) kids.push(el("div", { class: "mgk-dim" }, `Shown at strength ${job.strength.toFixed(2)}.`));
    if (!kids.length) kids.push(el("div", { class: "mgk-dim" }, "Nothing came back."));
    setChildren(box, kids);
  }
  function inspectEvent(kind, e) {
    const job = inspectJobs.get(e.detail?.prompt_id);
    if (!job) return false;
    if (kind === "executed") {
      const out = e.detail?.output || {};
      job.images.push(...(out.images || [])); job.audio.push(...(out.audio || []));
    } else if (kind === "success" || kind === "error") {
      finishJob(e.detail.prompt_id, kind === "success", e.detail?.exception_message);
    }
    return true;
  }
  /** The live connection can drop a job's events (a reconnect mid-run); the history
   *  route has the same answer, so poll it until the job is accounted for.
   *  Covers decode jobs and the Create tab's create/edit jobs alike. */
  function watchJob(pid) {
    const started = Date.now();
    // A closed dialog stops polling: whatever it was watching goes into the
    // draft, and the library that picks the draft up watches it instead.
    const pending = () => !gone && (inspectJobs.has(pid)
      || jobs.some((j) => j.prompt_id === pid && j.status !== "done" && j.status !== "error"));
    const tick = async () => {
      if (!pending() || Date.now() - started > 30 * 60 * 1000) return;
      try {
        const h = await (await api.fetchApi(`/history/${pid}`)).json();
        const entry = h && h[pid];
        if (entry && entry.status && entry.status.completed !== undefined) {
          const ok = entry.status.status_str === "success";
          const errMsg = (entry.status.messages || []).map((m) => m[0] === "execution_error" ? m[1]?.exception_message : "").find(Boolean);
          if (inspectJobs.has(pid)) finishJob(pid, ok, errMsg, entry.outputs);
          else {
            const j = jobs.find((x) => x.prompt_id === pid);
            if (j && !j.saved.length) for (const o of Object.values(entry.outputs || {})) j.saved.push(...(o.refmod_saved || []));
            onEvt[ok ? "execution_success" : "execution_error"]({ detail: { prompt_id: pid, exception_message: errMsg } });
          }
          return;
        }
      } catch (e) { /* server away: try again */ }
      setTimeout(tick, 4000);
    };
    setTimeout(tick, 4000);
  }
  function finishJob(pid, ok, errMsg, outputs) {
    const job = inspectJobs.get(pid);
    if (!job) return;
    inspectJobs.delete(pid);
    if (outputs && !job.images.length && !job.audio.length) {
      for (const o of Object.values(outputs)) { job.images.push(...(o.images || [])); job.audio.push(...(o.audio || [])); }
    }
    const box = [...document.querySelectorAll(".mgk-istored")].find((b) => b.dataset.item === job.name);
    if (!ok) {
      if (box) setChildren(box, el("div", { class: "mgk-err" }, errMsg || "Decoding failed."));
      if (job.forEdit && editing && editing.name === job.name) { editing.decodeError = errMsg || "Decoding failed."; if (view.tab === "create") paintCreate(); }
      return;
    }
    if (job.forEdit) {
      if (editing && editing.name === job.name) { seedStored(job); if (view.tab === "create") paintCreate(); }
      if (box && !inspectResults.has(job.name)) { inspectResults.set(job.name, job); paintStored(box, job); }
      return;
    }
    inspectResults.set(job.name, job);
    if (box) paintStored(box, job);
  }

  /* ---- edit mode: a saved RefMod's frames pulled into the Create tab.
   *      Stored frames are sources like any other (reorder, untick, drop),
   *      new pictures encode to the file's own shape, and Save runs the
   *      Edit node — kept frames are copied, never re-encoded. */
  let editing = null;      // { name, it, visual, audio, decoded, decodeError, copy, copyName }
  const isStored = (x) => x.stored != null || x.storedVoice;

  /** Stored frame indices that were encoded together from one clip, as runs.
   *  A saved file lists one "frames x height x width" entry per source in
   *  order; an entry with more than one frame was a clip. When the entries
   *  don't add up to the file's frames (an older or edited file), a file
   *  whose source was a video is treated as one clip. */
  function clipRuns(visual) {
    if (!visual || !(visual.t > 1)) return [];
    const counts = String(visual.source_shape || "").split("+")
      .map((e) => parseInt(e.trim().split("x")[0], 10)).filter((n) => n > 0);
    if (counts.length && counts.reduce((a, b) => a + b, 0) === visual.t) {
      const runs = []; let at = 0;
      for (const n of counts) {
        if (n > 1) runs.push(Array.from({ length: n }, (_, k) => at + k));
        at += n;
      }
      return runs;
    }
    return visual.source === "video" ? [Array.from({ length: visual.t }, (_, k) => k)] : [];
  }

  /** True when the frames of a clip no longer sit together, whole and in
   *  their original order, in what Save would write. */
  function clipBroken() {
    if (!editing?.clipRuns?.length) return false;
    const order = editPlan().order;
    return editing.clipRuns.some((run) => {
      const at = order.indexOf(run[0]);
      return at < 0 || run.some((idx, k) => order[at + k] !== idx);
    });
  }

  function startEdit(it) {
    if (!it.visual && !it.audio) return;
    if (editing) cancelEdit(false);
    editing = { name: it.name, it, visual: it.visual, audio: it.audio, decoded: false, decodeError: "", subject: it.subject_name || "",
      appearance: it.appearance || "", voiceDesc: it.voice_description || "", retained: it.retained_attributes || "",
      copy: !!it.bundle, copyName: `${it.label} copy` };      // a bundle is only ever saved as a copy
    // The file's own shape, in pixels: what new pictures are fitted to.
    let w = (it.visual?.w || 0) * 16, h = (it.visual?.h || 0) * 16;
    const first = String(it.visual?.source_shape || "").split("+")[0].trim().split("x");
    if (it.visual && it.visual.mode !== "encode" && first.length === 3) { h = (+first[1] || 0) * 16; w = (+first[2] || 0) * 16; }
    editing.px = [Math.max(16, w), Math.max(16, h)];
    editing.clipRuns = clipRuns(it.visual);
    const inClip = new Set(editing.clipRuns.flat());
    const stored = [];
    for (let i = 0; i < (it.visual?.t || 0); i++) {
      stored.push({ stored: i, name: `Frame ${i + 1}`, origin: "stored", use: true, clip: inClip.has(i),
        rec: { kind: "picture", file: "", name: `Frame ${i + 1}` }, dim: { w: editing.px[0], h: editing.px[1], turned: true } });
    }
    if (it.audio) stored.push({ storedVoice: true, name: "Voice", origin: "stored", use: true, voice: true,
      rec: { kind: "audio", file: "" }, dim: { w: 0, h: 0, dur: it.audio.seconds || 0, turned: true } });
    sources.unshift(...stored);
    // Thumbnails come from a decode; reuse one that shows every frame plain.
    const last = inspectResults.get(it.name);
    if (last && last.strength >= 1 && last.view === "frames" && (last.images || []).length === (it.visual?.t || 0)
        && (!it.audio || (last.audio || []).length)) seedStored(last);
    else queueInspect(it, { forEdit: true });
    resumed = false;               // a fresh edit, not something carried over
    view.tab = "create"; paintTabs();
  }
  function seedStored(job) {
    const imgs = job.images || [], aud = job.audio || [];
    for (const x of sources) {
      if (x.stored != null && imgs[x.stored] && !(imgs.length === 1 && /\.webp$/i.test(imgs[0].filename))) x.rec.file = tempRef(imgs[x.stored]);
      if (x.storedVoice && aud[0]) x.rec.file = tempRef(aud[0]);
    }
    editing.decoded = true;
  }
  function cancelEdit(repaint = true) {
    editing = null;
    for (let i = sources.length - 1; i >= 0; i--) if (isStored(sources[i])) sources.splice(i, 1);
    if (repaint) paintTabs();
  }
  /** Library name the copy will get (same folder as the original). */
  function copyTarget() {
    const nm = cleanName(editing?.copyName || "");
    if (!nm) return "";
    return editing.it.folder ? `${editing.it.folder}/${nm}` : nm;
  }
  /** What Save would send, or null when nothing changed. */
  function editPlan() {
    if (!editing) return null;
    const u = used();
    const looks = u.filter(isLook);
    const adds = looks.filter((x) => !isStored(x));
    const order = looks.map((x) => (isStored(x) ? x.stored : `a${adds.indexOf(x)}`));
    const same = !adds.length && order.length === (editing.visual?.t || 0) && order.every((v, i) => v === i);
    const newVoice = u.find((x) => x.voice && !isStored(x)) || null;
    const storedVoiceKept = u.some((x) => x.storedVoice);
    let voice = "";
    if (newVoice) voice = "new";
    else if (editing.audio && !storedVoiceKept) voice = "remove";
    const subject = (editing.subject || "").trim();
    const nameChanged = subject !== (editing.it.subject_name || "");
    const nameBad = !!subject && !SUBJECT_OK.test(subject);
    const appearance = oneLine(editing.appearance), voiceDesc = oneLine(editing.voiceDesc);
    const appearanceChanged = appearance !== (editing.it.appearance || "");
    const voiceDescChanged = voiceDesc !== (editing.it.voice_description || "");
    const retained = oneLine(editing.retained);
    const retainedChanged = retained !== (editing.it.retained_attributes || "");
    const descBad = appearance.length > DESC_LIMIT || voiceDesc.length > DESC_LIMIT || retained.length > DESC_LIMIT;
    return { order, adds, same, voice, newVoice, looks: looks.length,
      changed: !same || !!voice || nameChanged || appearanceChanged || voiceDescChanged || retainedChanged,
      subject, nameChanged, nameBad, appearance, appearanceChanged, voiceDesc, voiceDescChanged,      subject, nameChanged, nameBad, appearance, appearanceChanged, voiceDesc, voiceDescChanged,
      retained, retainedChanged, descBad };
  }

  /* ---- create tab */
  const dropIn = el("input", { type: "file", multiple: true, accept: "image/*,video/*,audio/*", style: { display: "none" },
    onchange: (e) => { addFiles([...e.target.files]); e.target.value = ""; } });
  const srcBar = el("div", { class: "mgk-srcbar" });
  const sourceList = el("div", { class: "mgk-sources" });
  const jobsEl = el("div", { class: "mgk-jobs" });
  const form = el("div", { class: "mgk-form" });
  const budgetEl = el("div", { class: "mgk-budgetline" });
  const createBtn = el("button", { class: "mgk-btn primary", onclick: () => submit() }, "Create");
  // Click target only: drops are taken by the whole dialog (see below).
  const drop = el("div", { class: "mgk-drop", onclick: () => dropIn.click() },
    "Drop or paste pictures, clips or audio anywhere here, or click to choose", dropIn);
  setChildren(createPane,
    el("div", { class: "mgk-cbar" },
      el("span", { class: "mgk-fh" }, "Sources"),
      el("span", { class: "mgk-grow" })),
    el("div", { class: "mgk-createbody" },
      el("div", { class: "mgk-ccol" }, drop, srcBar, sourceList),
      el("div", { class: "mgk-ccol" }, form, el("div", { class: "mgk-crow" }, createBtn), budgetEl, jobsEl)));

  // One RefMod from everything (a stack) is the default; one per source is
  // for turning a batch of unrelated items into separate references.
  let combine = st.combine !== false;
  let stackName = "";
  let subjectName = "", appearanceText = "", voiceText = "", retainedText = "";
  let resumed = false;           // this tab was picked back up from a draft

  /* ---- unfinished work survives the dialog being closed: the Close button,
   *      Escape, or a click on the dimmed page around it. Everything lives in
   *      this closure, so the draft holds the live objects and reopening the
   *      library hands them to the new one. */
  function keepDraft() {
    const busy = jobs.some((j) => j.status !== "done" && j.status !== "error");
    if (!editing && !sources.length && !stackName && !subjectName && !appearanceText && !voiceText && !retainedText && !busy) return;
    libDraft = { sources: [...sources], editing, combine, stackName, subjectName,
      appearance: appearanceText, voice: voiceText, retained: retainedText, jobs: [...jobs], decodes: [...inspectJobs], tab: view.tab };
  }
  /** Take a draft back up. Sources the caller sent again (a loader's "send
   *  media" for files already on the list) keep their place in the draft. */
  function resumeDraft(d) {
    const had = new Set(d.sources.map((x) => x.rec.file).filter(Boolean));
    for (let i = sources.length - 1; i >= 0; i--) if (had.has(sources[i].rec.file)) sources.splice(i, 1);
    sources.unshift(...d.sources);
    editing = d.editing; combine = d.combine; stackName = d.stackName;
    subjectName = d.subjectName; appearanceText = d.appearance; voiceText = d.voice; retainedText = d.retained || "";
    jobs.push(...d.jobs);
    for (const [pid, job] of d.decodes) inspectJobs.set(pid, job);
    // Queue runs carry on while the library is shut; listen again and let the
    // history poll fill in anything that finished in the meantime.
    const live = [...d.jobs.filter((j) => j.status !== "done" && j.status !== "error").map((j) => j.prompt_id),
      ...d.decodes.map(([pid]) => pid)];
    if (live.length) { hook(); live.forEach(watchJob); }
    resumed = !!editing || sources.length > 0 || !!stackName || !!subjectName || !!appearanceText || !!voiceText || !!retainedText;
  }
  /** Empty the Create tab: the "Start fresh" button on a resumed draft. */
  function clearDraft() {
    sources.splice(0, sources.length);
    stackName = subjectName = appearanceText = voiceText = retainedText = "";
    resumed = false;
    paintCreate();
  }
  const isLook = (s) => s.rec.kind === "picture" || s.rec.kind === "video";
  const used = () => sources.filter((x) => x.use);

  async function addFiles(list) {
    for (const f of list) {
      const fd = new FormData(); fd.append("file", f);
      try {
        const r = await postApi("/magik/upload", { body: fd });
        const d = await r.json(); if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        const rec = { file: d.file, kind: d.kind, name: d.name, has_audio: !!d.has_audio, audio_mode: "paired",
          duration: d.duration, width: d.width, height: d.height };
        sources.push(sourceFromRec(rec, "upload"));
      } catch (err) { toast(`Couldn't upload ${f.name}: ${err.message}`, 5000); }
    }
    paintTabs();
  }
  /** Delete the Create tab's uploads (input/magik/refmod_uploads) nothing
   *  needs now: those a finished job used, or with none given, any left over
   *  from a day or more ago. What's still listed here stays. */
  function sweepUploads(files = null, prompt_id = null) {
    postApi("/magik/refmod_uploads/sweep", { headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files, prompt_id, keep: sources.map((x) => x.rec.file) }) }).catch(() => {});
  }
  /* ---- sizes: from the record when the loader knows them, else read off
   *      the file in the browser. Needed for the token estimate. */
  function probe(x) {
    if (x.dim || x.probing) return;
    const r = x.rec, done = (d) => { x.dim = d; x.probing = false; schedulePaint(); };
    if (r.width && r.height && (r.kind !== "video" || r.duration)) {
      // An upload record's size already describes the picture.
      x.dim = { w: +r.width, h: +r.height, dur: +r.duration || 0, turned: true }; return;
    }
    x.probing = true;
    if (r.kind === "picture") {
      const im = new Image(); im.onload = () => done({ w: im.naturalWidth, h: im.naturalHeight });
      im.onerror = () => { x.probing = false; }; im.src = viewURL(r.file);
    } else if (r.kind === "video") {
      const v = document.createElement("video"); v.preload = "metadata"; v.muted = true;
      // The loader's own duration wins: the browser's includes the audio
      // track, which can run a little longer than the picture.
      v.onloadedmetadata = () => done({ w: v.videoWidth, h: v.videoHeight, dur: +r.duration || v.duration || 0 });
      v.onerror = () => { x.probing = false; }; v.src = viewURL(r.file);
    } else { x.probing = false; }
  }
  /** Repaint the Create tab once a size arrives: the trim captions, stack
   *  previews and shape note all depend on it, not just the token line.
   *  Several probes finishing together make one repaint, and a repaint
   *  waits while you're typing in one of the tab's fields so it never
   *  steals the caret (re-checked on a timer: a focus-loss event isn't
   *  always delivered, e.g. when the window itself isn't focused). */
  let paintQueued = false;
  function schedulePaint() {
    paintBudget();
    if (paintQueued) return;
    paintQueued = true;
    const run = () => {
      if (!paintQueued) return;                 // a full repaint already ran
      const a = document.activeElement;
      if (a && a.isConnected && createPane.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox") {
        setTimeout(run, 250);                   // look again once you've moved on
        return;
      }
      paintQueued = false;
      if (view.tab === "create") paintCreate();
    };
    // A timer rather than requestAnimationFrame: browsers pause the latter
    // in background tabs, and a size can land while you're elsewhere.
    setTimeout(run, 30);
  }
  /** Size of the picture after its quarter turns, before any crop. */
  function turnedDims(x) {
    const turn = ((parseInt(x.rec.rotate, 10) || 0) % 360 + 360) % 360;
    return !x.dim.turned && (turn === 90 || turn === 270) ? [x.dim.h, x.dim.w] : [x.dim.w, x.dim.h];
  }
  /** Width and height the encoder will see: crop and quarter turns applied. */
  function effDims(x) {
    if (!x.dim) return null;
    let [w, h] = turnedDims(x);
    w *= x.rec.crop?.w || 1; h *= x.rec.crop?.h || 1;
    return [Math.max(1, w), Math.max(1, h)];
  }
  /** H3's video VAE works in chunks of 17 frames: it stores 2 latent frames
   *  for the first chunk and 5 more per chunk after that, so a clip is cut to
   *  5, 22, 39, 56… source frames (fewer than 5 are taken as they are). */
  const h3Take = (n) => (n <= 1 ? 1 : n < 5 ? n : n - ((n - 5) % 17));
  const h3Stored = (n) => (n <= 1 ? 1 : 5 * Math.ceil(n / 17) - 3);
  /** Source frames a clip has after its trim, or null while unknown. */
  function clipFrames(x) {
    if (!x.dim?.dur) return null;
    const t0 = Number(x.rec.trim?.start) || 0;
    const t1 = x.rec.trim?.end != null ? Number(x.rec.trim.end) : x.dim.dur;
    return Math.max(1, Math.round(Math.max(0, t1 - t0) * 24) + (x.rec.trim ? 1 : 0));
  }
  /** A trimmed voice keeps its whole trim; Voice seconds only cuts the others. */
  const voiceTrimmed = (x) => Number(x.rec.trim?.start) > 0 || Number(x.rec.trim?.end) > 0;
  /** Seconds of a voice Create keeps, or null while its length is unknown. */
  function voiceSeconds(x) {
    const dur = x.dim?.dur || +x.rec.duration || 0;
    if (!voiceTrimmed(x)) return dur ? Math.min(dur, st.audio_max_seconds) : null;
    const t1 = Number(x.rec.trim.end) > 0 ? Number(x.rec.trim.end) : dur;
    return t1 ? Math.max(0, t1 - (Number(x.rec.trim.start) || 0)) : null;
  }
  /** "12.0 s voice (about 960 tokens)" for the voices kept, at about 80 tokens a second. */
  function voicesText(list) {
    const secs = list.map(voiceSeconds);
    if (secs.some((v) => v == null)) return "voice";
    const total = secs.reduce((a, b) => a + b, 0);
    return `${total.toFixed(1)} s voice (about ${fmt(Math.round(total * 80))} tokens)`;
  }
  /** Latent frames one source contributes, or null while its length is unknown. */
  function framesOf(x) {
    if (x.rec.kind === "picture") return 1;
    const n = clipFrames(x);
    return n == null ? null : h3Stored(h3Take(Math.min(st.latent_frames, n)));
  }
  /** "22 frames from the start → 7 stored" for the Clip frames setting. */
  const clipFramesHint = () => {
    const take = h3Take(st.latent_frames), stored = h3Stored(take);
    return `${take} frame${take === 1 ? "" : "s"} from the clip's start \u2192 ${stored} stored` +
      (take !== st.latent_frames ? ` (H3 encodes whole chunks: ${st.latent_frames} is cut to ${take})` : "");
  };
  /** Full or Compressed: the setting, or the file's own mode while editing. */
  const fullMode = () => (editing ? editing.visual?.mode === "encode" : st.mode === "Full Reference");
  /** Token estimate for a set of look sources saved as one RefMod. */
  function estimate(list) {
    const looks = list.filter(isLook);
    if (!looks.length) return { tokens: 0, frames: 0, known: true };
    if (editing) {
      // Every frame costs what the file's frames cost; new ones take its shape.
      const per = editing.visual && editing.visual.t ? editing.visual.tokens / editing.visual.t : 0;
      let frames = 0, known = true;
      for (const x of looks) { const f = isStored(x) ? 1 : framesOf(x); if (f == null) known = false; else frames += f; }
      return { tokens: Math.round(per * frames), frames, known };
    }
    const first = effDims(looks[0]);
    let tokens = 0, frames = 0, known = !!first;
    const full = st.mode === "Full Reference";
    for (const x of looks) {
      const f = framesOf(x), d = effDims(x);
      if (f == null || !d || !first) { known = false; continue; }
      // In a stack every frame takes the first source's shape.
      const [w, h] = looks.length > 1 ? first : d;
      tokens += f * (full ? fullTokens(w, h, st.ref_resolution) : compressedTokens(w, h, st.ref_resolution, st.grid));
      frames += f;
    }
    return { tokens, frames, known };
  }
  const limitText = () => (st.max_tokens > 0 ? `limit ${fmt(st.max_tokens)}` : "no limit");

  /** The shape every frame of the stack takes, or null when nothing is
   *  being stacked (one per source, or a single picture or clip). Full:
   *  the first source's canvas at the chosen resolution. Compressed: the
   *  pooled grid anchored on its proportions. */
  function stackTarget() {
    if (editing) {
      if (!editing.visual || !used().some((x) => isLook(x) && !isStored(x))) return null;
      const [w, h] = editing.px;
      return { mode: fullMode() ? "full" : "compressed", aspect: w / h, first: null, lock: editing.px };
    }
    if (!combine) return null;
    const looks = used().filter(isLook);
    if (looks.length < 2) return null;
    const d = effDims(looks[0]);
    if (!d) return null;
    const [w0, h0] = d;
    if (st.mode === "Full Reference") {
      const sc = Math.min(1, st.ref_resolution / Math.min(w0, h0));
      const tw = Math.max(32, pyRound(w0 * sc / 32) * 32), th = Math.max(32, pyRound(h0 * sc / 32) * 32);
      return { mode: "full", aspect: tw / th, first: looks[0] };
    }
    // Compressed pools every frame to one grid shaped like the first photo,
    // so the others are measured against that photo's own proportions.
    return { mode: "compressed", aspect: w0 / h0, first: looks[0] };
  }

  /** The line under Create: what will be made and what it costs. Blocks the
   *  button when something is over the limit — nothing is ever trimmed. */
  let blocked = false;
  function paintBudget() {
    const u = used();
    blocked = false;
    let line, cls = "";
    if (editing) {
      const plan = editPlan(), e = estimate(u), t = editing.visual?.t || 0;
      const voiceNote = (plan.voice === "new" ? ` · new ${voicesText([plan.newVoice])}` : plan.voice === "remove" ? " · voice removed" : "") +
        (plan.nameChanged ? (plan.subject ? ` · named ${plan.subject}` : " · subject name cleared") : "") +
        (plan.appearanceChanged || plan.voiceDescChanged || plan.retainedChanged ? " · descriptions updated" : "");
      const copyTo = editing.copy ? copyTarget() : null;
      if (editing.decodeError) { cls = "over"; line = `Couldn't decode the stored frames: ${editing.decodeError}`; }
      else if (plan.nameBad) { blocked = true; cls = "over"; line = SUBJECT_RULE; }
      else if (plan.descBad) { blocked = true; cls = "over"; line = DESC_RULE; }
      else if (editing.copy && !copyTo) { blocked = true; cls = "over"; line = "Give the copy a name."; }
      else if (editing.copy && nameTaken(copyTo)) { blocked = true; cls = "over"; line = `"${copyTo}" already exists — pick another name.`; }
      else if (!plan.changed && !editing.copy) line = `${t} frame${t === 1 ? "" : "s"} · ${fmt(editing.visual?.tokens || 0)} tokens · nothing changed yet`;
      else if (editing.visual && !plan.looks) { blocked = true; cls = "over"; line = "That would leave no frames — delete the RefMod instead."; }
      else if (!e.known) line = `${t} → ${e.frames}+ frames${voiceNote} · working out the size…`;
      // Only growth is held to the limit: dropping frames from a big file must still save.
      else if (st.max_tokens > 0 && e.tokens > st.max_tokens && e.tokens > (editing.visual?.tokens || 0)) {
        blocked = true; cls = "over";
        line = `About ${fmt(e.tokens)} tokens — over the ${fmt(st.max_tokens)} limit. Raise the limit or untick some frames.`;
      } else line = `${t} → ${e.frames} frame${e.frames === 1 ? "" : "s"}${voiceNote} · about ${fmt(e.tokens)} tokens (${limitText()})` +
        (editing.copy ? ` · saved as "${copyTo}"` : "");
      budgetEl.className = "mgk-budgetline " + cls;
      budgetEl.textContent = (cls ? "⚠ " : "") + line;
      createBtn.disabled = blocked || (!plan.changed && !editing.copy) || !!editing.decodeError;
      createBtn.textContent = blocked ? "Can't save" : editing.copy ? "Save as a copy" : plan.changed ? "Save changes" : "No changes";
      return;
    }
    // where Create saves each one: the Folder setting plus its name
    const target = (name) => [...String(st.subfolder || "").split("/").map(cleanName), cleanName(name)].filter(Boolean).join("/");
    const taken = !u.length ? [] : (combine ? [stackName || defaultStackName()] : u.map((x) => x.name))
      .filter((name) => nameTaken(target(name)));
    if (!u.length) { line = ""; }
    else if (taken.length) {
      blocked = true; cls = "over";
      line = `${taken.map((name) => `"${name}"`).join(", ")} ${taken.length === 1 ? "is" : "are"} already in the library — pick another name.`;
    } else if (combine) {
      const e = estimate(u), looks = u.filter(isLook).length;
      const voices = u.filter((x) => x.voice), voice = voices.length ? ` + ${voicesText(voices)}` : "";
      if (!looks) line = `One voice RefMod · ${voicesText(voices)}`;
      else if (!e.known) line = `One RefMod · ${looks} source${looks === 1 ? "" : "s"}${voice} · working out the size…`;
      else if (st.max_tokens > 0 && e.tokens > st.max_tokens) {
        blocked = true; cls = "over";
        line = `About ${fmt(e.tokens)} tokens — over the ${fmt(st.max_tokens)} limit. Raise the limit, lower the ` +
          "resolution or clip frames, use Compressed, or untick some sources.";
      } else line = `One RefMod · ${e.frames} frame${e.frames === 1 ? "" : "s"} · about ${fmt(e.tokens)} tokens (${limitText()})${voice}`;
    } else {
      const each = u.map((x) => ({ x, e: estimate([x]) }));
      const over = each.filter(({ e }) => e.known && st.max_tokens > 0 && e.tokens > st.max_tokens);
      const biggest = Math.max(0, ...each.filter(({ e }) => e.known).map(({ e }) => e.tokens));
      if (over.length) {
        blocked = true; cls = "over";
        line = `${over.length === 1 ? "One source is" : `${over.length} sources are`} over the ${fmt(st.max_tokens)} limit: ` +
          over.map(({ x }) => x.name).join(", ") + ". Raise the limit, lower the resolution or clip frames, or untick them.";
      } else line = `${u.length} RefMod${u.length === 1 ? "" : "s"} · largest about ${fmt(biggest)} tokens (${limitText()})`;
    }
    budgetEl.className = "mgk-budgetline " + cls;
    budgetEl.textContent = (cls ? "⚠ " : "") + line;
    const n = u.length;
    createBtn.disabled = !n || blocked;
    createBtn.textContent = blocked ? (taken.length ? "Name taken" : "Over the token limit")
      : !n ? "Create" : combine ? "Create 1 RefMod" : `Create ${n} RefMod${n === 1 ? "" : "s"}`;
  }

  let noteEl = null;
  /** Full vs Compressed in plain words, with each one's token cost at the
   *  current settings: for the first picture or clip in the list, else a
   *  1024 px square. The basis is in the figure's hover text, not on screen. */
  function modeNote() {
    const full = st.mode === "Full Reference";
    const first = used().find((x) => isLook(x) && effDims(x));
    let [w, h] = first ? effDims(first) : [1024, 1024];
    const what = first ? `${first.name} (${Math.round(w)}×${Math.round(h)})` : "a 1024 px square picture";
    const ft = fullTokens(w, h, st.ref_resolution), ct = compressedTokens(w, h, st.ref_resolution, st.grid);
    const basis = `For ${what} at the current settings`;
    const row = (on, title, tag, cost, body) => el("div", { class: "mgk-noterow" + (on ? " on" : "") },
      el("div", { class: "mgk-notehead" },
        el("span", {}, el("b", {}, title), el("i", {}, ` · ${tag}`)),
        el("span", { title: basis }, `${fmt(cost)} tokens / frame`)),
      el("div", {}, body));
    noteEl = el("div", { class: "mgk-note" },
      row(full, "Full", "more detail, slower", ft,
        "Keeps as much of the picture as possible. Use it when the details matter: a face, a particular " +
        "character, a product, or text that needs to stay readable."),
      row(!full, "Compressed", "lighter, faster", ct,
        "Keeps the overall look (colours, layout, shapes and style) but not the fine details. Good for a " +
        "setting, a style or a mood, or when you want to use lots of references at once."),
      el("div", { class: "mgk-notefoot" }, "Not sure? Make one of each and try them with the same prompt."));
    return noteEl;
  }

  function paintSrcBar() {
    if (editing) {
      const v = editing.visual, [pw, ph] = editing.px;
      const shape = v ? `${v.mode === "encode" ? "Full" : "Compressed"} · ${pw}×${ph}` : "voice only";
      setChildren(srcBar,
        el("div", { class: "mgk-cbar" },
          el("span", { class: "mgk-fh" }, `Editing ${editing.it.label}`),
          el("span", { class: "mgk-dim" }, shape),
          el("span", { class: "mgk-grow" }),
          el("button", { class: "mgk-btn", onclick: () => cancelEdit() }, "Cancel")),
        el("div", { class: "mgk-cbar" },
          el("label", { class: "mgk-inline", title: editing.it.bundle
              ? "A bundle from ComfyUI-MiniMaxH3Mod is always saved as a copy: new standalone files, with the bundle left as it is"
              : "Leave the original as it is and write the result as a new RefMod" },
            el("input", { type: "checkbox", checked: editing.copy, disabled: !!editing.it.bundle,
              onchange: (e) => { editing.copy = e.target.checked; paintCreate(); } }), "Save as a copy"),
          editing.copy ? el("input", { class: "mgk-search", value: editing.copyName, "aria-label": "Name for the copy",
            placeholder: "name for the copy", style: { flex: "1 1 160px" },
            onchange: (e) => { editing.copyName = cleanName(e.target.value); e.target.value = editing.copyName; paintBudget(); } }) : null,
          editing.copy && editing.it.folder ? el("span", { class: "mgk-dim" }, `in ${editing.it.folder}/`) : null),
        el("div", { class: "mgk-srchint" },
          "The stored frames are listed first. Untick or remove the ones you don't want, drag to reorder, and drop new " +
          "pictures or clips in to add them — they're encoded to this file's size and shape (" +
          "edges trimmed to fit). Frames you keep are copied as they are, never re-encoded." +
          (editing.audio ? " Adding an audio file, or ticking a clip's soundtrack, replaces the voice; untick the stored voice to remove it."
                         : " Add an audio file, or tick a clip's soundtrack, to give it a voice.")),
        resumed ? el("div", { class: "mgk-srchint" }, "Picked up where you left off when the library was closed.") : null,
        editing.clipRuns.length
          ? el("div", { class: "mgk-srchint" + (clipBroken() ? " warn" : "") },
              clipBroken()
                ? "Some frames from a video clip have been removed, reordered or split up. The frames " +
                  "you keep are still copied exactly, but they no longer play as the motion they were " +
                  "made from, which can make results drift. To change a clip, re-trim it and create " +
                  "the RefMod again."
                : "Frames marked \u201cpart of a clip\u201d were encoded together from a video. Keep them " +
                  "together and in order; removing or reordering them can break up the motion.")
          : null,
        !editing.decoded && !editing.decodeError ? el("div", { class: "mgk-srchint" }, "Decoding the stored frames for their thumbnails…") : null);
      return;
    }
    const looks = used().filter(isLook).length;
    const seg = el("div", { class: "mgk-seg", role: "group", "aria-label": "How many RefMods" },
      el("button", { class: combine ? "on" : "", onclick: () => { combine = true; st.combine = true; saveSettings(st); paintCreate(); } },
        "One RefMod from all"),
      el("button", { class: combine ? "" : "on", onclick: () => { combine = false; st.combine = false; saveSettings(st); paintCreate(); } },
        "One per source"));
    const kids = [seg];
    if (resumed) kids.push(el("div", { class: "mgk-srchint" },
      "Picked up where you left off when the library was closed. ",
      el("button", { class: "mgk-btn mgk-sm", onclick: () => clearDraft() }, "Start fresh")));
    if (combine) {
      kids.push(el("label", { class: "mgk-ilabel" }, "Name",
        el("input", { class: "mgk-search", value: stackName || defaultStackName(), "aria-label": "RefMod name",
          onchange: (e) => { stackName = cleanName(e.target.value); e.target.value = stackName || defaultStackName(); paintBudget(); } })));
      if (looks > 1) {
        const full = st.mode === "Full Reference";
        kids.push(el("div", { class: "mgk-srchint" },
          `The ${looks} pictures and clips become one reference, one frame each. They all take the first one's ` +
          `shape, and the others have their edges trimmed to fit, so put your ` +
          "best-framed photo first. Drag to reorder. In prompts it's cited as one video, like <Video 1>."));
        const t = stackTarget();
        if (t) {
          const bad = used().filter((x) => isLook(x) && x !== t.first && effDims(x))
            .filter((x) => { const [w, h] = effDims(x); return fitOf(w / h, t).keep < 0.8; }).length;
          if (bad) kids.push(el("div", { class: "mgk-srchint warn" },
            `${bad === 1 ? "1 photo is" : `${bad} photos are`} a very different shape from the first and will be ` +
            `trimmed noticeably — see the previews.`));
        }
      }
    }
    setChildren(srcBar, kids);
  }

  function paintCreate() {
    paintQueued = false;                        // this repaint covers any pending one
    sources.forEach(probe);
    paintSrcBar();
    const firstLook = editing ? null : used().find(isLook);
    const target = stackTarget();
    setChildren(sourceList, sources.length ? sources.map((x, i) => sourceRow(x, i, x === firstLook, target))
      : el("div", { class: "mgk-status" }, "Nothing to encode yet."));
    const num = (key, label, min, max, step, title, hint) => {
      const sub = hint ? el("span", { class: "mgk-dim mgk-numhint" }, hint()) : null;
      return el("label", { class: "mgk-ilabel", title }, label,
        el("input", { class: "mgk-num", type: "number", min, max, step, value: st[key],
          onchange: (e) => { st[key] = clampSetting(key, e.target.value, st[key]); e.target.value = st[key]; saveSettings(st);
            if (key === "ref_resolution" || key === "grid") noteEl?.replaceWith(modeNote());
            if (sub) sub.textContent = hint();
            if (key === "latent_frames") paintCreate(); else paintBudget(); } }),
        sub);
    };
    const vaeSel = (key, label, guess) => {
      if (!st[key] && vaes.length) st[key] = vaes.find((v) => guess.test(v)) || "";
      return el("label", { class: "mgk-ilabel" }, label,
        el("select", { class: "mgk-sel", onchange: (e) => { st[key] = e.target.value; saveSettings(st); } },
          el("option", { value: "" }, "(choose)"), vaes.map((v) => el("option", { value: v, selected: v === st[key] }, v))));
    };
    /** Subject name, appearance, retained attributes and voice in the settings
     *  pane, away from the RefMod file names. Appearance and retained attributes
     *  only with a look, voice only with a voice. */
    const subjectField = () => {
      const descInput = (label, value, hint, onset) => el("input", { class: "mgk-search", value: value || "",
        placeholder: hint, "aria-label": label, oninput: (e) => onset(e.target.value) });
      if (editing || combine) {
        const u = used();
        const hasLook = editing ? !!editing.visual || u.some((x) => isLook(x) && !isStored(x)) : u.some(isLook);
        const hasVoice = editing ? !!editing.audio || u.some((x) => x.voice && !isStored(x)) : u.some((x) => x.voice);
        const set = (key, v) => {
          if (editing) { editing[key] = v; paintBudget(); return; }
          if (key === "subject") subjectName = v; else if (key === "appearance") appearanceText = v;
          else if (key === "retained") retainedText = v; else voiceText = v;
        };
        return el("div", { class: "mgk-descfields" },
          el("label", { class: "mgk-ilabel", title: SUBJECT_TIP }, "Subject name",
            el("input", { class: "mgk-search", value: editing ? editing.subject : subjectName, placeholder: "optional, e.g. Bob",
              "aria-label": "Subject name", oninput: (e) => { keepNameChars(e); set("subject", e.target.value.trim()); } })),
          hasLook ? el("label", { class: "mgk-ilabel", title: APPEARANCE_TIP }, "Appearance",
            descInput("Appearance", editing ? editing.appearance : appearanceText, "optional, like auburn hair and a green coat",
              (v) => set("appearance", v))) : null,
          hasLook ? el("label", { class: "mgk-ilabel", title: RETAINED_TIP }, "Retained attributes",
            descInput("Retained attributes", editing ? editing.retained : retainedText, RETAINED_HINT,
              (v) => set("retained", v))) : null,
          hasVoice ? el("label", { class: "mgk-ilabel", title: VOICE_TIP }, "Voice",
            descInput("Voice", editing ? editing.voiceDesc : voiceText, "optional, like low, husky voice",
              (v) => set("voiceDesc", v))) : null);
      }
      const rows = used();
      if (!rows.length) return null;
      return el("div", { class: "mgk-ilabel", title: SUBJECT_TIP }, "Subject names and descriptions",
        el("div", { class: "mgk-subjrows" }, rows.map((x) => {
          x._subjLabel = el("span", { title: x.name }, x.name);
          return el("div", { class: "mgk-subjitem" },
            el("label", { class: "mgk-subjrow" }, x._subjLabel,
              el("input", { class: "mgk-search", value: x.subject || "", placeholder: "subject name", "aria-label": `Subject name for ${x.name}`,
                oninput: (e) => { keepNameChars(e); x.subject = e.target.value.trim(); } })),
            isLook(x) ? descInput(`Appearance for ${x.name}`, x.appearance, "appearance, optional", (v) => { x.appearance = v; }) : null,
            isLook(x) ? descInput(`Retained attributes for ${x.name}`, x.retained, "retained attributes, optional \u2014 tattoos, scars\u2026",
              (v) => { x.retained = v; }) : null,
            x.voice ? descInput(`Voice for ${x.name}`, x.voiceDesc, "voice, optional", (v) => { x.voiceDesc = v; }) : null);
        })));
    };
    const needVoice = used().some((x) => x.voice && !isStored(x)), needLook = used().some((x) => isLook(x) && !isStored(x));
    if (editing) {
      setChildren(form,
        el("div", { class: "mgk-fh" }, "Settings"),
        subjectField(),
        el("div", { class: "mgk-grid2" },
          num("max_tokens", "Max tokens", 0, 1048576, 256, "Refuses to save anything bigger than this, unless it's no " +
            "bigger than the file already is. 0 = no limit."),
          num("latent_frames", "Clip frames", 1, 1024, 1, "Frames taken from the start of each added clip, after its trim.", clipFramesHint),
          num("audio_max_seconds", "Voice seconds", 0.5, 600, 0.5, VOICE_SECONDS_TIP)),
          el("div", { class: "mgk-fh", style: { marginTop: "8px" } }, "Models"),
        needLook ? vaeSel("videoVae", "H3 video VAE", /minimax.*video|h3.*video/i) : null,
        needVoice ? vaeSel("audioVae", "H3 audio VAE", /minimax.*audio|h3.*audio/i) : null,
        !needLook && !needVoice ? el("div", { class: "mgk-dim" }, "Keeping and reordering needs no model.") : null,
        el("div", { class: "mgk-dim", style: { fontSize: "calc(10.5px * var(--magik-fs, 1))" } },
          "Runs through the queue like any workflow; watch progress here or in the queue panel."));
      paintBudget(); paintJobs();
      return;
    }
    setChildren(form,
      el("div", { class: "mgk-fh" }, "Settings"),
      el("label", { class: "mgk-ilabel" }, "Folder", el("input", { class: "mgk-search", value: st.subfolder, placeholder: "(root)",
        onchange: (e) => { st.subfolder = e.target.value.trim(); saveSettings(st); paintBudget(); } })),
      subjectField(),
      el("label", { class: "mgk-ilabel" }, "Mode", el("select", { class: "mgk-sel", onchange: (e) => { st.mode = e.target.value; saveSettings(st); paintCreate(); } },
        ["Full Reference", "Compressed Reference"].map((m) => el("option", { value: m, selected: st.mode === m }, m)))),
      modeNote(),
      el("div", { class: "mgk-grid2" },
        num("ref_resolution", "Resolution (short edge)", 256, 2048, 32, "Pictures are scaled down to this before encoding, never up."),
        num("max_tokens", "Max tokens", 0, 1048576, 256, "Refuses to create anything bigger than this. 0 = no limit."),
        st.mode === "Compressed Reference" ? num("grid", "Grid (long edge)", 2, 64, 2, "How small Compressed goes. 16 is up to 64 tokens per frame.") : null,
        st.mode === "Compressed Reference" ? num("refinement_steps", "Refinement steps", 0, 5000, 50, "How long Compressed is tuned toward the full picture.") : null,
        num("latent_frames", "Clip frames", 1, 1024, 1, "Frames taken from the start of each clip, after its trim. Trim the clip to the moment you want first.", clipFramesHint),
        num("audio_max_seconds", "Voice seconds", 0.5, 600, 0.5, VOICE_SECONDS_TIP)),
      el("label", { class: "mgk-ilabel" }, "Concept", el("select", { class: "mgk-sel",
          onchange: (e) => { st.concept_type = e.target.value; saveSettings(st); paintCreate(); } },
        CONCEPTS.map((c) => el("option", { value: c, selected: c === st.concept_type }, c)))),
      el("label", { class: "mgk-inline" }, el("input", { type: "checkbox", checked: st.write_preview,
        onchange: (e) => { st.write_preview = e.target.checked; saveSettings(st); } }), "Save a preview image beside each file"),
      el("div", { class: "mgk-fh", style: { marginTop: "8px" } }, "Models"),
      needLook || !needVoice ? vaeSel("videoVae", "H3 video VAE", /minimax.*video|h3.*video/i) : null,
      needVoice ? vaeSel("audioVae", "H3 audio VAE", /minimax.*audio|h3.*audio/i) : null,
      el("div", { class: "mgk-dim", style: { fontSize: "calc(10.5px * var(--magik-fs, 1))" } },
        "Runs through the queue like any workflow; watch progress here or in the queue panel."));
    paintBudget();
    paintJobs();
  }

  /** What a voice keeps, for its row. */
  function voiceRow(x) {
    const s = voiceSeconds(x), dur = x.dim?.dur || +x.rec.duration || 0;
    const what = voiceTrimmed(x) ? (s == null ? "its trim kept" : `${s.toFixed(1)} s kept (its trim)`)
      : s == null ? `up to ${st.audio_max_seconds} s kept (Voice seconds)`
      : dur > st.audio_max_seconds ? `first ${s.toFixed(1)} s kept (Voice seconds)` : `all ${s.toFixed(1)} s kept`;
    return `voice: ${what}` + (s != null ? ` · about ${fmt(Math.round(s * 80))} tokens` : "");
  }
  let dragSrc = null;
  function moveSource(from, to) {
    if (from === to || from < 0 || to < 0 || from >= sources.length || to >= sources.length) return;
    const [m] = sources.splice(from, 1); sources.splice(to, 0, m); paintCreate();
  }
  const SOURCE_WORD = { picture: "Image", video: "Video", audio: "Audio" };
  function sourceRow(x, i, setsFrame, target) {
    const k = x.rec.kind === "picture" ? "image" : x.rec.kind;
    const bits = [];
    const d = isStored(x) ? null : effDims(x);
    if (d) bits.push(`${Math.round(d[0])}×${Math.round(d[1])}`);
    if (x.stored != null) bits.push(x.clip ? "kept as stored \u00b7 part of a clip" : "kept as stored");
    if (x.dim?.dur || x.rec.duration) bits.push(`${Number(x.dim?.dur || x.rec.duration).toFixed(1)} s`);
    if (x.rec.trim && (x.rec.trim.start || x.rec.trim.end)) bits.push(`trim ${Number(x.rec.trim.start || 0).toFixed(1)}–${x.rec.trim.end != null ? Number(x.rec.trim.end).toFixed(1) : "end"} s`);
    if (x.rec.crop) bits.push("cropped");
    const f = isLook(x) && x.use ? framesOf(x) : null;
    const row = el("div", { class: "mgk-src" + (x.use ? "" : " off") + (dragSrc === i ? " dragging" : "") },
      el("button", { class: "mgk-grip", draggable: true, title: "Drag to reorder (or arrow keys)",
        onkeydown: (e) => { if (e.key === "ArrowUp") { e.preventDefault(); moveSource(i, i - 1); }
          if (e.key === "ArrowDown") { e.preventDefault(); moveSource(i, i + 1); } } }, "⠇"),
      el("input", { type: "checkbox", checked: x.use, "aria-label": "Use this source", onchange: (e) => { x.use = e.target.checked; paintCreate(); } }),
      el("div", { class: "mgk-srcleft" },
        isStored(x) && !x.rec.file
          ? el("div", { class: "mgk-sprev" }, el("span", { class: "mgk-dim" }, editing?.decodeError ? "no preview" : "decoding…"))
          : target && x.use && isLook(x) && !isStored(x)
          ? fitPreview(x.rec, target, setsFrame, () => `${x.name} · ` + (setsFrame ? "sets dataset size and aspect ratio"
              : effDims(x) ? fitCaption(fitOf(effDims(x)[0] / effDims(x)[1], target)).toLowerCase() : ""))
          : sourcePreview(x.rec, x.name),
        el("div", { class: "mgk-srckindrow" },
          el("span", { class: `mgk-kind ${KIND[k]?.cls || "pic"}` }, isStored(x) ? "STORED" : (KIND[k]?.short || "REF")),
          el("span", { class: "mgk-srcpos", title: "Place in the list — the order frames are stored in. Drag to reorder." },
            `${x.stored != null ? "Frame" : x.storedVoice ? "Voice" : SOURCE_WORD[x.rec.kind] || "Source"} ${i + 1}/${sources.length}`))),
      el("div", { class: "mgk-srcmain" },
        combine || editing
          ? el("div", { class: "mgk-srctitle" }, el("b", {}, x.name),
              combine && setsFrame && used().filter(isLook).length > 1 ? el("span", { class: "mgk-framechip",
                title: "Every photo in this RefMod is made this size and shape (portrait, landscape or square). " +
                  "The others have their edges trimmed to match." },
                "Sets dataset size and aspect ratio") : null)
          : el("input", { class: "mgk-search", value: x.name, "aria-label": "RefMod name", onchange: (e) => {
              x.name = cleanName(e.target.value); e.target.value = x.name; if (x._subjLabel) x._subjLabel.textContent = x.name;
              paintBudget(); } }),
        el("div", { class: "mgk-dim" }, [x.origin, ...bits].filter(Boolean).join(" · ")),
        f != null ? el("div", { class: "mgk-dim" }, x.rec.kind === "video"
          ? (() => { const n = clipFrames(x), take = h3Take(Math.min(st.latent_frames, n));
              return `first ${take} of ${n} frames \u2192 ${f} stored frame${f === 1 ? "" : "s"}`; })()
          : `${f} frame${f === 1 ? "" : "s"}`) : null,
        target && x.use && isLook(x) && !isStored(x) && !setsFrame && effDims(x) ? (() => {
          const [w, h] = effDims(x), fit = fitOf(w / h, target);
          return el("div", { class: "mgk-fitcap" + (fit.keep < 0.8 ? " warn" : "") }, fitCaption(fit));
        })() : null,
        (x.rec.kind === "video" && x.rec.has_audio) ? el("label", { class: "mgk-inline" },
          el("input", { type: "checkbox", checked: x.voice, onchange: (e) => { x.voice = e.target.checked; paintCreate(); } }), "include its soundtrack as a voice") : null,
        x.voice && x.use && !isStored(x) ? el("div", { class: "mgk-dim" }, voiceRow(x)) : null,
        null),
      el("button", { class: "mgk-x", title: isStored(x) ? "Drop this from the RefMod" : "Remove from the list",
        onclick: () => { sources.splice(i, 1); paintTabs(); } }, "×"));
    row.addEventListener("dragstart", (e) => {
      if (!e.target.closest?.(".mgk-grip")) { e.preventDefault(); return; }
      dragSrc = i; row.classList.add("dragging");
      try { e.dataTransfer.setData("text/x-mgk-src", String(i)); e.dataTransfer.effectAllowed = "move"; } catch (_) {}
    });
    row.addEventListener("dragover", (e) => {
      if (dragSrc == null || dragSrc === i) return;
      e.preventDefault(); row.classList.add("drop-before");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop-before"));
    row.addEventListener("drop", (e) => {
      if (dragSrc == null) return;
      e.preventDefault(); e.stopPropagation();
      const from = dragSrc; dragSrc = null; moveSource(from, i);
    });
    row.addEventListener("dragend", () => { if (dragSrc != null) { dragSrc = null; paintCreate(); } });
    return row;
  }

  /* ---- submit through the queue */
  async function submit() {
    if (editing) return submitEditPlan();
    const use = used();
    if (!use.length) return;
    paintBudget();
    if (blocked) { toast(budgetEl.textContent.replace(/^⚠ /, ""), 5000); return; }
    const needLook = use.some(isLook), needVoice = use.some((x) => x.voice);
    if (needLook && !st.videoVae) { toast("Choose the H3 video VAE first", 4000); return; }
    if (needVoice && !st.audioVae) { toast("Choose the H3 audio VAE first", 4000); return; }
    // Create's resolution decides the encoded size; nothing rides along from elsewhere.
    const recOf = (x) => { const r = { ...x.rec }; delete r.resize; if (r.kind === "video") r.audio_mode = x.voice ? "paired" : "off"; return r; };
    const groups = combine
      ? [{ name: stackName || defaultStackName(), members: use, subject: subjectName, appearance: appearanceText, voiceDesc: voiceText,
           retained: retainedText }]
      : use.map((x) => ({ name: x.name, members: [x], subject: x.subject || "", appearance: x.appearance || "", voiceDesc: x.voiceDesc || "",
           retained: x.retained || "" }));
    const names = groups.map((g) => g.name);
    if (names.some((n) => !n)) { toast("Every RefMod needs a name", 4000); return; }
    if (groups.some((g) => g.subject && !SUBJECT_OK.test(g.subject))) { toast(SUBJECT_RULE, 5000); return; }
    if (groups.some((g) => [g.appearance, g.voiceDesc, g.retained].some((t) => oneLine(t).length > DESC_LIMIT))) {
      toast(DESC_RULE, 5000); return; }
    if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) { toast("Two sources have the same name", 4000); return; }
    const prompt = {}; let id = 1;
    const vid = needLook ? String(id++) : null;
    if (vid) prompt[vid] = { class_type: "VAELoader", inputs: { vae_name: st.videoVae } };
    const aid = needVoice ? String(id++) : null;
    if (aid) prompt[aid] = { class_type: "VAELoader", inputs: { vae_name: st.audioVae } };
    for (const g of groups) {
      const inputs = { name: g.name, subfolder: st.subfolder || "", mode: st.mode, ref_resolution: st.ref_resolution,
        grid: st.grid, latent_frames: st.latent_frames, refinement_steps: st.refinement_steps, max_tokens: st.max_tokens,
        audio_max_seconds: st.audio_max_seconds, concept_type: st.concept_type, description: "",
        subject_name: g.subject || "",
        appearance: g.members.some(isLook) ? oneLine(g.appearance) : "",
        voice_description: g.members.some((x) => x.voice) ? oneLine(g.voiceDesc) : "",
        retained_attributes: g.members.some(isLook) ? oneLine(g.retained) : "",
        write_preview: !!st.write_preview, source: JSON.stringify(g.members.map(recOf)) };
      if (vid && g.members.some(isLook)) inputs.vae = [vid, 0];
      if (aid && g.members.some((x) => x.voice)) inputs.audio_vae = [aid, 0];
      prompt[String(id++)] = { class_type: CREATE_NAME, inputs };
    }
    createBtn.disabled = true;
    try {
      // Core's own queue route: no pack token involved, and ComfyUI manages
      // the VAEs' memory as for any workflow.
      const r = await api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, client_id: api.clientId }) });
      const d = await r.json();
      if (!r.ok || d.error) {
        const errs = Object.values(d.node_errors || {}).flatMap((n) => (n.errors || []).map((e) => e.message || e.details || ""));
        throw new Error((d.error && (d.error.message || d.error)) + (errs.length ? ": " + errs.join("; ") : ""));
      }
      jobs.unshift({ prompt_id: d.prompt_id, names, status: "queued", msg: `#${d.number} in the queue`, progress: 0, saved: [],
        files: use.map((x) => x.rec.file) });
      hook(); watchJob(d.prompt_id); paintJobs();
      subjectName = appearanceText = voiceText = retainedText = "";   // these belong to the RefMod just made
      toast(`Queued ${names.length === 1 ? names[0] : `${names.length} RefMods`}`);
    } catch (err) {
      toast(`Couldn't queue: ${err.message}`, 6000);
    } finally { paintBudget(); }
  }

  /** Save an edit: one Edit node run with the frame order, the additions
   *  and the voice change; the library rescans and reselects the file. */
  async function submitEditPlan() {
    const plan = editPlan();
    paintBudget();
    if (!plan || (!plan.changed && !editing.copy) || blocked) return;
    const saveAs = editing.copy ? copyTarget() : "";
    const needLook = plan.adds.length > 0, needVoice = plan.voice === "new";
    if (needLook && !st.videoVae) { toast("Choose the H3 video VAE first", 4000); return; }
    if (needVoice && !st.audioVae) { toast("Choose the H3 audio VAE first", 4000); return; }
    const recOf = (x) => { const r = { ...x.rec }; delete r.resize; if (r.kind === "video") r.audio_mode = x.voice ? "paired" : "off"; return r; };
    const prompt = {}; let id = 1;
    const vid = needLook ? String(id++) : null;
    if (vid) prompt[vid] = { class_type: "VAELoader", inputs: { vae_name: st.videoVae } };
    const aid = needVoice ? String(id++) : null;
    if (aid) prompt[aid] = { class_type: "VAELoader", inputs: { vae_name: st.audioVae } };
    const file = (editing.visual || editing.audio).file;
    const inputs = { file, frames: editing.visual && !plan.same ? JSON.stringify(plan.order) : "",
      add: JSON.stringify(plan.adds.map(recOf)), latent_frames: st.latent_frames, audio_max_seconds: st.audio_max_seconds,
      voice: plan.voice === "new" ? JSON.stringify(recOf(plan.newVoice)) : plan.voice, save_as: saveAs,
      subject_name: plan.nameChanged ? (plan.subject || "-") : "",
      appearance: plan.appearanceChanged ? (plan.appearance || "-") : "",
      voice_description: plan.voiceDescChanged ? (plan.voiceDesc || "-") : "",
      retained_attributes: plan.retainedChanged ? (plan.retained || "-") : "",
      };
    if (vid) inputs.vae = [vid, 0];
    if (aid) inputs.audio_vae = [aid, 0];
    prompt[String(id++)] = { class_type: EDIT_NAME, inputs };
    if (needVoice) {
      const dur = plan.newVoice.dim?.dur || plan.newVoice.rec.duration || 0, cap = st.audio_max_seconds;
      if (!voiceTrimmed(plan.newVoice) && dur > cap + 0.05) toast(`Keeping the first ${cap} s of the ${dur.toFixed(1)} s voice — "Voice seconds" sets the limit`, 6000);
    }
    createBtn.disabled = true;
    try {
      const r = await api.fetchApi("/prompt", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, client_id: api.clientId }) });
      const d = await r.json();
      if (!r.ok || d.error) {
        const errs = Object.values(d.node_errors || {}).flatMap((n) => (n.errors || []).map((e) => e.message || e.details || ""));
        throw new Error((d.error && (d.error.message || d.error)) + (errs.length ? ": " + errs.join("; ") : ""));
      }
      const usedNew = used().filter((x) => !isStored(x));
      jobs.unshift({ prompt_id: d.prompt_id, names: [saveAs || editing.it.label], status: "queued", msg: `#${d.number} in the queue`,
        progress: 0, saved: [], edit: editing.name, show: saveAs || editing.name, consumed: usedNew });
      hook(); watchJob(d.prompt_id); paintJobs();
      toast(saveAs ? `Queued a copy as ${saveAs}` : `Queued the changes to ${editing.it.label}`);
    } catch (err) {
      toast(`Couldn't queue: ${err.message}`, 6000);
    } finally { paintBudget(); }
  }

  let hooked = false, gone = false;      // gone: this dialog is closed; its pollers stop
  const onEvt = {
    executing: (e) => { const j = jobs.find((x) => x.prompt_id === e.detail?.prompt_id); if (j && e.detail?.node) { j.status = "running"; j.msg = j.frames ? "decoding…" : "encoding…"; paintJobs(); } },
    progress: (e) => { const j = jobs.find((x) => x.prompt_id === e.detail?.prompt_id); if (j && e.detail?.max) { j.progress = e.detail.value / e.detail.max; paintJobs(); } },
    executed: (e) => { if (inspectEvent("executed", e)) return; const j = jobs.find((x) => x.prompt_id === e.detail?.prompt_id); const saved = e.detail?.output?.refmod_saved; if (j && saved) { j.saved.push(...saved); paintJobs(); } },
    execution_error: (e) => {
      if (inspectEvent("error", e)) return;
      const j = jobs.find((x) => x.prompt_id === e.detail?.prompt_id); if (!j) return;
      j.status = "error"; j.msg = e.detail?.exception_message || "failed"; paintJobs();
      // files finished before the failure keep their frames
      if (j.frames) { toast(`Couldn't store encoder frames: ${j.msg}`, 6000); load(true); }
    },
    execution_success: async (e) => {
      if (inspectEvent("success", e)) return;
      const j = jobs.find((x) => x.prompt_id === e.detail?.prompt_id); if (!j) return;
      j.status = "done"; j.msg = `saved ${j.saved.length} file${j.saved.length === 1 ? "" : "s"}`; j.progress = 1; paintJobs();
      if (j.frames) {
        await load(true);
        toast(j.saved.length ? `Stored encoder frames in ${j.saved.length} RefMod${j.saved.length === 1 ? "" : "s"}`
          : "Those RefMods already had their encoder frames");
        return;
      }
      if (j.edit) {
        // The file changed: forget its old decode, leave edit mode, show it.
        inspectResults.delete(j.edit);
        if (editing && editing.name === j.edit) cancelEdit(false);
        for (const x of j.consumed || []) { const k = sources.indexOf(x); if (k >= 0) sources.splice(k, 1); }
        sweepUploads((j.consumed || []).map((x) => x.rec.file), j.prompt_id);
        await load(true);
        if (panel) panel.refresh();
        toast(`Saved ${j.names.join(", ")}`);
        highlight.add(j.show);
        view.tab = "library"; paintTabs(); drawGrid();
        if (view.selected !== j.show) select(j.show);
        return;
      }
      j.saved.forEach((f) => highlight.add(f.replace(/\.(safetensors|png)$/, "").replace(/_(visual|audio)$/, "")));
      await load(true);
      toast(`Created ${j.names.join(", ")}`);
      sources.splice(0, sources.length, ...sources.filter((s) => !s.use));
      sweepUploads(j.files, j.prompt_id);
      view.tab = "library"; view.sort = "new"; sort.value = "new"; paintTabs(); drawGrid();
    },
  };
  function hook() { if (hooked) return; hooked = true; for (const [k, f] of Object.entries(onEvt)) api.addEventListener(k, f); }
  function unhook() { if (!hooked) return; hooked = false; for (const [k, f] of Object.entries(onEvt)) api.removeEventListener(k, f); }
  function paintJobs() {
    setChildren(jobsEl, jobs.slice(0, 6).map((j) => el("div", { class: `mgk-job ${j.status}` },
      el("div", { class: "mgk-jobhead" }, el("span", {}, j.names.join(", ")), el("span", { class: "mgk-dim" }, j.msg)),
      j.status === "running" ? el("div", { class: "mgk-bar2" }, el("div", { style: { width: `${Math.round(j.progress * 100)}%` } })) : null)));
    paintFramesBtn();
  }

  /* ---- data */
  async function load(rescan) {
    try {
      const [resp, vr] = await Promise.all([
        api.fetchApi("/magik/refmods", { cache: "no-store" }),
        vaes.length ? null : api.fetchApi("/models/vae").catch(() => null)]);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      items = data.items || []; roots = data.roots || []; packInstalled = data.pack_installed !== false;
      if (vr && vr.ok) { try { const v = await vr.json(); vaes = Array.isArray(v) ? v : []; } catch (e) { vaes = []; } }
      drawFolders(); drawGrid(); paintFramesBtn(); paintBudget();
      if (view.selected) { if (byName(view.selected)) paintInspector(); else select(null); }
      if (rescan && panel) panel.refreshFrom(items);
    } catch (e) {
      setChildren(grid, el("div", { class: "mgk-status err" }, `Couldn't read the RefMod library: ${e.message}`));
      summary.textContent = "";
    }
  }
  if (resume) resumeDraft(resume);
  sweepUploads();
  paintTabs();
  load(false).then(() => {
    if (editing && !byName(editing.name)) {          // edited away or deleted while the library was shut
      toast(`${editing.it.label} is no longer in the library — the edit was dropped.`, 5000);
      cancelEdit(false); resumed = false; paintTabs();
    }
    if (opts.select) reveal(opts.select);
    if (view.tab === "create") paintCreate();
  });
  if (view.tab === "library") search.focus();
}

/* -------------------------------------------------------- register */

app.registerExtension({
  name: "Magik.RefModStack",
  async beforeRegisterNodeDef(nodeType, nodeData) {
    if (ENCODE_NAMES.has(nodeData.name)) {
      // Wiring around a Text Encode can change which stack feeds it; redraw the panels.
      const prev = nodeType.prototype.onConnectionsChange;
      nodeType.prototype.onConnectionsChange = function () {
        const r = prev?.apply(this, arguments);
        setTimeout(refreshStackLabels, 0);
        return r;
      };
      return;
    }
    if (!STACK_NAMES.has(nodeData.name)) return;

    const onNodeCreated = nodeType.prototype.onNodeCreated;
    nodeType.prototype.onNodeCreated = function () {
      const r = onNodeCreated?.apply(this, arguments);
      try {
        const w = this.widgets?.find((x) => x.name === "stack_state");
        if (w) { w.hidden = true; w.type = "hidden"; w.computeSize = () => [0, -4]; }
        this._mmrPanel = new StackPanel(this);
        // Not in the properties panel: it would squeeze this to its own width.
        const widget = this.addDOMWidget("mmr_panel", "div", this._mmrPanel.root, { serialize: false, hideInPanel: true });
        this._mmrWidget = widget;
        applyStoredStackScale(this, { force: true });
      } catch (err) {
        console.error("[Magik RefMod Stack] setup failed:", err);
        try { this.addWidget("button", "⚠ UI failed — click", null, () => {
          alert("Magik RefMod Stack could not build its interface.\n\n" + err);
        }); } catch (e2) { /* nothing more to do */ }
      }
      return r;
    };

    const onResize = nodeType.prototype.onResize;
    nodeType.prototype.onResize = function (size) {
      try {
        const min = this.computeSize();
        size[0] = Math.max(NODE_W, size[0]);
        size[1] = Math.max(min[1], size[1]);
      } catch (e) { /* leave it */ }
      return onResize?.apply(this, arguments);
    };

    const onConfigure = nodeType.prototype.onConfigure;
    nodeType.prototype.onConfigure = function () {
      const r = onConfigure?.apply(this, arguments);
      // The saved size is applied after onNodeCreated sized the node, so a
      // workflow saved with a shorter node would draw the panel past its
      // bottom edge. Grow back to the panel's minimum; never shrink.
      applyStoredStackScale(this, { force: false });
      setTimeout(() => this._mmrPanel?.reload(), 0);
      return r;
    };

    // Chain position and the labels footer follow the wires.
    const onConnectionsChange = nodeType.prototype.onConnectionsChange;
    nodeType.prototype.onConnectionsChange = function () {
      const r = onConnectionsChange?.apply(this, arguments);
      setTimeout(() => { for (const p of StackPanel.all) if (p.root.isConnected) p.render(); }, 0);
      return r;
    };

    const onRemoved = nodeType.prototype.onRemoved;
    nodeType.prototype.onRemoved = function () {
      this._mmrPanel?.destroy();
      return onRemoved?.apply(this, arguments);
    };
  },
});
