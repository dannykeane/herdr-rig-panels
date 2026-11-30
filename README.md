# herdr-rig-panels

Two side panels for [Herdr.app](https://herdr.dev) for people who run [OpenRig](https://github.com/mvschwarz/openrig) teams. This is a separate app: it isn't part of OpenRig or Herdr. It uses OpenRig's queue, slice and `rig seat` interfaces.

- **Missions** is an inbox for the focused space's machine: what needs you, what's in flight, what's waiting on something outside, what's parked and what's done.
- **Team** shows who is on the focused space's rig, what each seat may do, and whether it runs what its files say. It's named after the space, so give a space the rig's name.

Both are external mods. They're derived from Herdr.app's `changes` mod 0.1.18, and they don't receive Herdr's updates.

## Before you install

The mods run programs and read files outside their own folders. Read them first.

**They run**, on the focused space's machine:

- `rig`, to read the queue, slices, seats, specs and config.
- `curl` (Team), for two GET requests to that machine's OpenRig daemon, at the address `rig config get` reports. They give each seat's delivered culture, role and `TEAM.md` paths and the rig's spec root, which no `rig` command prints.
- `sh`, with the usual file tools and `git`, to find, hash, date and read files.

**They read** slice `PROGRESS.md` files, evidence files that queue rows point to, and the rig spec, culture and role files that OpenRig recorded.

**They write** their own saved view state. Missions also copies evidence media into `data/missions/media` under Herdr's home: images it shows as thumbnails, and any attachment you open from another machine (up to 40 MB each). It doesn't clean that folder up. Opening a file uses macOS `open`.

**Changes to OpenRig:** Team makes none. Missions makes one kind, and only if you set `person.identity` (see below): Answer creates a new queue row. It shows you the exact command and runs it when you press a second time.

## Install

You need Herdr.app (written against 0.1.18), and `rig` on each machine you look at (written against OpenRig 0.7.25). A remote machine also needs `sh`, `git` and, for Team, `curl`.

Copy the two mod folders into Herdr's home. Don't overwrite a mod you already have under either name.

```sh
cp -R mods/missions mods/team ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/missions
herdr-app check ~/.config/herdr-app/mods/team
```

Keep the folder names `missions` and `team`; the mods refer to themselves by those names.

Copying the folders doesn't add anything to your window. You choose where the panels go.

## Open them from your layout

This is opt-in and only changes a layout of your own. Herdr's shipped layouts are read-only, so if you use one, clone it first:

```sh
herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
```

In `~/.config/herdr-app/layouts/my-layout.json`, find the row with the id `work-body` and add these two blocks to the end of its `children`:

```json
{ "id": "missions", "type": "block", "hidden": true, "size": { "px": 420 }, "min": 280, "max": 900,
  "content": { "mod": "missions" } },
{ "id": "team", "type": "block", "hidden": true, "size": { "px": 420 }, "min": 280, "max": 900,
  "content": { "mod": "team" } }
```

In a layout without `work-body`, put them in any row.

Then add keys to `~/.config/herdr-app/keys.json`. Merge them into the section you already have, and pick other keys if these are taken:

```json
{
  "layout:my-layout": {
    "cmd-shift-m": "layout.toggle:missions",
    "cmd-shift-t": "layout.toggle:team"
  }
}
```

Each key shows or hides its panel. Without a key, run `herdr-app do layout.toggle '{"id":"missions"}'`.

## Settings

All settings are optional. They go in `props` next to `"mod"` in the block.

```json
"content": { "mod": "missions", "props": {
  "rig": { "local": ["rig"], "my-server": ["/usr/local/bin/rig"] },
  "person": { "name": "Alex", "identity": "alex@external", "tokens": ["alex"] }
} }
```

| Prop | Panel | What it does |
|---|---|---|
| `rig` | both | How to run `rig` on each machine, as a list of arguments. Keys are `local` or a Herdr machine name. The default is `["rig"]`. |
| `person` | Missions | Who "you" are. `identity` is your queue address; Answer is off without it. `tokens` are words that name you in seat and gate names. Human seats and human gates count even without this prop. |
| `specRoots` | Team | Folders that may hold a git copy of a rig's spec, such as `["~/src/my-specs/<rig>"]`. They're only used to date a file that matches a committed copy. They never choose which file is read. |

## What Answer does

Answer in Missions is a fallback. The panel isn't an OpenRig seat, so `rig queue relay-answer` and `rig queue resolve` refuse it. Instead, Answer sends the waiting or asking seat a new task with your words, from your identity. **The original ask or gate stays open** until that seat records your words. To answer an ask directly, use OpenRig's Steering view or `rig tui`, or reply in its Slack thread if it posted one.

## Limits

- Team's drift signals compare what it can read. A newer culture or role file shows as "may have changed since launch". That's a hint, not proof the seat missed it.
- Without OpenRig's record of a rig's files, Team says so and doesn't guess.

## Changing the code

`kit/kit.js` holds the code both panels share. Herdr only loads modules from inside a mod's own folder, so each mod has a committed copy. Edit `kit/kit.js`, then:

```sh
python3 kit/kit.py          # refresh the copies
python3 kit/kit.py --check  # fail if a copy differs
```

## Remove

Delete your two layout blocks and keys, then the two folders under `~/.config/herdr-app/mods/`. `herdr-app do layout.switch '{"name":"main"}'` returns to Herdr's own layout.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
