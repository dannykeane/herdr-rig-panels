import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, ScrollHandle } from "gpui-base";
import { exec, readTextFile, theme, window, props, settings, checking } from "herdr";
import { Buffer } from "buffer";
import { where, focusSeat, shown, parse, lastLine, clip, home, ago, shell, seatName, actionButton, fileOverlay, onPath } from "./kit.js";

// Derived from Herdr.app's shipped `changes` mod 0.1.18 (Apache License 2.0;
// LICENSE in Herdr.app/Contents/Resources) and changed throughout.
//
// Team, for the focused space's rig: who is on it, what each seat may do, and
// whether it runs what its files say. Read-only. The only rig commands are
// `ps`, `seat status`, `queue list`, `spec show` and `config get`; every other
// call reads. The handover and permission commands are shown in full and only
// ever copied.
//
// Seats come from `rig ps --nodes --rig <rig> --json --full` (the relay's cache
// holds the compact list, which lacks the spec hash and launch times). Where
// the files are is what OpenRig recorded, never a search: the spec from
// `rig spec show <rig-id> --json`; each seat's delivered culture, role and
// TEAM.md paths from GET /api/rigs/<id>/nodes/<seat> and the rig's spec root
// from the X-Rig-Root header of GET /api/rigs/<id>/spec, both on that
// machine's own daemon (no rig command prints either). A local: agent.yaml is
// under the folder OpenRig delivered that seat's agent files from, else under
// the recorded spec root. With no record, nothing is guessed. One shell hashes
// each agent.yaml and reads file times and role heads in one go.
//
// Drift is that hash against resolvedSpecHash (which covers the base
// agent.yaml only), the observed model against the configured one, context at
// 80%+, an unverified identity, and latestError. A culture or role file newer
// than the launch is only a hint that it may have changed since launch: it
// isn't counted as drift and doesn't prove the seat missed it (not shown for
// human terminals, nor for files in the OpenRig package, which upgrades
// rewrite). A change time is the earlier of the file's mtime and its last
// matching git commit, in its own repo or in the same path under a specRoots
// folder (shared-docs is a bulk copy: one copy gives every file the same
// mtime).
//
// Props, all optional:
//   rig: {<machine, or "local">: argv}   how to run rig on each machine; default ["rig"]
//   specRoots: [pattern]                 folders that may hold a git copy of a
//     rig's spec, used only to date a live file that matches the committed one
//     byte for byte; they never choose which spec or file is read. Each starts
//     with / or "~/" (the rig's machine's home); others are ignored. <rig> is
//     the rig's name, and * ? [ ] glob, as in "~/src/my-specs/*/<rig>".

const PS_EVERY_MS = 15000, SPEC_EVERY_MS = 300000, SEAT_EVERY_MS = 15000, FLASH_MS = 2500;
const CONTEXT_HIGH = 80, CULTURE_SHORT = 280; // only a runaway first sentence gets cut
const QUEUE_CLOSED = ["done", "closed", "resolved", "cancelled", "canceled", "superseded"];

// Shell helper: `roots LIST RIG` calls `visit DIR` for each folder the
// newline-separated specRoots LIST names for RIG. Each entry gets "~" and <rig>
// replaced, then is expanded unquoted with IFS empty: globbing happens, word
// splitting doesn't, and nothing in it is ever evaluated, so a quote, $(...)
// or ; in a prop stays text. A rig name outside [A-Za-z0-9._-] (or . or ..)
// expands no root.
const ROOTS = `NL='
'
roots() {
  case "$2" in ""|.|..|*[!A-Za-z0-9._-]*) return 0;; esac
  _l="$1"; _ifs="$IFS"
  while [ -n "$_l" ]; do
    case "$_l" in *"$NL"*) _r="\${_l%%"$NL"*}"; _l="\${_l#*"$NL"}";; *) _r="$_l"; _l="";; esac
    case "$_r" in "~") _r="$HOME";; "~/"*) _r="$HOME/\${_r#"~/"}";; esac
    while :; do case "$_r" in *"<rig>"*) _r="\${_r%%"<rig>"*}$2\${_r#*"<rig>"}";; *) break;; esac; done
    [ -n "$_r" ] || continue
    IFS=; set +f
    for _d in $_r; do IFS="$_ifs"; [ -d "$_d" ] && visit "$_d"; done
    IFS="$_ifs"
  done
  return 0
}`;

// One shell for every file the list needs. $1 the spec folder, $2 the rig,
// $3 specRoots, then: H hashes, M file times (GNU stat, then BSD), R the first
// 1200 bytes as base64, G the last commit time of the file in its own git
// repo, else of the same path under a specRoots folder, only when the
// committed blob is byte-for-byte the live file. Read-only git: rev-parse,
// hash-object without -w, log. One line out per argument.
const FACTS = `${ROOTS}
dir="$1"; rig="$2"; specroots="$3"; shift 3; export GIT_OPTIONAL_LOCKS=0
commit() {
  [ -z "$t" ] && [ -f "$1" ] || return 0
  d=\${1%/*}; f=\${1##*/}
  blob=$(git -C "$d" rev-parse -q --verify "HEAD:./$f" 2>/dev/null) || return 0
  [ "$blob" = "$(git -C "$d" hash-object "$p" 2>/dev/null)" ] || return 0
  t=$(git -C "$d" log -1 --format=%ct -- "$f" 2>/dev/null)
}
visit() { commit "$1/$rel"; }
for a; do p="\${a#?:}"
  case "$a" in
  H:*) if [ -f "$p" ]; then h=$( (sha256sum "$p" 2>/dev/null || shasum -a 256 "$p" 2>/dev/null) | cut -c1-64); printf 'H %s %s\\n' "\${h:--}" "$p"; else printf 'H - %s\\n' "$p"; fi;;
  M:*) m=$(stat -c %Y "$p" 2>/dev/null || stat -f %m "$p" 2>/dev/null); printf 'M %s %s\\n' "\${m:--}" "$p";;
  R:*) if [ -f "$p" ]; then printf 'R %s %s\\n' "$(head -c 1200 "$p" | base64 | tr -d '\\n')" "$p"; else printf 'R - %s\\n' "$p"; fi;;
  G:*) t=""; rel="\${p#"$dir"/}"
    if [ -f "$p" ] && command -v git >/dev/null 2>&1; then
      commit "$p"
      [ -n "$t" ] || [ "$rel" = "$p" ] || roots "$specroots" "$rig"
    fi
    printf 'G %s %s\\n' "\${t:--}" "$p";;
  esac
done`;

// --- YAML, the subset rig.yaml and agent.yaml use ---------------------------
// Block maps and sequences (including "- key: v" items), one-line flow lists
// and maps, quoted scalars, comments, and > / | block scalars.

function uncomment(line) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { if (i === 0 || /[\s:\[{,-]/.test(line[i - 1])) q = c; continue; }
    if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

const KEY = /^("(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'#\[{][^:#]*?)\s*:(?=\s|$)/;
const unquote = (s) => {
  s = s.trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length > 1) return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  if (s.startsWith("'") && s.endsWith("'") && s.length > 1) return s.slice(1, -1).replace(/''/g, "'");
  return s;
};
function scalar(s) {
  s = s.trim();
  if (s === "" || s === "~" || s === "null") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  return unquote(s);
}
// Splits "a, 'b, c', [d]" at top-level commas.
function splitFlow(s) {
  const out = [];
  let depth = 0, q = null, cur = "";
  for (const c of s) {
    if (q) { cur += c; if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === "[" || c === "{") depth++;
    if (c === "]" || c === "}") depth--;
    if (c === "," && depth === 0) { out.push(cur); cur = ""; continue; }
    cur += c;
  }
  if (cur.trim()) out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
}
function flow(s) {
  s = s.trim();
  if (s.startsWith("[") && s.endsWith("]")) return splitFlow(s.slice(1, -1)).map(flow);
  if (s.startsWith("{") && s.endsWith("}")) {
    const out = {};
    for (const part of splitFlow(s.slice(1, -1))) {
      const m = part.match(KEY);
      if (m) out[unquote(m[1])] = flow(part.slice(m[0].length));
    }
    return out;
  }
  return scalar(s);
}

function parseYaml(src) {
  const L = String(src ?? "").replace(/\r/g, "").split("\n").map(raw => {
    const text = uncomment(raw.replace(/\t/g, "  "));
    return { raw, ind: text.trim() ? text.search(/\S/) : -1, text: text.trim() };
  });
  let i = 0;
  const skip = () => { while (i < L.length && (L[i].ind < 0 || /^(---|\.\.\.)$/.test(L[i].text))) i++; };
  const dash = (t) => t === "-" || t.startsWith("- ");

  function block(ind) {
    skip();
    if (i >= L.length || L[i].ind < ind) return null;
    return dash(L[i].text) ? seq(L[i].ind) : map(L[i].ind);
  }
  function value(rest, ind) {
    if (/^[|>][+-]?\d*$/.test(rest)) {
      const lines = [];
      while (i < L.length && (L[i].ind < 0 || L[i].ind > ind)) lines.push(L[i++].raw);
      while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
      const cut = Math.min(...lines.filter(l => l.trim()).map(l => l.search(/\S/)));
      const body = lines.map(l => l.slice(Number.isFinite(cut) ? cut : 0));
      return rest[0] === "|" ? body.join("\n") : body.join("\n").replace(/([^\n])\n(?=[^\n])/g, "$1 ").trim();
    }
    // A flow list may run over several lines.
    if (rest.startsWith("[") && !rest.endsWith("]")) {
      while (i < L.length && !rest.endsWith("]")) rest += " " + (L[i++].text ?? "");
    }
    return flow(rest);
  }
  function seq(ind) {
    const out = [];
    for (skip(); i < L.length && L[i].ind === ind && dash(L[i].text); skip()) {
      const rest = L[i].text.slice(1).trim();
      if (!rest) { i++; out.push(block(ind + 1)); continue; }
      if (KEY.test(rest) && !rest.startsWith("[") && !rest.startsWith("{")) {
        // "- key: v": a map whose keys line up with the first one.
        const col = ind + L[i].text.indexOf(rest);
        L[i] = { ...L[i], ind: col, text: rest };
        out.push(map(col));
        continue;
      }
      i++;
      out.push(value(rest, ind));
    }
    return out;
  }
  function map(ind) {
    const out = {};
    for (skip(); i < L.length && L[i].ind === ind && !dash(L[i].text); skip()) {
      const m = L[i].text.match(KEY);
      if (!m) { i++; continue; }
      const key = unquote(m[1]), rest = L[i].text.slice(m[0].length).trim();
      i++;
      if (rest) { out[key] = value(rest, ind); continue; }
      skip();
      const nested = i < L.length && (L[i].ind > ind || (L[i].ind === ind && dash(L[i].text)));
      out[key] = nested ? block(L[i].ind) : null;
    }
    return out;
  }
  return block(0);
}

// --- Spec records and drift -------------------------------------------------

// The agent.yaml an agentRef names: path:<abs>; local:<rel> in the folder
// OpenRig delivered the seat's agent files from, else under the recorded spec
// root; builtin: has none.
function agentPath(ref, dir, folders = []) {
  if (!ref || ref.startsWith("builtin:")) return null;
  if (ref.startsWith("path:")) return `${ref.slice(5).replace(/\/+$/, "")}/agent.yaml`;
  if (!ref.startsWith("local:")) return null;
  const rel = ref.slice(6).replace(/^\.\//, "").replace(/\/+$/, "");
  const folder = folders.find(f => f?.endsWith(`/${rel}`)) ?? (dir ? `${dir}/${rel}` : null);
  return folder ? `${folder}/agent.yaml` : null;
}
const agentKind = (ref) => !ref ? null : ref.startsWith("builtin:") ? "builtin" : ref.startsWith("path:") ? "path" : ref.startsWith("local:") ? "local" : "other";

// The spec root in the headers of GET /api/rigs/<id>/spec.
function recordedRoot(headers) {
  const raw = String(headers ?? "").match(/^x-rig-root:[ \t]*(\S+)/im)?.[1];
  if (!raw) return null;
  try { return decodeURIComponent(raw); } catch { return raw; }
}

const join = (dir, rel) => !rel ? null : rel.startsWith("/") ? rel : dir ? `${dir}/${rel.replace(/^\.\//, "")}` : null;

const ROLE_FILE = /(^|\/)(roles\/[^/]+\.md|role\.md)$/;
const mostCommon = (list) => {
  const n = new Map();
  for (const x of list) if (x) n.set(x, (n.get(x) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

// What the list needs, per seat: its agent.yaml, and the culture, role and
// TEAM.md files OpenRig recorded delivering to it. records[seat] is that
// startupFiles list, or missing when it couldn't be read.
function specPlan(rows, { dir = null, rigSpec = null, records = {} } = {}) {
  const pods = new Map(), seats = new Map();
  for (const pod of Array.isArray(rigSpec?.pods) ? rigSpec.pods : []) if (pod?.id) pods.set(pod.id, pod.label ?? null);
  for (const row of rows ?? []) {
    const recorded = Array.isArray(records[row.logicalId]), files = recorded ? records[row.logicalId].filter(f => f?.path && f.absolutePath) : [];
    const named = (re) => files.find(f => re.test(f.path))?.absolutePath ?? null;
    const own = `${seatName(row.canonicalSessionName)}.md`;
    const rank = (f) => f.path.endsWith(`roles/${own}`) ? 0 : /(^|\/)roles\//.test(f.path) ? 1 : 2;
    seats.set(row.logicalId, {
      recorded,
      agent: agentPath(row.agentRef, dir, files.map(f => f.ownerRoot)),
      culture: files.find(f => f.path === rigSpec?.cultureFile)?.absolutePath ?? named(/(^|\/)CULTURE\.md$/),
      roles: [...new Set(files.filter(f => ROLE_FILE.test(f.path)).sort((a, b) => rank(a) - rank(b)).map(f => f.absolutePath))],
      team: named(/(^|\/)TEAM\.md$/),
    });
  }
  const all = [...seats.values()];
  return { dir, seats, pods, culture: mostCommon(all.map(x => x.culture)), team: mostCommon(all.map(x => x.team)), policy: rigSpec?.permissionPolicy ?? null };
}

function factArgs(plan) {
  const args = new Set();
  for (const s of plan.seats.values()) {
    if (s.agent) args.add(`H:${s.agent}`);
    for (const r of s.roles) { args.add(`M:${r}`); args.add(`R:${r}`); args.add(`G:${r}`); }
  }
  for (const c of new Set([plan.culture, ...[...plan.seats.values()].map(x => x.culture)])) if (c) { args.add(`M:${c}`); args.add(`R:${c}`); args.add(`G:${c}`); }
  if (plan.team) args.add(`M:${plan.team}`);
  return [...args];
}

function parseFacts(out) {
  const facts = { hash: {}, mtime: {}, head: {}, commit: {} };
  for (const line of (out ?? "").split("\n")) {
    const m = line.match(/^([HMRG]) (\S+) (.+)$/);
    if (!m) continue;
    const [, kind, v, p] = m, val = v === "-" ? null : v;
    if (kind === "H") facts.hash[p] = val && /^[0-9a-f]{64}$/.test(val) ? val : null;
    else if (kind === "M") facts.mtime[p] = val && /^\d+$/.test(val) ? Number(val) * 1000 : null;
    else if (kind === "G") facts.commit[p] = val && /^\d+$/.test(val) ? Number(val) * 1000 : null;
    else facts.head[p] = val ? Buffer.from(val, "base64").toString("utf8") : null;
  }
  return facts;
}

// The seat's launch: the later of startup completing and the last handover.
function launchedAt(row) {
  const ts = [row?.startupCompletedAt, row?.handoverAt].map(s => s ? Date.parse(s) : NaN).filter(n => !isNaN(n));
  return ts.length ? Math.max(...ts) : null;
}

// Percent used: of the configured compaction budget when there is one, else the window.
function contextOf(row) {
  const c = row?.contextUsage;
  if (!c || c.availability === "unknown") return null;
  const b = c.configuredBudget;
  if (typeof b?.usedPercentage === "number") return { pct: Math.round(b.usedPercentage), of: b.tokens, budget: true, window: c.contextWindowSize ?? null };
  if (typeof c.usedPercentage === "number") return { pct: Math.round(c.usedPercentage), of: c.contextWindowSize ?? null, budget: false };
  return null;
}

const bareModel = (m) => (m ?? "").replace(/\[[^\]]*\]$/, "").trim().toLowerCase();

// The first paragraph of prose (no front matter, headings, quotes or rules),
// whitespace folded, markdown still in.
function rawParagraph(text) {
  if (!text) return null;
  const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  const para = body.split(/\n\s*\n/).map(s => s.trim()).find(s => s && !/^(#|>|---|<!--|```)/.test(s));
  return para ? para.replace(/\s+/g, " ") : null;
}
const plain = (s) => s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
const firstParagraph = (text) => { const p = rawParagraph(text); return p ? plain(p) : null; };
// Split before stripping markdown: a sentence may start with `code`.
const firstSentence = (text) => { const p = rawParagraph(text); return p ? plain(p.split(/(?<=[.!?])\s+(?=[A-Z("`])/)[0]) : null; };

// A role in a few words: the role file's first sentence, without "You are".
function rolePhrase(text) {
  const first = firstSentence(text);
  if (!first) return null;
  const s = first.replace(/^You(?:'re| are)\s+/i, "").replace(/[.!]$/, "");
  return clip(s.charAt(0).toUpperCase() + s.slice(1), 90);
}

// When a spec file's content last changed: the earlier of its mtime and its
// matching git commit. A bulk copy rewrites the mtime but not the
// commit; a squash merge commits after the copy landed. Either alone can be
// later than the content; both later than a launch is real drift.
function changedAt(facts, file) {
  const commit = facts?.commit?.[file], mtime = facts?.mtime?.[file];
  if (commit && (!mtime || commit <= mtime)) return { at: commit, committed: true };
  return mtime ? { at: mtime, committed: false } : null;
}

// A file inside the OpenRig package (the kernel template): every upgrade
// rewrites it, and it has no git history, so its time says nothing.
const fromPackage = (file) => /\/@openrig\/cli\/daemon\//.test(file ?? "");
// Human terminals read neither culture nor role.
const isTerminal = (row) => row?.runtime === "terminal" || row?.nodeKind === "terminal" || row?.agentRef === "builtin:terminal";

function rolePathOf(seat, facts) {
  return seat?.roles.find(p => facts?.mtime?.[p] != null) ?? null;
}

// Everything that says the seat may not be running what its files say now.
// A signal with hint set is only a maybe, and sorts after the rest.
function driftOf(row, spec) {
  const plan = spec?.plan, facts = spec?.facts, seat = plan?.seats.get(row.logicalId);
  const launch = launchedAt(row), out = [];
  const add = (id, label, detail, hint = false) => out.push({ id, label, detail, hint });
  const hash = seat?.agent ? facts?.hash?.[seat.agent] : null;
  if (hash && row.resolvedSpecHash && hash !== row.resolvedSpecHash)
    add("spec", "agent.yaml changed", `agent.yaml hashes ${hash.slice(0, 8)} now; the seat launched on ${row.resolvedSpecHash.slice(0, 8)}.`);
  if (launch !== null && !isTerminal(row)) {
    const changed = (id, label, file) => {
      if (fromPackage(file)) return;
      const c = changedAt(facts, file);
      if (c && c.at > launch) add(id, label, `${file.split("/").pop()} ${c.committed ? "was committed" : "was written"} ${ago(c.at)} ago, after the seat launched ${ago(launch)} ago. It may have changed since launch; the seat may already have it.`, true);
    };
    if (seat?.culture) changed("culture", "culture may have changed", seat.culture);
    const role = rolePathOf(seat, facts);
    if (role) changed("role", "role may have changed", role);
  }
  const seen = row.modelObservation?.status === "observed" ? row.modelObservation.model : null;
  if (row.model && seen && bareModel(seen) !== bareModel(row.model))
    add("model", "model differs", `Running ${seen}; configured ${row.model}.`);
  const ctx = contextOf(row);
  if (ctx && ctx.pct >= CONTEXT_HIGH) add("context", `context ${ctx.pct}%`, `${ctx.pct}% of ${ctx.budget ? "its compaction budget" : "the context window"} used.`);
  const verdict = row.identityVerdict?.verdict;
  if (verdict && verdict !== "verified") add("identity", "identity unverified", `Identity check says ${verdict}${row.identityVerdict.reason ? `: ${row.identityVerdict.reason}` : ""}.`);
  if (row.latestError) add("error", "error", `${row.latestErrorStage ? `${row.latestErrorStage}: ` : ""}${row.latestError}`);
  return { signals: out.sort((a, b) => a.hint - b.hint), launch };
}

// working, needs (you), idle, dead (exited while meant to run), stopped, unknown.
function statusOf(row) {
  if (row.sessionStatus && row.sessionStatus !== "running") return row.intentionallyStopped ? "stopped" : "dead";
  if (row.needsAttention || row.agentActivity?.state === "needs_input") return "needs";
  if (row.nodeKind === "terminal" || row.runtime === "terminal") return "idle";
  const a = row.agentActivity?.state;
  return a === "running" ? "working" : a === "idle" ? "idle" : "unknown";
}
// Health rows fit the 64px label column; the chip keeps the longer label.
const DRIFT_LABELS = { spec: "Spec", culture: "Culture", role: "Role", model: "Model", context: "Context", identity: "Identity", error: "Error" };
const STATUS_WORDS = { working: "Working", needs: "Needs you", idle: "Idle", dead: "Not running", stopped: "Stopped", unknown: "Activity unknown" };

// The rig binary as a person types it on that machine (rig, or a wrapper such as rig-team).
const binName = (argv) => (argv[argv.length - 1] ?? "rig").split("/").pop() || "rig";

// The drift or hint a handover fixes, as its --reason.
const HANDOVER_REASON = {
  spec: () => "agent.yaml changed since launch", culture: () => "culture file may have changed since launch", role: () => "role file may have changed since launch",
  model: () => "model differs from configured", context: (d) => d.label.replace("context ", "context at "),
};

function handoverCmd(argv, session, reason) {
  return shell([binName(argv), "handover", session, "--reason", reason]);
}
// The set-permissions template seat status offers, with this machine's binary.
function permissionsCmd(argv, session, status) {
  const controls = status?.permissions?.account?.controls;
  const c = (Array.isArray(controls) ? controls : []).find(x => typeof x === "string" && /set-permissions \S+ --mode </.test(x));
  const base = c ? c.replace(/^rig\s/, `${binName(argv)} `) : `${binName(argv)} seat set-permissions ${session} --mode <mode> --reason "<why>"`;
  return base;
}

// Skill, plugin, guidance and subagent ids from an agent.yaml's profile.
function profileUses(agent, profile) {
  const uses = agent?.profiles?.[profile ?? "default"]?.uses ?? agent?.profiles?.default?.uses ?? {};
  const list = (k) => (Array.isArray(uses[k]) ? uses[k] : []).map(x => typeof x === "string" ? x : x?.id ?? x?.ref).filter(Boolean);
  return { skills: list("skills"), plugins: list("plugins"), guidance: list("guidance"), subagents: list("subagents"), resources: list("runtime_resources") };
}
// The role file an agent.yaml orients the seat with, relative to its folder.
function agentRolePath(agent, agentFile) {
  const f = (Array.isArray(agent?.startup?.files) ? agent.startup.files : []).find(x => x?.orientation === "role" && x.path);
  return f && agentFile ? join(agentFile.replace(/\/[^/]*$/, ""), f.path) : null;
}

const runtimeWord = (r) => r === "claude-code" ? "claude" : r ?? "?";
const modelWord = (m) => m ? m.replace(/^claude-/, "") : "default model";

export default class Team extends View {
  init(_props, cx) {
    // Keyed by `${machine}\n${rig}`: ps (rows), spec (folder, plan, facts),
    // seats[`${id}\n${session}`] (status, queue, agent.yaml, role). seq drops
    // late answers. Nothing runs until the panel is shown.
    this.ps = {}; this.spec = {}; this.seats = {}; this.busy = {}; this.seq = {};
    this.sel = null; this.open = null; this.overlay = null; this.command = null; this.flash = null; this.lastId = null;
    this.items = new Map(); this.order = []; this.index = {};
    this.handle = cx.focus_handle(); this.scroll = ScrollHandle.new();
    cx.timer.every(1000, cx => this.tick(cx));
  }

  here() {
    const { machine, rig } = where(), k = machine ?? "local";
    return { machine, rig, k, id: `${k}\n${rig}`, argv: (props()?.rig ?? {})[k] ?? ["rig"] };
  }

  // props.specRoots as one shell argument. An entry with a newline would split
  // in two, and a relative one depends on where hc starts, so both are dropped.
  specRoots() {
    const list = props()?.specRoots;
    return Array.isArray(list) ? list.filter(r => typeof r === "string" && /^(\/|~\/)/.test(r) && !r.includes("\n")).join("\n") : "";
  }

  // Seat and item keys repeat across rigs, so a switch closes what was open.
  follow(id) {
    if (this.lastId !== null && this.lastId !== id) { this.open = null; this.sel = null; this.overlay = null; this.command = null; }
    this.lastId = id;
  }

  live() { return !checking() && shown("team") && window()?.visible !== false; }

  tick(cx) {
    if (this.flash && Date.now() > this.flash.until) { this.flash = null; cx.notify(); }
    if (!this.live()) return;
    const h = this.here();
    if (h.id !== this.lastId) cx.notify();
    this.poll(h, cx);
    if (this.age(h.id) !== this.shownAge) cx.notify();
  }

  // Each source on its own clock; the open seat's details only while it is open.
  // A late reply for a rig just left (h is no longer here) starts nothing.
  poll(h, cx) {
    if (!h.rig || !this.live() || h.id !== this.here().id) return;
    const now = Date.now(), ps = this.ps[h.id], spec = this.spec[h.id];
    if (!this.busy[`ps:${h.id}`] && (!ps || now - ps.at > PS_EVERY_MS)) this.refreshPs(h, cx);
    if (ps?.loaded && ps.rows.length && !this.busy[`spec:${h.id}`] && (!spec || now - spec.at > SPEC_EVERY_MS)) this.refreshSpec(h, ps.rows, cx);
    const row = ps?.rows.find(r => r.logicalId === this.open);
    if (row) {
      const sk = `${h.id}\n${row.canonicalSessionName}`, s = this.seats[sk];
      // Also when the spec landed after this seat loaded: its agent.yaml and role paths come from it.
      if (!this.busy[`seat:${sk}`] && (!s || now - s.at > SEAT_EVERY_MS || (spec && s.specAt !== spec.at))) this.refreshSeat(h, row, cx);
    }
  }

  age(id) {
    const ps = this.ps[id];
    if (!ps?.okAt) return this.busy[`ps:${id}`] ? "Loading…" : "";
    const ms = Date.now() - ps.okAt;
    return ms < 60000 ? "now" : `${ago(ps.okAt)} ago`;
  }

  say(text, cx) { this.flash = { text, until: Date.now() + FLASH_MS }; cx.notify(); }

  // seq per source: a refresh that lands after a newer one started is dropped.
  ticket(name) { return (this.seq[name] = (this.seq[name] ?? 0) + 1); }

  async rig(h, args, timeout = 30000) {
    const r = await exec(...onPath([...h.argv, ...args]), { on: h.machine, timeout });
    if (r.code !== 0) throw new Error(lastLine(r.stderr || r.stdout) || `exit ${r.code}`);
    return parse(r.stdout);
  }

  // This machine's own daemon, as its rig binary configures it.
  async daemonUrl(h) {
    const get = async (key) => {
      const r = await exec(...onPath([...h.argv, "config", "get", key]), { on: h.machine, timeout: 15000 });
      if (r.code !== 0) throw new Error(lastLine(r.stderr || r.stdout) || `exit ${r.code}`);
      return lastLine(r.stdout).trim();
    };
    const [host, port] = await Promise.all([get("daemon.host"), get("daemon.port")]);
    if (!/^\d+$/.test(port)) throw new Error("no daemon port configured");
    return `http://${!host || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host}:${port}`;
  }

  // A GET, run on the rig's machine.
  async curl(h, url, args = []) {
    const r = await exec("curl", ["-sSf", "--max-time", "8", ...args, url], { on: h.machine, timeout: 15000 });
    if (r.code !== 0) throw new Error(lastLine(r.stderr || r.stdout) || `curl exit ${r.code}`);
    return r.stdout;
  }

  // Where OpenRig says this rig's files are. What can't be read stays unknown.
  async record(h, rows) {
    const rigId = rows.find(r => r.rigId)?.rigId, errors = [], records = {};
    if (!rigId) return { dir: null, rigSpec: null, records, errors: ["rig ps gave no rig id"] };
    const attempt = async (f) => { try { return await f(); } catch (e) { errors.push(String(e?.message ?? e)); return null; } };
    const rigSpec = await attempt(() => this.rig(h, ["spec", "show", rigId, "--json"]));
    const base = await attempt(() => this.daemonUrl(h));
    if (!base) return { dir: null, rigSpec, records, errors };
    const api = `${base}/api/rigs/${encodeURIComponent(rigId)}`;
    const [dir] = await Promise.all([
      attempt(async () => recordedRoot(await this.curl(h, `${api}/spec`, ["-D", "-", "-o", "/dev/null"]))),
      ...rows.map(row => attempt(async () => {
        const files = JSON.parse(await this.curl(h, `${api}/nodes/${encodeURIComponent(row.logicalId)}`))?.startupFiles;
        if (Array.isArray(files)) records[row.logicalId] = files;
      })),
    ]);
    return { dir, rigSpec, records, errors };
  }

  refreshPs(h, cx) {
    const name = `ps:${h.id}`, mine = this.ticket(name);
    this.busy[name] = true;
    cx.spawn(async (cx) => {
      const at = Date.now();
      try {
        const out = await this.rig(h, ["ps", "--nodes", "--rig", h.rig, "--json", "--full"]);
        const rows = (Array.isArray(out) ? out : out?.nodes ?? []).filter(r => !r.rigName || r.rigName === h.rig);
        if (this.seq[name] === mine) this.ps[h.id] = { rows, at, okAt: at, loaded: true, error: null };
      } catch (e) {
        const last = this.ps[h.id];
        if (this.seq[name] === mine) this.ps[h.id] = { rows: last?.rows ?? [], at, okAt: last?.okAt ?? null, loaded: last?.loaded ?? false, error: String(e.message ?? e) };
      } finally {
        if (this.seq[name] === mine) this.busy[name] = false;
        cx.notify();
        if (this.seq[name] === mine) this.poll(h, cx);
      }
    });
  }

  refreshSpec(h, rows, cx) {
    const name = `spec:${h.id}`, mine = this.ticket(name);
    this.busy[name] = true;
    cx.spawn(async (cx) => {
      const at = Date.now(), on = h.machine;
      try {
        const roots = this.specRoots();
        const { dir, rigSpec, records, errors } = await this.record(h, rows);
        const plan = specPlan(rows, { dir, rigSpec, records });
        const args = factArgs(plan);
        const f = args.length ? await exec("sh", ["-c", FACTS, "sh", dir ?? "", h.rig, roots, ...args], { on, timeout: 20000 }) : { stdout: "" };
        const error = errors.length ? `Couldn't read OpenRig's record: ${[...new Set(errors)].join(" · ")}` : null;
        if (this.seq[name] === mine) this.spec[h.id] = { at, dir, plan, facts: parseFacts(f.stdout), error };
      } catch (e) {
        const last = this.spec[h.id];
        if (this.seq[name] === mine) this.spec[h.id] = { ...(last ?? { plan: specPlan(rows), facts: parseFacts("") }), at, error: String(e.message ?? e) };
      } finally {
        if (this.seq[name] === mine) this.busy[name] = false;
        cx.notify();
        if (this.seq[name] === mine) this.poll(h, cx);
      }
    });
  }

  // The open seat: permissions, open work, its agent.yaml and role file.
  refreshSeat(h, row, cx) {
    const session = row.canonicalSessionName, sk = `${h.id}\n${session}`, name = `seat:${sk}`, mine = this.ticket(name);
    this.busy[name] = true;
    cx.spawn(async (cx) => {
      const at = Date.now(), on = h.machine, last = this.seats[sk];
      const spec = this.spec[h.id], seat = spec?.plan?.seats.get(row.logicalId);
      try {
        const agentFile = seat?.agent ?? agentPath(row.agentRef, spec?.dir);
        const read = async (p) => p ? readTextFile(p, { on }).catch(() => null) : null;
        const terminal = row.runtime === "terminal";
        const [status, queue, agentText] = await Promise.allSettled([
          terminal ? Promise.resolve(null) : this.rig(h, ["seat", "status", session, "--json"]),
          this.rig(h, ["queue", "list", "--destination", session, "--json"]),
          read(agentFile),
        ]);
        const agentSrc = agentText.status === "fulfilled" ? agentText.value : null;
        let agent = null;
        try { agent = agentSrc ? parseYaml(agentSrc) : null; } catch {}
        const rolePath = rolePathOf(seat, spec?.facts) ?? (seat?.recorded ? agentRolePath(agent, agentFile) : null);
        const roleText = rolePath ? await read(rolePath).catch(() => null) : null;
        const ok = (r, prev) => r.status === "fulfilled" ? r.value : prev;
        const errors = [status, queue, agentText].filter(r => r.status === "rejected").map(r => r.reason?.message ?? String(r.reason));
        if (this.seq[name] === mine) this.seats[sk] = {
          at, specAt: spec?.at ?? null, agentFile, rolePath, agent, agentText: agentSrc, roleText: roleText ?? last?.roleText ?? null,
          status: ok(status, last?.status ?? null),
          queue: (() => { const q = ok(queue, last?.queue ?? null); const list = Array.isArray(q) ? q : q?.items ?? null; return list ? list.filter(x => !QUEUE_CLOSED.includes(x.state)) : null; })(),
          error: errors.length ? errors.join(" · ") : null,
        };
      } catch (e) {
        // Keep what loaded last time; say what broke. The poll tries again.
        if (this.seq[name] === mine) this.seats[sk] = { ...(last ?? { agent: null, status: null, queue: null }), at, specAt: spec?.at ?? null, error: String(e?.message ?? e) };
      } finally {
        if (this.seq[name] === mine) this.busy[name] = false;
        cx.notify();
      }
    });
  }

  refreshAll(cx) {
    const h = this.here();
    if (!h.rig) return;
    for (const store of [this.ps, this.spec]) if (store[h.id]) store[h.id].at = 0;
    for (const k of Object.keys(this.seats)) if (k.startsWith(`${h.id}\n`)) this.seats[k].at = 0;
    this.poll(h, cx);
    this.say("Refreshing…", cx);
  }

  // --- Selection --------------------------------------------------------------

  toggle(key, cx) {
    this.open = this.open === key ? null : key;
    this.sel = key;
    if (this.command && this.command.key !== this.open) this.command = null;
    if (this.open) this.poll(this.here(), cx);
    cx.notify();
  }

  select(key, cx) {
    if (!key) return;
    this.sel = key;
    if (key in this.index) this.scroll.scroll_to_item(this.index[key]);
    cx.notify();
  }

  rowOf(key) { return this.ps[this.here().id]?.rows.find(r => r.logicalId === key) ?? null; }

  // --- Actions (none of them change the rig) ----------------------------------

  // The seat in the focused space first, then in a same-named space on the same
  // machine. Never another machine's: every kernel has a queue-worker.
  goToSeat(row, cx) {
    if (!row?.canonicalSessionName) return;
    const err = focusSeat(row.canonicalSessionName);
    if (err) this.say(err, cx);
  }

  copySeat(row, cx) {
    cx.write_to_clipboard(row.canonicalSessionName);
    this.say(`Copied ${row.canonicalSessionName}`, cx);
  }

  // Read-only view of a file on the rig's machine; markdown reads as markdown.
  openFile(path, title, cx, { raw = false } = {}) {
    if (!path) return this.say(`No ${title} found for this seat`, cx);
    const { machine } = this.here(), want = { path, title, raw, text: undefined, on: machine };
    this.overlay = want;
    cx.spawn(async (cx) => {
      const text = await readTextFile(path, { on: machine }).catch(() => null);
      if (this.overlay !== want) return;
      this.overlay = { ...want, text: text ?? null };
      cx.notify();
    });
    cx.notify();
  }

  // In the editor here; another machine's path is copied instead.
  editFile(path, cx) {
    if (!path) return this.say("No file for this item", cx);
    const { machine } = this.here();
    if (machine) { cx.write_to_clipboard(path); return this.say(`Copied path · the file is on ${machine}`, cx); }
    cx.spawn(async (cx) => {
      // -t: the text editor, not whatever claims .md or .yaml (a browser, Xcode).
      const text = /\.(md|markdown|ya?ml|txt|json|toml)$/i.test(path);
      const r = await exec("open", text ? ["-t", path] : [path]).catch(e => ({ code: -1, stderr: String(e.message ?? e) }));
      this.say(r.code === 0 ? `Opened ${path.split("/").pop()}` : `Couldn't open it: ${lastLine(r.stderr) || r.code}`, cx);
    });
  }

  // Shows the command; Enter or Copy copies it. Nothing here runs it.
  showCommand(kind, row, cx) {
    const h = this.here(), session = row.canonicalSessionName, s = this.seats[`${h.id}\n${session}`];
    let text, why;
    if (kind === "handover") {
      const d = driftOf(row, this.spec[h.id]).signals.find(x => x.id in HANDOVER_REASON);
      text = handoverCmd(h.argv, session, d ? HANDOVER_REASON[d.id](d) : "refresh from current spec");
      why = "Hands the seat to a fresh occupant that reads the current files.";
    } else {
      if (!s?.status) return this.say(s && !this.busy[`seat:${h.id}\n${session}`] ? "Couldn't load permissions" : "Permissions still loading", cx);
      text = permissionsCmd(h.argv, session, s.status);
      why = "Sets this seat's permission mode. Fill in <mode> and <why> before running.";
    }
    this.open = row.logicalId; this.sel = row.logicalId;
    this.command = { key: row.logicalId, kind, text, why, on: h.machine };
    cx.notify();
  }

  copyCommand(cx) {
    const c = this.command;
    if (!c) return;
    cx.write_to_clipboard(c.text);
    this.command = null;
    this.say(c.on ? `Copied · run it on ${c.on}` : "Copied · paste it in a terminal to run", cx);
  }

  closeOverlay(cx) { this.overlay = null; this.handle.focus(); cx.notify(); }
  toggleRaw(cx) { if (this.overlay) { this.overlay = { ...this.overlay, raw: !this.overlay.raw }; cx.notify(); } }

  // The file a key opens for the selected item.
  fileFor(key, what) {
    const h = this.here(), spec = this.spec[h.id], plan = spec?.plan;
    if (key === "rig") return what === "team" ? plan?.team : what === "folder" ? spec?.dir : plan?.culture;
    const row = this.rowOf(key);
    if (!row) return null;
    const s = this.seats[`${h.id}\n${row.canonicalSessionName}`], seat = plan?.seats.get(key);
    if (what === "agent") return s?.agentFile ?? seat?.agent ?? agentPath(row.agentRef, spec?.dir);
    if (what === "team") return plan?.team;
    return s?.rolePath ?? rolePathOf(seat, spec?.facts);
  }

  // --- Keyboard -----------------------------------------------------------------

  onKey(e, cx) {
    const k = e.key;
    if (/(^|-)(cmd|ctrl|alt)-/.test(e.keystroke ?? "")) return;
    if (k === "escape") {
      if (this.overlay) this.closeOverlay(cx);
      else if (this.command) { this.command = null; cx.notify(); }
      else if (this.open) { this.open = null; cx.notify(); }
      else return;
      return cx.stop_propagation();
    }
    if (this.overlay) { if (k === "r") { this.toggleRaw(cx); cx.stop_propagation(); } return; }
    // Only while the command's seat is the selection; elsewhere Enter opens that seat.
    if (this.command && this.command.key === this.sel && k === "enter") { if (!e.is_held) this.copyCommand(cx); return cx.stop_propagation(); }
    const i = this.order.indexOf(this.sel);
    const move = (to) => { this.select(this.order[Math.max(0, Math.min(this.order.length - 1, to))], cx); cx.stop_propagation(); };
    if (k === "j" || k === "down") return move(i < 0 ? 0 : i + 1);
    if (k === "k" || k === "up") return move(i < 0 ? 0 : i - 1);
    if (k === "home") return move(0);
    if (k === "end") return move(this.order.length - 1);
    if (k === "r") { this.refreshAll(cx); return cx.stop_propagation(); }
    const key = this.sel;
    if (!key || !this.items.has(key)) return;
    if (k === "enter") { this.toggle(key, cx); return cx.stop_propagation(); }
    if (key === "rig") {
      const culture = this.fileFor("rig", "culture");
      const act = { o: () => culture ? this.openFile(culture, "culture", cx) : this.say("No CULTURE.md for this rig", cx), t: () => this.openFile(this.fileFor("rig", "team"), "TEAM.md", cx),
        e: () => this.editFile(this.fileFor("rig", "culture"), cx) }[k];
      if (act) { act(); cx.stop_propagation(); }
      return;
    }
    const row = this.rowOf(key);
    if (!row) return;
    const act = {
      g: () => this.goToSeat(row, cx), c: () => this.copySeat(row, cx),
      o: () => this.openFile(this.fileFor(key, "role"), "role", cx), y: () => this.openFile(this.fileFor(key, "agent"), "agent.yaml", cx, { raw: true }),
      t: () => this.openFile(this.fileFor(key, "team"), "TEAM.md", cx), e: () => this.editFile(this.fileFor(key, "role") ?? this.fileFor(key, "agent"), cx),
      h: () => row.runtime === "terminal" ? this.say("Terminal seats have no handover", cx) : this.showCommand("handover", row, cx),
      p: () => row.runtime === "terminal" ? this.say("Terminal seats have no permissions", cx) : this.showCommand("permissions", row, cx),
    }[k];
    if (act) { act(); cx.stop_propagation(); }
  }

  // --- Rendering ------------------------------------------------------------------

  add(list, key, node) {
    this.items.set(key, true); this.order.push(key); this.index[key] = list.length;
    list.push(node);
  }

  frame(key, t, node) {
    const open = this.open === key, sel = this.sel === key;
    return node.id(`team-item-${key}`).flex_none().mx(6).px(8).py(5).rounded(7).cursor_pointer()
      .border_1().border_color(sel && !open ? t.border : t.background)
      .when(open, e => e.bg(t.selected)).hover(st => st.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => { this.handle.focus(); this.toggle(key, cx); });
  }

  button(id, label, hint, t, onClick, opts) {
    return actionButton(`team-${id}`, label, hint, t, cx => { this.handle.focus(); onClick(cx); }, opts);
  }

  // The sidebar's marks: spinner working, ! needs you, ring idle, red not running,
  // square stopped on purpose, ? activity unknown.
  mark(status, t) {
    if (status === "working") return svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900);
    if (status === "needs") return div().size(12).flex_none().rounded(3).bg(t.blocked + "26").text_size(9).font_bold().text_color(t.blocked).flex().items_center().justify_center().child("!");
    if (status === "dead") return div().size(7).mx(2).flex_none().rounded(4).bg(t.ansi1);
    if (status === "stopped") return div().size(7).mx(2).flex_none().rounded(1.5).bg(t.dim);
    if (status === "unknown") return div().size(11).flex_none().text_size(9).font_bold().text_color(t.dim).flex().items_center().justify_center().child("?");
    return div().size(7).mx(2).flex_none().rounded(4).border(1.5).border_color(t.idle ?? t.dim);
  }

  chip(text, color, t, { strong = false } = {}) {
    return div().flex_none().h(16).px(5).flex().items_center().rounded(4).text_size(10)
      .bg(strong ? color + "26" : t.raised).text_color(strong ? color : t.muted).child(text);
  }

  meter(ctx, t) {
    if (!ctx) return null;
    const pct = Math.max(0, Math.min(100, ctx.pct)), high = pct >= CONTEXT_HIGH, w = 32;
    return h_flex().flex_none().gap(4).items_center()
      .child(div().w(w).h(4).rounded(2).bg(t.border).child(div().h(4).rounded(2).w(Math.max(1, Math.round(w * pct / 100))).bg(high ? t.ansi3 : t.muted)))
      .child(div().w(26).text_size(10).text_color(high ? t.ansi3 : t.dim).child(`${pct}%`));
  }

  work(row) {
    const parts = [];
    if (row.inProgressWorkCount) parts.push(`${row.inProgressWorkCount} in progress`);
    if (row.pendingWorkCount) parts.push(`${row.pendingWorkCount} pending`);
    if (row.blockedWorkCount) parts.push(`${row.blockedWorkCount} blocked`);
    return parts.join(" · ");
  }

  seatCard(row, spec, t) {
    const key = row.logicalId, open = this.open === key, status = statusOf(row), terminal = row.runtime === "terminal";
    const { signals } = driftOf(row, spec), seat = spec?.plan?.seats.get(key);
    const lead = signals.find(d => d.id === "error") ?? signals[0];
    const role = this.seats[`${this.here().id}\n${row.canonicalSessionName}`]?.roleText;
    const phrase = rolePhrase(spec?.facts?.head?.[rolePathOf(seat, spec?.facts)] ?? role) ?? (terminal ? "Human terminal" : null);
    const kind = terminal ? "terminal" : [runtimeWord(row.runtime), modelWord(row.model), row.effort].filter(Boolean).join(" · ");
    const work = this.work(row);
    return this.frame(key, t, v_flex().gap(2))
      .child(h_flex().w_full().gap(7).items_center()
        .child(h_flex().w(12).flex_none().justify_center().child(this.mark(status, t)))
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12.5).child(seatName(row.canonicalSessionName) || key))
        .when(Boolean(lead), e => e.child(this.chip(signals.length > 1 ? `${lead.label} +${signals.length - 1}` : lead.label, lead.id === "error" ? t.ansi1 : t.ansi3, t, { strong: !lead.hint })))
        .child(this.meter(contextOf(row), t) ?? div()))
      .when(Boolean(phrase), e => e.child(div().pl(19).text_size(11.5).line_height("16px").text_color(t.muted).child(phrase)))
      .child(div().pl(19).text_size(11).text_color(t.dim).truncate().child([kind, work, status === "dead" || status === "stopped" ? STATUS_WORDS[status] : null].filter(Boolean).join(" · ")))
      .when(open, e => e.child(this.seatDetail(row, spec, signals, t)));
  }

  label(text, t) { return div().pt(4).text_size(10.5).font_semibold().text_color(t.dim).child(text); }

  kv(name, value, t, { color = null, mono = false } = {}) {
    if (value === null || value === undefined || value === "") return null;
    const font = String(settings()?.font_family ?? "");
    return h_flex().gap(8).items_start().text_size(11.5)
      .child(div().w(64).flex_none().text_color(t.dim).child(name))
      .child(div().flex_1().min_w(0).line_height("16px").text_color(color ?? t.foreground).when(mono && Boolean(font), e => e.font_family(font)).child(String(value)));
  }

  chips(name, list, t) {
    if (!list?.length) return null;
    return h_flex().gap(8).items_start().text_size(11.5)
      .child(div().w(64).flex_none().text_color(t.dim).child(name))
      .child(h_flex().flex_1().min_w(0).gap(4).flex_wrap().children(list.map(x => this.chip(x.replace(/^shared:/, ""), t.muted, t))));
  }

  seatDetail(row, spec, signals, t) {
    const h = this.here(), s = this.seats[`${h.id}\n${row.canonicalSessionName}`], terminal = row.runtime === "terminal";
    const launch = launchedAt(row), ctx = contextOf(row), perm = s?.status?.permissions, uses = profileUses(s?.agent, row.profile);
    const kind = agentKind(row.agentRef), v = row.identityVerdict;
    const loading = !s && this.busy[`seat:${h.id}\n${row.canonicalSessionName}`] !== false;
    const roleFile = s?.rolePath ?? rolePathOf(spec?.plan?.seats.get(row.logicalId), spec?.facts) ?? spec?.plan?.seats.get(row.logicalId)?.roles[0];
    const seat = spec?.plan?.seats.get(row.logicalId), unread = Boolean(spec) && !seat?.recorded;
    const packaged = !terminal && (fromPackage(seat?.culture) || fromPackage(roleFile));
    const compared = Boolean(spec?.facts?.hash?.[seat?.agent] && row.resolvedSpecHash);
    const agentWord = compared ? "agent.yaml matches the launch" : "agent.yaml couldn't be compared";
    const clear = launch === null ? "None found. Culture and role can't be checked: launch time unknown."
      : unread ? "None found. Culture and role weren't checked."
      : `None found. ${agentWord}${packaged ? "." : [seat?.culture, roleFile].every(f => !f || changedAt(spec?.facts, f)) ? "; culture and role files aren't newer than it." : "; culture and role files couldn't all be checked."}`;
    const sec = (title, kids) => {
      const shownKids = kids.filter(Boolean);
      return shownKids.length ? v_flex().gap(3).child(this.label(title, t)).children(shownKids) : null;
    };
    return v_flex().pl(19).pt(6).pb(8).gap(4)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(sec("Health", [
        this.kv("Status", STATUS_WORDS[statusOf(row)], t),
        ...signals.map(d => this.kv(DRIFT_LABELS[d.id] ?? d.id, d.detail, t, { color: d.id === "error" ? t.ansi1 : d.hint ? t.muted : t.ansi3 })),
        !spec && !terminal ? this.kv("Drift", "Checking the spec files…", t, { color: t.dim }) : null,
        spec && !signals.length && !terminal ? this.kv("Drift", clear, t, { color: t.muted }) : null,
        unread && !terminal ? this.kv("Record", "Couldn't read OpenRig's record for this seat, so its culture and role files aren't known.", t, { color: t.ansi1 }) : null,
        spec && packaged ? this.kv("Source", "Culture and role come from the OpenRig package. They change with upgrades, not handovers, so they aren't checked.", t, { color: t.muted }) : null,
        spec && launch === null && signals.length && !terminal ? this.kv("Launch", "Unknown, so culture and role weren't checked", t, { color: t.muted }) : null,
        row.recoveryGuidance ? this.kv("Recovery", typeof row.recoveryGuidance === "string" ? row.recoveryGuidance : JSON.stringify(row.recoveryGuidance), t) : null,
      ]))
      .child(sec("Identity", [
        this.kv("Session", row.canonicalSessionName, t),
        this.kv("Account", row.configuredAccount === "login" ? "Runtime login" : row.configuredAccount, t),
        v ? this.kv("Verified", `${v.verdict}${v.evidenceSource ? ` · ${v.evidenceSource.replace(/_/g, " ")}` : ""}`, t, { color: v.verdict === "verified" ? null : t.ansi3 }) : null,
        this.kv("Launched", launch !== null ? `${ago(launch)} ago` : terminal ? null : "Unknown (no startup or handover time)", t, { color: launch === null ? t.muted : null }),
        this.kv("Folder", home(row.cwd), t),
      ]))
      .child(sec("Role", [
        this.kv("Role", rolePhrase(s?.roleText ?? spec?.facts?.head?.[roleFile]) ?? (terminal ? "Human terminal" : !spec || !s ? "Loading…" : "No role file found"), t, { color: !spec && !terminal ? t.dim : null }),
        this.kv("File", roleFile ? home(roleFile) : null, t, { color: t.dim }),
      ]))
      .child(terminal ? null : sec("Profile", [
        this.kv("Spec", [row.resolvedSpecName, row.resolvedSpecVersion].filter(Boolean).join(" ") + (row.profile ? ` · ${row.profile}` : ""), t),
        this.kv("From", kind === "path" ? home(row.agentRef.slice(5)) : row.agentRef, t, { color: t.dim }),
        this.kv("Model", [row.model ? row.model : "runtime default", row.effort ? `${row.effort} effort` : null,
          row.modelObservation?.model && row.modelObservation.model !== row.model ? `seen ${row.modelObservation.model}` : null].filter(Boolean).join(" · "), t),
        ctx ? this.kv("Context", `${ctx.pct}% of ${ctx.of ? `${Math.round(ctx.of / 1000)}k` : "?"}${ctx.budget ? " budget" : ""}${ctx.budget && ctx.window ? ` (${Math.round(ctx.window / 1000)}k window)` : ""}`, t, { color: ctx.pct >= CONTEXT_HIGH ? t.ansi3 : null }) : null,
        s?.agent ? this.chips("Skills", uses.skills, t) : null,
        s?.agent ? this.chips("Plugins", uses.plugins, t) : null,
        s?.agent ? this.chips("Guidance", uses.guidance, t) : null,
        s?.agent ? this.chips("Subagents", uses.subagents, t) : null,
        !s?.agent && s && spec ? this.kv("Profile", s.agentFile ? "Couldn't read agent.yaml" : "No agent.yaml for this seat", t, { color: t.dim }) : null,
      ]))
      .child(terminal ? null : sec("Access", [
        perm?.account?.summary ? this.kv("Plan", perm.account.summary, t) : null,
        perm?.effective ? this.kv("Mode", [perm.effective.effectiveMode, perm.effective.source ? `from ${perm.effective.source.replace(/_/g, " ")}` : null].filter(Boolean).join(" · "), t) : null,
        this.kv("Policy", spec?.plan?.policy, t),
        row.codexConfigProfile ? this.kv("Codex", `profile ${row.codexConfigProfile}`, t) : null,
        s?.agent ? this.chips("Resources", uses.resources, t) : null,
        !perm && loading ? this.kv("Mode", "Loading…", t, { color: t.dim }) : null,
      ]))
      .child(sec("Work", s?.queue
        ? (s.queue.length ? s.queue.slice(0, 6).map(q => h_flex().gap(6).items_start().text_size(11.5)
            .child(div().w(64).flex_none().text_color(q.state === "blocked" ? t.blocked : q.state === "in-progress" ? t.working : t.dim).child(q.state))
            .child(div().flex_1().min_w(0).line_height("16px").text_color(t.foreground).child(clip(q.summary || q.displayText || q.qitemId, 140))))
            .concat(s.queue.length > 6 ? [div().pl(72).text_size(11).text_color(t.dim).child(`${s.queue.length - 6} more`)] : [])
          : [div().text_size(11.5).text_color(t.dim).child("No open queue rows")])
        : [div().text_size(11.5).text_color(t.dim).child(loading ? "Loading…" : "Couldn't load the queue")]))
      .when(Boolean(s?.error), e => e.child(div().text_size(11).text_color(t.ansi1).child(`Couldn't load · ${s.error}`)))
      .child(this.actions(row, signals, t))
      .when(this.command?.key === row.logicalId, e => e.child(this.commandPanel(t)));
  }

  actions(row, signals, t) {
    const terminal = row.runtime === "terminal", key = row.logicalId;
    return h_flex().pt(6).gap(4).flex_wrap()
      .child(this.button("act-seat", "Go to seat", "g", t, cx => this.goToSeat(row, cx)))
      .child(this.button("act-copy", "Copy name", "c", t, cx => this.copySeat(row, cx)))
      .when(Boolean(this.fileFor(key, "role")), e => e.child(this.button("act-role", "Role", "o", t, cx => this.openFile(this.fileFor(key, "role"), "role", cx))))
      .when(Boolean(this.fileFor(key, "agent")), e => e.child(this.button("act-agent", "agent.yaml", "y", t, cx => this.openFile(this.fileFor(key, "agent"), "agent.yaml", cx, { raw: true }))))
      .when(!terminal && signals.some(d => d.id in HANDOVER_REASON), e => e.child(this.button("act-handover", "Handover command", "h", t, cx => this.showCommand("handover", row, cx))))
      .when(!terminal, e => e.child(this.button("act-perm", "Permissions command", "p", t, cx => this.showCommand("permissions", row, cx))));
  }

  // The command in full, then Copy. The panel never runs it.
  commandPanel(t) {
    const c = this.command, font = String(settings()?.font_family ?? "");
    return v_flex().mt(6).p(8).gap(6).rounded(7).bg(t.background).border_1().border_color(t.border)
      .child(div().text_size(11.5).text_color(t.muted).line_height("16px").child(c.why))
      .child(div().text_size(10.5).text_color(t.dim).child(c.on ? `Copy, then run on ${c.on}:` : "Copy, then run in a terminal:"))
      .child(div().p(6).rounded(5).bg(t.raised).text_size(11).line_height("15px").text_color(t.foreground).when(Boolean(font), e => e.font_family(font)).child(c.text))
      .child(h_flex().gap(4)
        .child(this.button("cmd-copy", "Copy command", "⏎", t, cx => this.copyCommand(cx), { primary: true }))
        .child(this.button("cmd-cancel", "Cancel", "esc", t, cx => { this.command = null; cx.notify(); })));
  }

  rigCard(rows, spec, t) {
    const plan = spec?.plan, open = this.open === "rig";
    // Collapsed: the first sentence whole. Open: the paragraph.
    const head = plan?.culture ? spec.facts?.head?.[plan.culture] : null;
    const culture = open ? firstParagraph(head) : firstSentence(head);
    // Drift (files, model, identity, errors) apart from a full context: one needs a handover, the other a compaction.
    const signals = rows.map(r => driftOf(r, spec).signals);
    const drifting = signals.filter(s => s.some(d => d.id !== "context" && !d.hint)).length, full = signals.filter(s => s.some(d => d.id === "context")).length;
    const working = rows.filter(r => statusOf(r) === "working").length, needs = rows.filter(r => statusOf(r) === "needs").length;
    const summary = [`${rows.length} seat${rows.length === 1 ? "" : "s"}`, working ? `${working} working` : null, needs ? `${needs} need${needs === 1 ? "s" : ""} you` : null,
      drifting ? `${drifting} drifted` : null, full ? `${full} near full` : null].filter(Boolean).join(" · ");
    const node = this.frame("rig", t, v_flex().gap(3))
      .child(h_flex().w_full().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.muted).child(summary))
        .when(Boolean(plan?.policy), e => e.child(this.chip(plan.policy, t.muted, t))))
      .child(div().text_size(12).line_height("17px").text_color(culture ? t.foreground : t.dim)
        .child(culture ? (open ? culture : clip(culture, CULTURE_SHORT)) : !spec ? "Reading the team's files…" : plan?.culture ? "Couldn't read the culture file" : spec.error ? "The culture file isn't known" : "OpenRig recorded no culture file for this rig"));
    return node.when(open, e => e.child(v_flex().pt(4).gap(4)
      .child(this.kv("Spec root", spec?.dir ? home(spec.dir) : "Not recorded", t, { color: t.dim }))
      .child(this.kv("Culture", plan?.culture ? home(plan.culture) : null, t, { color: t.dim }))
      .when(Boolean(spec?.error), e => e.child(this.kv("Problem", spec.error, t, { color: t.ansi1 })))
      .child(h_flex().pt(4).gap(4).flex_wrap()
        .when(Boolean(plan?.culture), e => e.child(this.button("rig-culture", "Read culture", "o", t, cx => this.openFile(plan.culture, "culture", cx))))
        .when(Boolean(plan?.team && spec?.facts?.mtime?.[plan.team]), e => e.child(this.button("rig-team", "TEAM.md", "t", t, cx => this.openFile(plan.team, "TEAM.md", cx))))
        .when(Boolean(plan?.culture) && !this.here().machine, e => e.child(this.button("rig-edit", "Open in editor", "e", t, cx => this.editFile(plan.culture, cx)))))));
  }

  body(rows, spec, t) {
    const list = [];
    this.items = new Map(); this.order = []; this.index = {};
    list.push(div().h(6).flex_none());
    this.add(list, "rig", this.rigCard(rows, spec, t));
    // Seats grouped by pod, in rig.yaml's order when there is one.
    const pods = spec?.plan?.pods ?? new Map(), groups = new Map();
    for (const p of pods.keys()) groups.set(p, []);
    for (const r of rows) {
      const p = r.podNamespace ?? r.logicalId.split(".")[0];
      if (!groups.has(p)) groups.set(p, []);
      groups.get(p).push(r);
    }
    for (const [pod, members] of groups) {
      if (!members.length) continue;
      list.push(h_flex().flex_none().px(14).pt(10).pb(2).gap(6).items_center()
        .child(div().flex_none().text_size(11).font_semibold().text_color(t.muted).child(pod))
        .when(Boolean(pods.get(pod)), e => e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(pods.get(pod)))));
      for (const r of members) this.add(list, r.logicalId, this.seatCard(r, spec, t));
    }
    list.push(div().h(10).flex_none());
    return list;
  }

  overlayView(t) {
    const o = this.overlay;
    return fileOverlay(o, t, { id: "team-file", markdown: /\.(md|markdown)$/i.test(o.path ?? ""),
      button: (id, label, hint, onClick) => this.button(id, label, hint, t, onClick),
      onRaw: cx => this.toggleRaw(cx), onClose: cx => this.closeOverlay(cx) });
  }

  render(cx) {
    const t = theme(), h = this.here();
    this.follow(h.id);
    if (this.live()) this.poll(h, cx);
    const ps = this.ps[h.id], spec = this.spec[h.id], rows = ps?.rows ?? [];
    const status = this.shownAge = this.age(h.id);
    const failed = Boolean(ps?.error) && !ps.loaded;
    const empty = !h.rig ? "No space focused"
      : failed ? `${h.machine ?? "This computer"}: ${ps.error}`
      : !ps ? "Loading the team…"
      : !rows.length ? `No seats in a rig named ${h.rig} on ${h.machine ?? "this computer"}` : null;
    const list = !empty ? this.body(rows, spec, t) : [];
    const bare = props()?.bare === true;
    return v_flex().id("team").size_full().min_h(0).overflow_hidden()
      .when(!bare, e => e.rounded(10).bg(t.background).border_1().border_color(t.border))
      .text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx))
      .child(h_flex().h(bare ? 32 : 36).flex_none().px(10).gap(6).items_center()
        .when(!bare, e => e.border_b(1).border_color(t.border))
        .child(div().flex_none().min_w(0).max_w(140).truncate().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted)
          .child(h.machine ?? "This computer"))
        .child(div().flex_1().min_w(0).truncate().when(bare, e => e.font_medium().text_size(12.5)).when(!bare, e => e.font_semibold().text_size(13)).child(h.rig ?? ""))
        .child(div().flex_none().text_size(11).text_color(this.flash ? t.muted : t.dim).child(this.flash?.text ?? status)))
      .when(Boolean(ps?.error) && !failed, e => e.child(div().flex_none().px(14).py(4).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).truncate()
        .child(`Couldn't refresh · ${ps.error}`)))
      .when(Boolean(empty), e => e.child(div().p(14).text_size(12).text_color(failed ? t.ansi1 : t.dim).child(empty)))
      // A file replaces the list rather than covering it: GPUI layers pass clicks through.
      .when(!empty, e => e.child(div().flex_1().min_h(0).relative()
        .when(Boolean(this.overlay), e => e.child(this.overlayView(t)))
        .when(!this.overlay, e => e
          .child(v_flex().id("team-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).children(list))
          .child(Scrollbar.vertical("team-list").absolute().inset_0()))));
  }
}

// Pure parts, for the node harness.
Team.model = { parseYaml, agentPath, agentKind, recordedRoot, specPlan, factArgs, parseFacts, launchedAt, contextOf, driftOf, statusOf,
  rolePhrase, firstParagraph, firstSentence, changedAt, fromPackage, handoverCmd, permissionsCmd, profileUses, agentRolePath, shell, FACTS };
