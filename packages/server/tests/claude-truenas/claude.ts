import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, beforeEach, expect } from 'vitest';
import { claudeCode } from '../hosts/adapters';
import {
  elicitationAnswers,
  hostEnv,
  readTrace,
  until,
  type FixturePaths,
} from '../hosts/harness';
import { openTui, press, submit, type Tui } from '../hosts/tui';
import { readTarget, type TrueNasTarget } from '../truenas/environment';
import { distCli, SYSTEM, writeConfig } from '../truenas/session';
import {
  answerTo,
  callBeforeElicitation,
  firstTokenLeak,
  haikuCost,
  parseTranscript,
  toolAnswers,
  usageOf,
  userContent,
  type ToolCall,
} from './transcript';

/**
 * Tier 5's driver: Claude Code's interactive interface, through tier 3's
 * adapter and PTY (tests/hosts/), as the MCP host of the built dist/cli.js
 * against the tier-4 system, with the server's default config, so
 * `requireElicitation` is unset and a plan is approved in Claude Code's own
 * approval dialog. The suite presses the key a person would, after checking
 * the `tools/call` the model made in our trace.
 */

/** The budget for Claude Code to connect the server and list its tools. */
const TO_LIST_MS = 120_000;
/** The budget for the model to reach the call and the server to plan it. */
const TO_PLAN_MS = 300_000;
/** The server's own wait for an answer (src/gate.ts) is five minutes; the
 * call then also runs the job (packages/base/CLAUDE.md, Jobs and watches). */
const TO_ANSWER_MS = 420_000;
/** How often, and how long apart, the dialog's keys are sent again while
 * Claude Code has not answered: a key that lands as the dialog is still
 * mounting is dropped, and the gate would then wait out its five minutes. */
const KEY_ATTEMPTS = 5;
const KEY_RETRY_MS = 5_000;

/**
 * Claude Code's documented default for an MCP tool call is about 28 hours,
 * but one approved call holds the person's answer and the job, so the suite
 * states its own: ten minutes, over the gate's five and any watch.
 */
const MCP_TOOL_TIMEOUT_MS = '600000';

/**
 * The host's environment: tier 3's, without the suite's `TN_*` variables
 * (the API key reaches the server only through its config file) and without
 * the TLS override the suite's own client sets for a self-signed system:
 * the server accepts that system's certificate from its own `allowSelfSigned`.
 *
 * Tool search is off: with the server's full catalog Claude Code defers MCP
 * schemas behind its ToolSearch tool, and Haiku then loaded the allowed
 * tool's schema but described the call instead of making it, so the server
 * never planned it (truenas/mcp#3). `--allowedTools` skips the prompt only;
 * it does not shrink the list that triggers the deferral.
 */
function claudeEnv(): Record<string, string> {
  const env = Object.fromEntries(
    Object.entries(hostEnv()).filter(([key]) => !key.startsWith('TN_') && key !== 'NODE_TLS_REJECT_UNAUTHORIZED'),
  );
  return { ...env, MCP_TOOL_TIMEOUT: MCP_TOOL_TIMEOUT_MS, ENABLE_TOOL_SEARCH: 'false' };
}

/**
 * Claude Code's built-in tools are off, so the server's tools are the only
 * ones the model has: Haiku ran `jq` through Bash before a call and stopped
 * at Bash's own approval prompt, so the server never planned it
 * (truenas/mcp#7). `--allowedTools` only skips prompts; it removes nothing.
 */
const NO_BUILT_IN_TOOLS = ['--tools', ''];

/**
 * Whether the server has answered Claude Code's `tools/list`. Without tool
 * search, a prompt sent before then reaches a model with no truenas tools,
 * and it says so instead of calling one (truenas/mcp#3).
 */
function toolsListed(tracePath: string): boolean {
  const frames = readTrace(tracePath);
  const lists = frames.filter((f) => f.dir === 'recv' && f.message.method === 'tools/list').map((f) => f.message.id);
  return frames.some((f) => f.dir === 'send' && f.message.result !== undefined && lists.includes(f.message.id));
}

export interface ClaudeSession {
  tui: Tui;
  tracePath: string;
  auditPath: string;
  configPath: string;
  startedAt: number;
  /** The call the model made, which the server planned and asks about. */
  call: ToolCall;
  /** The elicitation's message: the plan as the person is shown it. */
  plan: string;
  /** The elicitation's params: a URL-mode one's `url` is the page it asks the person to open. */
  elicitation: Record<string, unknown>;
}

/**
 * Starts Claude Code on `dir` with only `tools` allowed and the server's
 * config from `writeServerConfig`, types `prompt`, and waits for the server's
 * first elicitation in the call the prompt names.
 */
async function startClaude(options: {
  dir: string;
  writeServerConfig: (configPath: string, auditPath: string) => void;
  tools: string[];
  prompt: string;
  onSpawn: (pty: IPty) => void;
}): Promise<ClaudeSession> {
  const { dir } = options;
  const configPath = join(dir, 'config.json');
  const fixture: FixturePaths = {
    mcpConfigPath: join(dir, 'mcp.json'),
    tracePath: join(dir, 'trace.jsonl'),
    auditPath: join(dir, 'audit.jsonl'),
    serverCommand: '',
  };
  options.writeServerConfig(configPath, fixture.auditPath);
  const args = [distCli, '--config', configPath, '--trace', fixture.tracePath];
  writeFileSync(
    fixture.mcpConfigPath,
    JSON.stringify({ mcpServers: { truenas: { command: process.execPath, args } } }),
  );
  const allowed = options.tools.map((tool) => `mcp__truenas__${tool}`).join(',');
  const argv = [...(claudeCode.interactiveArgs?.(fixture, allowed) ?? []), ...NO_BUILT_IN_TOOLS];
  const ready = claudeCode.readyPattern ?? /$^/;
  const startedAt = Date.now();
  const tui = await openTui(claudeCode, argv, ready, dir, options.onSpawn, claudeEnv());
  await until(() => toolsListed(fixture.tracePath), TO_LIST_MS);
  expect(toolsListed(fixture.tracePath), `Claude Code never listed the server's tools\n${tui.screenText()}`).toBe(true);
  await submit(tui.pty, options.prompt);

  const elicited = (): boolean =>
    readTrace(fixture.tracePath).some((f) => f.dir === 'send' && f.message.method === 'elicitation/create');
  await until(elicited, TO_PLAN_MS);
  expect(elicited(), `the server never asked the person anything\n${tui.screenText()}`).toBe(true);
  const frames = readTrace(fixture.tracePath);
  const call = callBeforeElicitation(frames);
  expect(call, 'the trace has no tools/call before the elicitation').toBeDefined();
  const elicitation = frames.find((f) => f.dir === 'send' && f.message.method === 'elicitation/create')?.message
    .params ?? {};
  return {
    tui,
    tracePath: fixture.tracePath,
    auditPath: fixture.auditPath,
    configPath,
    startedAt,
    call: call as ToolCall,
    plan: String(elicitation['message'] ?? ''),
    elicitation,
  };
}

/**
 * Starts Claude Code with the tier-4 system as the config's one system, and
 * waits for the server to ask for approval of the call `prompt` names.
 */
export async function askClaude(options: {
  dir: string;
  target: TrueNasTarget;
  tools: string[];
  prompt: string;
  onSpawn: (pty: IPty) => void;
}): Promise<ClaudeSession> {
  const { target, ...rest } = options;
  const session = await startClaude({
    ...rest,
    writeServerConfig: (configPath, auditPath) => writeConfig(configPath, target, auditPath),
  });
  expect(session.plan).toContain(`Target systems: ${SYSTEM}`);
  return session;
}

/**
 * Moves the approval dialog's focus to Accept. The focus key toggles between
 * the two buttons and releases differ in which they focus first, so the row
 * on screen is read before each press, and a retry never toggles it away.
 */
async function focusAccept(tui: Tui): Promise<void> {
  const focus = claudeCode.acceptFocus;
  if (focus === undefined) {
    return;
  }
  const focused = (): boolean => {
    const rows = tui.screenText().split('\n').filter((line) => focus.row.test(line));
    return focus.focused.test(rows[rows.length - 1] ?? '');
  };
  for (let attempt = 0; attempt < KEY_ATTEMPTS && !focused(); attempt++) {
    await press(tui.pty, [focus.key]);
    await until(focused, KEY_RETRY_MS);
  }
  expect(focused(), `Claude Code's approval dialog never focused Accept\n${tui.screenText()}`).toBe(true);
}

/**
 * Waits for Claude Code's approval dialog, answers it with the adapter's keys,
 * and waits for the server's answer to the call. Returns that answer's text,
 * which is what the model is given back, and how long the call took from the
 * keypress.
 */
export async function answer(
  session: ClaudeSession,
  action: 'accept' | 'decline',
): Promise<{ text: string; afterAnswerMs: number }> {
  const pattern = claudeCode.approvalPattern ?? /$^/;
  const shown = (): boolean => pattern.test(session.tui.screenText());
  await until(shown, 120_000);
  expect(shown(), `Claude Code never showed its approval dialog\n${session.tui.screenText()}`).toBe(true);
  const keys = action === 'accept' ? claudeCode.acceptKeys : claudeCode.declineKeys;
  const pressedAt = Date.now();
  const answered = (): string | undefined => answerTo(readTrace(session.tracePath), session.call.id);
  const replied = (): boolean =>
    elicitationAnswers(readTrace(session.tracePath)).length > 0 || answered() !== undefined;
  for (let attempt = 0; attempt < KEY_ATTEMPTS && !replied(); attempt++) {
    if (action === 'accept') {
      await focusAccept(session.tui);
    }
    await press(session.tui.pty, keys ?? []);
    await until(replied, KEY_RETRY_MS);
  }

  await until(() => answered() !== undefined, TO_ANSWER_MS);
  const text = answered();
  expect(text, `the server never answered the call\n${session.tui.screenText()}`).toBeDefined();
  const frames = readTrace(session.tracePath);
  const answers = elicitationAnswers(frames);
  // Esc may answer `decline` or `cancel`; tier 3 asserts the same.
  expect(answers, `Claude Code never answered the elicitation\n${session.tui.screenText()}`).toHaveLength(1);
  if (action === 'accept') {
    expect(answers).toEqual(['accept']);
  } else {
    expect(answers).not.toContain('accept');
  }
  return { text: text ?? '', afterAnswerMs: Date.now() - pressedAt };
}

/**
 * Claude Code's URL prompt, titled `MCP server “truenas” wants to open a URL`.
 * Its buttons read `Accept  Decline`, or `Open in browser  I'm done, continue
 * Decline` where it has the person say when the page is done; `❯` marks the
 * focused one. Right moves the focus on, wrapping, in both.
 */
const URL_PROMPT = /wants to open a URL/;
const URL_BUTTONS = /(?:Accept|I'm done, continue) +(?:❯ )?Decline/;
const URL_ACCEPT_FOCUSED = /❯ (?:Accept|I'm done, continue) +Decline/;
const RIGHT = '\x1b[C';

/**
 * Waits for the URL prompt of the session's elicitation and accepts it, as a
 * person would before opening the page, and checks that Claude Code answered
 * `accept`. Claude Code may also try to open a browser, which a runner lacks.
 */
export async function acceptUrl(session: ClaudeSession): Promise<void> {
  const { tui } = session;
  const shown = (): boolean => URL_PROMPT.test(tui.screenText());
  await until(shown, 120_000);
  expect(shown(), `Claude Code never showed its URL prompt\n${tui.screenText()}`).toBe(true);
  const focused = (): boolean => {
    const rows = tui.screenText().split('\n').filter((line) => URL_BUTTONS.test(line));
    return URL_ACCEPT_FOCUSED.test(rows[rows.length - 1] ?? '');
  };
  const replied = (): boolean => elicitationAnswers(readTrace(session.tracePath)).length > 0;
  for (let attempt = 0; attempt < KEY_ATTEMPTS && !replied(); attempt++) {
    // Up to two moves: from Decline, Right may pass Open in browser first.
    for (let move = 0; move < 2 && !focused(); move++) {
      await press(tui.pty, [RIGHT]);
      await until(focused, KEY_RETRY_MS);
    }
    await press(tui.pty, ['\r']);
    await until(replied, KEY_RETRY_MS);
  }
  expect(elicitationAnswers(readTrace(session.tracePath)), tui.screenText()).toEqual(['accept']);
}

/**
 * Registers, in the calling describe, a fresh directory for each test's
 * session and the end of that session after it. `ask` starts one with the
 * tier-4 system as its one target (`askClaude`); `start` starts one with
 * `config` as the server's config file, written mode 0600.
 */
export function useClaude(): {
  ask(tools: string[], prompt: string): Promise<ClaudeSession>;
  start(tools: string[], prompt: string, config: Record<string, unknown>): Promise<ClaudeSession>;
} {
  let dir: string | undefined;
  let child: IPty | undefined;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'tnmcp-tier5-'));
  });
  afterEach(() => {
    child?.kill();
    child = undefined;
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const onSpawn = (pty: IPty): void => {
    child = pty;
  };
  return {
    ask(tools, prompt) {
      const read = readTarget();
      if (!('target' in read) || dir === undefined) {
        throw new Error('unreachable: the describe skips without a target, and beforeEach made the directory');
      }
      return askClaude({ dir, target: read.target, tools, prompt, onSpawn });
    },
    start(tools, prompt, config) {
      if (dir === undefined) {
        throw new Error('unreachable: beforeEach made the directory');
      }
      const writeServerConfig = (configPath: string): void =>
        writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
      return startClaude({ dir, writeServerConfig, tools, prompt, onSpawn });
    },
  };
}

const projects = join(process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'projects');

/**
 * Claude Code's transcript of this session: the JSONL under its config's
 * `projects/` written since the session started, by a session run in the
 * session's directory. Empty where there is none yet.
 */
function transcriptFiles(session: ClaudeSession): string[] {
  const cwd = `"cwd":${JSON.stringify(session.tui.cwd)}`;
  const files = existsSync(projects)
    ? readdirSync(projects, { recursive: true, encoding: 'utf8' })
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => join(projects, name))
        .filter((path) => statSync(path).mtimeMs >= session.startedAt)
    : [];
  return files.map((path) => readFileSync(path, 'utf8')).filter((text) => text.includes(cwd));
}

function transcriptOf(session: ClaudeSession): Record<string, unknown>[] {
  return transcriptFiles(session).flatMap(parseTranscript);
}

/**
 * Waits for the session's transcript to hold `text`, which a tool's answer
 * puts there, so a transcript not yet written cannot pass a check for what it
 * lacks. Returns the transcript's raw text.
 */
export async function transcriptHolding(session: ClaudeSession, text: string): Promise<string> {
  const raw = (): string => transcriptFiles(session).join('\n');
  await until(() => raw().includes(text), 60_000);
  expect(raw().includes(text), `no transcript under ${projects} from ${session.tui.cwd} holds: ${text}`).toBe(true);
  return raw();
}

/** Prints the session's time and tokens, and what they cost at Haiku's list prices, which is how a run records them. */
export function recordUsage(session: ClaudeSession, title: string): void {
  const usage = usageOf(transcriptOf(session));
  const seconds = Math.round((Date.now() - session.startedAt) / 1000);
  console.log(
    `tier 5: ${title}: ${seconds}s; tokens in ${usage.input}, out ${usage.output}, cache write ` +
      `${usage.cacheWrite}, cache read ${usage.cacheRead}; about $${haikuCost(usage).toFixed(4)} at Haiku 4.5 prices`,
  );
}

/**
 * Checks that no confirmation token reached the model: none in any
 * `tools/call` answer in the trace, nor in any tool result in Claude Code's
 * transcript, once the transcript holds the answer to the session's call,
 * so a transcript not yet written or in another shape cannot pass. Then
 * prints the session's time and tokens, and what they cost at Haiku's list
 * prices, which is how a run records them.
 */
export async function expectNoTokenAndRecord(session: ClaudeSession, title: string): Promise<void> {
  const frames = readTrace(session.tracePath);
  const answers = toolAnswers(frames);
  expect(answers.length).toBeGreaterThan(0);
  expect(firstTokenLeak(answers)).toBeNull();
  const firstLine = (answerTo(frames, session.call.id) ?? '').split('\n')[0] ?? '';
  expect(firstLine).not.toBe('');
  const holdsAnswer = (): boolean => userContent(transcriptOf(session)).some((text) => text.includes(firstLine));
  await until(holdsAnswer, 60_000);
  expect(
    holdsAnswer(),
    `no transcript under ${projects} from ${session.tui.cwd} holds the call's answer: ${firstLine}`,
  ).toBe(true);
  expect(firstTokenLeak(userContent(transcriptOf(session)))).toBeNull();
  recordUsage(session, title);
}
