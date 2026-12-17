// The Missions panel reads every catalogued project. Run: node --test tests/test_missions_projects.mjs
// LIVE=1 also reads this machine's real catalog through the real rig and prints per-project counts.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { mkdtempSync, copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOD = join(HERE, "..", "mods", "missions");

// main.js imports Herdr's own modules, which only exist inside Herdr: stand in for them, and load
// a temp copy that also exports `classify`.
const names = {
  "gpui-kit": ["div", "image"],
  "gpui-base": ["v_flex", "h_flex", "Scrollbar", "Input", "InputState", "ScrollHandle", "TextView"],
  "fs/promises": ["exists", "mkdir", "writeFile"],
  herdr: ["exec", "readTextFile", "theme", "window", "props", "settings", "appHome", "checking", "nextCommand", "spaces", "panes", "terminals", "agents", "layout", "run"],
};
const stub = (list) => list.map(n => `export const ${n} = n => n;`).join("\n") + "\nexport class View {}\n";
const hooks = `
const stubs = ${JSON.stringify(Object.fromEntries(Object.entries(names).map(([k, v]) => [k, stub(v)])))};
export async function resolve(spec, ctx, next) { return spec in stubs ? { url: "stub:" + spec, shortCircuit: true } : next(spec, ctx); }
export async function load(url, ctx, next) { return url.startsWith("stub:") ? { format: "module", source: stubs[url.slice(5)], shortCircuit: true } : next(url, ctx); }
`;
register("data:text/javascript," + encodeURIComponent(hooks));

const dir = mkdtempSync(join(tmpdir(), "missions-test-"));
copyFileSync(join(MOD, "projects.js"), join(dir, "projects.js"));
copyFileSync(join(MOD, "kit.js"), join(dir, "kit.js"));
writeFileSync(join(dir, "main.js"), readFileSync(join(MOD, "main.js"), "utf8") + "\nexport { classify };\n");
const { classify } = await import(pathToFileURL(join(dir, "main.js")).href);
const { readCatalog, readProjects, rowProject } = await import(pathToFileURL(join(dir, "projects.js")).href);

const slice = (mission, name, id, status = "doing") => ({ mission, name, slug: name.replace(/^\d+-/, ""), id, status, path: `/w/${mission}/slices/${name}` });
const mission = (name, active = 1) => ({ name, path: `/w/${name}`, activeSliceCount: active, shippedSliceCount: 0, closedSliceCount: 0 });
const catalog = [
  { id: "default", root: "/w/default", aliases: [] },
  { id: "alpha", root: "/w/alpha", aliases: ["old-alpha"] },
  { id: "beta", root: "/w/beta", aliases: [] },
];
const data = {
  "/w/default": { slices: [], missions: [] },
  "/w/alpha": { slices: [slice("shared", "01-one", "A.1.1"), slice("only-alpha", "01-x", "A.2.1")], missions: [mission("shared"), mission("only-alpha")] },
  "/w/beta": { slices: [slice("shared", "01-one", "B.1.1")], missions: [mission("shared")] },
};
const fakeRig = (fail = {}) => async (args) => {
  const root = args[args.indexOf("--workspace") + 1];
  if (fail[root]) throw new Error(fail[root]);
  return args.includes("slice") ? { slices: data[root].slices } : { missions: data[root].missions };
};
const row = (id, tags, extra = {}) => ({ qitemId: id, state: "in-progress", tags, summary: id, destinationSession: "x@build", ...extra });

test("every catalogued project is read and its work tagged with the project", async () => {
  const r = await readProjects(fakeRig(), async () => catalog);
  assert.deepEqual(r.errors, []);
  const count = (list, p) => list.filter(x => x.project === p).length;
  assert.deepEqual(catalog.map(p => [p.id, count(r.missions, p.id), count(r.slices, p.id)]), [["default", 0, 0], ["alpha", 2, 2], ["beta", 1, 1]]);
});

test("a project that fails to read is named, keeps its last answer, and never reads as empty", async () => {
  const good = await readProjects(fakeRig(), async () => catalog);
  const r = await readProjects(fakeRig({ "/w/beta": "exit 1" }), async () => catalog, good.per);
  assert.deepEqual(r.errors, ["beta: exit 1"]);
  assert.equal(r.missions.filter(m => m.project === "beta").length, 1, "last good answer stays");
  const cold = await readProjects(fakeRig({ "/w/beta": "exit 1" }), async () => catalog);
  assert.deepEqual(cold.errors, ["beta: exit 1"]);
  assert.equal(cold.missions.filter(m => m.project === "beta").length, 0);
  assert.equal(cold.missions.filter(m => m.project === "alpha").length, 2, "other projects still show");
});

test("one read failing keeps its last answer while the project's other read still shows", async () => {
  const good = await readProjects(fakeRig(), async () => catalog);
  const slicesDown = async (args) => { if (args.includes("slice")) throw new Error("slice ls failed"); return fakeRig()(args); };
  const r = await readProjects(slicesDown, async () => catalog);
  assert.equal(r.errors.length, 3, "every project names its failure");
  assert.equal(r.missions.length, 3, "missions still read");
  assert.equal(r.slices.length, 0, "a cold failure is an error, not a slice list");
  const warm = await readProjects(slicesDown, async () => catalog, good.per);
  assert.equal(warm.slices.length, 3, "slices keep the last good answer");
});

test("a catalog that can't be read, or lists nothing, is a failure", async () => {
  const run = (out) => async (cmd) => cmd[0] === "curl" ? out.curl : { code: 0, stdout: cmd.includes("daemon.host") ? (out.host ?? "") : out.port, stderr: "" };
  await assert.rejects(readCatalog(run({ port: "7433\n", curl: { code: 22, stdout: "", stderr: "" } }), ["rig"]), /project catalog/);
  await assert.rejects(readCatalog(run({ port: "nope", curl: { code: 0, stdout: "{}", stderr: "" } }), ["rig"]), /daemon port/);
  await assert.rejects(readCatalog(run({ port: "7433", curl: { code: 0, stdout: '{"projects":[]}', stderr: "" } }), ["rig"]), /no projects/);
  const ok = await readCatalog(run({ port: "7433", curl: { code: 0, stdout: JSON.stringify({ projects: catalog }), stderr: "" } }), ["rig"]);
  assert.deepEqual(ok.map(p => p.id), ["default", "alpha", "beta"]);
});

test("the catalog is asked where the daemon listens: configured host, wildcards on loopback, IPv6 in brackets", async () => {
  const urls = [];
  const askedFor = async (host) => {
    await readCatalog(async (cmd) => cmd[0] === "curl" ? (urls.push(cmd[cmd.length - 1]), { code: 0, stdout: JSON.stringify({ projects: catalog }), stderr: "" })
      : { code: 0, stdout: cmd.includes("daemon.host") ? host : "7433", stderr: "" }, ["rig"]);
    return urls.pop();
  };
  assert.equal(await askedFor("::1\n"), "http://[::1]:7433/api/scopes/projects");
  assert.equal(await askedFor("::\n"), "http://127.0.0.1:7433/api/scopes/projects");
  assert.equal(await askedFor("0.0.0.0"), "http://127.0.0.1:7433/api/scopes/projects");
  assert.equal(await askedFor("10.0.0.5"), "http://10.0.0.5:7433/api/scopes/projects");
  assert.equal(await askedFor(""), "http://127.0.0.1:7433/api/scopes/projects");
});

test("one mission name in two projects stays two missions, and rows join their own project's slice", async () => {
  const r = await readProjects(fakeRig(), async () => catalog);
  const rows = [
    row("a", ["project:alpha", "mission:shared", "slice:A.1.1"]),
    row("b", ["project:beta", "mission:shared", "slice:B.1.1"]),
    row("c", ["project:old-alpha", "slice:01-one"]),   // a former id
    row("d", ["slice:01-one"]),                         // unscoped, and two projects have a slice 01-one
    row("e", ["project:beta", "slice:A.1.1"]),          // names another project's slice
    row("f", ["mission:shared", "slice:A.1.1"]),        // unscoped, unique slice id, shared mission name
    row("g", ["mission:shared"]),                       // unscoped, names only the shared mission
  ];
  const out = classify({ slices: r.slices, projects: r.projects }, rows, { missions: { missions: r.missions } });
  assert.deepEqual(out.missions.map(m => m.name).sort(), ["alpha / shared", "beta / shared", "only-alpha"]);
  assert.deepEqual(out.missions.map(m => `${m.project}:${m.raw}`).sort(), ["alpha:only-alpha", "alpha:shared", "beta:shared"]);
  const ids = (project) => out.slices.find(s => s.kind === "slice" && s.project === project && s.raw === "shared").rows.map(x => x.qitemId).sort();
  assert.deepEqual(ids("alpha"), ["a", "c", "f"]);
  assert.deepEqual(ids("beta"), ["b"]);
});

test("All missions details: an unscoped row lands under one project, never both", async () => {
  const r = await readProjects(fakeRig(), async () => catalog);
  const rows = [row("f", ["mission:shared", "slice:A.1.1"]), row("g", ["mission:shared"]), row("h", ["mission:only-alpha"])];
  const out = classify({ slices: r.slices, projects: r.projects }, rows, { missions: { missions: r.missions } });
  // The panel's own filter for a mission's Open work (main.js, All missions).
  const work = (m) => [...new Set([...out.rows.filter(x => x.missions.includes(m.raw) && (x.project ? x.project === m.project : !m.shared)),
    ...out.slices.filter(x => x.kind === "slice" && x.mission === m.name).flatMap(x => x.rows)])].map(x => x.qitemId).sort();
  const by = Object.fromEntries(out.missions.map(m => [m.name, work(m)]));
  assert.deepEqual(by, { "alpha / shared": ["f"], "beta / shared": [], "only-alpha": ["h"] });
});

test("rowProject maps a former id and leaves an unclaimed tag as written", () => {
  assert.equal(rowProject(["project:old-alpha"], catalog), "alpha");
  assert.equal(rowProject(["project:alpha"], catalog), "alpha");
  assert.equal(rowProject(["project:ghost"], catalog), "ghost");
  assert.equal(rowProject(["slice:x"], catalog), null);
});

test("LIVE: per-project counts match rig scope mission ls --workspace", { skip: !process.env.LIVE }, async () => {
  const rigJson = (args) => JSON.parse(execFileSync("rig", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const run = async (cmd) => {
    try { return { code: 0, stdout: execFileSync(cmd[0], cmd.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }), stderr: "" }; }
    catch (e) { return { code: e.status ?? 1, stdout: "", stderr: String(e.message) }; }
  };
  const r = await readProjects(async (a) => rigJson(a), () => readCatalog(run, ["rig"]));
  assert.deepEqual(r.errors, []);
  const lines = [];
  for (const p of r.projects) {
    const m = rigJson(["scope", "--workspace", p.root, "mission", "ls", "--json"]).missions.length;
    const s = rigJson(["scope", "--workspace", p.root, "slice", "ls", "--state", "all", "--json"]).slices.length;
    assert.equal(r.missions.filter(x => x.project === p.id).length, m, `${p.id} missions`);
    assert.equal(r.slices.filter(x => x.project === p.id).length, s, `${p.id} slices`);
    lines.push(`${p.id}: ${m} missions, ${s} slices`);
  }
  console.log(lines.join("\n") + `\ntotal: ${r.missions.length} missions, ${r.slices.length} slices`);
});

test("queue work that names a mission two projects share groups under its own project", async () => {
  const r = await readProjects(fakeRig(), async () => catalog);
  const rows = [row("a", ["project:alpha", "mission:shared"]), row("b", ["project:beta", "mission:shared"])];
  const out = classify({ slices: r.slices, projects: r.projects }, rows, { missions: { missions: r.missions } });
  const ids = (name) => out.flight.find(g => g.mission === name)?.cards.flatMap(c => c.rows.map(x => x.qitemId)).sort();
  assert.deepEqual(ids("alpha / shared"), ["a"]);
  assert.deepEqual(ids("beta / shared"), ["b"]);
  assert.equal(ids("shared"), undefined, "no third, unqualified group");
});

test("an ask with no slice groups under its own project's mission too", async () => {
  const r = await readProjects(fakeRig(), async () => catalog);
  const gate = row("g", ["project:beta", "mission:shared"], { state: "blocked", blockedOn: "human@kernel" });
  const out = classify({ slices: r.slices, projects: r.projects }, [gate], { missions: { missions: r.missions } });
  const items = [...out.you, ...out.held, ...out.outside];
  assert.ok(items.length, "the row is an item");
  assert.ok(items.every(i => i.mission === "beta / shared"), JSON.stringify(items.map(i => i.mission)));
});
