import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useEffect, useRef, useState } from 'react';

const TUI_WORKDIR = '/home/rollingtherock/dev/ttyd-feature';
const TUI_BOOT_COMMAND = `cd ${TUI_WORKDIR} && go run ./cmd/tui`;

type EmbeddedTuiTerminalProps = {
  defaultHost?: string;
  bootCommand?: string;
  workingDirectory?: string;
  afterBootInput?: string;
  bootDelayMs?: number;
};

type LocalTerminalInfo = {
  id?: string;
  shell?: {
    label?: string;
    path?: string;
  };
  cwd?: string;
  cols?: number;
  rows?: number;
  running?: boolean;
};

type CreateLocalTerminalResponse = {
  sessionId: string;
  info: LocalTerminalInfo;
};

type LocalTerminalDataEvent = {
  sessionId: string;
  data: number[];
};

type LocalTerminalClosedEvent = {
  sessionId: string;
  exitCode?: number | null;
};

function encodeInput(input: string): number[] {
  return Array.from(new TextEncoder().encode(input));
}

export function EmbeddedTuiTerminal({
  defaultHost,
  bootCommand = TUI_BOOT_COMMAND,
  workingDirectory = TUI_WORKDIR,
  afterBootInput,
  bootDelayMs = 900,
}: EmbeddedTuiTerminalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const bootedRef = useRef(false);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const [status, setStatus] = useState<'booting' | 'running' | 'closed' | 'error'>('booting');
  const [error, setError] = useState<string>('');
  const [shellLabel, setShellLabel] = useState<string>('local PTY');
  const hostLabel = defaultHost?.trim() || 'localhost';

  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return undefined;
    }

    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", "SF Mono", monospace',
      fontSize: 13,
      theme: {
        background: '#050506',
        foreground: '#f4f4f5',
        cursor: '#ea580c',
        black: '#09090b',
        red: '#ef4444',
        green: '#22c55e',
        yellow: '#eab308',
        blue: '#58a6ff',
        magenta: '#c084fc',
        cyan: '#22d3ee',
        white: '#f4f4f5',
        brightBlack: '#52525b',
        brightRed: '#fb7185',
        brightGreen: '#4ade80',
        brightYellow: '#facc15',
        brightBlue: '#60a5fa',
        brightMagenta: '#d8b4fe',
        brightCyan: '#67e8f9',
        brightWhite: '#fafafa',
      },
      scrollback: 10000,
      allowTransparency: false,
      convertEol: true,
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(container);
    fitAddon.fit();
    terminal.focus();
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;

    let disposed = false;
    let dataUnlisten: (() => void) | null = null;
    let closeUnlisten: (() => void) | null = null;
    let onDataDisposable: { dispose: () => void } | null = null;

    const syncResize = async () => {
      if (!sessionIdRef.current || !terminalRef.current || !fitAddonRef.current) {
        return;
      }

      fitAddonRef.current.fit();
      const cols = terminalRef.current.cols;
      const rows = terminalRef.current.rows;
      if (cols > 0 && rows > 0) {
        try {
          await invoke('local_resize_terminal', {
            sessionId: sessionIdRef.current,
            cols,
            rows,
          });
        } catch {
          // Ignore resize jitter during early startup.
        }
      }
    };

    resizeObserverRef.current = new ResizeObserver(() => {
      void syncResize();
    });
    resizeObserverRef.current.observe(container);

    const bootstrap = async () => {
      try {
        const response = await invoke<CreateLocalTerminalResponse>('local_create_terminal', {
          request: {
            cwd: workingDirectory,
            cols: terminal.cols,
            rows: terminal.rows,
            loadProfile: true,
          },
        });

        if (disposed) {
          await invoke('local_close_terminal', { sessionId: response.sessionId }).catch(() => undefined);
          return;
        }

        sessionIdRef.current = response.sessionId;
        setShellLabel(response.info.shell?.label ?? 'local PTY');

        dataUnlisten = await listen<LocalTerminalDataEvent>(`local-terminal-data:${response.sessionId}`, (event) => {
          if (!disposed) {
            terminal.write(new Uint8Array(event.payload.data));
          }
        });

        closeUnlisten = await listen<LocalTerminalClosedEvent>(`local-terminal-closed:${response.sessionId}`, (event) => {
          if (disposed) {
            return;
          }
          setStatus('closed');
          terminal.writeln(`\r\n[osagent-tui exited${event.payload.exitCode != null ? ` with code ${event.payload.exitCode}` : ''}]`);
        });

        onDataDisposable = terminal.onData((data) => {
          if (!sessionIdRef.current) {
            return;
          }
          void invoke('local_write_terminal', {
            sessionId: sessionIdRef.current,
            data: encodeInput(data),
          }).catch((caught) => {
            if (!disposed) {
              setStatus('error');
              setError(caught instanceof Error ? caught.message : String(caught));
            }
          });
        });

        if (!bootedRef.current) {
          bootedRef.current = true;
          await invoke('local_write_terminal', {
            sessionId: response.sessionId,
            data: encodeInput(`${bootCommand}\n`),
          });

          if (afterBootInput) {
            window.setTimeout(() => {
              if (disposed || !sessionIdRef.current) {
                return;
              }
              void invoke('local_write_terminal', {
                sessionId: sessionIdRef.current,
                data: encodeInput(afterBootInput),
              }).catch(() => undefined);
            }, bootDelayMs);
          }
        }

        setStatus('running');
        setError('');
        await syncResize();
      } catch (caught) {
        if (!disposed) {
          setStatus('error');
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    };

    void bootstrap();

    return () => {
      disposed = true;
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      onDataDisposable?.dispose();
      dataUnlisten?.();
      closeUnlisten?.();
      const sessionId = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sessionId) {
        void invoke('local_close_terminal', { sessionId }).catch(() => undefined);
      }
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
    };
  }, []);

  return (
    <div className="relative h-full min-h-0 overflow-hidden bg-[#050506]">
      <div className="h-full w-full" ref={containerRef} />
      <div className="pointer-events-none absolute left-4 top-4 rounded-md border border-[#2e2e33] bg-[#111114]/85 px-3 py-1.5 text-xs text-[#a1a1aa] backdrop-blur-sm">
        Host: <span className="text-[#f4f4f5]">{hostLabel}</span>
      </div>
      {status !== 'running' ? (
        <div className="pointer-events-none absolute inset-x-6 top-14 rounded-xl border border-[#2e2e33] bg-[#111114]/90 px-4 py-3 text-sm text-[#a1a1aa] backdrop-blur-sm">
          {status === 'error' ? error || 'Failed to launch osagent TUI' : `Starting ${shellLabel}…`}
        </div>
      ) : null}
    </div>
  );
}
