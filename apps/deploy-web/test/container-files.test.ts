// DP-336: the Files pages (Coolify's experimental FileBrowser). Before, …/files led to "This page is not available in
// Freeploy yet" and the resource menus left the entry out (DP-310).
import { test } from "node:test";
import assert from "node:assert/strict";
import { pageFor } from "../src/routes.ts";
import { resourcePageShown } from "../src/lib/unported.ts";
import { breadcrumbs, bytesToBase64, childPath, downloadQuery, entryModified, entrySize, formatBytes, guessLanguage } from "../src/lib/container-files.ts";

test("…/files is the Files page of an application, a database and a service, and shows in their menus", () => {
  const env = "/project/p1/environment/e1";
  assert.equal(pageFor(`${env}/application/r1/files`), "project.application.files");
  assert.equal(pageFor(`${env}/database/r1/files/`), "project.database.files");
  assert.equal(pageFor(`${env}/service/s1/files`), "project.service.files");
  assert.equal(resourcePageShown("/files"), true);
});

test("breadcrumbs() and a folder's child", () => {
  assert.deepEqual(breadcrumbs("/"), [{ label: "/", path: "/" }]);
  assert.deepEqual(breadcrumbs("/var/www"), [
    { label: "/", path: "/" },
    { label: "var", path: "/var" },
    { label: "www", path: "/var/www" },
  ]);
  assert.equal(childPath("/", "etc"), "/etc");
  assert.equal(childPath("/var/", "www"), "/var/www");
});

test("the size and modified columns (formatBytes, toDateTimeString)", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(16 * 1024 * 1024), "16 MB");
  assert.equal(entrySize({ type: "dir", size: 4096 }), "-");
  assert.equal(entrySize({ type: "file", size: 12 }), "12 B");
  assert.equal(entryModified(0), "-");
  assert.equal(entryModified(1700000000), "2023-11-14 22:13:20");
});

test("guessLanguage(): by whole name, then by extension", () => {
  assert.equal(guessLanguage("Dockerfile"), "dockerfile");
  assert.equal(guessLanguage(".env.production"), "ini");
  assert.equal(guessLanguage(".bashrc"), "shell");
  assert.equal(guessLanguage("docker-compose.yml"), "yaml");
  assert.equal(guessLanguage("README"), "");
});

test("an upload's base64 and the download's query", () => {
  assert.equal(bytesToBase64(new TextEncoder().encode("hello")), "aGVsbG8=");
  assert.equal(downloadQuery("web-1", "/app", "a b.txt"), "container=web-1&path=%2Fapp&name=a+b.txt");
});
