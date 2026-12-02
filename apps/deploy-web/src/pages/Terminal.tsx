// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/execute-container-command.blade.php,
// resources/views/livewire/project/shared/terminal.blade.php, resources/js/terminal.js,
// resources/js/terminal-connection.js and app/Livewire/Project/Shared/{ExecuteContainerCommand,Terminal}.php
// (Apache-2.0), modified.
//
// DP-193: the Terminal pages — /server/{uuid}/terminal (server.command) and …/application|database|service/{uuid}/terminal
// (project.{application,database,service}.command). The page asks the API for a one-time token (Terminal::
// sendTerminalCommand()), opens the terminal's WebSocket with it, and shows the PTY in xterm.js: keys go as
// {message}, the size as {resize} (FitAddon, on every change of the panel's size), a {ping} every 30 seconds; binary
// frames are the output. A lost socket reconnects with Coolify's backoff, with a new token each time (each session is
// its own socket here); a rejected token or session does not. A resource's page lists its running containers (one is
// connected to at once) and, for a container that keeps stdin open, the choice of Shell (docker exec) or Console
// (docker attach).
//
// Not ported: the console mode's line-oriented command box and its history, the colour themes, fullscreen, the mobile
// key toolbar and the session countdown; the global /terminal page (choose a server) still shows the not-ported page.
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Layout, useSignedIn } from "../layout/Layout";
import { edgeBase, getJson, postJson, summarize } from "../lib/api";
import { Callout, Empty, Listbox } from "../components/Coolify";
import { notify } from "../lib/toast";
import {
  isTerminalOutputFrame,
  isTerminalSessionEndedNotice,
  isTerminalStartupRejection,
  reconnectDelay,
  resolveTerminalCloseOutcome,
  terminalMessages,
  terminalSocketUrl,
  TERMINAL_CONNECTION_ERRORS,
  TERMINAL_KEEPALIVE_MS,
  TERMINAL_SESSION_START_TIMEOUT_MS,
} from "../lib/terminal";
import { limit, ServerWorkspace, serverUuidFromPath, type ServerPageData } from "./ServerChrome";
import { environmentPath, environmentUuidFromPath, projectUuidFromPath } from "./ProjectChrome";
import { resourceApi, resourceFrame, resourceUuidFromPath, type ResourceKind, type ResourceSectionData } from "./ApplicationSection";
import { ResourceWorkspace } from "./ResourceWorkspace";

/** What a POST of a Terminal page answers (sendTerminalCommand()). */
interface Issued {
  token: string;
  server: string;
  container: string | null;
  mode: "shell" | "attach";
  hasShell: boolean;
  attachAvailable: boolean;
}

type Issue = () => Promise<Issued | null>;

type State = "idle" | "connecting" | "connected" | "reconnecting" | "ended";

/** One terminal session at a time in an xterm.js panel; `issue` asks for its token (again on each reconnect). */
function TerminalPanel({ teamId, issue, onIssued }: { teamId: string; issue: Issue; onIssued?: (i: Issued) => void }) {
  const host = useRef<HTMLDivElement | null>(null);
  const term = useRef<XTerm | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const attempts = useRef(0);
  const timers = useRef<{ keepAlive?: ReturnType<typeof setInterval>; reconnect?: ReturnType<typeof setTimeout>; start?: ReturnType<typeof setTimeout> }>({});
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState<string | null>(null);
  const issueRef = useRef(issue);
  issueRef.current = issue;
  const onIssuedRef = useRef(onIssued);
  onIssuedRef.current = onIssued;

  const sendSize = useCallback(() => {
    const t = term.current;
    const ws = socket.current;
    if (!t || !fit.current) return;
    try {
      fit.current.fit();
    } catch {
      return; // not laid out yet
    }
    if (ws?.readyState === WebSocket.OPEN) ws.send(terminalMessages.resize(t.cols, t.rows));
  }, []);

  const clearTimers = () => {
    const t = timers.current;
    if (t.keepAlive) clearInterval(t.keepAlive);
    if (t.reconnect) clearTimeout(t.reconnect);
    if (t.start) clearTimeout(t.start);
    timers.current = {};
  };

  const connect = useCallback(async (reconnecting: boolean) => {
    clearTimers();
    setError(null);
    setState(reconnecting ? "reconnecting" : "connecting");
    const issued = await issueRef.current();
    if (!issued) {
      setState("ended");
      return;
    }
    onIssuedRef.current?.(issued);
    const ws = new WebSocket(terminalSocketUrl(edgeBase(), teamId, issued.server, issued.token));
    ws.binaryType = "arraybuffer";
    socket.current = ws;
    let ready = false;
    timers.current.start = setTimeout(() => {
      if (!ready) {
        setError(TERMINAL_CONNECTION_ERRORS.timeout);
        ws.close(1000);
      }
    }, TERMINAL_SESSION_START_TIMEOUT_MS);
    ws.onmessage = (event: MessageEvent) => {
      const t = term.current;
      if (isTerminalOutputFrame(event.data)) {
        t?.write(new Uint8Array(event.data));
        return;
      }
      const data = String(event.data);
      if (data === "pong") return;
      if (data === "pty-ready") {
        ready = true;
        attempts.current = 0;
        if (timers.current.start) clearTimeout(timers.current.start);
        if (reconnecting) t?.write(`\r\n\x1b[32m── Reconnected at ${new Date().toLocaleTimeString()} ──\x1b[0m\r\n`);
        setState("connected");
        sendSize();
        setTimeout(sendSize, 200);
        t?.focus();
        timers.current.keepAlive = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(terminalMessages.ping()), TERMINAL_KEEPALIVE_MS);
      } else if (data === "pty-exited") {
        setState("ended");
        t?.write("\r\n\x1b[33m── The session ended. ──\x1b[0m\r\n");
      } else if (isTerminalSessionEndedNotice(data)) {
        notify.error(data);
      } else if (isTerminalStartupRejection(data) || !ready) {
        setError(data);
      }
    };
    ws.onclose = (event: CloseEvent) => {
      if (socket.current !== ws) return;
      clearTimers();
      const outcome = resolveTerminalCloseOutcome({ code: event.code, sessionPending: !ready, reconnectAttempts: attempts.current });
      if (outcome.error && (outcome.authRejected || !outcome.reconnect || !ready)) setError((e) => e ?? (event.reason && outcome.authRejected ? `${outcome.error} (${event.reason})` : outcome.error));
      if (outcome.reconnect && ready) {
        term.current?.write(`\r\n\x1b[33m── Connection lost at ${new Date().toLocaleTimeString()}, reconnecting... ──\x1b[0m\r\n`);
        setState("reconnecting");
        timers.current.reconnect = setTimeout(() => {
          attempts.current += 1;
          void connect(true);
        }, reconnectDelay(attempts.current));
        return;
      }
      setState("ended");
    };
  }, [teamId, sendSize]);

  // The xterm, once; the socket goes with the panel.
  useEffect(() => {
    if (!host.current) return;
    const t = new XTerm({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, monospace', theme: { background: "#101010" }, scrollback: 10000 });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current);
    term.current = t;
    fit.current = f;
    const input = t.onData((data) => {
      const ws = socket.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(terminalMessages.input(data));
    });
    const observer = new ResizeObserver(() => sendSize());
    observer.observe(host.current);
    return () => {
      input.dispose();
      observer.disconnect();
      clearTimers();
      const ws = socket.current;
      socket.current = null;
      ws?.close(1000);
      t.dispose();
    };
  }, [sendSize]);

  // A new target (the parent remounts with a new key) connects at once.
  useEffect(() => {
    void connect(false);
  }, [connect]);

  return (
    <div className="flex h-full min-h-[24rem] flex-col gap-2">
      {error ? (
        <Callout type="warning" title="Terminal">
          {error}
        </Callout>
      ) : null}
      <div className="flex items-center gap-3 text-[12px] text-neutral-500">
        <span>{state === "connected" ? "Connected" : state === "connecting" ? "Connecting…" : state === "reconnecting" ? "Reconnecting…" : state === "ended" ? "Disconnected" : ""}</span>
        {state === "ended" ? (
          <button type="button" className="button" onClick={() => void connect(false)}>
            Reconnect
          </button>
        ) : null}
      </div>
      <div ref={host} className="terminal-panel min-h-[24rem] flex-1 overflow-hidden rounded-md bg-[#101010] p-2" data-testid="terminal" />
    </div>
  );
}

/** A POST that answers a token, or shows the refusal as a toast (failTerminalSession()) and gives null. */
async function requestToken(path: string, body: unknown): Promise<Issued | null> {
  const r = await postJson<Issued>(path, body);
  if (!r.ok) {
    notify.error(summarize(r.error.messages));
    return null;
  }
  return r.data;
}

// ── /server/{uuid}/terminal ─────────────────────────────────────────────────

interface ServerTerminalData extends ServerPageData {
  isTerminalEnabled: boolean;
  isFunctional: boolean;
  unavailable: string | null;
}

function ServerTerminalContent() {
  const { me } = useSignedIn();
  const uuid = serverUuidFromPath();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/servers/${encodeURIComponent(uuid)}/terminal`;
  const [data, setData] = useState<ServerTerminalData | null>(null);
  useEffect(() => {
    void (async () => {
      const r = await getJson<ServerTerminalData>(base);
      if (!r.data) {
        if (r.status === 404) window.location.replace("/servers");
        return;
      }
      setData(r.data);
      document.title = `${limit(r.data.server.name, 10)} > Terminal | Freeploy`;
    })();
  }, [base]);
  const issue = useCallback(() => requestToken(base, {}), [base]);
  if (!data) return null;
  return (
    <ServerWorkspace server={data.server} orgId={me.team?.id} active="terminal" canUpdate={data.canUpdate}>
      <section className="min-w-0">
        {data.unavailable !== null ? (
          <Empty title="Terminal unavailable" description={data.unavailable} iconName="browser-terminal" />
        ) : (
          <div className="h-[calc(100dvh-12rem)] min-h-[32rem]">
            <TerminalPanel teamId={me.team?.id ?? ""} issue={issue} />
          </div>
        )}
      </section>
    </ServerWorkspace>
  );
}

export function ServerTerminalPage() {
  return (
    <Layout title="Servers" href="/servers" navHref="/servers" documentTitle="Terminal">
      <ServerTerminalContent />
    </Layout>
  );
}

// ── …/{application|database|service}/{uuid}/terminal ────────────────────────

interface ResourceTerminal {
  containers: Array<{ value: string; label: string; server: string; container: string }>;
  autoConnect: string | null;
  unavailable: string | null;
  errors: Array<{ server: string; name: string; error: string }>;
}

type ResourceData = ResourceSectionData & ResourceTerminal;

function ResourceTerminalContent({ kind }: { kind: ResourceKind }) {
  const { me } = useSignedIn();
  const projectUuid = projectUuidFromPath();
  const environmentUuid = environmentUuidFromPath();
  const uuid = resourceUuidFromPath(kind);
  const base = `${resourceApi(kind, me.team?.id, uuid)}/terminal`;
  const [data, setData] = useState<ResourceData | null>(null);
  const [target, setTarget] = useState<string>("default");
  const [mode, setMode] = useState<"shell" | "attach" | null>(null);
  const [attachAvailable, setAttachAvailable] = useState(false);
  // A new session (a target or a mode) remounts the panel.
  const [session, setSession] = useState(0);
  useEffect(() => {
    void (async () => {
      const r = await getJson<ResourceData>(base);
      if (!r.data) {
        if (r.status === 404) window.location.replace(environmentPath(projectUuid, environmentUuid));
        return;
      }
      const frame = resourceFrame(r.data);
      if (frame.project.uuid !== projectUuid || frame.environment.uuid !== environmentUuid) return window.location.replace("/projects");
      setData(r.data);
      document.title = `${limit(frame.name, 10)} > Terminal | Freeploy`;
      if (r.data.autoConnect) setTarget(r.data.autoConnect);
    })();
  }, [base, projectUuid, environmentUuid]);
  const issue = useCallback(() => requestToken(base, { target, ...(mode ? { mode } : {}) }), [base, target, mode]);
  const onIssued = useCallback((i: Issued) => {
    setAttachAvailable(i.attachAvailable);
    setMode(i.mode);
  }, []);
  if (!data) return null;

  let content;
  if (data.unavailable !== null) {
    content = <Empty title="Terminal unavailable" description={data.unavailable} iconName="browser-terminal" />;
  } else {
    content = (
      <div className="flex h-[calc(100dvh-12rem)] min-h-[32rem] flex-col gap-3">
        {data.errors.map((e) => (
          <Callout key={e.server} type="warning" title="Could not load containers">
            {e.name}: {e.error}
          </Callout>
        ))}
        <div className="flex shrink-0 flex-col gap-3 sm:flex-row sm:items-end">
          {data.containers.length > 1 ? (
            <div className="w-full sm:w-80">
              <Listbox
                id="selected_container"
                label="Container"
                searchable
                searchPlaceholder="Search containers"
                options={[{ value: "default", label: "Select a container" }, ...data.containers.map((c) => ({ value: c.value, label: c.label }))]}
                value={target}
                onChange={(v) => {
                  setTarget(v);
                  setMode(null);
                  setSession((n) => n + 1);
                }}
              />
            </div>
          ) : null}
          {attachAvailable && target !== "default" ? (
            <div className="w-full sm:w-48">
              <Listbox
                id="terminal_mode"
                label="Mode"
                options={[
                  { value: "shell", label: "Shell", description: "docker exec" },
                  { value: "attach", label: "Console", description: "docker attach" },
                ]}
                value={mode ?? "shell"}
                onChange={(v) => {
                  setMode(v === "attach" ? "attach" : "shell");
                  setSession((n) => n + 1);
                }}
              />
            </div>
          ) : null}
        </div>
        {mode === "attach" ? <div className="text-[12px] text-neutral-500">Console: you are attached to the container&apos;s main process. Leave with Ctrl-P, Ctrl-Q; the process keeps running.</div> : null}
        <div className="min-h-0 flex-1">
          {target === "default" ? (
            <Empty size="sm" title="Select a container" description="Choose a running container to open its terminal." iconName="browser-terminal" />
          ) : (
            <TerminalPanel key={`${target}#${session}`} teamId={me.team?.id ?? ""} issue={issue} onIssued={onIssued} />
          )}
        </div>
      </div>
    );
  }

  return (
    <ResourceWorkspace data={data} orgId={me.team?.id} active="Terminal">
      <div className="min-w-0">{content}</div>
    </ResourceWorkspace>
  );
}

export function ResourceTerminalPage({ kind }: { kind: ResourceKind }) {
  return (
    <Layout title="Projects" href="/projects" navHref="/projects" documentTitle="Terminal">
      <ResourceTerminalContent kind={kind} />
    </Layout>
  );
}
