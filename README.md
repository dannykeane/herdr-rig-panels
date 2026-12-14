# herdr-rig-panels

Two side panels for [Herdr.app](https://herdr.dev) for people who run [OpenRig](https://github.com/mvschwarz/openrig) teams. This is a separate app: it isn't part of OpenRig or Herdr. It uses OpenRig's queue, slice and `rig seat` interfaces.

- **Missions** is an inbox for the focused space's machine: what needs you, what's in flight, what's waiting on something outside, what's parked and what's done.
- **Team** shows who is on the focused space's rig, what each seat may do, and whether it runs what its files say. It's named after the space, so give a space the rig's name.

Both are external mods. They're derived from Herdr.app's `changes` mod 0.1.18, and they don't receive Herdr's updates.

## What they look like

Shown on demo data.

**Missions**

<table><tr><td align="center" valign="top"><img src="docs/screenshots/missions-default.png" width="200" alt="The inbox"><br><sub>The inbox</sub></td><td align="center" valign="top"><img src="docs/screenshots/missions-decision.png" width="200" alt="An open decision"><br><sub>An open decision</sub></td><td align="center" valign="top"><img src="docs/screenshots/missions-evidence.png" width="200" alt="Its evidence"><br><sub>Its evidence</sub></td><td align="center" valign="top"><img src="docs/screenshots/missions-collapsed.png" width="200" alt="Everything folded"><br><sub>Everything folded</sub></td></tr></table>

**Team**

<table><tr><td align="center" valign="top"><img src="docs/screenshots/team-collapsed.png" width="200" alt="The rig"><br><sub>The rig</sub></td><td align="center" valign="top"><img src="docs/screenshots/team-seat-expanded.png" width="200" alt="A seat with drift"><br><sub>A seat with drift</sub></td><td align="center" valign="top"><img src="docs/screenshots/team-role.png" width="200" alt="Its role file"><br><sub>Its role file</sub></td></tr><tr><td align="center" valign="top"><img src="docs/screenshots/team-agent-yaml.png" width="200" alt="Its agent.yaml"><br><sub>Its agent.yaml</sub></td><td align="center" valign="top"><img src="docs/screenshots/team-culture.png" width="200" alt="The rig's CULTURE.md"><br><sub>The rig's CULTURE.md</sub></td></tr></table>

## Before you install

The mods run programs and read files outside their own folders. Read them first.

**They run**, on the focused space's machine:

- `rig`, to read the queue, slices, seats, specs and config.
- `curl` (Team), for two GET requests to that machine's OpenRig daemon, at the address `rig config get` reports. They give each seat's delivered culture, role and `TEAM.md` paths and the rig's spec root, which no `rig` command prints.
- `sh`, with the usual file tools and `git`, to find, hash, date and read files.
- Missions, only if you set `person.key`: the program it names (normally `bin/rig-person`), which reads your token from the login keychain (`/usr/bin/security`) or a token file and calls your person key server.

**They read** slice `PROGRESS.md` files, evidence files that queue rows point to, and the rig spec, culture and role files that OpenRig recorded.

**They write** their own saved view state. Missions also copies evidence media into `data/missions/media` under Herdr's home: images it shows as thumbnails, and any attachment you open from another machine (up to 40 MB each). It doesn't clean that folder up. Opening a file uses macOS `open`.

**Changes to OpenRig:** Team makes none. Missions makes one kind, and only if you set `person.key` or `person.identity` (see below): Answer records your answer to an ask, or creates a new queue row. It shows you the exact command and runs it when you press a second time.

## Set up another Mac with the same look

This takes an Apple Silicon Mac from nothing to Herdr.app with Review, Missions and Team in its side panel and tab row, their keys, and the soft grey outline on the focused pane. The installer also covers Linux and Windows, and Intel Macs have no build; these steps have only been worked through for Apple Silicon.

1. **Get git and Python**, if `git --version` asks you to install them:

   ```sh
   xcode-select --install
   ```

2. **Install Herdr.app.** This is the app, not the terminal program that `herdr.dev/install.sh` installs. It puts `Herdr.app` in `~/Applications` and `herdr-app` in `~/.local/bin`:

   ```sh
   curl -fsSL https://releases.herdr.dev/app/install.sh | sh
   export PATH="$HOME/.local/bin:$PATH"
   ```

   Add that `export` line to `~/.zshrc` to keep it. Then open Herdr once, so it writes its own layouts and mods:

   ```sh
   open ~/Applications/Herdr.app
   ```

3. **Install OpenRig**, if this Mac runs rigs or you want the panels to read one here. Follow [OpenRig's README](https://github.com/mvschwarz/openrig#readme); `rig --version` should print a version.

4. **Back up Herdr's settings.** `herdr-app-before` must not exist yet:

   ```sh
   cp -R ~/.config/herdr-app ~/herdr-app-before
   ```

5. **Clone this repository** and apply the look. The `-b` matters until this branch is merged into `main`:

   ```sh
   git clone -b danny/new-look-panels https://github.com/dannykeane/herdr-rig-panels.git
   cd herdr-rig-panels
   bin/apply-look
   ```

   Read [Before you install](#before-you-install) first: the mods run programs and read files. The script copies the three mods, makes a layout called `rig-panels` from your Herdr's `main`, makes a tab row with the extra buttons from your Herdr's `sheet-tabs`, and adds the keys. It sets the text size to 12 only if you haven't set one. It changes nothing if any of those is already there, or if your Herdr draws these differently from 0.1.21, and it says which.

6. **Switch to it.** Quit Herdr (cmd-q; your sessions keep running), open it again, then:

   ```sh
   herdr-app do layout.switch '{"name":"rig-panels"}'
   ```

**What you should see:** Review, Missions and Team buttons in the tab row next to Files and Changes. cmd-shift-r, cmd-shift-m and cmd-shift-t open each panel in the side panel, and a second press closes it. The focused pane has a soft grey outline rather than a bright one. Light or dark follows macOS. Team finds a rig by the space's name, so name a space after the rig. To check the mods loaded:

```sh
for m in panel-tabs missions team panel-keys; do herdr-app check ~/.config/herdr-app/mods/$m; done
```

**Settings for your machines.** The look and keys are in [`settings/look.json`](settings/look.json). Nothing about your machines is: if `rig` is on a remote machine at an unusual path, or you want Answer or dated spec files, copy what you need from its `examples` into the `missions` and `team` blocks of `~/.config/herdr-app/layouts/rig-panels.json` (see [Settings](#settings)).

**What's missing until OpenRig releases.** These steps don't change OpenRig's Rig view. Its new look (rounded cards named after the rig, the view strip in the tab row, matching gaps and the soft grey outline on the focused card) is on the [`danny/herdr-rig-view-new-look`](https://github.com/dannykeane/openrig/tree/danny/herdr-rig-view-new-look) branch and in no release. There is no tested safe way to get it early: running an unreleased build would replace the OpenRig your agents are running on. Until then a Rig view looks the way your installed OpenRig draws it.

**Undo.** `herdr-app do layout.switch '{"name":"main"}'` goes back to Herdr's own layout. To put every setting back, quit Herdr, then:

```sh
mv ~/.config/herdr-app ~/herdr-app-after
mv ~/herdr-app-before ~/.config/herdr-app
```

The rest of this page is about installing the panels by hand.

## Install

You need Herdr.app (written against 0.1.18), and `rig` on each machine you look at (written against OpenRig 0.7.25). A remote machine also needs `sh`, `git` and, for Team, `curl`.

Copy the two mod folders into Herdr's home. Don't overwrite a mod you already have under either name.

```sh
cp -R mods/missions mods/team ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/missions
herdr-app check ~/.config/herdr-app/mods/team
```

Keep the folder names `missions` and `team`; the mods refer to themselves by those names.

`herdr-app` is the app's own binary. If your shell can't find it, link it into a folder on your `PATH` (adjust the path if Herdr.app is in `~/Applications`):

```sh
ln -s /Applications/Herdr.app/Contents/MacOS/Herdr ~/.local/bin/herdr-app
```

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

### In `main`'s side panel (herdr-app 0.1.19 and later)

To have Missions and Team open in the same side panel as Files and Changes, copy `mods/panel-keys` too and clone `main`:

```sh
herdr-app do layout.clone '{"name":"main","as":"rig-panels"}'
```

In `~/.config/herdr-app/layouts/rig-panels.json`, add two blocks to the `children` of the stack `panel-body`:

```json
{ "id": "missions", "type": "block", "content": { "mod": "missions", "props": { "bare": true } } },
{ "id": "team", "type": "block", "content": { "mod": "team", "props": { "bare": true } } }
```

and one block to the row `work-bottom`. It shows nothing; it has to be in the layout to hear the keys:

```json
"children": [{ "id": "panel-keys", "type": "block", "size": { "px": 0 }, "content": { "mod": "panel-keys" } }]
```

Then in `keys.json`:

```json
{
  "layout:rig-panels": {
    "cmd-shift-m": "panel-keys.missions",
    "cmd-shift-t": "panel-keys.team"
  }
}
```

A key opens its panel, and closes it on a second press. This manual route adds no tab-row buttons (`bin/apply-look` does), and
herdr-app's per-space memory of the open side panel covers only Files and Changes.

## Settings

All settings are optional. They go in `props` next to `"mod"` in the block.

```json
"content": { "mod": "missions", "props": {
  "rig": { "local": ["rig"], "my-server": ["/usr/local/bin/rig"] },
  "person": { "name": "Alex", "identity": "alex@external", "tokens": ["alex"],
              "key": { "local": ["/path/to/herdr-rig-panels/bin/rig-person"] } }
} }
```

| Prop | Panel | What it does |
|---|---|---|
| `rig` | both | How to run `rig` on each machine, as a list of arguments. Keys are `local` or a Herdr machine name. The default is `["rig"]`, which is also looked for in `~/.volta/bin`, `~/.local/bin`, `~/.npm-global/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, since a desktop app starts with a short `PATH`. |
| `person` | Missions | Who "you" are. `identity` is your queue address, used by the fallback answer. `key` says how to run `bin/rig-person` on each machine, as a list of arguments keyed like `rig`; with it, Answer records your answer directly. Answer is off on a machine with neither. `tokens` are words that name you in seat and gate names. Human seats and human gates count even without this prop. |
| `specRoots` | Team | Folders that may hold a git copy of a rig's spec, such as `["~/src/my-specs/<rig>"]`. They're only used to date a file that matches a committed copy. They never choose which file is read. |
| `bare` | both | `true` draws the panel without its own card and header line, for a layout whose panel column already draws the card (herdr-app 0.1.19's `main`, where Files and Changes take the same prop). |

## What Answer does

With a person key for the machine, Missions first lists the asks waiting on you through it. If the ask is listed, Answer records your words as your answer, and the ask closes. If the ask changed, was already answered or closed, the panel says so and records nothing.

Otherwise Answer is a fallback. The panel isn't an OpenRig seat, so `rig queue relay-answer` and `rig queue resolve` refuse it. Instead, Answer sends the waiting or asking seat a new task with your words, from your identity. **The original ask or gate stays open** until that seat records your words. To answer an ask directly without a key, use OpenRig's Steering view or `rig tui`, or reply in its Slack thread if it posted one.

Either way, the panel shows your words and the exact command first, and runs it on a second press.

## Answering through a person key

A person key is an OpenRig MCP grant bound to you that can only read and answer the questions waiting on you. `bin/rig-person` is a small client for it (Python 3.9+, standard library only).

1. Make the grant on the machine's OpenRig instance, for the rigs whose asks you answer:

   ```sh
   rig mcp token add my-person --seat <your front seat> --rig <rigs> --person <you> --allow question:read,answer
   ```

   It prints the token once. Store it straight away, without echoing it: in the macOS login keychain (`security add-generic-password -s openrig-person -a "$USER" -w` prompts for it), or in `~/.config/openrig/person-token` with mode 0600. `rig-person` refuses a token file other users can read.
2. Serve the grant over HTTP on loopback. `rig-person` expects `http://127.0.0.1:7437/mcp`. It sends plain http only to a loopback address and never follows a redirect with the token. Any program on the machine can listen on that port, so start the server at login (a LaunchAgent, say) before anything else can take it.
3. Check it: `bin/rig-person list` prints the asks waiting on you as JSON. It never prints the token.
4. Add `person.key` to the Missions props, with the full path to `bin/rig-person` on each machine. Key it by the Herdr machine name, as with `rig`: the panel runs it on that machine through Herdr, so don't wrap it in `ssh` yourself.

`RIG_PERSON_URL`, `RIG_PERSON_KEYCHAIN` and `RIG_PERSON_TOKEN_FILE` (or `--url`, `--keychain`, `--token-file`) change the address, keychain service and token file. `rig-person answer` exits 0 when the answer stands (including one the server already had), 2 when the server refused it, and 1 when it couldn't reach the server.

Answers made this way are recorded as yours. Only send words you typed yourself. Your answer is passed as an argument, so other users on that machine can see it in `ps` while it runs.

## Limits

- Team's drift signals compare what it can read. A newer culture or role file shows as "may have changed since launch". That's a hint, not proof the seat missed it.
- Without OpenRig's record of a rig's files, Team says so and doesn't guess.

## Changing the code

`kit/kit.js` holds the code both panels share. Herdr only loads modules from inside a mod's own folder, so each mod has a committed copy. Edit `kit/kit.js`, then:

```sh
python3 kit/kit.py          # refresh the copies
python3 kit/kit.py --check  # fail if a copy differs
```

`python3 -m unittest discover tests` runs `bin/apply-look` against a made-up Herdr home.

## Remove

If you used `bin/apply-look`, see **Undo** above. By hand: delete your two layout blocks and keys, then the two folders under `~/.config/herdr-app/mods/`. If you made a person key, revoke it (`rig mcp token revoke my-person`) and delete its stored token. `herdr-app do layout.switch '{"name":"main"}'` returns to Herdr's own layout.

## License

Apache License 2.0. See `LICENSE` and `NOTICE`.
