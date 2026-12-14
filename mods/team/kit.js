import { div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView } from "gpui-base";
import { spaces, panes, terminals, agents, layout, run, settings } from "herdr";

// Shared by the panel mods. Source: kit/kit.js.
// Herdr loads a mod's modules only from inside its own folder (no ../, no
// symlinks), so each mod that imports "./kit.js" carries its own copy. Edit
// kit/kit.js, then run `python3 kit/kit.py` to refresh the copies.

// --- Layout and place --------------------------------------------------------

export function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// Blocks of this mod in the shown layout, each with the nodes above it.
function blocks(mod, node, up = [], out = []) {
  if (!node || typeof node !== "object") return out;
  if (node.content?.mod === mod) out.push([...up, node]);
  for (const child of node.children ?? []) blocks(mod, child, [...up, node], out);
  return out;
}

// Shown: a block of this mod with nothing hidden above it that is its stacks'
// active child. Not in the layout (an overlay, a check): shown.
export function shown(mod) {
  const paths = blocks(mod, layout());
  return !paths.length || paths.some(path => path.every((n, i) => !n.hidden
    && (n.type !== "stack" || i === path.length - 1 || (n.active ?? n.children?.[0]?.id) === path[i + 1].id)));
}

// The focused space: its machine (null on this computer) and its name, which
// the app view gives the rig it shows.
export function where() {
  const space = spaces().find(s => s.active);
  return { machine: space?.machine ?? null, rig: space?.name ?? null };
}

// Focus the pane showing an OpenRig seat ("name@rig") on the focused space's
// machine: the one in this space first, then one in the space named after the
// rig, then the only one. Returns why not, or null.
export function focusSeat(session) {
  const [name, rig] = String(session ?? "").split("@");
  if (!name) return "No seat";
  const here = spaces().find(s => s.active), machine = here?.machine ?? null;
  // Remote ids carry "<machine>/"; this computer's don't.
  const onMachine = (id) => { const s = String(id ?? ""), i = s.indexOf("/"); return (i > 0 ? s.slice(0, i) : null) === machine; };
  const tabs = new Set((here?.tabs ?? []).map(t => t.id));
  const shownHere = new Set(panes().filter(p => p.terminal && tabs.has(p.tab)).map(p => p.terminal));
  const ts = terminals().filter(t => t.name === name && onMachine(t.address));
  const as = agents().filter(a => (a.pane_name === name || a.title === name) && onMachine(a.space));
  const term = ts.find(t => shownHere.has(t.address)) ?? ts.find(t => String(t.where ?? "").split(" / ")[0] === rig) ?? (ts.length === 1 ? ts[0] : null);
  const agent = as.find(a => here && a.space === here.id) ?? as.find(a => a.space_name === rig) ?? (as.length === 1 ? as[0] : null);
  const address = term?.address ?? agent?.address;
  if (!address) return `No terminal for ${session} here`;
  run(agents().some(a => a.address === address) ? "agent.focus" : "pane.focus", { terminal: address });
  return null;
}

// --- Text ---------------------------------------------------------------------

// ssh and rig print notes ("Pseudo-terminal will not be allocated", "Project
// unbound: ...") around their JSON.
export function parse(out) {
  const starts = [out.indexOf("{"), out.indexOf("[")].filter(n => n >= 0);
  if (!starts.length) throw new Error(lastLine(out) || "no output");
  const from = Math.min(...starts), to = out.lastIndexOf(out[from] === "{" ? "}" : "]");
  return JSON.parse(out.slice(from, to + 1));
}

export const lastLine = (s) => (s ?? "").trim().split("\n").pop() ?? "";
export const clip = (s, n) => (s ?? "").length > n ? s.slice(0, n).trimEnd() + "…" : s ?? "";
export const home = (s) => (s ?? "").replace(/(^|[\s(`'"])\/(?:Users|home)\/[\w.-]+(?=\/|\b)/g, "$1~");
export const seatName = (session) => (session ?? "").split("@")[0];

// How long ago an epoch-ms time was: 5m, 3h, 12d, 2mo. The future (a remote
// clock running ahead) reads 1m; NaN reads empty.
export const ago = (ms) => {
  const s = (Date.now() - ms) / 1000;
  return Number.isNaN(s) ? "" : s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : s < 86400 ? `${Math.round(s / 3600)}h`
    : s < 86400 * 45 ? `${Math.round(s / 86400)}d` : `${Math.round(s / 86400 / 30)}mo`;
};

// argv as a person would type it. The mods run arrays; this string is only shown or copied.
export const quote = (a) => /^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
export const shell = (argv) => argv.map(quote).join(" ");

// --- Views --------------------------------------------------------------------

// A small action button. onClick gets cx; the caller takes focus first if it needs the keyboard.
export function actionButton(id, label, hint, t, onClick, { primary = false } = {}) {
  return h_flex().id(id).flex_none().h(22).px(7).gap(5).items_center().rounded(5).text_size(11).cursor_pointer()
    .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
    .hover(s => s.bg(primary ? t.accent : t.hover))
    .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
    .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
    .child(label)
    .when(Boolean(hint), e => e.child(div().text_size(10).text_color(primary ? t.solid_foreground : t.dim).child(hint)));
}

const MD_MAX = 120000, RAW_LINES = 3000;

// A read-only file over the panel: title and path, Readable/Raw when the text
// renders as markdown, Close. o: {title, path, text, raw, on}; text is
// undefined while reading and null when unreadable. id names the scroll areas;
// button(id, label, hint, onClick) draws the caller's buttons; prepare turns the
// text (cut at MD_MAX) into the markdown shown; below goes between the header
// and the body.
export function fileOverlay(o, t, { id, markdown, button, onRaw, onClose, prepare = (s) => s, below = null }) {
  const font = String(settings()?.font_family ?? ""), ready = typeof o.text === "string";
  const note = (color, words) => div().px(12).py(8).text_size(11).text_color(color).child(words);
  let body;
  if (o.text === undefined) body = note(t.dim, "Reading…");
  else if (o.text === null) body = note(t.ansi1, `Couldn't read this file on ${o.on ?? "this computer"}`);
  else if (markdown && !o.raw) {
    const md = prepare(o.text.length > MD_MAX ? o.text.slice(0, MD_MAX) + "\n\n*…cut short, see Raw*" : o.text);
    body = div().size_full().px(12).py(6).text_size(12).text_color(t.foreground)
      .child(TextView.markdown(`${id}-md`, md)
        .selectable(true).scrollable(true).raw_html(false).on_link_click((url, cx) => cx.open_url(url)));
  } else {
    // Every line as written. flex_none keeps wrapped lines from being squeezed onto each other.
    const lines = o.text.split("\n");
    body = div().size_full().relative()
      .child(v_flex().id(id).absolute().inset_0().overflow_y_scroll().px(12).py(8).text_size(11).text_color(t.foreground)
        .when(Boolean(font), e => e.font_family(font))
        .children(lines.slice(0, RAW_LINES).map(l => div().flex_none().w_full().line_height("15px").child(l || " ")))
        .when(lines.length > RAW_LINES, e => e.child(div().flex_none().text_color(t.dim).child(`${lines.length - RAW_LINES} more lines`))))
      .child(Scrollbar.vertical(id).absolute().inset_0());
  }
  return v_flex().absolute().inset_0().bg(t.background)
    .child(h_flex().h(34).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
      .child(div().flex_none().font_semibold().text_size(12).child(o.title))
      .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.dim).child(home(o.path ?? "")))
      .when(ready && markdown, e => e.child(button("overlay-raw", o.raw ? "Readable" : "Raw", "r", onRaw)))
      .child(button("overlay-close", "Close", "esc", onClose)))
    .when(Boolean(below), e => e.child(below))
    .child(div().flex_1().min_h(0).child(body));
}

// A desktop app starts with a bare PATH (/usr/bin:/bin:…), where `rig` usually isn't: npm, Volta and Homebrew
// install it under the home folder or /opt. So the bare name is looked up with those folders after PATH.
// A `rig` prop that names a path or another program runs as written. Returns exec's [program, args].
const FIND_RIG = 'PATH="$PATH:$HOME/.volta/bin:$HOME/.local/bin:$HOME/.npm-global/bin:/opt/homebrew/bin:/usr/local/bin"; export PATH; exec rig "$@"';
export const onPath = ([program, ...args]) => program === "rig" ? ["sh", ["-c", FIND_RIG, "rig", ...args]] : [program, args];
