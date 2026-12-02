// DP-236: the console's themes, its command box (Coolify's resources/js/terminal.js) and the global Terminal page's
// targets (resources/views/livewire/terminal/index.blade.php).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSOLE_THEMES,
  consoleThemeOf,
  isConsoleLine,
  pastedConsoleLines,
  pushConsoleHistory,
  recallConsoleCommand,
  terminalTargetGroups,
  terminalTargets,
  xtermTheme,
} from "../src/lib/terminal.ts";
import { pageFor } from "../src/routes.ts";

test("the themes: Coolify's eleven, System when the stored one is unknown", () => {
  assert.deepEqual(
    CONSOLE_THEMES.map((t) => t.name),
    ["System", "Midnight", "Golden Hour", "Cosmic Purple", "Neon Glow", "Icy Mist", "Tropical Storm", "Golden Nebula", "Cosmic Lagoon", "Neon Nebula", "Blur Black"],
  );
  assert.equal(consoleThemeOf("shadows-neon-glow"), "shadows-neon-glow");
  assert.equal(consoleThemeOf("nope"), "system");
  assert.equal(consoleThemeOf(null), "system");
});

test("xtermTheme(): the accent as cursor and selection over a transparent background; System follows the page", () => {
  const glow = xtermTheme("shadows-neon-glow", true);
  assert.equal(glow.cursor, "#DB425A");
  assert.equal(glow.selectionBackground, "#DB425A66");
  assert.equal(glow.red, "#ed5d72");
  assert.equal(glow.background, "#00000000");
  assert.equal(xtermTheme("system", true).foreground, "#eee9f2");
  assert.equal(xtermTheme("system", false).foreground, "#18181b");
  assert.equal(xtermTheme("system", false).cursor, "#52525b");
});

test("sendConsoleLine(): no blank line and no control bytes", () => {
  assert.equal(isConsoleLine("say hello"), true);
  assert.equal(isConsoleLine("   "), false);
  assert.equal(isConsoleLine("stop\u0003"), false);
  assert.equal(isConsoleLine("a\tb"), false);
});

test("the history: the last 50, a repeat kept once; ↑ and ↓ walk it, past the newest is empty", () => {
  let h: string[] = [];
  for (let i = 0; i < 55; i++) h = pushConsoleHistory(h, `cmd ${i}`);
  assert.equal(h.length, 50);
  assert.equal(h[0], "cmd 5");
  assert.deepEqual(pushConsoleHistory(["a"], "a"), ["a"]);
  const history = ["a", "b"];
  assert.deepEqual(recallConsoleCommand(history, -1, -1), { index: 1, command: "b" });
  assert.deepEqual(recallConsoleCommand(history, 1, -1), { index: 0, command: "a" });
  assert.deepEqual(recallConsoleCommand(history, 0, -1), { index: 0, command: "a" });
  assert.deepEqual(recallConsoleCommand(history, 1, 1), { index: 2, command: "" });
  assert.equal(recallConsoleCommand([], -1, -1), null);
});

test("pasteConsoleText(): one line is typed, several wait to be confirmed", () => {
  assert.equal(pastedConsoleLines("plain", ""), null);
  assert.deepEqual(pastedConsoleLines("one\n", "say "), { pending: [], command: "say one" });
  assert.deepEqual(pastedConsoleLines("a\r\n\nb\rc", "x "), { pending: ["x a", "b", "c"], command: "" });
});

test("the global page's targets: each server, then its containers; the filter and the groups", () => {
  const targets = terminalTargets(
    [
      { uuid: "s1", name: "alpha" },
      { uuid: "s2", name: "beta" },
    ],
    [
      { value: "s1:web-1", name: "web-1", server: "s1" },
      { value: "s2:db-1", name: "db-1", server: "s2" },
    ],
  );
  assert.deepEqual(
    targets.map((t) => [t.value, t.label, t.type]),
    [
      ["s1", "alpha · Server", "server"],
      ["s1:web-1", "alpha · web-1", "container"],
      ["s2", "beta · Server", "server"],
      ["s2:db-1", "beta · db-1", "container"],
    ],
  );
  assert.deepEqual(
    terminalTargetGroups(targets, "").map((g) => [g.label, g.targets.length]),
    [
      ["Servers", 2],
      ["Containers", 2],
    ],
  );
  assert.deepEqual(
    terminalTargetGroups(targets, " WEB ").map((g) => [g.label, g.targets.map((t) => t.value)]),
    [["Containers", ["s1:web-1"]]],
  );
  assert.deepEqual(terminalTargetGroups(targets, "zzz"), []);
});

test("the global Terminal page's route", () => {
  assert.equal(pageFor("/terminal"), "terminal");
  assert.equal(pageFor("/terminal/"), "terminal");
  assert.equal(pageFor("/terminal/more"), "not-ported");
});
