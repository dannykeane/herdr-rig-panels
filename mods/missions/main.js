import { View, div, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, Input, InputState, ScrollHandle } from "gpui-base";
import { exec, readTextFile, theme, window, props, settings, appHome, checking, nextCommand } from "herdr";
import { exists, mkdir, writeFile } from "fs/promises";
import { where, focusSeat, shown, parse, clip, home, ago, shell, seatName, actionButton, fileOverlay, onPath } from "./kit.js";
import { Buffer } from "buffer";
import { readCatalog, readProjects, rowProject, sharedNames, labelOf } from "./projects.js";

// Derived from Herdr.app's shipped `changes` mod 0.1.18 (Apache License 2.0;
// LICENSE in Herdr.app/Contents/Resources) and changed throughout.
//
// Missions, inbox first, for the focused space's machine.
//   Needs you: rows blocked on you or a human gate, asks addressed to you,
//     and chains of rows that end at one of those (shown once, at the end).
//     One flat list, newest first, answered last; each line names its project.
//   In flight: active slices and work chains, grouped by mission.
//   Waiting on outside, Parked, Done: one line each until opened.
//   All missions: every mission on the machine with its slice counts, including
//     those with no slices or nothing running (`rig scope mission ls`). A
//     mission opens like a slice: PROGRESS.md, then its slices and open work.
// Every section folds on Enter or a click, and below Needs you so does each project
// in a section that spans several; folds stay across reloads. Option-Enter on a section
// header takes its projects along. [ and ] (the header's far-right button, and the
// palette) collapse and expand every section and project.
// Slices and missions come from each catalogued project (`rig scope --workspace <root> slice ls`,
// the catalog from the daemon, see projects.js), rows from `rig queue list --full`
// (for waiting.blocker, evidenceRef and humanQuestions). OpenRig keeps
// missions per machine, so a slice's rows are the open rows tagged
// slice:<name>. Parked means PROGRESS.md unchanged for 7+ days (one `find`
// per machine every few minutes) or no open work. Answer goes through your
// person key when that machine has one (person.key): the person-bound MCP
// grant OpenRig offers for answering as a person, so the ask is recorded as
// your answer and closes. Elsewhere it's a labelled fallback: this panel isn't
// a seat, so `rig queue relay-answer` and `resolve` refuse it, and it sends the
// owning seat a new task with your words instead. Either way it shows the exact
// command first and runs it on a second press.
//
// Props, all optional:
//   rig: {<machine, or "local">: argv}   how to run rig on each machine; default ["rig"]
//   person: {name?, identity?, tokens?, key?}  who "you" is. identity is the queue address
//     fallback answers are sent from, name@rig (alex@external). tokens are
//     words that name you in seats and gate names ("alex": alex@anywhere,
//     gate:alex-review). name signs answers; default identity's part before @.
//     key: {<machine, or "local">: argv} runs bin/rig-person there (list, answer).
//     Without identity or a key for the machine, Answer is off.

const STAGES = {
  next: ["planned", "placeholder", "proposed", "draft"],
  doing: ["active", "in-progress", "in_progress", "building"],
  review: ["implemented", "findings-returned", "review", "in-review"],
  blocked: ["blocked", "parked", "held", "waiting"],
  done: ["done", "shipped", "delivered"],
};
const ORDER = ["doing", "review", "next", "blocked", "other", "done"];
const HIDDEN = ["closed", "superseded", "retired"];
const QUEUE_CLOSED = ["done", "closed", "resolved", "cancelled", "canceled", "superseded"];
const WORKING = ["in-progress", "in_progress", "claimed", "active"];
const LOOSE = "Loose work";
// Sections open until folded; the quiet ones start folded. Folded project headers kept, at most.
const OPEN = { you: true, held: false, flight: true, outside: false, parked: false, done: false, missions: true };
const FOLDS_KEPT = 200, MISSION_LINES = 8;

// Entries by project, projects in the order their first entry comes.
function byProject(entries, missionOf) {
  const groups = new Map();
  for (const e of entries) {
    const m = missionOf(e);
    if (!groups.has(m)) groups.set(m, []);
    groups.get(m).push(e);
  }
  return [...groups].map(([mission, entries]) => ({ mission, entries }));
}
const EVERY_MS = 15000, FULL_EVERY_MS = 300000, STALE_EVERY_MS = 300000, FLASH_MS = 2500, ROWS_SHOWN = 5;
// Evidence attachments. Herdr draws images only from its own folder, so a thumbnail is a
// copy under data/missions/media; another machine's file comes over in exec-sized chunks.
const MEDIA = /\.(png|jpe?g|gif|webp|svg|bmp|mp4|mov|m4v|webm|pdf)$/i, PICTURE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;
const ATTACH_MAX = 24, THUMBS = 8, CHUNK = 4 * 1024 * 1024, THUMB_MAX = CHUNK, FETCH_MAX = 40 * 1024 * 1024, MEDIA_DIR = "data/missions/media";

// Who counts as you, any case. Always: a human seat (human@kernel,
// human-ops@watch), a human: gate, or a typed gate whose name carries a
// "human" token (external:human-feedback). With the person prop also: its
// identity, each token alone or as <token>@<anywhere>, and gates whose name
// carries a token (token alex: gate:alex-review, external:paused-alex-0716).
const GATE = /^(external|gate|fold|auth|human):(.+)$/i;
const HUMAN_SEAT = /^human(?:-[\w.-]+)?@[\w.-]+$/i;
const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const identityOf = (person) => { const id = typeof person?.identity === "string" ? person.identity.trim() : ""; return /^[^@\s]+@[^@\s]+$/.test(id) ? id : ""; };
const nameOf = (person) => (typeof person?.name === "string" && person.name.trim()) || identityOf(person).split("@")[0];
const matchers = new Map();
function personMatch(person) {
  const tokens = (Array.isArray(person?.tokens) ? person.tokens : []).filter(t => typeof t === "string" && t.trim()).map(t => literal(t.trim()));
  const identity = identityOf(person).toLowerCase(), key = JSON.stringify([identity, tokens]);
  if (!matchers.has(key)) {
    const own = tokens.length ? new RegExp(`^(${tokens.join("|")})(@[\\w.-]+)?$`, "i") : null;
    const named = new RegExp(`(^|[-_.])(${["human", ...tokens].join("|")})([-_.]|$)`, "i");
    if (matchers.size > 16) matchers.clear();
    matchers.set(key, {
      seat: (on) => HUMAN_SEAT.test(on) || (identity !== "" && on.toLowerCase() === identity) || Boolean(own?.test(on)),
      gate: (on) => GATE.test(on) && (/^human:/i.test(on) || named.test(on.match(GATE)[2])),
    });
  }
  return matchers.get(key);
}
const forPerson = (on, person) => { const m = personMatch(person); return m.seat(on) || m.gate(on); };
const NO_ANSWER = "Answer is off: set person.key or person.identity in this panel's layout props";
// A hold you placed: the gate's name or the row's words wait on your go
// (external:alex-resume, "paused by Alex", "on ice until Alex says resume").
const HOLD_GATE = /(^|[-_.])(resume|go|paused?|hold|held|later|ice)([-_.]|$)/i;
const HOLD_WORDS = /\b(hold|held|paused|on ice|resumes? only|says resume|for later)\b/i;
const isHold = (r) => {
  const on = blockedOn(r) ?? "", name = GATE.test(on) ? on.match(GATE)[2] : "";
  return HOLD_GATE.test(name) || HOLD_WORDS.test(`${r.summary ?? ""} ${typeof r.humanIntent === "string" ? r.humanIntent : ""}`);
};
// A team seat (product-lead@acme-app) is work in flight, not outside.
const SEAT = /^[\w.-]+@[\w.-]+$/;
const PR = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

const stageOf = (status) => Object.keys(STAGES).find(k => STAGES[k].includes(status)) ?? "other";
const short = (name) => name.replace(/^\d+-/, "");
// First paragraph under "## Current state…" (any suffix), else the first in the
// file, skipping headings and "> " notes.
function currentState(text) {
  if (!text) return null;
  const at = text.search(/^##\s+Current state\b.*$/m);
  const section = at >= 0 ? text.slice(at).replace(/^.*\n/, "").split(/\n##\s/)[0] : text;
  return section.split(/\n\s*\n/).map(s => s.trim()).find(s => s && !/^[#>]/.test(s)) ?? "";
}

// Ids shortened to what a person reads: 8-char shas, a qitem's hash or slug,
// URLs without their scheme, external:<event> as the event.
const ids = (s) => s
  .replace(/\b[0-9a-f]{40}\b/g, m => m.slice(0, 8))
  .replace(/\bqitem-\d{14}-([0-9a-f]{6,})\b/g, (_m, h) => `qitem ${h.slice(0, 8)}`)
  .replace(/\bqitem-([a-z][a-z-]*?)-([0-9a-f]{12,})\b/g, (_m, slug, h) => `qitem ${slug} ${h.slice(0, 8)}`)
  .replace(/\bqitem-([a-z][\w-]*?)-\d{8}\b/g, (_m, slug) => `qitem ${slug}`);

function shorten(s) {
  return ids((s ?? "")
    .replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1"))
    .replace(/https?:\/\/([^\s,;)]+?)([.,;:]?)(?=[\s)]|$)/g, (_m, rest, end) => clip(rest.split(/[?#]/)[0], 40) + end)
    .replace(/\bexternal:([\w.-]+)/g, "$1");
}

// Media an evidence file links to or names: markdown links, absolute and ~ paths, and
// bare names, which resolve beside the file. Web links stay links in the text.
function mediaRefs(text, file) {
  const dir = file.replace(/\/[^/]*$/, ""), homeDir = file.match(/^\/(?:Users|home)\/[^/]+/)?.[0] ?? null, found = [];
  const add = (ref) => {
    ref = ref.replace(/^<|>$/g, "").replace(/[),.;:'"`]+$/, "");
    if (!MEDIA.test(ref) || /^[a-z][\w+.-]*:/i.test(ref)) return;
    const p = ref.startsWith("/") ? ref : ref.startsWith("~/") ? homeDir && homeDir + ref.slice(1) : `${dir}/${ref}`;
    if (!p) return;
    const parts = [];
    for (const seg of p.split("/")) seg === ".." ? parts.length > 1 && parts.pop() : seg !== "." && parts.push(seg);
    const clean = parts.join("/").replace(/\/{2,}/g, "/");
    if (!found.includes(clean)) found.push(clean);
  };
  for (const m of text.matchAll(/\]\(<?([^)\s>]+)/g)) add(m[1]);
  for (const m of text.matchAll(/(?:^|[\s(`'"])((?:~\/|\/|\.{1,2}\/)?[\w@.~+-]+(?:\/[\w@.~+-]+)*\.[A-Za-z0-9]{2,4})(?=$|[\s),.;:'"`])/gm)) add(m[1]);
  return found;
}
const mediaKind = (p) => PICTURE.test(p) ? "image" : /\.pdf$/i.test(p) ? "pdf" : "video";
const cacheName = (machine, a) => {
  let h = 5381;
  for (const ch of `${machine ?? "local"}|${a.path}|${a.size}`) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return `${h.toString(16)}-${a.name.replace(/[^\w.-]/g, "_")}`;
};

// An evidence file made readable: the template's leading blockquote goes, ids
// and home paths shorten outside code, and a long hard-wrapped paragraph becomes
// one bullet per sentence. Headings, lists, tables and code stay as written.
function tidyMarkdown(text) {
  const out = [];
  let fence = false, para = [], seenHeading = false;
  const flush = () => {
    if (!para.length) return;
    const joined = para.join(" ").replace(/\s+/g, " ").trim();
    const sentences = joined.split(/(?<=[.!?])\s+(?=[A-Z0-9("*`])/);
    if (joined.length > 220 && sentences.length > 2) out.push(...sentences.map(x => `- ${x}`), "");
    else out.push(joined, "");
    para = [];
  };
  for (const raw of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) { flush(); fence = !fence; out.push(raw); continue; }
    if (fence) { out.push(raw); continue; }
    const line = home(ids(raw));
    if (/^#{1,6}\s/.test(line)) { flush(); seenHeading = true; out.push(line, ""); continue; }
    if (/^\s*>/.test(line) && !seenHeading) continue;
    if (!line.trim()) { flush(); continue; }
    if (/^\s*([-*+]|\d+[.)]|\||>)\s?/.test(line) || /^\s{4}/.test(line)) { flush(); out.push(line); continue; }
    para.push(line.trim());
  }
  flush();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Lines that are mostly bookkeeping (ids, hashes, times) rather than words.
const noisy = (line) => line.replace(/\bqitem [\w-]+( [0-9a-f]{8})?\b/g, "").replace(/\b[0-9a-f]{7,40}\b/g, "")
  .replace(/\d{4}-\d{2}-\d{2}([T ]\d{1,2}:\d{2}(:\d{2})?Z?)?/g, "").replace(/[^A-Za-z]+/g, " ").trim().length < 16;

// A current-state paragraph as a dated list: a leading "LATEST <date> <time>Z —"
// (or Update/Refreshed) becomes the date, a label after it ("bookkeeping:",
// "(design-lead@web text):") becomes who, each sentence a line. The
// first line with real words leads; id-heavy lines before it follow it.
function prettyState(text) {
  if (!text) return null;
  let when = null, who = null;
  const m = text.match(/^(?:LATEST|Latest|Update[d]?|Refreshed|Earlier)?\s*(\d{4}-\d{2}-\d{2})(?:[ T]~?(\d{1,2}:\d{2}))?(?:Z|\s*UTC)?\s*(?:—|–|-|:)?\s*/);
  if (m && m[0].trim()) {
    const t = Date.parse(`${m[1]}T${(m[2] ?? "00:00").padStart(5, "0")}:00Z`);
    if (!isNaN(t)) when = new Date(t).toISOString();
    text = text.slice(m[0].length);
    const label = text.match(/^(?:\(([^)]{0,300})\)\s*[:.]?|([a-z][\w -]{0,24}?)\s*(?::|—|–))\s+/);
    if (label) {
      const inner = label[1] ?? label[2];
      who = inner.match(/([\w-]+)@[\w-]+/)?.[1] ?? inner.match(/\bby ([\w-]+)/)?.[1] ?? (label[2] ? label[2].trim() : null);
      text = text.slice(label[0].length);
    }
  }
  let lines = shorten(text).split(/(?<=[.!?])\s+(?=[A-Z0-9("])/).map(s => s.trim()).filter(Boolean);
  // A lone status word ("planned.") repeats the card's own status.
  if (lines.length > 1 && /^[\w-]+\.?$/.test(lines[0])) lines.shift();
  const lead = lines.findIndex(l => !noisy(l));
  if (lead > 0) lines = [lines[lead], ...lines.slice(0, lead), ...lines.slice(lead + 1)];
  return { when, who, lines };
}

const blockedOn = (r) => r.state === "blocked" ? r.blockedOn ?? r.waiting?.blocker?.ref ?? null : null;
const isAsk = (r, who) => r.state !== "blocked" && !WORKING.includes(r.state) && (who.seat(r.destinationSession ?? "") || Boolean(r.humanIntent));
const since = (r) => r.waiting?.actionableSince ?? r.tsUpdated ?? r.tsCreated ?? null;
// A row in words: its summary, else the ask, else the body's first line, else its id.
const titleOf = (r) => shorten(r.summary || (typeof r.humanIntent === "string" && r.humanIntent) || (r.body ?? "").split("\n").map(l => l.replace(/^#+\s*/, "").trim()).find(Boolean)) || shorten(r.qitemId);
const newest = (a, b) => (b.since ?? "").localeCompare(a.since ?? "");
// What a row waits on, in words.
const onWords = (on, who) => !on ? null : who.seat(on) ? "you" : GATE.test(on) ? on.match(GATE)[2] : on.startsWith("qitem-") ? shorten(on) : on;

// Rows, slices and chains sorted into the inbox. Each open row heads at most
// one item; a row blocked on another row is held behind the row its chain
// ends at. Slices in a done status take no rows, so open work tagged to a
// finished slice still shows as loose work.
// Every mission the machine has, from `scope mission ls`: the sections above are built
// from slices and queue rows, so one with neither shows only here.
function missionList(missionOut, shared = new Set()) {
  return (missionOut?.missions ?? []).map(m => ({
    name: labelOf(m.project, m.name, shared),
    raw: m.name,
    shared: shared.has(m.name),
    project: m.project ?? null,
    path: m.path,
    total: m.activeSliceCount + m.shippedSliceCount + m.closedSliceCount,
    counts: [[m.activeSliceCount, "open"], [m.shippedSliceCount, "shipped"], [m.closedSliceCount, "closed"]]
      .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(" · ") || "no slices",
  })).sort((a, b) => a.name.localeCompare(b.name));
}

function classify(sliceOut, queueOut, { stale = null, person = null, missions = null } = {}) {
  const who = personMatch(person);
  const listed = Array.isArray(queueOut) ? queueOut : queueOut?.items ?? [];
  const closed = new Set(listed.filter(r => QUEUE_CLOSED.includes(r.state)).map(r => r.qitemId));
  const rows = listed.filter(r => !QUEUE_CLOSED.includes(r.state)).map(r => ({ ...r }));
  const byId = new Map(rows.map(r => [r.qitemId, r]));
  // The list is active rows only, so a qitem blocker missing from it has closed (or was never listed).
  const gone = (on) => Boolean(on) && (closed.has(on) || (on.startsWith("qitem-") && !byId.has(on)));
  // The row a chain ends at. A chain that loops back heads itself, so no row drops out.
  const end = (r) => {
    const start = r, seen = new Set([r.qitemId]);
    for (let on = blockedOn(r); on && byId.has(on); on = blockedOn(r)) {
      if (seen.has(on)) return start;
      r = byId.get(on); seen.add(on);
    }
    return r;
  };
  const kindOf = (r) => {
    const on = blockedOn(r);
    if (on) return who.seat(on) || who.gate(on) ? "gate" : byId.has(on) || gone(on) || SEAT.test(on) ? "work" : "outside";
    return isAsk(r, who) ? "ask" : "work";
  };
  // Answers sent from this panel wait as open rows tagged answer-to:<id> until the seat records them.
  const answered = new Map();
  for (const r of rows) for (const t of r.tags ?? []) if (t.startsWith("answer-to:")) answered.set(t.slice(10), r.destinationSession ?? null);
  for (const r of rows) {
    const tags = r.tags ?? [];
    r.missions = tags.filter(t => t.startsWith("mission:")).map(t => t.slice(8));
    r.sliceTags = tags.filter(t => t.startsWith("slice:")).map(t => t.slice(6));
    r.project = rowProject(tags, sliceOut?.projects);
    const on = blockedOn(r);
    r.on = gone(on) ? "closed blocker" : onWords(on, who);
  }
  for (const r of rows) { r.end = end(r); r.kind = kindOf(r.end); }

  // Slices and the rows tagged to them (name, slug or id; mission must match when the row names one).
  // A row joins a slice in its own project. A row that names a project never joins another's;
  // one that names none (historical) joins only when the slice it names is in one project.
  const allSlices = (sliceOut?.slices ?? []).filter(s => !HIDDEN.includes(s.status));
  const shared = sharedNames(allSlices, missions?.missions ?? []);
  const names = (r, s) => r.sliceTags.some(t => t === s.name || t === s.slug || t === s.id)
    && (!r.missions.length || r.missions.some(m => m === s.mission || m === (s.id ?? "").split(".").slice(0, -1).join(".")));
  const unscoped = new Map(rows.filter(r => !r.project).map(r => [r.qitemId, new Set(allSlices.filter(s => names(r, s)).map(s => s.project ?? ""))]));
  const sliceList = allSlices.map(s => {
    const stage = stageOf(s.status);
    const mine = stage === "done" ? [] : rows.filter(r => names(r, s)
      && (r.project ? r.project === s.project : (unscoped.get(r.qitemId)?.size ?? 0) <= 1));
    return { ...s, raw: s.mission, mission: labelOf(s.project, s.mission, shared), kind: "slice", key: s.path, stage, rows: mine };
  });
  const sliceOf = new Map();
  for (const s of sliceList) for (const r of s.rows) if (!sliceOf.has(r.qitemId)) sliceOf.set(r.qitemId, s);

  // Needs you and Waiting on outside: a typed gate groups its rows; anything else is one item per row.
  const items = new Map();
  const itemFor = (head) => {
    const on = blockedOn(head), gate = on && GATE.test(on) ? on : null;
    const key = gate ? `${head.kind}:${gate}` : `${head.kind}:${head.qitemId}`;
    if (!items.has(key)) items.set(key, { key, kind: head.kind, gate, on: head.on, rows: [], holding: [], since: null, slice: sliceOf.get(head.qitemId) ?? null });
    return items.get(key);
  };
  for (const r of rows) {
    if (r.kind === "work") continue;
    const item = itemFor(r.end);
    if (r.end === r) { item.rows.push(r); const t = since(r); if (t && (!item.since || t > item.since)) item.since = t; }
    else item.holding.push(r);
  }
  const all = [...items.values()];
  // An item with no slice groups under its first row's mission, qualified by that row's project when two projects share the name.
  for (const i of all) {
    const r = i.rows[0] ?? i.holding[0];
    i.mission = i.slice?.mission ?? (r?.missions?.[0] ? labelOf(r.project, r.missions[0], shared) : LOOSE);
  }
  for (const i of all) {
    if (i.rows.length && i.rows.every(r => answered.has(r.qitemId)))
      i.answered = [...new Set(i.rows.map(r => seatName(answered.get(r.qitemId))).filter(Boolean))];
  }
  // Holds you placed go to their own quiet group; answered items wait below the ones still needing you.
  for (const i of all) i.held = i.kind === "gate" && i.rows.length > 0 && i.rows.every(isHold);
  const you = all.filter(i => i.kind !== "outside" && !i.held).sort((a, b) => Boolean(a.answered) - Boolean(b.answered) || newest(a, b));
  const held = all.filter(i => i.held).sort(newest);
  const outside = all.filter(i => i.kind === "outside").sort(newest);

  // A slice is in flight when it has work, or is doing/in review with PROGRESS
  // updated in the last 7 days. Every other open slice is Parked, with why.
  const flightSlices = [], parked = [], done = [];
  for (const s of sliceList) {
    const work = s.rows.some(r => r.kind === "work");
    if (s.stage === "done") done.push(s);
    else if (work || ((s.stage === "doing" || s.stage === "review") && !stale?.has(s.path))) flightSlices.push(s);
    else {
      const mine = s.rows.find(r => r.kind === "gate" || r.kind === "ask"), out = s.rows.find(r => r.kind === "outside");
      s.why = mine ? "waiting on you" : out ? `waiting on ${out.on ?? "outside"}` : stale?.has(s.path) ? "no PROGRESS update in 7+ days" : s.rows.length ? null : "no open work";
      parked.push(s);
    }
  }
  const taken = new Set(flightSlices.flatMap(s => s.rows.map(r => r.qitemId)));
  // Untagged work held behind a slice's row waits on that slice's card.
  for (const s of flightSlices) s.behind = rows.filter(b => b.kind === "work" && b.end !== b && !taken.has(b.qitemId) && s.rows.includes(b.end));
  const loose = rows.filter(r => r.kind === "work" && r.end === r && !taken.has(r.qitemId)).map(r => ({
    kind: "queue", key: `queue:${r.qitemId}`, path: `queue:${r.qitemId}`, name: titleOf(r),
    mission: r.missions[0] ? labelOf(r.project, r.missions[0], shared) : LOOSE, status: r.state, stage: WORKING.includes(r.state) ? "doing" : "next", rows: [r],
    behind: rows.filter(b => b !== r && b.end === r && !taken.has(b.qitemId)), since: since(r),
  }));

  const groups = new Map();
  for (const c of [...flightSlices, ...loose]) {
    if (!groups.has(c.mission)) groups.set(c.mission, []);
    groups.get(c.mission).push(c);
  }
  const rank = (c) => ORDER.indexOf(c.stage) - (c.kind === "queue" && c.stage === "doing" ? 0.5 : 0);
  const doing = (g) => g.cards.filter(c => c.stage === "doing").length;
  const flight = [...groups.entries()].map(([mission, cards]) => ({ mission, cards: cards.sort((a, b) => rank(a) - rank(b)) }))
    .sort((a, b) => (a.mission === LOOSE) - (b.mission === LOOSE) || doing(b) - doing(a) || a.mission.localeCompare(b.mission));
  const byName = (a, b) => a.mission.localeCompare(b.mission) || a.name.localeCompare(b.name);
  return { slices: [...sliceList, ...loose], you, held, outside, flight, parked: parked.sort(byName), done: done.sort(byName), missions: missionList(missions, shared), rows };
}

// The commands an answer runs, one argv each. Nothing to run without words or a choice.
// `resolve` and `relay-answer` act as the calling seat, and this panel is not one
// (rig refuses without OPENRIG_SESSION_NAME), so this doesn't answer the original row.
// Answer never runs them or poses as a seat: it sends the person's words, from person.identity, to the
// seat that owns the row, with the exact command that seat runs to record them as
// itself. Without an identity there is no one to send as, so nothing.
function answerPlan(item, { text = "", choices = {} } = {}, argv = ["rig"], person = null) {
  const words = text.trim(), identity = identityOf(person), name = nameOf(person);
  if (!identity) return [];
  const send = (owner, rows, said, record) => [...argv, "queue", "create", "--source", identity, "--destination", owner,
    "--summary", `${name} answered: ${clip(said.replace(/\s+/g, " "), 60)}`, "--tags", rows.map(r => `answer-to:${r.qitemId}`).join(","),
    "--body", `${name} answered ${rows.map(r => r.qitemId).join(", ")} from Herdr.app:\n\n${said}\n\nRecord it as yourself:\n${record.join("\n")}`];
  if (item?.kind === "gate") {
    if (!words) return [];
    const decision = new RegExp(`-\\s*${literal(name)}$`).test(words) ? words : `${words} - ${name}`;
    const byOwner = new Map();
    for (const r of item.rows) {
      if (!r.destinationSession) return [];
      byOwner.set(r.destinationSession, [...(byOwner.get(r.destinationSession) ?? []), r]);
    }
    return [...byOwner].map(([owner, rows]) => send(owner, rows, words,
      rows.map(r => shell(["rig", "queue", "resolve", r.qitemId, "--decision", decision]))));
  }
  if (item?.kind !== "ask") return [];
  const r = item.rows[0], qs = r.humanQuestions ?? [];
  if (!r.sourceSession) return [];
  const base = ["rig", "queue", "relay-answer", r.qitemId, "--attributed-to", identity, "--channel", "herdr-app"];
  if (!qs.length) return words ? [send(r.sourceSession, [r], words, [shell([...base, "--text", words])])] : [];
  // Typed words answer the questions left without a choice; with every question
  // chosen, they ride along as a note on each.
  const pick = (q) => (q.options ?? []).find(o => o.id === choices[q.id]);
  const free = qs.some(q => !pick(q));
  const each = qs.map(q => {
    const o = pick(q), said = o ? (words && !free ? `${o.label} (${words})` : o.label) : words;
    return said ? { said: qs.length > 1 ? `${q.question ?? q.id}: ${said}` : said,
      cmd: shell([...base, "--text", said, "--question-id", q.id, ...(o ? ["--option-id", o.id] : [])]) } : null;
  });
  return each.every(Boolean) ? [send(r.sourceSession, [r], each.map(e => e.said).join("\n"), each.map(e => e.cmd))] : [];
}

// Why answerPlan came back empty, in words.
function noPlanReason(item, text, person) {
  if (!identityOf(person)) return NO_ANSWER;
  const r = item.rows[0], short = (id) => shorten(id);
  if (item.kind === "gate") {
    const lost = item.rows.find(x => !x.destinationSession);
    if (lost) return `No owning seat on ${short(lost.qitemId)}`;
  } else if (!r?.sourceSession) return `No asking seat on ${short(r?.qitemId)}`;
  if (r?.humanQuestions?.length) return "Pick an option for each question, or type an answer";
  return text.trim() ? "Nothing to send" : "Type something first";
}

// An answer through the person key: rig_question_answer's arguments, and what you said.
// Options when every question has one chosen and nothing is typed; your words when
// nothing is chosen. An ask that takes words gets words only.
function directQuestions(item, direct) {
  return direct.answerWith === "words" ? [] : (direct.questions ?? item?.rows[0]?.humanQuestions ?? []);
}
function directPlan(item, direct, { text = "", choices = {} } = {}) {
  if (!direct) return null;
  const words = text.trim(), qs = directQuestions(item, direct);
  const picked = qs.map(q => (q.options ?? []).find(o => o.id === choices[q.id]));
  const base = { qitemId: direct.qitemId, revision: direct.revision };
  if (qs.length && !words && picked.every(Boolean))
    return { payload: { ...base, choices: qs.map((q, i) => ({ questionId: q.id, optionId: picked[i].id })) },
      said: picked.map((o, i) => qs.length > 1 ? `${qs[i].question ?? qs[i].id}: ${o.label}` : o.label).join("\n") };
  if (words && !picked.some(Boolean)) return { payload: { ...base, words }, said: words };
  return null;
}

function noDirectReason(item, direct, text, choices) {
  const n = directQuestions(item, direct).filter(q => (q.options ?? []).some(o => o.id === choices[q.id])).length;
  if (n && text.trim()) return "Pick options or type an answer, not both";
  if (n) return "Pick an option for each question, or type an answer instead";
  return "Type something first";
}

// The list's columns, left to right: fold triangle, dot, text. Headers and items share
// them; a header starts INSET + its 1px border + PAD in.
const INSET = 6, PAD = 8, SLOT = 7, GAP = 7, STEP = SLOT + GAP;
const TEXT_X = INSET + 1 + PAD + 2 * STEP;

export default class Missions extends View {
  init(_props, cx) {
    // cache[machine]: the inbox, its raw [slices, queue], stale PROGRESS paths,
    // at (last try), okAt (last full success), error. progress["machine\npath"]:
    // PROGRESS.md state. sel/open: item keys. answer: the open Answer field.
    // seq[machine]: the latest refresh; an older one that lands late is dropped.
    this.cache = {}; this.loading = null; this.progress = {}; this.seq = {}; this.lastK = null;
    this.sel = null; this.open = null; this.answer = null; this.overlay = null; this.flash = null;
    this.items = new Map(); this.order = []; this.index = {};
    this.handle = cx.focus_handle(); this.scroll = ScrollHandle.new();
    // sec: which sections are open. folded: the project headers closed ("group:<sec>:<mission>").
    // place[key]: the section and project header a card sits under. projects[sec]:
    // every project in a section, including those the rig switch hides.
    this.team = false; this.sec = { ...OPEN }; this.folded = new Set(); this.place = {}; this.projects = {};
    try {
      const saved = JSON.parse(localStorage.getItem("missions") ?? "{}");
      this.team = saved.team === true;
      for (const k of Object.keys(this.sec)) if (typeof saved.sec?.[k] === "boolean") this.sec[k] = saved.sec[k];
      if (Array.isArray(saved.folded)) this.folded = new Set(saved.folded.filter(k => typeof k === "string" && !k.startsWith("group:you:")).slice(-FOLDS_KEPT));
    } catch {}
    cx.timer.every(1000, cx => this.tick(cx));
    // The palette's "Missions: collapse all" and "expand all"; they reach a shown panel.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "collapse-all" || command === "expand-all") this.foldAll(command === "expand-all", cx);
      }
    });
  }

  save() {
    try { localStorage.setItem("missions", JSON.stringify({ team: this.team, sec: this.sec, folded: [...this.folded].slice(-FOLDS_KEPT) })); } catch {}
  }

  key() { return where().machine ?? "local"; }
  argv(k) { return (props()?.rig ?? {})[k] ?? ["rig"]; }
  person() { return props()?.person ?? null; }
  keyArgv(k) { const a = this.person()?.key?.[k]; return Array.isArray(a) && a.length ? a : null; }
  canAnswer() { return Boolean(identityOf(this.person()) || this.keyArgv(this.key())); }

  // Item keys repeat across machines (gate:external:human-feedback), so a
  // machine switch closes the open card, the answer and the overlay.
  follow(k) {
    if (this.lastK !== null && this.lastK !== k) { this.endAnswer(); this.open = null; this.sel = null; this.overlay = null; }
    this.lastK = k;
  }

  // The Answer field has the keyboard: an answer is being edited and the panel itself doesn't hold focus.
  typing() { return this.answer?.step === "edit" && !this.handle.is_focused(); }

  // Polls only while the panel and the window are shown. The header's age
  // re-renders when its text changes, so "now" doesn't outlive the data.
  tick(cx) {
    if (this.flash && Date.now() > this.flash.until) { this.flash = null; cx.notify(); }
    if (checking() || !shown("missions") || window()?.visible === false) return;
    const k = this.key(), data = this.cache[k];
    if (k !== this.lastK) cx.notify();
    if (this.loading !== k && (!data || Date.now() - data.at > EVERY_MS)) this.refresh(cx);
    if (this.age(k) !== this.shownAge) cx.notify();
  }

  age(k) {
    const data = this.cache[k], ms = data?.okAt ? Date.now() - data.okAt : null;
    return ms === null ? (this.loading === k ? "Loading…" : "") : ms < 60000 ? "now" : `${ago(data.okAt)} ago`;
  }

  say(text, cx) { this.flash = { text, until: Date.now() + FLASH_MS }; cx.notify(); }

  // Each call settles on its own: a failed queue call keeps fresh slices, and
  // whichever failed keeps its last good answer. Errors stay with their machine.
  refresh(cx) {
    const { machine } = where(), k = machine ?? "local", argv = this.argv(k);
    const mine = this.seq[k] = (this.seq[k] ?? 0) + 1;
    this.loading = k;
    cx.spawn(async (cx) => {
      const rig = async (args) => {
        const r = await exec(...onPath([...argv, ...args]), { on: machine, timeout: 30000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || `exit ${r.code}`);
        return parse(r.stdout);
      };
      const at = Date.now();
      try {
        // The compact list is polled; the --full one (about 2.6x the bytes over ssh) only
        // when a row's id, state or update time changed, or every few minutes.
        const queue = async () => {
          const last = this.cache[k], compact = await rig(["queue", "list", "--all-rigs", "--json", "--limit", "500"]);
          const sig = (Array.isArray(compact) ? compact : compact?.items ?? []).map(r => `${r.qitemId}:${r.state}:${r.tsUpdated}`).sort().join("|");
          if (last?.raw?.[1] && last.sig === sig && at - (last.fullAt ?? 0) < FULL_EVERY_MS) return { value: last.raw[1], sig, fullAt: last.fullAt };
          return { value: await rig(["queue", "list", "--all-rigs", "--json", "--full", "--limit", "500"]), sig, fullAt: Date.now() };
        };
        // Slices and missions come from every catalogued project, each read on its own.
        const run = (cmd) => exec(...onPath(cmd), { on: machine, timeout: 30000 });
        const everyProject = () => readProjects(rig, async () => readCatalog(run, argv), this.cache[k]?.perProject ?? {});
        const [pr, qr] = await Promise.allSettled([everyProject(), queue()]);
        let ok = pr.status === "fulfilled" ? pr.value : null;
        // The catalog answered but no project could be read: nothing to show yet, and not an empty machine.
        let pj = pr;
        if (ok && !Object.keys(ok.per).length && ok.errors.length) { pj = { status: "rejected", reason: new Error(ok.errors.join(" · ")) }; ok = null; }
        const got = [ok ? { status: "fulfilled", value: { slices: ok.slices, projects: ok.projects } } : pj, qr,
          ok ? { status: "fulfilled", value: { missions: ok.missions } } : pj];
        const q = got[1].status === "fulfilled" ? got[1].value : null;
        if (q) got[1] = { status: "fulfilled", value: q.value };
        let stale = this.cache[k]?.stale ?? null, staleAt = this.cache[k]?.staleAt ?? 0;
        if (got[0].status === "fulfilled" && at - staleAt > STALE_EVERY_MS) {
          const found = await this.stalePaths(got[0].value, machine);
          if (found) { stale = found; staleAt = at; }
        }
        if (this.seq[k] !== mine) return;
        // Read the cache again: a newer refresh may have landed while this one ran.
        const last = this.cache[k];
        const raw = got.map((r, i) => r.status === "fulfilled" ? r.value : last?.raw?.[i]);
        // A project that failed to read is named; its last good answer stays on screen.
        const failed = [...new Set([...got.filter(r => r.status === "rejected").map(r => r.reason?.message ?? String(r.reason)),
          ...(ok?.errors ?? [])])];
        const loaded = raw.some(Boolean);
        this.cache[k] = { ...classify(raw[0] ?? {}, raw[1] ?? [], { stale, person: this.person(), missions: raw[2] }), raw, perProject: ok?.per ?? last?.perProject, stale, staleAt, loaded, at, sig: q?.sig ?? last?.sig, fullAt: q?.fullAt ?? last?.fullAt,
          okAt: failed.length ? last?.okAt ?? null : at, error: failed.length ? failed.join(" · ") : null };
        if (got[0].status === "fulfilled") this.reread(k, machine, cx);
      } catch (e) {
        if (this.seq[k] === mine) this.cache[k] = { ...(this.cache[k] ?? classify({}, [])), at, error: String(e.message ?? e) };
      } finally {
        if (this.loading === k && this.seq[k] === mine) this.loading = null;
        cx.notify();
      }
    });
  }

  // Slice folders whose PROGRESS.md is 7+ days old, from one find per machine.
  // null keeps the last answer (find missing, or nothing readable).
  async stalePaths(sliceOut, on) {
    const roots = [...new Set((sliceOut?.slices ?? []).map(s => (s.path ?? "").replace(/\/[^/]+\/slices\/[^/]+$/, "")).filter(p => p.startsWith("/")))];
    if (!roots.length) return new Set();
    const r = await exec("find", [...roots, "-mindepth", "4", "-maxdepth", "4", "-name", "PROGRESS.md", "-mtime", "+6"], { on, timeout: 15000 }).catch(() => null);
    const lines = (r?.stdout ?? "").split("\n").filter(l => l.endsWith("/PROGRESS.md"));
    if (!r || (r.code !== 0 && !lines.length)) return null;
    return new Set(lines.map(l => l.slice(0, -"/PROGRESS.md".length)));
  }

  // The open card's PROGRESS.md, read again; an unreadable file keeps what was read before.
  reread(k, on, cx) {
    const path = this.progressDir(this.items.get(this.open)) ?? this.cache[k]?.slices.find(s => s.path === this.open && s.kind === "slice")?.path;
    if (path) this.readProgress(k, on, path, cx);
  }

  readProgress(k, on, path, cx) {
    const id = `${k}\n${path}`;
    cx.spawn(async (cx) => {
      const text = await readTextFile(`${path}/PROGRESS.md`, { on }).catch(() => false);
      if (text !== false || !(id in this.progress)) this.progress[id] = prettyState(currentState(text || null));
      cx.notify();
    });
  }

  sliceFor(entry) { return entry?.kind === "slice" ? entry : entry?.slice ?? null; }

  // The folder whose PROGRESS.md an entry shows: a mission's own, else its slice's.
  progressDir(entry) { return entry?.kind === "mission" ? entry.path : this.sliceFor(entry)?.path ?? null; }

  // Opens or closes a card (or a needs-you item). Clicks and keys only reach shown cards;
  // a caller opening a folded one (a test, a demo) unfolds its section and project.
  toggle(entry, cx) {
    const key = entry.key ?? entry.path, k = this.key();
    this.open = this.open === key ? null : key;
    this.sel = key;
    if (this.open) {
      const [sec, group] = this.place[key] ?? [];
      if ((sec && !this.sec[sec]) || this.folded.has(group)) {
        if (sec) this.sec[sec] = true;
        this.folded.delete(group); this.save();
      }
      const path = this.progressDir(this.items.get(key) ?? entry);
      if (path && !(`${k}\n${path}` in this.progress)) this.readProgress(k, where().machine, path, cx);
    }
    cx.notify();
  }

  select(key, cx) {
    if (!key) return;
    this.sel = key;
    if (key in this.index) this.scroll.scroll_to_item(this.index[key]);
    cx.notify();
  }

  // --- Actions ------------------------------------------------------------

  seatOf(entry) {
    if (!entry || entry.kind === "section") return null;
    if (entry.kind === "ask") return entry.rows[0]?.sourceSession ?? null;
    const rows = entry.rows ?? [];
    return (rows.find(r => WORKING.includes(r.state)) ?? rows[0])?.destinationSession ?? null;
  }

  // The seat's terminal on the focused space's machine (see focusSeat).
  goToSeat(entry, cx) {
    const s = this.seatOf(entry);
    if (!s) return this.say("No seat on this card", cx);
    const err = focusSeat(s);
    if (err) this.say(err, cx);
  }

  copyId(entry, cx) {
    const named = entry.kind === "slice" || entry.kind === "mission";
    const text = named ? entry.name : (entry.rows ?? []).map(r => r.qitemId).join("\n");
    if (!text) return;
    cx.write_to_clipboard(text);
    this.say(named ? `Copied ${entry.kind} name` : entry.rows.length > 1 ? `Copied ${entry.rows.length} ids` : "Copied id", cx);
  }

  prOf(entry) {
    for (const r of [...(entry?.rows ?? []), ...(entry?.holding ?? []), ...(entry?.behind ?? [])])
      for (const f of [r.evidenceRef, r.summary, r.humanDetail, r.body, ...(r.tags ?? [])]) {
        const m = typeof f === "string" && f.match(PR);
        if (m) return m[0];
      }
    return null;
  }

  openPr(entry, cx) {
    const url = this.prOf(entry);
    if (!url) return this.say("No PR link on this card", cx);
    cx.open_url(url);
  }

  evidenceOf(entry) {
    if (entry?.kind === "slice" || entry?.kind === "mission") return { path: `${entry.path}/PROGRESS.md` };
    const ref = (entry?.rows ?? []).map(r => r.evidenceRef).find(Boolean);
    if (!ref) return null;
    const path = ref.trim().split(/\s/)[0];
    return path.startsWith("/") ? { path } : /^https?:\/\//.test(path) ? { url: path } : { text: ref };
  }

  // Read-only: a file read on the card's machine, or the reference text and row body.
  openEvidence(entry, cx) {
    const ev = this.evidenceOf(entry);
    if (!ev) return this.say("No evidence on this card", cx);
    if (ev.url) return cx.open_url(ev.url);
    const { machine } = where(), row = entry.rows?.[0];
    const body = [row?.body, row?.humanDetail].filter(Boolean).join("\n\n");
    const readable = !ev.path || /\.(md|markdown|txt)$/i.test(ev.path);
    const want = { title: ev.path ? ev.path.split("/").pop() : "Evidence", path: ev.path ?? null, on: machine, raw: !readable, text: ev.text ? `${ev.text}\n\n${body}`.trim() : undefined };
    this.overlay = want;
    if (ev.path) cx.spawn(async (cx) => {
      const text = await readTextFile(ev.path, { on: machine }).catch(() => null);
      if (this.overlay?.path === want.path && this.overlay.text === undefined) { this.overlay = { ...this.overlay, text: text ?? null }; cx.notify(); }
      else return;
      const files = await this.attachments(ev.path, text, machine).catch(() => []);
      if (this.overlay?.path !== want.path) return;
      this.overlay = { ...this.overlay, files };
      cx.notify();
      this.thumbs(want.path, files, machine, cx);
    });
    cx.notify();
  }

  // Media beside the evidence file or named in it, kept only if it exists: one ls, one wc.
  async attachments(file, text, machine) {
    const dir = file.replace(/\/[^/]*$/, ""), on = machine;
    const ls = await exec("ls", ["-1", dir], { on, timeout: 10000 }).catch(() => null);
    const near = (ls?.code === 0 ? ls.stdout.split("\n") : []).filter(n => MEDIA.test(n)).map(n => `${dir}/${n}`);
    const want = [...new Set([...mediaRefs(text ?? "", file), ...near])].slice(0, ATTACH_MAX * 2);
    if (!want.length) return [];
    const wc = await exec("wc", ["-c", ...want], { on, timeout: 10000 }).catch(() => null);
    const size = new Map();
    for (const line of (wc?.stdout ?? "").split("\n")) { const m = line.match(/^\s*(\d+)\s+(.+)$/); if (m && want.includes(m[2])) size.set(m[2], Number(m[1])); }
    return want.filter(p => size.has(p)).slice(0, ATTACH_MAX).map(p => ({ path: p, name: p.split("/").pop(), kind: mediaKind(p), size: size.get(p) }));
  }

  // A local copy under Herdr's folder (the only place image() reads), made once per file and size.
  async cached(a, machine, progress) {
    const dir = `${appHome()}/${MEDIA_DIR}`, name = cacheName(machine, a), abs = `${dir}/${name}`;
    if (await exists(abs).catch(() => false)) return { rel: `${MEDIA_DIR}/${name}`, abs };
    await mkdir(dir, { recursive: true });
    const part = `${abs}.part`;
    if (!machine) {
      const r = await exec("cp", [a.path, part]);
      if (r.code !== 0) throw new Error((r.stderr || "copy failed").trim());
    } else {
      if (a.size > FETCH_MAX) throw new Error(`too large to fetch from ${machine}`);
      const chunks = [], n = Math.max(1, Math.ceil(a.size / CHUNK));
      for (let i = 0; i < n; i++) {
        progress?.(i + 1, n);
        const r = await exec("sh", ["-c", `dd if="$1" bs=${CHUNK} skip="$2" count=1 2>/dev/null | base64`, "sh", a.path, String(i)], { on: machine, timeout: 60000 });
        if (r.code !== 0) throw new Error((r.stderr || `couldn't read it on ${machine}`).trim());
        chunks.push(Buffer.from(r.stdout.replace(/\s+/g, ""), "base64"));
      }
      const all = new Uint8Array(chunks.reduce((t, c) => t + c.length, 0));
      let at = 0; for (const c of chunks) { all.set(c, at); at += c.length; }
      await writeFile(part, all);
    }
    const mv = await exec("mv", ["-f", part, abs]);
    if (mv.code !== 0) throw new Error("couldn't keep the copy");
    return { rel: `${MEDIA_DIR}/${name}`, abs };
  }

  // Thumbnails for the first few small images, one at a time, while the overlay stays on this file.
  async thumbs(path, files, machine, cx) {
    for (const a of files.filter(f => f.kind === "image" && f.size <= THUMB_MAX).slice(0, THUMBS)) {
      const got = await this.cached(a, machine).catch(() => null);
      if (this.overlay?.path !== path) return;
      if (got) { a.thumb = got.rel; this.overlay = { ...this.overlay }; cx.notify(); }
    }
  }

  // Opens in the Mac's own viewer (Preview, QuickTime); another machine's file is copied here first.
  openAttachment(a, cx) {
    const { machine } = where();
    cx.spawn(async (cx) => {
      try {
        const local = machine ? (await this.cached(a, machine, (i, n) => { this.say(n > 1 ? `Fetching ${a.name} ${i}/${n}` : `Fetching ${a.name}`, cx); })).abs : a.path;
        const r = await exec("open", [local]);
        if (r.code !== 0) throw new Error((r.stderr || "couldn't open it").trim());
        this.say(`Opened ${a.name}`, cx);
      } catch (e) { this.say(`${a.name}: ${e.message ?? e}`, cx); }
    });
  }

  closeOverlay(cx) { this.overlay = null; this.handle.focus(); cx.notify(); }
  toggleRaw(cx) { if (this.overlay) { this.overlay = { ...this.overlay, raw: !this.overlay.raw }; cx.notify(); } }

  // --- Answer: edit, then confirm with the exact argv, then run on the second press ---

  startAnswer(entry, cx) {
    if (entry?.kind !== "gate" && entry?.kind !== "ask") return this.say("Nothing to answer on this card", cx);
    if (entry.answered) return this.say(`Already sent as a new task · waiting on ${entry.answered.join(", ") || "the seat"} to record it`, cx);
    if (!this.canAnswer()) return this.say(NO_ANSWER, cx);
    this.endAnswer();
    const input = InputState.new({ placeholder: entry.kind === "gate" ? "Your decision" : "Your answer" });
    input.on("submit", (_e, cx) => this.review(cx));
    input.on("focus", (_e, cx) => cx.notify());
    input.on("blur", (_e, cx) => cx.notify());
    // The machine is fixed here: the plan is built and run for the machine the answer was written on.
    const keyArgv = this.keyArgv(this.key());
    this.answer = { key: entry.key, kind: entry.kind, input, choices: {}, step: "edit", plan: [], out: null, on: where().machine, k: this.key(),
      keyArgv, lookup: keyArgv ? "checking" : null, direct: null, send: null, entry };
    this.open = entry.key; this.sel = entry.key;
    input.focus();
    if (keyArgv) this.lookUp(this.answer, entry, cx);
    cx.notify();
  }

  // Is this ask waiting on you in the person key's list? Its revision is what the answer names.
  // Not listed (or the key unreachable): the fallback when there's an identity, else off.
  // refresh: after a refused answer, only pick up the ask's new revision and questions.
  lookUp(a, entry, cx, refresh = false) {
    cx.spawn(async (cx) => {
      const r = await exec(a.keyArgv[0], [...a.keyArgv.slice(1), "list"], { on: a.on, timeout: 60000 }).catch(e => ({ code: -1, stdout: "", stderr: String(e.message ?? e) }));
      if (this.answer !== a) return;
      let found = null, err = null;
      if (r.code !== 0) err = (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").pop();
      else {
        try {
          const list = JSON.parse(r.stdout), ids = new Set(entry.rows.map(x => x.qitemId));
          const hits = (list.items ?? []).filter(q => ids.has(q.qitemId));
          found = entry.rows.length === 1 && hits.length === 1 ? hits[0] : null;
          if (!found && !hits.length && list.more) err = "it lists only the first asks waiting on you, and not this one";
        } catch { err = "its list wasn't JSON"; }
      }
      // A new revision is a new question: say so, drop the options picked for the old one,
      // and leave Edit, then Review, as the only way on.
      if (refresh) {
        if (found) {
          if (found.revision !== a.direct?.revision) Object.assign(a, { changed: true, choices: {} });
          a.direct = found; cx.notify();
        }
        return;
      }
      a.direct = found;
      a.lookup = found ? "found" : !identityOf(this.person()) ? "off" : err ? "error" : "none";
      a.lookupErr = err;
      cx.notify();
    });
  }

  endAnswer() {
    const input = this.answer?.input;
    this.answer = null;
    try { input?.release(); } catch {}
  }

  review(cx) {
    const a = this.answer, item = a && a.k === this.key() && this.items.get(a.key);
    if (!item) return;
    if (a.lookup === "checking") return this.say("Checking your person key…", cx);
    if (a.lookup === "off") return this.say(a.lookupErr ? `Person key: ${a.lookupErr}` : "Your person key doesn't list this one", cx);
    if (a.direct) {
      if (item.rows.length !== 1) return this.say("This has more than one row now: Esc, then Answer again", cx);
      const send = directPlan(item, a.direct, { text: a.input.value(), choices: a.choices });
      if (!send) return this.say(noDirectReason(item, a.direct, a.input.value(), a.choices), cx);
      Object.assign(a, { send, plan: [], step: "confirm", out: null, changed: false, shownAt: Date.now(), released: !this.enterDown });
      a.input.blur(); this.handle.focus();
      return cx.notify();
    }
    const plan = answerPlan(item, { text: a.input.value(), choices: a.choices }, this.argv(a.k), this.person());
    if (!plan.length) return this.say(noPlanReason(item, a.input.value(), this.person()), cx);
    // The Enter that submitted the field may reach onKey after this. It must not
    // count as the second press: that needs a fresh, unheld Enter after shownAt.
    Object.assign(a, { plan, step: "confirm", out: null, shownAt: Date.now(), released: !this.enterDown });
    a.input.blur(); this.handle.focus();
    cx.notify();
  }

  edit(cx) {
    const a = this.answer;
    if (!a) return;
    Object.assign(a, { step: "edit", plan: [], send: null, out: null });
    a.input.focus();
    cx.notify();
  }

  // The second press. Commands run in order and stop at the first failure.
  runAnswer(cx) {
    const a = this.answer;
    if (!a || a.step !== "confirm" || !(a.plan.length || a.send) || a.k !== this.key()) return;
    a.step = "running";
    cx.notify();
    if (a.send) return cx.spawn(async (cx) => {
      // rig-person makes at most three 15s calls after a keychain read; leave room for ssh.
      const r = await exec(a.keyArgv[0], [...a.keyArgv.slice(1), "answer", JSON.stringify(a.send.payload)], { on: a.on, timeout: 90000 })
        .catch(e => ({ code: -1, stdout: "", stderr: String(e.message ?? e) }));
      let sc = {}; try { sc = JSON.parse(r.stdout || "{}"); } catch {}
      a.step = r.code === 0 ? "done" : "error";
      a.out = r.code === 0
        ? (sc.outcome === "already-recorded" ? `${sc.message || "Already recorded"} · as ${nameOf(this.person()) || "you"}` : `Answered as ${nameOf(this.person()) || "you"} · recorded on the ${a.kind}`)
        : (r.stderr || r.stdout || `exit ${r.code}`).trim().split("\n").slice(-4).join("\n")
          + (r.code === 2 ? "" : "\nIf it reached OpenRig, answering again with the same words is safe.");
      // Refused (changed, say): fetch the current revision so Edit, then Review, answers the ask as it is now.
      if (r.code === 2 && this.answer === a) this.lookUp(a, a.entry, cx, true);
      if (this.cache[a.k]) this.cache[a.k].at = 0;
      this.refresh(cx);
      cx.notify();
    });
    cx.spawn(async (cx) => {
      const outs = [];
      for (const argv of a.plan) {
        const r = await exec(...onPath(argv), { on: a.on, timeout: 30000 }).catch(e => ({ code: -1, stdout: "", stderr: String(e.message ?? e) }));
        outs.push(r);
        if (r.code !== 0) break;
      }
      const bad = outs.find(r => r.code !== 0), ran = outs.filter(r => r.code === 0).length;
      const to = [...new Set(a.plan.slice(0, ran).map(p => seatName(p[p.indexOf("--destination") + 1])))].join(", ");
      a.step = bad ? "error" : "done";
      a.out = bad
        ? `${ran ? `${ran} of ${a.plan.length} ran. ` : ""}${(bad.stderr || bad.stdout || `exit ${bad.code}`).trim().split("\n").slice(-6).join("\n")}`
        : `Sent to ${to} as a new task · the ${a.kind} is still open`;
      if (!bad) { if (this.cache[a.k]) this.cache[a.k].at = 0; this.refresh(cx); }
      cx.notify();
    });
  }

  choose(q, o, cx) {
    const a = this.answer;
    if (!a || a.step === "running" || a.step === "done") return;
    a.choices[q] = a.choices[q] === o ? undefined : o;
    if (a.step !== "edit") this.edit(cx);
    cx.notify();
  }

  // --- Keyboard -------------------------------------------------------------

  onKeyUp(e) {
    if (e.key !== "enter") return;
    this.enterDown = false;
    if (this.answer?.step === "confirm") this.answer.released = true;
  }

  onKey(e, cx) {
    const k = e.key, entry = this.items.get(this.sel), header = entry?.kind === "section" || entry?.kind === "group";
    if (k === "enter") this.enterDown = true;
    if (k === "enter" && e.keystroke === "alt-enter" && !this.typing() && !this.overlay && entry?.kind === "section") {
      this.fold(entry, cx, true);
      return cx.stop_propagation();
    }
    if (/(^|-)(cmd|ctrl|alt)-/.test(e.keystroke ?? "")) return;
    if (this.typing()) {
      // Every typed key types. Esc leaves the field and keeps the draft; a second Esc closes it.
      if (k === "escape") { this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      return;
    }
    if (k === "escape") {
      if (this.overlay) this.closeOverlay(cx);
      else if (this.answer?.step === "confirm" || this.answer?.step === "error") this.edit(cx);
      else if (this.answer) { this.endAnswer(); cx.notify(); }
      else if (this.open) { this.open = null; cx.notify(); }
      return cx.stop_propagation();
    }
    if (this.overlay) { if (k === "r") { this.toggleRaw(cx); cx.stop_propagation(); } return; }
    if (k === "[" || k === "]") { this.foldAll(k === "]", cx); return cx.stop_propagation(); }
    const i = this.order.indexOf(this.sel);
    const move = (to) => { this.select(this.order[Math.max(0, Math.min(this.order.length - 1, to))], cx); cx.stop_propagation(); };
    // From no selection, j lands on the first card rather than the Needs you header.
    const firstCard = () => Math.max(0, this.order.findIndex(x => !/^(section|group):/.test(x)));
    if (k === "j" || k === "down") return move(i < 0 ? firstCard() : i + 1);
    if (k === "k" || k === "up") return move(i < 0 ? 0 : i - 1);
    if (k === "home") return move(0);
    if (k === "end") return move(this.order.length - 1);
    if (k === "r") { const d = this.cache[this.key()]; if (d) d.at = 0; this.refresh(cx); return this.say("Refreshing…", cx); }
    if (!entry) return;
    if (k === "enter") {
      const a = this.answer?.key === entry.key ? this.answer : null;
      if (a?.step === "confirm") { if (!e.is_held && a.released && Date.now() - a.shownAt > 250) this.runAnswer(cx); }
      else if (a?.step === "edit") { a.input.focus(); cx.notify(); }
      else if (header) this.fold(entry, cx);
      else this.toggle(entry, cx);
      return cx.stop_propagation();
    }
    if (header) return;
    const act = { a: () => this.startAnswer(entry, cx), g: () => this.goToSeat(entry, cx), c: () => this.copyId(entry, cx),
      p: () => this.openPr(entry, cx), e: () => this.openEvidence(entry, cx) }[k];
    if (act) { act(); cx.stop_propagation(); }
  }

  // Opens or closes a section or project header. deep (Option-Enter) takes a section's
  // projects along.
  fold(entry, cx, deep = false) {
    if (entry.kind === "section") {
      this.sec[entry.sec] = !this.sec[entry.sec];
      if (deep) this.foldProjects(entry.sec, !this.sec[entry.sec]);
    } else if (!this.folded.delete(entry.key)) this.folded.add(entry.key);
    const hidden = (key) => { const [sec, group] = this.place[key] ?? []; return entry.kind === "section" ? sec === entry.sec : group === entry.key; };
    const closing = entry.kind === "section" ? !this.sec[entry.sec] : this.folded.has(entry.key);
    if (closing) this.closeHidden(hidden);
    this.save(); cx.notify();
  }

  foldProjects(sec, folded) {
    if (folded) for (const mission of this.projects[sec] ?? []) this.folded.add(`group:${sec}:${mission}`);
    else for (const key of this.folded) if (key.startsWith(`group:${sec}:`)) this.folded.delete(key);
  }

  // Folding closes the card and any answer under the header, so Esc doesn't act on hidden ones.
  closeHidden(hidden) {
    if (this.answer && hidden(this.answer.key)) this.endAnswer();
    if (this.open && hidden(this.open)) this.open = null;
  }

  // Every section and project at once. Collapsing leaves only section headers, so a
  // selected card or project hands the selection to its section's.
  foldAll(open, cx) {
    for (const sec of Object.keys(this.sec)) {
      this.sec[sec] = open;
      if (!open) this.foldProjects(sec, true);
    }
    if (open) this.folded.clear();
    else {
      this.closeHidden((key) => Boolean(this.place[key]));
      const at = this.items.get(this.sel), sec = at?.kind === "group" ? at.sec : this.place[this.sel]?.[0];
      if (sec) this.sel = `section:${sec}`;
    }
    this.save(); cx.notify();
  }

  // --- Rendering ------------------------------------------------------------

  colors(t) {
    return { next: t.dim, doing: t.working, review: t.ansi5, blocked: t.muted, other: t.muted, done: t.done };
  }

  // Registers a selectable list child; its index lets the keyboard scroll to it.
  add(list, key, entry, node) {
    this.items.set(key, entry); this.order.push(key); this.index[key] = list.length;
    list.push(node);
  }

  frame(key, t, node) {
    // One slot in from a header's padding, so an item's dot sits under the header's.
    const open = this.open === key, sel = this.sel === key;
    return node.id(`missions-item-${key}`).flex_none().mx(INSET).pl(PAD + STEP).pr(PAD).py(4).rounded(7).cursor_pointer()
      .border_1().border_color(sel && !open ? t.border : t.background)
      .when(open, e => e.bg(t.selected)).hover(st => st.bg(open ? t.selected : t.hover))
      .on_click((_e, cx) => { this.handle.focus(); const entry = this.items.get(key); if (entry) this.toggle(entry, cx); });
  }

  // Titles wrap instead of truncating; the right column holds the wait or seat.
  head(dot, title, right, t) {
    return h_flex().w_full().gap(GAP).items_start()
      .child(this.slot(dot).mt(6))
      .child(div().flex_1().min_w(0).line_height("18px").child(title))
      .when(Boolean(right), e => e.child(div().flex_none().mt(1).max_w(110).truncate().text_size(11).text_color(t.dim).child(right)));
  }

  sub(parts, t) {
    const text = parts.filter(Boolean).join(" · ");
    return text ? div().pl(STEP).text_size(11).text_color(t.dim).truncate().child(text) : null;
  }

  // The dot column, in headers and items alike; empty in a header without a dot.
  slot(dot) {
    return div().w(SLOT).flex_none().flex().justify_center().when(Boolean(dot), e => e.child(dot));
  }

  dot(color, hollow) {
    return hollow ? div().size(7).rounded(4).border_1().border_color(color) : div().size(6).rounded(3).bg(color);
  }

  // Needs you and Waiting on outside share a card: the row's own words lead. Under a
  // project header (group: its mission) the card doesn't name the project again. In a
  // flat list the line names it, unless the slice or gate on it already does.
  itemCard(item, t, group = null, { flat = false } = {}) {
    const r = item.rows[0], open = this.open === item.key, n = item.rows.length;
    const who = item.kind === "ask" ? `${seatName(r.sourceSession) || "someone"} asks` : `${seatName(r.destinationSession)} waits`;
    const gate = item.kind === "outside" ? `on ${item.on ?? "?"}` : item.gate ? item.on : null;
    const slice = item.slice ? short(item.slice.name) : null, mission = item.slice?.mission ?? r.missions[0];
    const project = flat && mission !== slice && !gate?.includes(mission) ? mission : null;
    const place = flat ? slice : slice ?? (r.missions[0] === group ? null : r.missions[0]);
    const title = titleOf(r);
    const answered = item.answered ? `reply sent as a new task · waiting on ${item.answered.join(", ") || "the seat"}` : null;
    const quiet = item.kind === "outside" || item.held || Boolean(answered);
    return this.frame(item.key, t, v_flex().gap(1))
      .child(this.head(this.dot(quiet ? t.muted : t.blocked, quiet), n > 1 ? `${title} (+${n - 1} more)` : title, ago(Date.parse(item.since)), t))
      .child(this.sub([answered ?? who, gate, project, place, item.holding.length ? `holding ${item.holding.length}` : null], t))
      .when(open, e => e.child(this.itemDetail(item, t)));
  }

  itemDetail(item, t) {
    const r = item.rows[0], s = item.slice;
    const holders = [...new Set(item.holding.map(h => seatName(h.destinationSession)))];
    return v_flex().pl(STEP).pt(6).pb(10).gap(6).text_size(12)
      .when(Boolean(r.humanDetail), e => e.child(div().line_height("17px").text_color(t.foreground).child(clip(shorten(r.humanDetail), 600))))
      .when(item.rows.length > 1, e => e.child(v_flex().gap(2).children(item.rows.slice(0, ROWS_SHOWN).map(x =>
        div().text_size(11).text_color(t.muted).truncate().child(`${seatName(x.destinationSession)} · ${titleOf(x)}`)))
        .when(item.rows.length > ROWS_SHOWN, e => e.child(div().text_size(11).text_color(t.dim).child(`${item.rows.length - ROWS_SHOWN} more`)))))
      .when(item.holding.length > 0, e => e.child(v_flex().gap(2)
        .child(div().text_size(11).text_color(t.muted).child(`Also holding ${item.holding.length}: ${holders.join(", ")}`))
        .children(item.holding.slice(0, ROWS_SHOWN).map(h => div().text_size(11).text_color(t.dim).truncate().child(titleOf(h))))))
      .when(Boolean(s), e => e.child(v_flex().gap(4).pt(4).border_t(1).border_color(t.border)
        .child(div().text_size(10).text_color(t.dim).child(`${s.mission} / ${short(s.name)}`))
        .child(this.state(this.progress[`${this.key()}\n${s.path}`], t))))
      .when((item.kind === "gate" || item.kind === "ask") && !item.answered && !this.canAnswer(),
        e => e.child(div().text_size(11).text_color(t.dim).child(NO_ANSWER)))
      .child(this.actions(item, t))
      .when(this.answer?.key === item.key, e => e.child(this.answerPanel(item, t)));
  }

  card(c, t, colors, { mission = false } = {}) {
    const open = this.open === c.key, queue = c.kind === "queue", row = c.rows[0];
    const seats = [...new Set(c.rows.map(r => seatName(r.destinationSession)).filter(Boolean))];
    const right = queue ? ago(Date.parse(c.since)) : seats.length ? seats[0] + (seats.length > 1 ? ` +${seats.length - 1}` : "") : null;
    const parts = queue
      ? [seatName(row.destinationSession), row.on ? `blocked on ${row.on}` : row.state, c.behind?.length ? `${c.behind.length} waiting behind` : null]
      : [mission ? c.mission : null, c.status, c.why, !c.why && c.rows.some(r => r.kind === "gate" || r.kind === "ask") ? "needs you" : null,
        c.behind?.length ? `${c.behind.length} waiting behind` : null];
    return this.frame(c.key, t, v_flex().gap(1))
      .child(this.head(this.dot(colors[c.stage] ?? t.muted, queue), queue ? c.name : short(c.name), right, t))
      .child(this.sub(parts, t))
      .when(open, e => e.child(this.cardDetail(c, t)));
  }

  cardDetail(c, t) {
    const queue = c.kind === "queue", related = [...(queue ? [] : c.rows), ...(c.behind ?? [])];
    return v_flex().pl(STEP).pt(6).pb(10).gap(8).text_size(12)
      .when(!queue, e => e.child(this.state(this.progress[`${this.key()}\n${c.path}`], t)))
      .when(queue, e => e.child(div().line_height("17px").text_color(t.foreground).child(titleOf(c.rows[0]))))
      .when(related.length > 0, e => e.child(v_flex().gap(3).pt(6).border_t(1).border_color(t.border)
        .children(related.slice(0, 8).map(r => this.rowLine(r, t)))))
      .when(!queue, e => e.child(div().text_size(10).text_color(t.dim).truncate().child(c.path.replace(/^\/(Users|home)\/[^/]+/, "~"))))
      .child(this.actions(c, t));
  }

  // Current state as short lines; the date and author follow, dim.
  // One line under an open card: a state, who holds it, and what it is.
  line(state, color, who, text, t) {
    return h_flex().gap(6).items_center().text_size(11)
      .child(div().flex_none().text_color(color).child(state))
      .when(Boolean(who), e => e.child(div().flex_none().text_color(t.muted).child(who)))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(text));
  }

  rowLine(r, t) {
    const color = r.kind === "gate" || r.kind === "ask" ? t.blocked : WORKING.includes(r.state) ? t.working : t.dim;
    return this.line(r.state === "blocked" && r.on ? `on ${r.on}` : r.state, color, seatName(r.destinationSession), titleOf(r), t);
  }

  // An "All missions" row. It reads like plain text at rest (its 1px border and py(1)
  // keep the old spacing) and opens like any other row.
  missionRow(m, t, colors) {
    return this.frame(m.key, t, v_flex()
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).child(m.name))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(m.project ? `${m.project} · ${m.counts}` : m.counts)))
      .when(this.open === m.key, e => e.child(this.missionDetail(m, t, colors))))
      .pl(TEXT_X - INSET - 1).pr(PAD - 1).py(1);
  }

  missionDetail(m, t, colors) {
    const slices = m.slices.slice().sort((a, b) => ORDER.indexOf(a.stage) - ORDER.indexOf(b.stage) || a.name.localeCompare(b.name));
    const unlisted = m.total - slices.length;
    const block = (label, lines, more) => v_flex().gap(3).pt(6).border_t(1).border_color(t.border)
      .child(div().text_size(10).text_color(t.dim).child(label))
      .children(lines)
      .when(Boolean(more), e => e.child(div().text_size(11).text_color(t.dim).child(more)));
    return v_flex().pt(6).pb(10).gap(8).text_size(12)
      .child(this.state(this.progress[`${this.key()}\n${m.path}`], t))
      .child(block(m.total ? "Slices" : "No slices",
        slices.slice(0, MISSION_LINES).map(s => this.line(s.status, colors[s.stage], null, short(s.name), t)),
        [slices.length > MISSION_LINES ? `${slices.length - MISSION_LINES} more` : null, unlisted > 0 ? `${unlisted} closed or not listed` : null].filter(Boolean).join(" · ")))
      .child(block(m.work.length ? "Open work" : "No open work",
        m.work.slice(0, MISSION_LINES).map(r => this.rowLine(r, t)),
        m.work.length > MISSION_LINES ? `${m.work.length - MISSION_LINES} more` : ""))
      .child(div().text_size(10).text_color(t.dim).truncate().child(m.path.replace(/^\/(Users|home)\/[^/]+/, "~")))
      .child(this.actions(m, t));
  }

  state(p, t) {
    if (p === undefined) return div().text_color(t.dim).child("Reading PROGRESS.md…");
    if (!p || !p.lines.length) return div().text_color(t.dim).child("No current state in PROGRESS.md");
    const lines = p.lines.slice(0, 6), more = p.lines.length - lines.length;
    return v_flex().gap(3)
      .children(lines.map((line, i) => h_flex().gap(7).items_start()
        .child(div().mt(7).size(3).flex_none().rounded(2).bg(i === 0 ? t.muted : t.border))
        .child(div().flex_1().min_w(0).line_height("17px").text_color(i === 0 ? t.foreground : t.muted).child(line))))
      .when(more > 0, e => e.child(div().pl(10).text_size(11).text_color(t.dim).child(`${more} more in PROGRESS.md`)))
      .when(Boolean(p.when || p.who), e => e.child(div().pl(10).text_size(10).text_color(t.dim)
        .child([p.when ? `Updated ${ago(Date.parse(p.when))} ago` : null, p.who].filter(Boolean).join(" · "))));
  }

  button(id, label, hint, t, onClick, opts) {
    return actionButton(`missions-${id}`, label, hint, t, cx => { this.handle.focus(); onClick(cx); }, opts);
  }

  // Only the actions this card can take; each names its key.
  actions(entry, t) {
    const answerable = (entry.kind === "gate" || entry.kind === "ask") && !entry.answered && this.canAnswer(), ev = this.evidenceOf(entry);
    return h_flex().pt(2).gap(4).flex_wrap()
      .when(answerable && this.answer?.key !== entry.key, e => e.child(this.button("act-answer", "Answer", "a", t, cx => this.startAnswer(entry, cx), { primary: true })))
      .when(Boolean(this.seatOf(entry)), e => e.child(this.button("act-seat", "Go to seat", "g", t, cx => this.goToSeat(entry, cx))))
      .child(this.button("act-copy", entry.kind === "slice" || entry.kind === "mission" ? "Copy name" : "Copy id", "c", t, cx => this.copyId(entry, cx)))
      .when(Boolean(this.prOf(entry)), e => e.child(this.button("act-pr", "Open PR", "p", t, cx => this.openPr(entry, cx))))
      .when(Boolean(ev), e => e.child(this.button("act-evidence", ev?.url ? "Open evidence" : "Evidence", "e", t, cx => this.openEvidence(entry, cx))));
  }

  // The command shown is the confirmation: no separate "are you sure".
  answerPanel(item, t) {
    const a = this.answer, mono = String(settings()?.font_family ?? "");
    if (a.direct || a.lookup === "checking" || a.lookup === "off") return this.directPanel(item, t, mono);
    const qs = item.rows[0]?.humanQuestions ?? [];
    const owners = [...new Set(a.plan.map(p => seatName(p[p.indexOf("--destination") + 1])))];
    const verb = owners.length > 1 ? `Send new tasks to ${owners.length} seats` : `Send new task to ${owners[0] ?? "seat"}`;
    const them = owners.length > 1 ? "each seat" : owners[0] ?? "the seat", records = owners.length > 1 ? "the seats record them" : "the seat records them";
    // What this really does, since it can't answer the row itself.
    const why = a.lookup === "none" ? "Your person key doesn't list this one. " : a.lookup === "error" ? `Person key unavailable (${a.lookupErr}). ` : "";
    const fallback = why + (item.kind === "gate"
      ? `Fallback: this doesn't clear the gate, because this panel isn't a seat. It sends ${them} a new task with your words, and the gate stays until ${records}.`
      : `Fallback: this doesn't answer the ask, because this panel isn't a seat. It sends ${them} a new task with your words, and the ask stays open until ${records}. To answer it directly, use Steering or rig tui, or reply in its Slack thread if it posted one.`);
    const editing = a.step === "edit", pickable = editing || a.step === "confirm" || a.step === "error";
    // What each send says, lifted from its body: the words between the header and "Record it as yourself".
    const said = (argv) => {
      const body = argv[argv.indexOf("--body") + 1] ?? "", from = body.indexOf(":\n\n") + 3, to = body.indexOf("\n\nRecord it as yourself:", from);
      return body.slice(from, to < 0 ? undefined : to);
    };
    return v_flex().mt(4).p(8).gap(6).rounded(7).bg(t.background).border_1().border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .children(qs.map(q => v_flex().gap(4)
        .child(div().text_size(12).text_color(t.foreground).child(q.question ?? q.id))
        .child(h_flex().gap(4).flex_wrap().children((q.options ?? []).map(o => {
          const on = a.choices[q.id] === o.id;
          return div().id(`missions-opt-${q.id}-${o.id}`).h(22).px(8).flex().items_center().rounded(5).text_size(11)
            .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : pickable ? t.muted : t.dim)
            .when(pickable, e => e.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.choose(q.id, o.id, cx); }))
            .child(o.recommended ? `${o.label} · recommended` : o.label);
        })))))
      .when(editing, e => e
        .child(Input.new(a.input).h(28).px(8).rounded(6).border_1().border_color(t.border).bg(t.input).text_size(12))
        .child(h_flex().gap(4)
          .child(this.button("review", "Review command", "⏎", t, cx => this.review(cx), { primary: true }))
          .child(this.button("cancel", "Cancel", "esc", t, cx => { this.endAnswer(); cx.notify(); }))))
      .when(a.step === "confirm", e => e.child(div().text_size(11).line_height("16px").text_color(t.ansi3).child(fallback)))
      .when(!editing, e => e
        // Who it goes to and what it says lead; the exact command follows, dim.
        .children(a.plan.map(argv => v_flex().gap(2)
          .child(div().text_size(11).text_color(t.muted).child(`To ${seatName(argv[argv.indexOf("--destination") + 1])}`))
          .child(div().text_size(12).line_height("17px").text_color(t.foreground).child(said(argv)))))
        .child(div().pt(2).text_size(10).text_color(t.dim).child(`Runs on ${a.on ?? "this computer"}, exactly as shown:`))
        .child(v_flex().p(6).gap(4).rounded(5).bg(t.raised).text_size(10).text_color(t.dim)
          .when(Boolean(mono), e => e.font_family(mono))
          .children(a.plan.map(argv => div().line_height("15px").child(shell(argv))))))
      .when(a.step === "confirm", e => e.child(h_flex().gap(4)
        .child(this.button("run", verb, "⏎", t, cx => this.runAnswer(cx), { primary: true }))
        .child(this.button("edit", "Edit", "esc", t, cx => this.edit(cx)))))
      .when(a.step === "running", e => e.child(div().text_size(11).text_color(t.muted).child("Running…")))
      .when(a.step === "done", e => e.child(div().text_size(11).text_color(t.done).child(`${a.out} · refreshing`)))
      .when(a.step === "error", e => e
        .child(div().text_size(11).line_height("16px").text_color(t.ansi1).child(a.out ?? "Failed"))
        .child(h_flex().gap(4).child(this.button("edit", "Edit", "esc", t, cx => this.edit(cx)))));
  }

  // Answer through the person key: the question's options, your words, then what is sent and the exact command.
  directPanel(item, t, mono) {
    const a = this.answer, d = a.direct, name = nameOf(this.person()) || "you";
    const qs = d ? directQuestions(item, d) : [];
    // The ask as the key lists it: its summary, and for a words ask, its question text.
    const asked = d ? [...new Set([d.summary, ...(d.answerWith === "words" ? (d.questions ?? []).map(q => q.question) : [])].filter(Boolean))] : [];
    const editing = a.step === "edit", pickable = editing || a.step === "confirm" || a.step === "error";
    const argv = a.send ? [...a.keyArgv, "answer", JSON.stringify(a.send.payload)] : null;
    const note = a.lookup === "checking" ? "Checking your person key…"
      : a.lookup === "off" ? (a.lookupErr ? `Person key unavailable: ${a.lookupErr}` : "Your person key doesn't list this one, and there's no person.identity for the fallback.")
      : `Answers as ${name} through your person key. It's recorded as your answer and the ${item.kind} closes.`;
    return v_flex().mt(4).p(8).gap(6).rounded(7).bg(t.background).border_1().border_color(t.border)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => cx.stop_propagation())
      .child(div().text_size(11).line_height("16px").text_color(a.lookup === "off" ? t.ansi3 : t.muted).child(note))
      .when(Boolean(a.changed), e => e.child(div().text_size(11).line_height("16px").text_color(t.ansi3)
        .child("This ask changed since you reviewed it. Read it again, then Edit and Review.")))
      .children(asked.map(s => div().text_size(12).line_height("17px").text_color(t.foreground).child(s)))
      .children(qs.map(q => v_flex().gap(4)
        .child(div().text_size(12).text_color(t.foreground).child(q.question ?? q.id))
        .child(h_flex().gap(4).flex_wrap().children((q.options ?? []).map(o => {
          const on = a.choices[q.id] === o.id;
          return div().id(`missions-opt-${q.id}-${o.id}`).h(22).px(8).flex().items_center().rounded(5).text_size(11)
            .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.raised).text_color(on ? t.foreground : pickable ? t.muted : t.dim)
            .when(pickable, e => e.cursor_pointer().hover(s => s.bg(t.hover)).on_click((_e, cx) => { cx.stop_propagation(); this.choose(q.id, o.id, cx); }))
            .child(o.recommended ? `${o.label} · recommended` : o.label);
        })))))
      .when(editing, e => e
        .child(Input.new(a.input).h(28).px(8).rounded(6).border_1().border_color(t.border).bg(t.input).text_size(12))
        .child(h_flex().gap(4)
          .when(a.lookup === "found", e => e.child(this.button("review", "Review answer", "⏎", t, cx => this.review(cx), { primary: true })))
          .child(this.button("cancel", "Cancel", "esc", t, cx => { this.endAnswer(); cx.notify(); }))))
      .when(!editing && Boolean(a.send), e => e
        .child(div().text_size(11).text_color(t.muted).child(`${name} said`))
        .child(div().text_size(12).line_height("17px").text_color(t.foreground).child(a.send?.said ?? ""))
        .child(div().pt(2).text_size(10).text_color(t.dim).child(`Runs on ${a.on ?? "this computer"}, exactly as shown:`))
        .child(div().p(6).rounded(5).bg(t.raised).text_size(10).line_height("15px").text_color(t.dim)
          .when(Boolean(mono), e => e.font_family(mono)).child(argv ? shell(argv) : "")))
      .when(a.step === "confirm", e => e.child(h_flex().gap(4)
        .child(this.button("run", `Answer as ${name}`, "⏎", t, cx => this.runAnswer(cx), { primary: true }))
        .child(this.button("edit", "Edit", "esc", t, cx => this.edit(cx)))))
      .when(a.step === "running", e => e.child(div().text_size(11).text_color(t.muted).child("Answering…")))
      .when(a.step === "done", e => e.child(div().text_size(11).text_color(t.done).child(`${a.out} · refreshing`)))
      .when(a.step === "error", e => e
        .child(div().text_size(11).line_height("16px").text_color(t.ansi1).child(a.out ?? "Failed"))
        .child(h_flex().gap(4).child(this.button("edit", "Edit", "esc", t, cx => this.edit(cx)))));
  }

  // An empty Needs you or In flight: a heading that can't fold, and a quiet line.
  heading(label, t) {
    return h_flex().h(28).flex_none().mx(INSET).px(PAD).mt(6).gap(GAP).items_center().border_1().border_color(t.background)
      .child(this.slot())
      .child(this.slot(this.dot(t.border)))
      .child(div().font_semibold().text_size(12).child(label))
      .child(div().text_size(11).text_color(t.dim).child("0"));
  }

  quiet(text, t) {
    return div().flex_none().pl(TEXT_X).pr(PAD + INSET).pb(4).text_size(11).text_color(t.dim).child(text);
  }

  // A header folds what's under it, on Enter or a click. Folded, it is one line: name,
  // count and the first few names. entry: {kind: "section", sec} or {kind: "group"}; id
  // names the element. dot marks Needs you and In flight. Returns whether it is open.
  header(list, entry, { id, label, count, preview, dot = null }, t) {
    const { key } = entry, group = entry.kind === "group", sel = this.sel === key;
    const open = group ? !this.folded.has(key) : this.sec[entry.sec];
    this.add(list, key, entry, h_flex().id(id).h(group ? 24 : 28).flex_none().mx(INSET).px(PAD).mt(dot ? 6 : group ? 0 : 2)
      .gap(GAP).items_center().rounded(7).cursor_pointer().border_1().border_color(sel ? t.border : t.background).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => { this.handle.focus(); this.sel = key; this.fold(entry, cx); })
      .child(div().w(SLOT).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(this.slot(dot))
      .child(div().flex_none().min_w(0).max_w(group ? 180 : 200).truncate().font_semibold().text_size(group ? 11 : 12)
        .text_color(dot ? t.foreground : t.muted).child(label))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(String(count)))
      .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(open ? "" : preview)));
    return open;
  }

  // Each section, then (not in flat Needs you) its projects when it spans more than one
  // (In flight always names them: its cards don't). place records where every card sits,
  // folded or not: fold closes the card or answer under a header, toggle unfolds a hidden
  // card it opens.
  body(data, t, c, rig) {
    const list = [];
    this.items = new Map(); this.order = []; this.index = {}; this.place = {};
    const mine = (r) => [r.destinationSession, r.sourceSession].some(s => rig && s?.endsWith(`@${rig}`));
    const keep = (e) => !this.team || [...(e.rows ?? []), ...(e.holding ?? []), ...(e.behind ?? [])].some(mine);
    const you = data.you.filter(keep), held = (data.held ?? []).filter(keep), outside = data.outside.filter(keep);
    const flight = data.flight.map(g => ({ ...g, cards: g.cards.filter(keep) })).filter(g => g.cards.length);
    const parked = data.parked.filter(keep), done = data.done.filter(keep);
    // The mission list isn't a team's, so the rig switch leaves it out.
    const missions = this.team ? [] : data.missions;
    const total = you.length + held.length + outside.length + flight.length + parked.length + done.length + missions.length;
    const projectOf = (i) => i.mission ?? i.slice?.mission ?? i.rows[0]?.missions?.[0] ?? LOOSE, missionOf = (s) => s.mission;
    for (const [sec, entries, project] of [["held", data.held ?? [], projectOf], ["flight", data.flight, missionOf],
      ["outside", data.outside, projectOf], ["parked", data.parked, missionOf], ["done", data.done, missionOf]])
      this.projects[sec] = [...new Set(entries.map(project))];
    if (!total) return { list, total };

    const items = (entries) => byProject(entries, projectOf), item = (i, g) => this.itemCard(i, t, g);
    const on = (i) => i.on ?? "?", title = (i) => clip(titleOf(i.rows[0]), 40), slice = (s) => short(s.name);
    const parkedCard = (s, g) => this.card(s, t, c, { mission: !g });
    const sections = [
      // A short list to act on: no project headers.
      { sec: "you", label: "Needs you", dot: t.blocked, none: "Nothing needs you", flat: true, preview: title,
        draw: (i) => this.itemCard(i, t, null, { flat: true }), groups: you.length ? [{ mission: null, entries: you }] : [] },
      // Holds you placed: one quiet line under Needs you until opened.
      { sec: "held", label: "Held by you", groups: items(held), draw: item, preview: on },
      { sec: "flight", label: "In flight", dot: t.working, none: "Nothing in flight", named: true,
        groups: flight.map(g => ({ mission: g.mission, entries: g.cards })), draw: (card) => this.card(card, t, c),
        preview: (s) => s.kind === "queue" ? clip(s.name, 40) : slice(s) },
      { sec: "outside", label: "Waiting on outside", gap: true, groups: items(outside), draw: item, preview: on },
      { sec: "parked", label: "Parked", groups: byProject(parked, missionOf), draw: parkedCard, preview: slice },
      { sec: "done", label: "Done", groups: byProject(done, missionOf), draw: parkedCard, preview: slice },
    ];
    for (const s of sections) {
      const entries = s.groups.flatMap(g => g.entries), named = !s.flat && (s.named || s.groups.length > 1);
      const names = (es) => es.slice(0, 4).map(s.preview).join(", ");
      for (const g of s.groups) for (const e of g.entries) this.place[e.key] = [s.sec, named ? `group:${s.sec}:${g.mission}` : null];
      if (s.gap) list.push(div().h(6).flex_none());
      if (!entries.length) {
        if (s.none) list.push(this.heading(s.label, t), this.quiet(s.none, t));
        continue;
      }
      const head = { id: `missions-sec-${s.sec}`, label: s.label, count: entries.length, preview: names(entries), dot: s.dot ? this.dot(s.dot) : null };
      if (!this.header(list, { kind: "section", key: `section:${s.sec}`, sec: s.sec }, head, t)) continue;
      s.groups.forEach((g, i) => {
        const key = `group:${s.sec}:${g.mission}`;
        const head = { id: `missions-grp-${s.sec}-${i}`, label: g.mission, count: g.entries.length, preview: names(g.entries) };
        if (named && !this.header(list, { kind: "group", key, sec: s.sec, mission: g.mission }, head, t)) return;
        for (const e of g.entries) this.add(list, e.key, e, s.draw(e, named ? g.mission : null));
      });
    }
    if (missions.length) {
      const head = { id: "missions-sec-missions", label: "All missions", count: missions.length, preview: missions.slice(0, 4).map(m => m.name).join(", ") };
      if (this.header(list, { kind: "section", key: "section:missions", sec: "missions" }, head, t))
        for (const m of missions) {
          const slices = data.slices.filter(x => x.kind === "slice" && x.mission === m.name);
          const tagged = data.rows.filter(r => r.missions.includes(m.raw) && (r.project ? r.project === m.project : !m.shared));
          // A row with no project joins a mission by name only when one project has that name; otherwise only through its slice.
          const work = [...new Set([...tagged, ...slices.flatMap(x => x.rows)])];
          const entry = { ...m, kind: "mission", key: `mission:${m.path}`, slices, work };
          this.place[entry.key] = ["missions", null];
          this.add(list, entry.key, entry, this.missionRow(entry, t, c));
        }
    }
    list.push(div().h(10).flex_none());
    return { list, total };
  }

  overlayView(t) {
    const o = this.overlay;
    return fileOverlay(o, t, { id: "missions-evidence", markdown: true, prepare: tidyMarkdown,
      button: (id, label, hint, onClick) => this.button(id, label, hint, t, onClick),
      onRaw: cx => this.toggleRaw(cx), onClose: cx => this.closeOverlay(cx),
      below: o.files?.length ? this.attachmentRow(o.files, t) : null });
  }

  attachmentRow(files, t) {
    const label = { image: "Image", video: "Video", pdf: "PDF" };
    return h_flex().id("missions-attachments").flex_none().px(12).py(8).gap(8).overflow_x_scroll().border_b(1).border_color(t.border)
      .children(files.map((a, i) => v_flex().id(`missions-att-${i}`).flex_none().w(96).gap(4).cursor_pointer()
        .on_click((_e, cx) => this.openAttachment(a, cx))
        .child(div().h(64).w(96).rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.raised).flex().items_center().justify_center()
          .hover(s => s.border_color(t.muted))
          .child(a.thumb ? image(a.thumb).h(64) : div().text_size(10).text_color(t.dim).child(label[a.kind])))
        .child(div().text_size(10).text_color(t.muted).truncate().child(a.name))));
  }

  // What replaces an empty list. "Nothing here" is only said when every read answered: a read that failed
  // may be hiding work, so the error stands in its place.
  emptyText(data, failed, error, nothing) {
    if (failed) return error;
    if (!data) return "Loading missions…";
    if (!nothing || this.team) return null;
    return data.error ? `${this.key()}: ${data.error}` : "No missions or open queue items on this machine";
  }

  render(cx) {
    const t = theme(), c = this.colors(t), { machine, rig } = where(), k = this.key();
    this.follow(k);
    if (!checking() && shown("missions") && !this.cache[k] && this.loading !== k) this.refresh(cx);
    const data = this.cache[k];
    const status = this.shownAge = this.age(k);
    // This machine's error: in place of an inbox never loaded, else a line above the last good one.
    const error = data?.error ? `${k}: ${data.error}` : null, failed = Boolean(error) && !data.loaded;
    const { list, total } = data && !failed ? this.body(data, t, c, rig) : { list: [], total: 0 };
    const nothing = Boolean(data) && !failed && !total;
    const anyOpen = this.order.some(key => key.startsWith("section:") && this.sec[this.items.get(key).sec]);
    const empty = this.emptyText(data, failed, error, nothing);
    const bare = props()?.bare === true;
    return v_flex().id("missions").size_full().min_h(0).overflow_hidden()
      .when(!bare, e => e.rounded(10).bg(t.background).border_1().border_color(t.border))
      .text_color(t.foreground).text_size(13)
      .track_focus(this.handle).on_key_down((e, cx) => this.onKey(e, cx)).on_key_up((e, _cx) => this.onKeyUp(e))
      .child(h_flex().h(bare ? 32 : 36).flex_none().px(10).gap(6).items_center()
        .when(!bare, e => e.border_b(1).border_color(t.border))
        .child(div().flex_none().min_w(0).max_w(140).truncate().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted)
          .child(machine ?? "This computer"))
        .child(h_flex().flex_none().gap(2).when(!bare, e => e.h(22).p(2).rounded(6).bg(t.raised)).children([[false, "All"], [true, rig ?? "This team"]].map(([v, label]) =>
          div().id(`missions-scope-${v}`).h(bare ? 24 : 18).px(bare ? 9 : 7).flex().items_center().rounded(bare ? 7 : 4).text_size(bare ? 12 : 11).cursor_pointer().max_w(120).truncate()
            .when(!bare, e => e.bg(t.raised)).when(this.team === v, e => e.bg(t.selected)).text_color(this.team === v ? t.foreground : t.muted).hover(s => s.bg(t.hover))
            .on_click((_e, cx) => { this.team = v; this.save(); cx.notify(); }).child(label))))
        .child(div().flex_1())
        .child(div().min_w(0).truncate().text_size(11).text_color(this.flash ? t.muted : t.dim).child(this.flash?.text ?? status))
        // Collapses while any section is open, else expands.
        .when(total > 0 && !this.overlay, e => e.child(div().id("missions-fold-all").flex_none().h(22).px(7).flex().items_center().rounded(bare ? 7 : 6)
          .when(!bare, e => e.bg(t.raised)).text_size(11).text_color(t.dim).cursor_pointer().hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.handle.focus(); this.foldAll(!anyOpen, cx); }).child(anyOpen ? "Collapse all" : "Expand all"))))
      .when(Boolean(error) && !failed, e => e.child(div().flex_none().px(14).py(4).border_b(1).border_color(t.border).text_size(11).text_color(t.ansi1).truncate()
        .child(`Couldn't refresh · ${error}`)))
      .when(Boolean(empty), e => e.child(div().p(14).text_size(12).text_color(failed ? t.ansi1 : t.dim).child(empty)))
      .when(nothing && this.team, e => e.child(v_flex().p(14).gap(8).items_start()
        .child(div().text_size(12).text_color(t.dim).child(`Nothing to or from ${rig} on this machine.`))
        .child(this.button("show-all", "Show all", null, t, cx => { this.team = false; this.save(); cx.notify(); }))))
      // Evidence replaces the list rather than covering it: GPUI has no way to stop a layer's
      // clicks and hovers reaching the cards under it. The scroll handle keeps the list's place.
      .when(total > 0, e => e.child(div().flex_1().min_h(0).relative()
        .when(Boolean(this.overlay), e => e.child(this.overlayView(t)))
        .when(!this.overlay, e => e
          .child(v_flex().id("missions-list").absolute().inset_0().overflow_y_scroll().track_scroll(this.scroll).children(list))
          .child(Scrollbar.vertical("missions-list").absolute().inset_0()))));
  }
}

// Pure parts, for the node harness.
Missions.model = { classify, answerPlan, directPlan, prettyState, tidyMarkdown, mediaRefs, forPerson, shell };
