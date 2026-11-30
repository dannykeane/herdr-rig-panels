#!/usr/bin/env python3
"""Copy kit.js into each mod under ../mods whose main.js imports "./kit.js".

Herdr loads a mod's modules only from inside its own folder, so every panel
mod needs its own kit.js. The copies are committed, so installing a mod is
copying its folder. Run this after editing kit.js.

  python3 kit/kit.py          refresh the copies
  python3 kit/kit.py --check  exit 1 when a copy is missing or differs
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MODS = HERE.parent / "mods"
IMPORT = b'from "./kit.js"'


def main():
    check = "--check" in sys.argv[1:]
    kit = (HERE / "kit.js").read_bytes()
    stale = []
    for main_js in sorted(MODS.glob("*/main.js")):
        if IMPORT not in main_js.read_bytes():
            continue
        dest = main_js.with_name("kit.js")
        if dest.exists() and dest.read_bytes() == kit:
            continue
        stale.append(dest.relative_to(MODS.parent))
        if not check:
            dest.write_bytes(kit)
    if check and stale:
        sys.stderr.write("kit.js out of date in: %s; run python3 %s\n"
                         % (", ".join(map(str, stale)), Path(__file__).name))
        sys.exit(1)
    if not check:
        print("kit.js %s" % ("copied to " + ", ".join(map(str, stale)) if stale else "up to date"))


if __name__ == "__main__":
    main()
