import { realpathSync } from 'node:fs';
import { Terminal } from '@xterm/headless';
import { spawn as ptySpawn, type IPty } from 'node-pty';
import { expect } from 'vitest';
import type { HostAdapter } from './adapters';
import { hostEnv, until } from './harness';

/**
 * A host's interactive interface in a real PTY, rendered by a real terminal
 * emulator, as tier 3's interactive.spec.ts and tier 5 drive it. Hosts render
 * first-run dialogs before the input box exists, so `openTui` runs the
 * adapter's prepareWorkspace, answers any startupDialogs, then waits for its
 * readyPattern before it returns.
 */

const COLS = 120;
const ROWS = 40;

export interface Tui {
  pty: IPty;
  /** The directory the host runs in, as it records it. */
  cwd: string;
  /** The whole screen buffer, scrollback included, as text. */
  screenText(): string;
}

export async function openTui(
  adapter: HostAdapter,
  argv: string[],
  ready: RegExp,
  dir: string,
  onSpawn: (pty: IPty) => void,
  baseEnv: Record<string, string> = hostEnv(),
): Promise<Tui> {
  const env = { ...baseEnv, ...adapter.env };
  // prepareWorkspace may return a different cwd than `dir` — Claude records
  // trust against the realpath, and the process has to be started there.
  const cwd = adapter.prepareWorkspace?.(dir, env) ?? realpathSync(dir);
  const term = new Terminal({ cols: COLS, rows: ROWS, allowProposedApi: true });
  const pty = ptySpawn(adapter.command, argv, {
    name: 'xterm-256color',
    cols: COLS,
    rows: ROWS,
    cwd,
    env,
  });
  onSpawn(pty);
  pty.onData((data) => term.write(data));

  const screenText = (): string => {
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let i = 0; i < buffer.length; i++) {
      lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    }
    return lines.join('\n');
  };

  // Reach the input box, answering first-run dialogs if they appear.
  const answered = new Set<RegExp>();
  await until(() => {
    const screen = screenText();
    for (const dialog of adapter.startupDialogs ?? []) {
      if (!answered.has(dialog.pattern) && dialog.pattern.test(screen)) {
        pty.write(dialog.response);
        answered.add(dialog.pattern);
      }
    }
    return ready.test(screen);
  }, 120_000);
  expect(screenText(), 'TUI never became ready').toMatch(ready);
  return { pty, cwd, screenText };
}

/** Types one prompt and submits it; the brief pause keeps the Enter from
 * being treated as part of a paste. */
export async function submit(pty: IPty, prompt: string): Promise<void> {
  pty.write(prompt);
  await new Promise((resolve) => setTimeout(resolve, 1000));
  pty.write('\r');
}

/** Sends keystrokes in order, 300 ms apart. */
export async function press(pty: IPty, keys: string[]): Promise<void> {
  for (const key of keys) {
    pty.write(key);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}
