// The Missions panel's refresh, run with Herdr stubbed out.
//   node --test tests/test_missions.mjs
// MISSIONS_MAIN points it at another copy of the mod's main.js.
import { register } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const STUB = `
const f = () => ({});
export class View {}
export class ScrollHandle {}
export class InputState {}
export const Scrollbar = {}, Input = {};
export const div = f, image = f, v_flex = f, h_flex = f, readTextFile = f, theme = f, window = f, props = f,
  settings = f, appHome = f, checking = f, nextCommand = f, focusSeat = f, shown = f, home = f, shell = f,
  actionButton = f, fileOverlay = f, exists = f, mkdir = f, writeFile = f;
export const where = () => ({ machine: null, rig: null });
export const exec = (program, args) => globalThis.rig([program, ...args]);
export const onPath = (argv) => [argv[0], argv.slice(1)];
export const parse = (out) => JSON.parse(out.slice(out.indexOf("{")));
export const seatName = (s) => (s ?? "").split("@")[0];
export const clip = (s, n) => String(s ?? "").slice(0, n);
export const lastLine = (s) => String(s ?? "").trim().split("\\n").pop();
export const ago = () => "";
`;
const HOOKS = `
const stub = "data:text/javascript," + encodeURIComponent(${JSON.stringify(STUB)});
export async function resolve(spec, context, next) {
  if (["gpui-kit", "gpui-base", "herdr", "fs/promises", "./kit.js"].includes(spec)) return { url: stub, shortCircuit: true };
  return next(spec, context);
}
export async function load(url, context, next) {
  return next(url, url.endsWith("/main.js") ? { ...context, format: "module" } : context);
}
`;
register("data:text/javascript," + encodeURIComponent(HOOKS));
const main = resolve(process.env.MISSIONS_MAIN ?? new URL("../mods/missions/main.js", import.meta.url).pathname);
const { default: Missions } = await import(pathToFileURL(main));

const mission = (name, activeSliceCount, shippedSliceCount, closedSliceCount) =>
  ({ name, activeSliceCount, shippedSliceCount, closedSliceCount });
const answers = {
  "scope mission ls --json": {
    ok: true,
    missions: [mission("shipped-only", 0, 2, 0), mission("empty", 0, 0, 0), mission("busy", 1, 0, 1)],
  },
  "scope slice ls --state all --json": {
    ok: true,
    slices: [
      { mission: "busy", name: "01-a", slug: "a", id: "X.1.1", status: "active", path: "/m/busy/slices/01-a" },
      { mission: "shipped-only", name: "01-b", slug: "b", id: "X.2.1", status: "shipped", path: "/m/shipped-only/slices/01-b" },
    ],
  },
};

// The panel reads the project catalog first (the daemon port, then curl), then each project's root.
const catalogAnswers = {
  "config get daemon.host": "127.0.0.1\n",
  "config get daemon.port": "7433\n",
  "http://127.0.0.1:7433/api/scopes/projects": JSON.stringify({ projects: [{ id: "only", root: "/m", aliases: [] }] }),
};
const withoutWorkspace = (argv) => argv[0] === "curl" ? argv[argv.length - 1]
  : argv.slice(1).filter((a, i, all) => a !== "--workspace" && all[i - 1] !== "--workspace").join(" ");

test("a refresh lists every mission on the machine, including one with no slices", async () => {
  globalThis.rig = async (argv) => {
    const key = withoutWorkspace(argv);
    if (key in catalogAnswers) return { code: 0, stderr: "", stdout: catalogAnswers[key] };
    // rig prints this line ahead of the JSON outside a project.
    return { code: 0, stderr: "", stdout: `Project unbound: /m (configured missions root)\n${JSON.stringify(answers[key] ?? { items: [] })}` };
  };
  const panel = { seq: {}, cache: {}, argv: () => ["rig"], person: () => null, stalePaths: async () => null, reread() {} };
  let done;
  const cx = { spawn: (run) => { done = run(cx); }, notify() {} };
  Missions.prototype.refresh.call(panel, cx);
  await done;

  const data = panel.cache.local;
  assert.equal(data.error, null);
  assert.deepEqual(data.missions?.map(m => [m.name, m.counts]), [
    ["busy", "1 open · 1 closed"],
    ["empty", "no slices"],
    ["shipped-only", "2 shipped"],
  ]);
});

test("the mission list still shows when the first load gets nothing else", async () => {
  globalThis.rig = async (argv) => {
    const key = withoutWorkspace(argv), out = answers[key];
    if (key in catalogAnswers) return { code: 0, stderr: "", stdout: catalogAnswers[key] };
    if (key !== "scope mission ls --json") return { code: 1, stdout: "", stderr: "daemon unreachable" };
    return { code: 0, stderr: "", stdout: JSON.stringify(out) };
  };
  const panel = { seq: {}, cache: {}, argv: () => ["rig"], person: () => null, stalePaths: async () => null, reread() {} };
  let done;
  const cx = { spawn: (run) => { done = run(cx); }, notify() {} };
  Missions.prototype.refresh.call(panel, cx);
  await done;

  const data = panel.cache.local;
  assert.equal(data.loaded, true, "render() shows only the error when nothing loaded");
  assert.equal(data.missions.length, 3);
  assert.match(data.error, /daemon unreachable/);
});

test("when the catalog answers but every project read and the queue fail, nothing loads and nothing reads as empty", async () => {
  globalThis.rig = async (argv) => {
    const key = withoutWorkspace(argv);
    if (key in catalogAnswers) return { code: 0, stderr: "", stdout: catalogAnswers[key] };
    return { code: 1, stdout: "", stderr: "daemon unreachable" };
  };
  const panel = { seq: {}, cache: {}, argv: () => ["rig"], person: () => null, stalePaths: async () => null, reread() {} };
  let done;
  const cx = { spawn: (run) => { done = run(cx); }, notify() {} };
  Missions.prototype.refresh.call(panel, cx);
  await done;
  const data = panel.cache.local;
  assert.equal(data.loaded, false, "render() would otherwise say there is nothing on the machine");
  assert.match(data.error, /only: .*daemon unreachable/);
});

test("an empty list never says nothing is there while a project read has failed", async () => {
  const panel = Object.assign(Object.create(Missions.prototype), { team: false, key: () => "local" });
  assert.equal(panel.emptyText({ loaded: true, error: null }, false, null, true), "No missions or open queue items on this machine");
  assert.equal(panel.emptyText({ loaded: true, error: "alpha: exit 1" }, false, "local: alpha: exit 1", true), "local: alpha: exit 1");
  assert.equal(panel.emptyText({ loaded: true, error: "alpha: exit 1" }, false, null, false), null);
});

const panelWith = (read) => Object.assign(Object.create(Missions.prototype), {
  open: null, sel: null, items: new Map(), place: {}, sec: { missions: true }, folded: new Set(), progress: {},
  key: () => "local", readProgress: (_k, _on, path) => read.push(path),
});
const row = { kind: "mission", key: "mission:/m/busy", path: "/m/busy", name: "busy" };

test("opening a mission reads its PROGRESS.md, as opening a slice does", () => {
  const read = [], panel = panelWith(read), cx = { notify() {} };
  panel.toggle(row, cx);
  assert.equal(panel.open, row.key);
  assert.deepEqual(read, ["/m/busy"]);
  panel.toggle(row, cx);
  assert.equal(panel.open, null);
});

test("a mission row's evidence is its PROGRESS.md and copy takes its name", () => {
  const panel = panelWith([]);
  assert.deepEqual(panel.evidenceOf(row), { path: "/m/busy/PROGRESS.md" });
  let copied, said;
  panel.say = (words) => { said = words; };
  panel.copyId(row, { write_to_clipboard: (text) => { copied = text; } });
  assert.deepEqual([copied, said], ["busy", "Copied mission name"]);
});
