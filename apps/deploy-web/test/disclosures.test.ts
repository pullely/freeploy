import { test } from "node:test";
import assert from "node:assert/strict";
import { fixedPanelPosition } from "../src/layout/disclosures.ts";

const menu = { width: 208, height: 330 };

test("the sidebar's account menu opens just above its button, inside a short window", () => {
  // The desktop account button at the bottom of a 768px-tall window (the generated markup froze top: 856px).
  const button = { top: 720, bottom: 752, left: 12 };
  const at = fixedPanelPosition(button, menu, { width: 1440, height: 768 }, true);
  assert.deepEqual(at, { top: 720 - 4 - 330, left: 12 });
  assert.ok(at.top + menu.height <= 768);
});

test("a panel that opens upward goes below when there is no room above", () => {
  const at = fixedPanelPosition({ top: 40, bottom: 72, left: 0 }, menu, { width: 1440, height: 900 }, true);
  assert.deepEqual(at, { top: 76, left: 8 });
});

test("a panel that opens downward flips above when there is no room below", () => {
  const at = fixedPanelPosition({ top: 700, bottom: 732, left: 100 }, menu, { width: 1440, height: 768 }, false);
  assert.equal(at.top, 700 - 4 - 330);
});

test("a panel never leaves the window", () => {
  const tiny = { width: 400, height: 300 };
  const at = fixedPanelPosition({ top: 250, bottom: 280, left: 380 }, menu, tiny, true);
  assert.equal(at.top, 8);
  assert.equal(at.left, 400 - 8 - 208);
});
