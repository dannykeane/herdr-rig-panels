// Reading every catalogued project, for the Missions panel. No imports: main.js passes in what
// runs commands, so this is testable on its own (tests/test_missions_projects.mjs).
//
// `rig scope` reads one project's missions root, and with no --workspace it reads the configured
// default, which is empty once work lives in catalogued projects. So the panel asks the catalog
// which projects exist, reads each one with `rig scope --workspace <root>`, and tags what it
// finds with the project's id. The catalog is the daemon's GET /api/scopes/projects: the CLI
// has no command that lists it.

// The catalog over a transport that only runs commands: the daemon host and port from `rig config get`,
// then curl on that machine. `run(argv)` runs a command there and resolves {code, stdout, stderr};
// `rigArgv` is how rig is spelled on that machine.
export async function readCatalog(run, rigArgv) {
  const get = (key) => run([...rigArgv, "config", "get", key]);
  const [host, port] = await Promise.all([get("daemon.host"), get("daemon.port")]);
  const n = (port.stdout ?? "").trim();
  if (port.code !== 0 || !/^\d{2,5}$/.test(n)) throw new Error(`couldn't read the daemon port: ${lastLine(port.stderr || port.stdout) || `exit ${port.code}`}`);
  // Where the daemon listens: a wildcard bind is reached on loopback, an IPv6 address in brackets.
  const h = host.code === 0 ? lastLine(host.stdout).trim() : "";
  const at = !h || h === "0.0.0.0" || h === "::" ? "127.0.0.1" : h.includes(":") ? `[${h}]` : h;
  const got = await run(["curl", "-sf", "--max-time", "10", `http://${at}:${n}/api/scopes/projects`]);
  if (got.code !== 0) throw new Error(`couldn't read the project catalog (exit ${got.code})`);
  let body;
  try { body = JSON.parse(got.stdout); } catch { throw new Error("the project catalog wasn't JSON"); }
  const projects = (Array.isArray(body?.projects) ? body.projects : [])
    .filter(p => typeof p?.id === "string" && typeof p?.root === "string")
    .map(p => ({ id: p.id, root: p.root, aliases: Array.isArray(p.aliases) ? p.aliases.filter(a => typeof a === "string") : [] }));
  // An empty catalog is a failed read, not a machine with nothing on it.
  if (!projects.length) throw new Error("the project catalog lists no projects");
  return projects;
}

const lastLine = (s) => (s ?? "").trim().split("\n").pop() ?? "";

// Every project's slices and missions, each tagged with its project id. `rig(args)` resolves a
// command's parsed JSON or throws. A project that fails to read keeps its last good answer
// (`last[id]`), per read, and is named in `errors`, so one bad project never looks like an empty one and
// never blanks the others.
export async function readProjects(rig, catalog, last = {}) {
  const projects = await catalog();
  const per = {}, errors = [];
  await Promise.all(projects.map(async (p) => {
    // The two reads settle on their own: one that fails keeps its last good answer while the
    // other still shows, and the project is named either way.
    const [s, m] = await Promise.allSettled([
      rig(["scope", "--workspace", p.root, "slice", "ls", "--state", "all", "--json"]),
      rig(["scope", "--workspace", p.root, "mission", "ls", "--json"]),
    ]);
    const bad = [s, m].find(r => r.status === "rejected");
    if (bad) errors.push(`${p.id}: ${bad.reason?.message ?? bad.reason}`);
    const slices = s.status === "fulfilled" ? s.value?.slices ?? [] : last[p.id]?.slices;
    const missions = m.status === "fulfilled" ? m.value?.missions ?? [] : last[p.id]?.missions;
    if (slices || missions) per[p.id] = { slices: slices ?? [], missions: missions ?? [] };
  }));
  const slices = [], missions = [];
  for (const p of projects) {
    const got = per[p.id];
    if (!got) continue;
    for (const s of got.slices) slices.push({ ...s, project: p.id });
    for (const m of got.missions) missions.push({ ...m, project: p.id });
  }
  return { projects, per, slices, missions, errors: errors.sort() };
}

// A queue row's project: its project: tag, a former id mapped to the id that replaced it.
// null when the row names none (historical, unscoped). A tag no project claims stays as written.
export function rowProject(tags, projects) {
  const tag = (tags ?? []).find(t => t.startsWith("project:"))?.slice(8);
  if (!tag) return null;
  const hit = (projects ?? []).find(p => p.id === tag) ?? (projects ?? []).find(p => (p.aliases ?? []).includes(tag));
  return hit ? hit.id : tag;
}

// Mission names that more than one project has. Those, and only those, are shown as
// "project / mission" so two missions with one name stay apart.
export function sharedNames(slices, missions) {
  const seen = new Map();
  for (const x of [...slices.map(s => [s.mission, s.project]), ...missions.map(m => [m.name, m.project])]) {
    if (!x[0]) continue;
    if (!seen.has(x[0])) seen.set(x[0], new Set());
    seen.get(x[0]).add(x[1] ?? "");
  }
  return new Set([...seen].filter(([, set]) => set.size > 1).map(([name]) => name));
}

export const labelOf = (project, name, shared) => project && shared.has(name) ? `${project} / ${name}` : name;
