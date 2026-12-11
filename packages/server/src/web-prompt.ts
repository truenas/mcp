/**
 * The page `new_nas` asks its questions on: an {@link EnrollIo} served over
 * HTTP on the loopback interface, so a password or API key goes from the
 * user's browser to this process and never through the MCP host or the model.
 * The page lives at a random path, answers only requests addressed to
 * 127.0.0.1 at its port, and shows one question at a time under what was
 * written so far.
 */

import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AskOptions, EnrollIo } from '@/enrollment';

/** The user pressed Cancel on the page, or it was left unanswered past its deadline. */
export class PromptClosedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'PromptClosedError';
  }
}

export interface WebPrompt extends EnrollIo {
  /** Where the page is; the path is the only secret guarding it. */
  readonly url: string;
  /** Ends the questions: the page shows what was written and `message`. */
  finish(message: string): void;
  /** Fails the question waiting, and every later one, with `reason`. */
  abort(reason: string): void;
  /** Stops serving once the finished page has been shown, or after `graceMs`. */
  close(): void;
}

/** A short warning shown under the title, above every question. */
export interface WebPromptNotice {
  text: string;
  /** Opens in a new tab, so the page and its answers stay put. */
  link?: { href: string; label: string };
}

export interface WebPromptOptions {
  title: string;
  notice?: WebPromptNotice;
  /** How long the page waits for all its answers, default 10 minutes. */
  timeoutMs?: number;
  /** How long a finished page stays up to be shown, default 30s. */
  graceMs?: number;
}

type Question =
  | { kind: 'ask'; label: string; secret: boolean; def?: string; placeholder?: string }
  | { kind: 'confirm'; label: string; def: boolean };

interface Pending {
  step: number;
  question: Question;
  resolve(answer: string): void;
  reject(error: Error): void;
}

/** The largest form the page accepts; an answer is a line of text. */
const MAX_BODY = 16 * 1024;

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

const HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  // Not no-referrer, under which a browser posts the form with `Origin: null`.
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
};

const STYLE =
  'body{font-family:system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem}' +
  'pre{white-space:pre-wrap;background:#f4f4f4;padding:1rem}input[type=text],input[type=password]' +
  '{width:100%;padding:.4rem;margin:.5rem 0}button{margin:.5rem .5rem 0 0;padding:.4rem 1rem}' +
  '.notice{border-left:4px solid #c60;background:#fff4e5;padding:.6rem 1rem}';

function noticeHtml(notice: WebPromptNotice | undefined): string {
  if (notice === undefined) {
    return '';
  }
  const link =
    notice.link === undefined
      ? ''
      : ` <a href="${escapeHtml(notice.link.href)}" target="_blank" rel="noopener noreferrer">` +
        `${escapeHtml(notice.link.label)}</a>`;
  return `<p class="notice">${escapeHtml(notice.text)}${link}</p>`;
}

function formFor(question: Question, step: number): string {
  const hidden = `<input type="hidden" name="step" value="${step}">`;
  const cancel = '<button name="action" value="cancel" formnovalidate>Cancel</button>';
  const label = escapeHtml(question.label.trim());
  if (question.kind === 'confirm') {
    const [first, second] = question.def ? ['yes', 'no'] : ['no', 'yes'];
    return (
      `<form method="post">${hidden}<p><b>${label}</b></p>` +
      `<button name="answer" value="${first}" autofocus>${first === 'yes' ? 'Yes' : 'No'}</button>` +
      `<button name="answer" value="${second}">${second === 'yes' ? 'Yes' : 'No'}</button>${cancel}</form>`
    );
  }
  const type = question.secret ? 'password' : 'text';
  const value = question.def !== undefined && !question.secret ? ` value="${escapeHtml(question.def)}"` : '';
  const hint = question.placeholder !== undefined ? ` placeholder="${escapeHtml(question.placeholder)}"` : '';
  return (
    `<form method="post">${hidden}<label><b>${label}</b>` +
    `<input type="${type}" name="answer"${value}${hint} autocomplete="off" autofocus></label>` +
    `<button name="action" value="answer">Continue</button>${cancel}</form>`
  );
}

/** Reads a urlencoded body, refusing one larger than {@link MAX_BODY}. */
function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolve, reject) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      body += chunk;
      if (body.length > MAX_BODY) {
        reject(new Error('form too large'));
        request.destroy();
      }
    });
    request.on('end', () => resolve(new URLSearchParams(body)));
    request.on('error', reject);
  });
}

/** Starts serving the page; its questions wait until the user opens it. */
export async function openWebPrompt(options: WebPromptOptions): Promise<WebPrompt> {
  const path = `/${randomBytes(24).toString('hex')}`;
  let transcript = '';
  let pending: Pending | undefined;
  let step = 0;
  let closed: Error | undefined;
  let finished: string | undefined;
  let shown = false;
  let stopping = false;
  // Set once listening: `127.0.0.1:<port>`, the only Host the page answers.
  let host = '';

  const fail = (error: Error): void => {
    closed ??= error;
    pending?.reject(closed);
    pending = undefined;
  };

  const render = (): string => {
    const body =
      finished !== undefined
        ? `<p><b>${escapeHtml(finished)}</b></p><p>You can close this page.</p>`
        : closed !== undefined
          ? `<p><b>${escapeHtml(closed.message)}</b></p><p>You can close this page.</p>`
          : pending !== undefined
            ? formFor(pending.question, pending.step)
            : '<meta http-equiv="refresh" content="1"><p>Working…</p>';
    return (
      `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(options.title)}</title>` +
      `<style>${STYLE}</style></head><body><h1>${escapeHtml(options.title)}</h1>${noticeHtml(options.notice)}` +
      (transcript === '' ? '' : `<pre>${escapeHtml(transcript)}</pre>`) +
      `${body}</body></html>`
    );
  };

  const answer = (form: URLSearchParams): void => {
    if (pending === undefined || form.get('step') !== String(pending.step)) {
      return;
    }
    if (form.get('action') === 'cancel') {
      fail(new PromptClosedError('Cancelled on the page; nothing was added.'));
      return;
    }
    const { resolve } = pending;
    pending = undefined;
    resolve(form.get('answer') ?? '');
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const origin = request.headers.origin;
    if (
      request.url !== path ||
      request.headers.host !== host ||
      (origin !== undefined && origin !== `http://${host}`)
    ) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'POST') {
      answer(await readForm(request));
      response.writeHead(303, { Location: path, 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (request.method !== 'GET') {
      response.writeHead(405).end();
      return;
    }
    const last = finished !== undefined || closed !== undefined;
    shown ||= last;
    response.writeHead(200, last ? { ...HEADERS, Connection: 'close' } : HEADERS).end(render());
    if (shown && stopping) {
      server.close();
    }
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) response.writeHead(400);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  server.unref();
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const deadline = setTimeout(
    () => fail(new PromptClosedError('The page was not completed in time; nothing was added.')),
    options.timeoutMs ?? 10 * 60 * 1000,
  );
  deadline.unref();

  const question = (asked: Question): Promise<string> => {
    if (closed !== undefined) {
      return Promise.reject(closed);
    }
    return new Promise((resolve, reject) => {
      pending = { step: ++step, question: asked, resolve, reject };
    });
  };

  const ask = async (label: string, opts: AskOptions = {}): Promise<string> => {
    const secret = opts.secret === true;
    for (;;) {
      const raw = (
        await question({
          kind: 'ask',
          label,
          secret,
          ...(opts.def !== undefined ? { def: opts.def } : {}),
          ...(opts.placeholder !== undefined ? { placeholder: opts.placeholder } : {}),
        })
      ).trim();
      const value = raw === '' && opts.def !== undefined ? opts.def : raw;
      if (value === '' && opts.required !== false) {
        transcript += '  A value is required\n';
        continue;
      }
      const problem = value === '' ? undefined : opts.validate?.(value);
      if (problem !== undefined) {
        transcript += `  ${problem}\n`;
        continue;
      }
      transcript += `${label.trimEnd()}: ${secret ? '********' : value}\n`;
      return value;
    }
  };

  const confirm = async (label: string, def: boolean): Promise<boolean> => {
    const value = (await question({ kind: 'confirm', label, def })) === 'yes';
    transcript += `${label.trimEnd()} ${value ? 'Yes' : 'No'}\n`;
    return value;
  };

  return {
    url: `http://${host}${path}`,
    write: (text) => {
      transcript += text;
    },
    ask,
    confirm,
    abort: (reason) => fail(new PromptClosedError(reason)),
    finish: (message) => {
      finished = message;
      clearTimeout(deadline);
    },
    close: () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(deadline);
      fail(new PromptClosedError('The page was closed; nothing was added.'));
      // Stops taking connections; one open finishes its request, and the
      // finished page closes its own.
      if (shown) {
        server.close();
        return;
      }
      setTimeout(() => server.close(), options.graceMs ?? 30_000).unref();
    },
  };
}
