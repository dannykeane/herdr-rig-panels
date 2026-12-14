// Keys for Review, Missions and Team in herdr-app's side panel (the `main` layout's `panel-body` stack).
// A hidden panel can't receive its own command, so this empty block, which is always shown, does it.
import { View, div } from "gpui";
import { run, layout, nextCommand } from "herdr";

function find(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

export default class PanelKeys extends View {
  init(_props, cx) {
    cx.spawn(async () => {
      for (;;) {
        const command = await nextCommand();
        if (command === "review" || command === "missions" || command === "team") this.toggle(command);
      }
    });
  }

  toggle(id) {
    const root = layout(), panel = find(root, "panel"), body = find(root, "panel-body");
    if (!find(body, id)) return;
    if (panel && !panel.hidden && body.active === id) run("layout.hide", { id: "panel" });
    else {
      run("layout.select", { stack: "panel-body", child: id });
      run("layout.show", { id: "panel" });
    }
  }

  render() {
    return div();
  }
}
