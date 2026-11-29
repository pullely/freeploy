// The landing page keeps the claims and links it is published for, and the
// legal pages the Google OAuth consent screen points at exist.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const page = (p) => readFileSync(new URL(`../public/${p}`, import.meta.url), "utf8");

test("home page says free forever and Coolify in TypeScript", () => {
  const html = page("index.html");
  assert.match(html, /Free forever/);
  assert.match(html, /Coolify, written in TypeScript/);
  assert.match(html, /works exactly like Coolify/i);
  assert.match(html, /Every Coolify service, here too/);
});

test("home page links GitHub, openproduct.live and the console", () => {
  const html = page("index.html");
  assert.match(html, /href="https:\/\/github\.com\/pullely\/freeploy"/);
  assert.match(html, /href="https:\/\/openproduct\.live\/freeploy"/);
  assert.match(html, /href="https:\/\/app\.freeploy\.io\/register"/);
  assert.match(html, /href="\/privacy\/"/);
  assert.match(html, /href="\/terms\/"/);
});

test("privacy and terms name the company", () => {
  for (const p of ["privacy/index.html", "terms/index.html"]) {
    assert.match(page(p), /Sourceplane Technologies Private Limited/);
  }
});
