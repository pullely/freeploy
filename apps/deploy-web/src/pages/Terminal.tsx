// Derived from coollabsio/coolify@91b7e3e:resources/views/livewire/project/shared/execute-container-command.blade.php,
// resources/views/livewire/project/shared/terminal.blade.php, resources/views/livewire/terminal/index.blade.php,
// resources/views/components/terminal/{theme-selector,mode-selector}.blade.php, resources/js/terminal.js,
// resources/js/terminal-connection.js and app/Livewire/Project/Shared/{ExecuteContainerCommand,Terminal}.php and
// app/Livewire/Terminal/Index.php (Apache-2.0), modified.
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
// DP-236: the global /terminal page (Terminal\Index: the team's reachable servers with the terminal enabled and the
// running containers on the functional ones, a filter, then the session with a target switcher), and the console's
// colour themes (the shell's data-console-theme and xterm.js' palette, kept in the browser), fullscreen, and the
// console (attach) mode's command box: the output is read-only and a line is sent from the box, with Enter, Esc, Ctrl+L,
// ↑/↓ through the last 50 commands of the connection and a multi-line paste that waits to be confirmed.
//
// Not ported: the mobile key toolbar and the session countdown.
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { Layout, useSignedIn } from "../layout/Layout";
import { edgeBase, getJson, postJson, summarize } from "../lib/api";
import { Callout, Empty, Listbox, SettingsSection } from "../components/Coolify";
import { notify } from "../lib/toast";
import {
  CONSOLE_THEMES,
  CONSOLE_THEME_STORAGE_KEY,
  consoleThemeOf,
  isConsoleLine,
  isTerminalOutputFrame,
  isTerminalSessionEndedNotice,
  isTerminalStartupRejection,
  pastedConsoleLines,
  pushConsoleHistory,
  recallConsoleCommand,
  reconnectDelay,
  resolveTerminalCloseOutcome,
  terminalMessages,
  terminalSocketUrl,
  terminalTargetGroups,
  terminalTargets,
  xtermTheme,
  TERMINAL_CONNECTION_ERRORS,
  TERMINAL_KEEPALIVE_MS,
  TERMINAL_SESSION_START_TIMEOUT_MS,
  type ConsoleThemeKey,
  type TerminalTarget,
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

const isDark = () => document.documentElement.classList.contains("dark");

function storedTheme(): ConsoleThemeKey {
  try {
    return consoleThemeOf(localStorage.getItem(CONSOLE_THEME_STORAGE_KEY));
  } catch {
    return "system";
  }
}

function storeTheme(theme: ConsoleThemeKey): void {
  try {
    localStorage.setItem(CONSOLE_THEME_STORAGE_KEY, theme);
  } catch {
    /* storage blocked: the choice lasts this page only */
  }
}

/** <x-terminal.theme-selector>: the themes, each with its accent; the choice is kept in the browser. */
function ThemeSelector({ theme, onChange }: { theme: ConsoleThemeKey; onChange: (t: ConsoleThemeKey) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  const current = CONSOLE_THEMES.find((t) => t.key === theme) ?? CONSOLE_THEMES[0];
  return (
    <div ref={box} className="relative shrink-0">
      <button
        type="button"
        className="terminal-theme-trigger flex h-8 items-center gap-2 rounded-md px-2.5 text-xs font-medium text-white/70 transition-colors hover:bg-white/[0.08] hover:text-white"
        onClick={() => setOpen((o) => !o)}
        aria-label="Choose terminal theme"
        aria-expanded={open}
      >
        <span className="size-2 rounded-full ring-1 ring-white/20" style={{ backgroundColor: current.accent }} />
        <span>{current.name}</span>
      </button>
      {open ? (
        <div className="console-theme-selector absolute top-11 right-0 z-50 max-h-80 w-56 overflow-y-auto rounded-lg border border-neutral-200 bg-white p-1 shadow-[var(--shadow-dropdown)] dark:border-white/[0.1] dark:bg-[#111113]">
          {CONSOLE_THEMES.map((t) => (
            <button
              key={t.key}
              type="button"
              className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[11px] text-neutral-600 transition-colors hover:bg-neutral-100 hover:text-neutral-950 dark:text-white/65 dark:hover:bg-white/[0.07] dark:hover:text-white"
              onClick={() => {
                onChange(t.key);
                setOpen(false);
              }}
            >
              <span className="application-console-shell h-3 w-5 rounded-full border border-white/10" data-console-theme={t.key} />
              <span className="flex-1">{t.name}</span>
              {t.key === theme ? <span className="text-[#fcd452]">✓</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The fullscreen toggle's two icons (terminal.blade.php: identical chrome, so the toggle does not jump). */
function FullscreenButton({ fullscreen, onClick }: { fullscreen: boolean; onClick: () => void }) {
  return (
    <button type="button" title={fullscreen ? "Exit fullscreen" : "Fullscreen"} aria-label={fullscreen ? "Exit fullscreen" : "Fullscreen"} className="terminal-fullscreen-btn flex size-8 items-center justify-center rounded-md text-white/70 hover:bg-white/[0.08] hover:text-white" onClick={onClick}>
      <svg className="size-3.5" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d={fullscreen ? "M9 4v5H4M15 20v-5h5M20 9h-5V4M4 15h5v5" : "M9 4H4v5M15 4h5v5M20 15v5h-5M4 15v5h5"} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

/**
 * One terminal session at a time in an xterm.js panel; `issue` asks for its token (again on each reconnect). `toolbar`
 * is the page's own controls (a target, a mode), shown in the session's header band with the theme and fullscreen.
 */
function TerminalPanel({ teamId, issue, onIssued, toolbar }: { teamId: string; issue: Issue; onIssued?: (i: Issued) => void; toolbar?: ReactNode }) {
  const host = useRef<HTMLDivElement | null>(null);
  const term = useRef<XTerm | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const socket = useRef<WebSocket | null>(null);
  const attempts = useRef(0);
  const timers = useRef<{ keepAlive?: ReturnType<typeof setInterval>; reconnect?: ReturnType<typeof setTimeout>; start?: ReturnType<typeof setTimeout> }>({});
  const [state, setState] = useState<State>("idle");
  const [error, setError] = useState<string | null>(null);
  const [theme, setTheme] = useState<ConsoleThemeKey>(() => storedTheme());
  const [fullscreen, setFullscreen] = useState(false);
  // The console (attach) mode: the output is read-only and lines go from the command box.
  const [attach, setAttach] = useState(false);
  const attachRef = useRef(false);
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
    const consoleMode = issued.container !== null && issued.mode === "attach";
    attachRef.current = consoleMode;
    setAttach(consoleMode);
    if (term.current) term.current.options.disableStdin = consoleMode;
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
        if (!attachRef.current) t?.focus();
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
    const t = new XTerm({ cursorBlink: true, fontSize: 14, fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, monospace', theme: xtermTheme(storedTheme(), isDark()), allowTransparency: true, scrollback: 10000 });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(host.current);
    term.current = t;
    fit.current = f;
    const input = t.onData((data) => {
      // Console (attach) mode is read-only: commands go through the command box.
      if (attachRef.current) return;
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

  // setTerminalTheme(): the palette now, the choice for the next session.
  useEffect(() => {
    storeTheme(theme);
    const t = term.current;
    if (!t) return;
    t.options.theme = xtermTheme(theme, isDark());
    t.refresh(0, Math.max(0, t.rows - 1));
  }, [theme]);

  // Fullscreen: the page is frozen (app.css' html.terminal-is-fullscreen) and only the console moves. Its button is
  // the only way out, as Coolify's: Esc belongs to the shell.
  useEffect(() => {
    if (!fullscreen) return;
    const root = document.documentElement;
    root.classList.add("terminal-is-fullscreen");
    const refit = setTimeout(sendSize, 50);
    return () => {
      root.classList.remove("terminal-is-fullscreen");
      clearTimeout(refit);
      setTimeout(sendSize, 50);
    };
  }, [fullscreen, sendSize]);

  const sendLine = useCallback((line: string): boolean => {
    const ws = socket.current;
    if (!isConsoleLine(line) || ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(terminalMessages.input(`${line}\n`));
    return true;
  }, []);

  const status = state === "connected" ? "Connected" : state === "connecting" ? "Connecting…" : state === "reconnecting" ? `Reconnecting… (attempt ${attempts.current + 1})` : state === "ended" ? "Disconnected" : "";
  const accent = CONSOLE_THEMES.find((t) => t.key === theme)?.accent ?? "#8C8E9C";
  return (
    <div
      className={fullscreen ? "terminal-fullscreen-shell fixed inset-0 z-[100000] m-0 flex w-screen max-w-none flex-col overflow-hidden rounded-none p-0" : "application-console-shell relative flex h-full min-h-[24rem] flex-col overflow-hidden rounded-lg"}
      data-console-theme={theme}
      style={{ ["--terminal-scrollbar" as string]: accent }}
    >
      <header className="terminal-session-toolbar flex items-center gap-3 text-white select-none">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {toolbar}
          <span className="min-w-0 truncate text-[11px] font-semibold text-white/55">{status}</span>
          {state === "ended" ? (
            <button type="button" className="rounded-md px-2 py-1 text-[11px] font-medium text-white/70 hover:bg-white/[0.08] hover:text-white" onClick={() => void connect(false)}>
              Reconnect
            </button>
          ) : null}
        </div>
        <div className="ml-auto flex items-center gap-2">
          <ThemeSelector theme={theme} onChange={setTheme} />
          <FullscreenButton fullscreen={fullscreen} onClick={() => setFullscreen((f) => !f)} />
        </div>
      </header>
      {error ? (
        <div className="px-3 pt-3">
          <Callout type="warning" title="Terminal">
            {error}
          </Callout>
        </div>
      ) : null}
      <div className="terminal-session-panel flex min-h-0 flex-1 flex-col overflow-hidden p-3 sm:p-4">
        <div
          ref={host}
          id="terminal"
          data-terminal-style="application"
          className="terminal-host relative min-h-0 flex-1 overflow-hidden pt-[5px] pr-px pb-[5px] pl-1"
          data-testid="terminal"
          onMouseUp={() => {
            if (attachRef.current && !term.current?.hasSelection()) document.getElementById("terminal-console-input")?.focus();
          }}
        />
        {attach && state === "connected" ? <ConsoleCommandBox send={sendLine} clear={() => term.current?.clear()} scrollToBottom={() => term.current?.scrollToBottom()} /> : null}
      </div>
    </div>
  );
}

/** The console (attach) mode's command box: a terminal input line, never raw keystrokes (terminal.blade.php). */
function ConsoleCommandBox({ send, clear, scrollToBottom }: { send: (line: string) => boolean; clear: () => void; scrollToBottom: () => void }) {
  const [command, setCommand] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [index, setIndex] = useState(-1);
  const [flash, setFlash] = useState(false);
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => input.current?.focus(), []);
  const canSubmit = pending.length > 0 || command.trim() !== "";
  const submit = () => {
    const lines = pending.length > 0 ? pending : [command];
    let next = history;
    let sent = 0;
    for (const line of lines) {
      if (!send(line)) continue;
      sent += 1;
      next = pushConsoleHistory(next, line);
    }
    setHistory(next);
    setPending([]);
    setIndex(-1);
    if (sent > 0) {
      setCommand("");
      setFlash(true);
      setTimeout(() => setFlash(false), 300);
      scrollToBottom();
    }
    input.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape") {
      // Esc cancels a pending paste first, then clears the input.
      e.preventDefault();
      e.stopPropagation();
      if (pending.length > 0) setPending([]);
      else {
        setCommand("");
        setIndex(-1);
      }
    } else if (e.ctrlKey && (e.key === "l" || e.key === "L")) {
      // Ctrl+L clears the visible output only; nothing is sent to the process.
      e.preventDefault();
      clear();
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const r = recallConsoleCommand(history, index, e.key === "ArrowUp" ? -1 : 1);
      if (r) {
        setIndex(r.index);
        setCommand(r.command);
      }
    }
  };
  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const r = pastedConsoleLines(e.clipboardData.getData("text"), command);
    if (!r) return;
    e.preventDefault();
    setPending(r.pending);
    setCommand(r.command);
  };
  return (
    <div className="terminal-console-input relative z-[2] mt-2 shrink-0 border-t pt-2">
      {pending.length > 0 ? (
        <div className="console-command-pending mb-1 flex items-center gap-2 pl-2 text-xs">
          <span>{`${pending.length} pasted lines ready to send`}</span>
          <span className="opacity-60">· Enter to send · Esc to cancel</span>
        </div>
      ) : null}
      <div className="console-command-row flex min-h-9 cursor-text items-center gap-3 rounded-md pr-1 pl-2" onClick={() => input.current?.focus()}>
        <span className="console-command-prompt shrink-0 font-mono text-sm leading-none select-none" data-sent={flash ? "" : undefined} aria-hidden="true">
          &gt;
        </span>
        <input
          ref={input}
          id="terminal-console-input"
          type="text"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={onKeyDown}
          onPaste={onPaste}
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="send"
          aria-label="Console command"
          placeholder="Send a command to the process…"
          className="console-command-field min-w-0 flex-1 border-0! bg-transparent! px-0! py-1.5! font-mono text-[16px]! shadow-none! ring-0! outline-none! focus:border-0! focus:shadow-none! focus:ring-0! focus:outline-none! sm:text-[13px]!"
        />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            submit();
          }}
          disabled={!canSubmit}
          title="Send (Enter) · Clear input (Esc) · Clear output (Ctrl+L)"
          className="console-command-send inline-flex h-7 shrink-0 items-center gap-2 rounded px-2 text-xs font-medium transition-colors disabled:pointer-events-none disabled:opacity-40"
        >
          Send
          <span className="font-mono text-sm opacity-60" aria-hidden="true">
            ↵
          </span>
        </button>
      </div>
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

/** <x-terminal.mode-selector>: Shell (docker exec) or Console (docker attach), for a container that keeps stdin open. */
function ModeSelector({ mode, hasShell, onChange }: { mode: "shell" | "attach"; hasShell: boolean; onChange: (m: "shell" | "attach") => void }) {
  return (
    <div className="flex items-center rounded-md bg-white/[0.06] p-0.5 text-[11px] font-medium">
      {(
        [
          ["shell", "Shell"],
          ["attach", "Console"],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          disabled={value === "shell" && !hasShell}
          title={value === "shell" ? "docker exec" : "docker attach"}
          className={`rounded px-2 py-1 transition-colors disabled:opacity-40 ${mode === value ? "bg-white/[0.14] text-white" : "text-white/60 hover:text-white"}`}
          onClick={() => mode !== value && onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  );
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
  const [hasShell, setHasShell] = useState(true);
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
    setHasShell(i.hasShell);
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
        {data.containers.length > 1 ? (
          <div className="w-full shrink-0 sm:w-80">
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
        {mode === "attach" ? <div className="text-[12px] text-neutral-500">Console: you are attached to the container&apos;s main process. Leave with Ctrl-P, Ctrl-Q; the process keeps running.</div> : null}
        <div className="min-h-0 flex-1">
          {target === "default" ? (
            <Empty size="sm" title="Select a container" description="Choose a running container to open its terminal." iconName="browser-terminal" />
          ) : (
            <TerminalPanel
              key={`${target}#${session}`}
              teamId={me.team?.id ?? ""}
              issue={issue}
              onIssued={onIssued}
              toolbar={
                attachAvailable ? (
                  <ModeSelector
                    mode={mode ?? "shell"}
                    hasShell={hasShell}
                    onChange={(m) => {
                      setMode(m);
                      setSession((n) => n + 1);
                    }}
                  />
                ) : null
              }
            />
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

// ── /terminal ───────────────────────────────────────────────────────────────

/** What GET …/deploy/terminal answers (Terminal\Index::mount() and loadContainers()). */
interface GlobalTerminalData {
  servers: Array<{ uuid: string; name: string }>;
  containers: Array<{ value: string; name: string; server: string }>;
  errors: Array<{ server: string; name: string; error: string }>;
}

const GLOBAL_EMPTY = { title: "No terminal targets available", description: "Connect a reachable server and enable terminal access to start a session." };

/** The grouped, filterable list of servers and containers (the page's picker card and the session's switcher). */
function TargetList({ targets, query, multipleServers, onChoose, compact = false }: { targets: TerminalTarget[]; query: string; multipleServers: boolean; onChoose: (t: TerminalTarget) => void; compact?: boolean }) {
  const groups = terminalTargetGroups(targets, query);
  return (
    <div className={compact ? "terminal-target-list max-h-72 overflow-y-auto p-1" : "terminal-target-card-list"}>
      {groups.map((g) => (
        <section key={g.type} className="command-palette-section">
          <div className="terminal-target-group-label">
            <span>{g.label}</span>
            <span className="terminal-target-group-count">{g.targets.length}</span>
          </div>
          {g.targets.map((t) => (
            <button key={t.value} type="button" className="command-palette-item w-full cursor-pointer" onClick={() => onChoose(t)}>
              <span className="command-palette-item-name min-w-0 flex-1 truncate text-left">{compact ? t.label : t.name}</span>
              {!compact && multipleServers ? <span className="terminal-target-item-server">{t.server}</span> : null}
            </button>
          ))}
        </section>
      ))}
      {groups.length === 0 ? <div className="px-3 py-8 text-center text-[13px] text-neutral-500 dark:text-fg-dim">No matching targets</div> : null}
    </div>
  );
}

/** The session's target switcher in its header band. */
function TargetSwitcher({ label, targets, onChoose }: { label: string; targets: TerminalTarget[]; onChoose: (t: TerminalTarget) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);
  return (
    <div ref={box} className="relative flex min-w-0 items-center">
      <button type="button" className="terminal-session-target-trigger flex h-8 min-w-0 max-w-sm cursor-pointer items-center gap-2 rounded-md px-2.5 text-left text-xs font-medium text-white/70 transition-colors hover:bg-white/[0.08] hover:text-white" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label="Choose terminal target">
        <span className="min-w-0 truncate text-[11px] font-semibold text-white/80">{label}</span>
      </button>
      {open ? (
        <div className="terminal-target-picker absolute top-11 left-0 z-50 w-80 overflow-hidden rounded-lg border shadow-[var(--shadow-dropdown)]">
          <div className="border-b border-white/[0.08] p-1.5">
            <input value={query} onChange={(e) => setQuery(e.target.value)} type="search" placeholder="Filter targets…" aria-label="Filter terminal targets" className="h-7! w-full rounded-md! border-white/[0.08]! bg-white/[0.05]! py-0! px-2! text-[11px]! text-white! shadow-none!" />
          </div>
          <TargetList
            compact
            targets={targets}
            query={query}
            multipleServers
            onChoose={(t) => {
              setOpen(false);
              setQuery("");
              onChoose(t);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

function GlobalTerminalContent() {
  const { me } = useSignedIn();
  const base = `/v1/organizations/${me.team?.id ?? ""}/deploy/terminal`;
  const [data, setData] = useState<GlobalTerminalData | null>(null);
  const [target, setTarget] = useState<TerminalTarget | null>(null);
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"shell" | "attach" | null>(null);
  const [attachAvailable, setAttachAvailable] = useState(false);
  const [hasShell, setHasShell] = useState(true);
  const [session, setSession] = useState(0);
  useEffect(() => {
    document.title = "Terminal | Freeploy";
    void (async () => {
      const r = await getJson<GlobalTerminalData>(base);
      if (!r.data) {
        if (r.status === 404) window.location.replace("/");
        return;
      }
      setData(r.data);
    })();
  }, [base]);
  const value = target?.value ?? "default";
  const issue = useCallback(() => requestToken(base, { target: value, ...(mode ? { mode } : {}) }), [base, value, mode]);
  const onIssued = useCallback((i: Issued) => {
    setAttachAvailable(i.attachAvailable);
    setHasShell(i.hasShell);
    setMode(i.mode);
  }, []);
  const targets = data ? terminalTargets(data.servers, data.containers) : [];
  const choose = (t: TerminalTarget) => {
    setTarget(t);
    setMode(null);
    setAttachAvailable(false);
    setQuery("");
    setSession((n) => n + 1);
  };

  const header = (
    <header className="terminal-page-header shrink-0">
      <h1 className="text-[24px]! leading-7! font-semibold! tracking-tight!">Terminal</h1>
      <p className="mt-1 text-[13px] text-neutral-500 dark:text-fg-dim">Run commands on reachable servers and containers from the browser.</p>
    </header>
  );
  const errors = (data?.errors ?? []).map((e) => (
    <Callout key={e.server} type="warning" title="Could not load containers" className="mb-3">
      {e.name}: {e.error}
    </Callout>
  ));

  if (!target) {
    return (
      <div className="application-settings-form">
        {header}
        {errors}
        <SettingsSection
          className="terminal-target-card"
          title="Start a terminal session"
          flush
          actions={
            data && data.servers.length > 0 ? (
              <input value={query} onChange={(e) => setQuery(e.target.value)} type="search" placeholder="Filter targets" aria-label="Filter terminal targets" className="h-8! w-full rounded-lg! py-0! px-3! text-[12px]! shadow-none! sm:w-64" />
            ) : undefined
          }
        >
          {!data ? (
            <div className="flex min-h-40 items-center justify-center gap-2 text-[13px] text-neutral-500 dark:text-fg-dim">
              <span>Finding available servers and containers…</span>
            </div>
          ) : data.servers.length === 0 ? (
            <Empty title={GLOBAL_EMPTY.title} description={GLOBAL_EMPTY.description} iconName="browser-terminal" />
          ) : (
            <TargetList targets={targets} query={query} multipleServers={data.servers.length > 1} onChoose={choose} />
          )}
        </SettingsSection>
      </div>
    );
  }

  return (
    <div className="terminal-page application-settings-form">
      {header}
      {errors}
      <section className="terminal-page-console min-h-0 w-full flex-1 overflow-hidden">
        <TerminalPanel
          key={`${target.value}#${session}`}
          teamId={me.team?.id ?? ""}
          issue={issue}
          onIssued={onIssued}
          toolbar={
            <>
              <TargetSwitcher label={target.label} targets={targets} onChoose={choose} />
              {attachAvailable && target.type === "container" ? (
                <ModeSelector
                  mode={mode ?? "shell"}
                  hasShell={hasShell}
                  onChange={(m) => {
                    setMode(m);
                    setSession((n) => n + 1);
                  }}
                />
              ) : null}
            </>
          }
        />
      </section>
    </div>
  );
}

export function GlobalTerminalPage() {
  return (
    <Layout title="Terminal" href="/terminal" documentTitle="Terminal">
      <GlobalTerminalContent />
    </Layout>
  );
}
