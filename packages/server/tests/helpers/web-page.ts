/**
 * A user at the page `web-prompt.ts` serves: reads the question it shows and
 * posts the answer, as a browser would, reading the page the post redirects to.
 */

export interface PageView {
  html: string;
  /** The question's label; undefined while the page works or once it is done. */
  label?: string;
  step?: string;
  done: boolean;
}

function decode(text: string): string {
  return text.replace(/&#(\d+);/g, (_m, code: string) => String.fromCharCode(Number(code)));
}

function parse(html: string): PageView {
  return {
    html: decode(html),
    label: decode(/<b>([^<]*)<\/b>(?:<input|<\/p><button)/.exec(html)?.[1] ?? '') || undefined,
    step: /name="step" value="(\d+)"/.exec(html)?.[1],
    done: html.includes('You can close this page'),
  };
}

export async function view(url: string): Promise<PageView> {
  return parse(await (await fetch(url)).text());
}

export async function post(url: string, fields: Record<string, string>): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

/**
 * One answer per question, in order: a question whose label does not match
 * its answer's pattern fails the walk. `cancel` presses Cancel.
 */
export type Answer = [RegExp, string];

/**
 * Answers the page until it is done or out of answers, and returns its last
 * view. It looks again every `pollMs` while the page works, 500 times at
 * most; a real system's certificate read and connection want a longer wait.
 */
export async function walk(url: string, answers: readonly Answer[], pollMs = 10): Promise<PageView> {
  const queue = [...answers];
  let page = await view(url);
  for (let polls = 0; polls < 500; polls++) {
    if (page.done) {
      return page;
    }
    if (page.label === undefined || page.step === undefined) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      page = await view(url);
      continue;
    }
    const next = queue.shift();
    if (next === undefined) {
      return page;
    }
    const [pattern, answer] = next;
    if (!pattern.test(page.label)) {
      throw new Error(`expected a question matching ${pattern}, the page asks "${page.label}"`);
    }
    const fields: Record<string, string> = answer === 'cancel' ? { step: page.step, action: 'cancel' } : { step: page.step, answer };
    page = parse(await (await post(url, fields)).text());
  }
  throw new Error('the page never finished');
}
