import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { post, view, walk } from '../tests/helpers/web-page';
import { PromptClosedError, openWebPrompt, type WebPrompt } from '@/web-prompt';

let prompt: WebPrompt | undefined;

afterEach(() => {
  prompt?.close();
  prompt = undefined;
});

async function open(timeoutMs?: number): Promise<WebPrompt> {
  prompt = await openWebPrompt({ title: 'Test <page>', graceMs: 0, ...(timeoutMs !== undefined ? { timeoutMs } : {}) });
  return prompt;
}

/** A raw request, so the Host and Origin headers can be anything. */
function raw(url: string, headers: Record<string, string>, method = 'GET'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('openWebPrompt', () => {
  it('serves on the loopback interface at a random path', async () => {
    const page = await open();
    expect(page.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
    const other = await openWebPrompt({ title: 't', graceMs: 0 });
    expect(other.url).not.toBe(page.url);
    other.close();
    const headers = (await fetch(page.url)).headers;
    expect(headers.get('cache-control')).toBe('no-store');
    // A browser sends the page's own origin with the form only under a policy that sends one.
    expect(headers.get('referrer-policy')).toBe('same-origin');
    expect((await fetch(`${new URL(page.url).origin}/`)).status).toBe(404);
  });

  it('refuses a request addressed to another host, from another origin, or of another method', async () => {
    const page = await open();
    expect(await raw(page.url, { Host: `localhost:${new URL(page.url).port}` })).toBe(404);
    expect(await raw(page.url, { Origin: 'http://evil.example' }, 'POST')).toBe(404);
    expect(await raw(page.url, {}, 'PUT')).toBe(405);
    expect(await raw(page.url, { Origin: new URL(page.url).origin })).toBe(200);
    expect(await raw(page.url, { Origin: new URL(page.url).origin }, 'POST')).toBe(303);
  });

  it('asks one question at a time, with defaults, validation and a masked secret', async () => {
    const page = await open();
    page.write('Some <context>\n');
    const answers = (async () => [
      await page.ask('  Name', { def: 'nas', validate: (v) => (v === 'all' ? 'reserved' : undefined) }),
      await page.ask('  Key', { secret: true }),
      await page.ask('  Note', { required: false }),
      await page.confirm('  Pin it?', true),
      await page.confirm('  Again?', false),
    ])();
    const walking = walk(page.url, [
      [/Name/, 'all'],
      [/Name/, ''],
      [/Key/, ''],
      [/Key/, 'SECRET-1'],
      [/Note/, ''],
      [/Pin it\?/, 'yes'],
      [/Again\?/, 'no'],
    ]);
    expect(await answers).toEqual(['nas', 'SECRET-1', '', true, false]);
    page.finish('end');
    const last = await walking;
    expect(last.done).toBe(true);
    expect(last.html).toContain('Some <context>');
    expect(last.html).toContain('  reserved');
    expect(last.html).toContain('A value is required');
    expect(last.html).toContain('Name: nas');
    expect(last.html).toContain('Key: ********');
    expect(last.html).toContain('Pin it? Yes');
    expect(last.html).toContain('Again? No');
    expect(last.html).not.toContain('SECRET-1');
    expect(last.html).toContain('<title>Test <page></title>');
  });

  it('shows a secret question as a password field, with no default echoed', async () => {
    const page = await open();
    void page.ask('  Key', { secret: true, def: 'hidden-default' }).catch(() => undefined);
    await expect.poll(async () => (await view(page.url)).label).toBe('Key');
    const html = await (await fetch(page.url)).text();
    expect(html).toContain('type="password"');
    expect(html).not.toContain('hidden-default');
  });

  it('shows a placeholder in an empty field, and never takes it as the answer', async () => {
    const page = await open();
    const answer = page.ask('  User', { placeholder: 'An <account>' });
    await expect.poll(async () => (await view(page.url)).label).toBe('User');
    const html = await (await fetch(page.url)).text();
    expect(html).toContain('placeholder="An &#60;account&#62;"');
    expect(html).not.toContain(' value="An');
    const walking = walk(page.url, [
      [/User/, ''],
      [/User/, 'bob'],
    ]);
    expect(await answer).toBe('bob');
    page.finish('end');
    expect((await walking).html).toContain('A value is required');
  });

  it('shows the notice and its link above the question, escaped', async () => {
    const page = await openWebPrompt({
      title: 't',
      graceMs: 0,
      notice: { text: 'Careful <now>', link: { href: 'https://example.com/a?b=1&c=2', label: 'Read <this>' } },
    });
    prompt = page;
    void page.ask('  Username').catch(() => undefined);
    await expect.poll(async () => (await view(page.url)).label).toBe('Username');
    const html = await (await fetch(page.url)).text();
    expect(html).toContain(
      '<p class="notice">Careful &#60;now&#62; <a href="https://example.com/a?b=1&#38;c=2" target="_blank" ' +
        'rel="noopener noreferrer">Read &#60;this&#62;</a></p>',
    );
    expect(html.indexOf('class="notice"')).toBeLessThan(html.indexOf('<form'));
  });

  it('shows no notice unless given one', async () => {
    const page = await open();
    expect((await view(page.url)).html).not.toContain('class="notice"');
  });

  it('ignores an answer to a question no longer asked', async () => {
    const page = await open();
    const first = page.ask('  First');
    await expect.poll(async () => (await view(page.url)).step).toBe('1');
    await post(page.url, { step: '1', answer: 'one' });
    await post(page.url, { step: '1', answer: 'again' });
    expect(await first).toBe('one');
    const second = page.ask('  Second');
    await post(page.url, { step: '1', answer: 'stale' });
    await post(page.url, { step: '2', answer: 'two' });
    expect(await second).toBe('two');
  });

  it('fails the question and every later one when Cancel is pressed', async () => {
    const page = await open();
    const asked = page.ask('  Name').catch((error: unknown) => error);
    await walk(page.url, [[/Name/, 'cancel']]);
    expect(await asked).toBeInstanceOf(PromptClosedError);
    await expect(page.confirm('  Later?', true)).rejects.toThrow('Cancelled on the page');
    const shown = await view(page.url);
    expect(shown.done).toBe(true);
    expect(shown.html).toContain('Cancelled on the page; nothing was added.');
  });

  it('fails the questions when aborted, or when the deadline passes', async () => {
    const page = await open();
    const asked = page.ask('  Name');
    page.abort('The user did not open the page');
    await expect(asked).rejects.toThrow('The user did not open the page');
    page.close();

    const late = await open(20);
    await expect(late.ask('  Name')).rejects.toThrow('not completed in time');
  });

  it('shows working while no question waits, then the finished message', async () => {
    const page = await open();
    expect((await view(page.url)).html).toContain('Working…');
    page.finish('✓ Added "nas"');
    const shown = await view(page.url);
    expect(shown.done).toBe(true);
    expect(shown.html).toContain('✓ Added "nas"');
  });

  it('refuses an oversized form', async () => {
    const page = await open();
    const asked = page.ask('  Name');
    const status = await post(page.url, { step: '1', answer: 'x'.repeat(20_000) }).then(
      (response) => response.status,
      () => 0,
    );
    expect([0, 400]).toContain(status);
    await post(page.url, { step: '1', answer: 'ok' });
    expect(await asked).toBe('ok');
  });

  it('stops serving once the finished page is shown, or after the grace period', async () => {
    const shown = await openWebPrompt({ title: 't', graceMs: 60_000 });
    shown.finish('done');
    await view(shown.url);
    shown.close();
    shown.close();
    await expect(fetch(shown.url)).rejects.toThrow();

    const unseen = await openWebPrompt({ title: 't', graceMs: 60_000 });
    unseen.finish('done');
    unseen.close();
    // Still up for the browser's next refresh, which it then stops after.
    expect((await view(unseen.url)).done).toBe(true);
    await expect.poll(() => fetch(unseen.url).then(() => 'up', () => 'down')).toBe('down');

    const timed = await openWebPrompt({ title: 't', graceMs: 20 });
    timed.close();
    await expect.poll(() => fetch(timed.url).then(() => 'up', () => 'down')).toBe('down');
  });
});
