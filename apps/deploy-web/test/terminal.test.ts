// DP-193: the terminal's connection rules (Coolify's resources/js/terminal-connection.js and terminal.js) and the
// Terminal pages' routes.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isTerminalOutputFrame,
  isTerminalSessionEndedNotice,
  isTerminalStartupRejection,
  reconnectDelay,
  resolveTerminalCloseOutcome,
  splitContainerTarget,
  terminalMessages,
  terminalSocketUrl,
  TERMINAL_CONNECTION_ERRORS,
} from "../src/lib/terminal.ts";
import { pageFor } from "../src/routes.ts";

test("resolveTerminalCloseOutcome(): auth rejections never reconnect, a clean close needs nothing, others back off", () => {
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 4403, sessionPending: false, reconnectAttempts: 0 }), { authRejected: true, reconnect: false, error: TERMINAL_CONNECTION_ERRORS.authRejected });
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 4401, sessionPending: true, reconnectAttempts: 0 }).reconnect, false);
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 1000, sessionPending: false, reconnectAttempts: 0 }), { authRejected: false, reconnect: false, error: null });
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 1006, sessionPending: false, reconnectAttempts: 3 }), { authRejected: false, reconnect: true, error: null });
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 1006, sessionPending: true, reconnectAttempts: 3 }).error, TERMINAL_CONNECTION_ERRORS.connectionFailed);
  assert.deepEqual(resolveTerminalCloseOutcome({ code: 1011, sessionPending: false, reconnectAttempts: 10 }), { authRejected: false, reconnect: false, error: TERMINAL_CONNECTION_ERRORS.connectionFailed });
});

test("reconnectDelay(): 1 s doubling with up to a second of jitter, at most 30 s", () => {
  assert.equal(reconnectDelay(0, 0), 1000);
  assert.equal(reconnectDelay(3, 0.5), 8500);
  assert.equal(reconnectDelay(9, 0), 30000);
});

test("frames and control messages", () => {
  assert.equal(isTerminalOutputFrame(new ArrayBuffer(2)), true);
  assert.equal(isTerminalOutputFrame("pty-ready"), false);
  assert.equal(isTerminalStartupRejection("Unauthorized: Terminal token was rejected"), true);
  assert.equal(isTerminalStartupRejection("Invalid SSH command: No target host found"), true);
  assert.equal(isTerminalStartupRejection("pty-exited"), false);
  assert.equal(isTerminalSessionEndedNotice("Terminal session ended: it reached the maximum duration of 8 hours."), true);
});

test("the messages the browser sends (terminal-server.js' handlers)", () => {
  assert.equal(terminalMessages.input("ls\r"), '{"message":"ls\\r"}');
  assert.equal(terminalMessages.resize(120, 40), '{"resize":{"cols":120,"rows":40}}');
  assert.equal(terminalMessages.resize(0, 5000), '{"resize":{"cols":80,"rows":30}}');
  assert.equal(terminalMessages.ping(), '{"ping":true}');
});

test("terminalSocketUrl(): wss for https, the server and the token in the query", () => {
  assert.equal(terminalSocketUrl("https://api.freeploy.io", "org_1", "s1", "t".repeat(64)), `wss://api.freeploy.io/v1/organizations/org_1/deploy/terminal/ws?server=s1&token=${"t".repeat(64)}`);
  assert.equal(terminalSocketUrl("http://127.0.0.1:8787", "org_1", "s1", "x"), "ws://127.0.0.1:8787/v1/organizations/org_1/deploy/terminal/ws?server=s1&token=x");
});

test("splitContainerTarget()", () => {
  assert.deepEqual(splitContainerTarget("s1:web-1"), { server: "s1", container: "web-1" });
  assert.equal(splitContainerTarget("default"), null);
});

test("the Terminal pages' routes", () => {
  assert.equal(pageFor("/server/s1/terminal"), "server.command");
  assert.equal(pageFor("/project/p/environment/e/application/a1/terminal"), "project.application.command");
  assert.equal(pageFor("/project/p/environment/e/database/d1/terminal"), "project.database.command");
  assert.equal(pageFor("/project/p/environment/e/service/s1/terminal"), "project.service.command");
});
