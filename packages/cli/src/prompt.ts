import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

/** Asks questions in the terminal. Hidden answers are never echoed. */
export class Prompt {
  private muted = false;
  private readonly out = new Writable({ write: (chunk, _e, done) => { if (!this.muted) process.stdout.write(chunk); done(); } });
  private readonly rl = createInterface({ input: process.stdin, output: this.out, terminal: !!process.stdin.isTTY });
  private readonly lines: string[] = [];
  private waiting: ((line: string | null) => void) | undefined;
  private ended = false;

  constructor() {
    this.rl.on('line', (l) => { const w = this.waiting; this.waiting = undefined; if (w) w(l); else this.lines.push(l); });
    this.rl.on('close', () => { this.ended = true; this.waiting?.(null); });
    this.rl.on('SIGINT', () => { process.stdout.write('\n'); process.exit(130); });
  }

  async ask(question: string, fallback = ''): Promise<string> {
    process.stdout.write(`${question}${fallback ? ` [${fallback}]` : ''}: `);
    return (await this.line()).trim() || fallback;
  }

  async hidden(question: string): Promise<string> {
    process.stdout.write(`${question}: `);
    this.muted = true;
    try { return await this.line(); } finally { this.muted = false; process.stdout.write('\n'); }
  }

  async choose<T extends string>(question: string, options: readonly T[], fallback: T): Promise<T> {
    for (;;) {
      const a = (await this.ask(`${question} (${options.join(', ')})`, fallback)).toLowerCase() as T;
      if (options.includes(a)) return a;
      process.stdout.write(`Please type one of: ${options.join(', ')}\n`);
    }
  }

  async yes(question: string): Promise<boolean> {
    return /^y(es)?$/i.test(await this.ask(`${question} (yes, no)`, 'no'));
  }

  close(): void { this.rl.close(); }

  private line(): Promise<string> {
    const ready = this.lines.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    if (this.ended) return Promise.reject(new Error('No more input.'));
    return new Promise((resolve, reject) => { this.waiting = (l) => (l === null ? reject(new Error('No more input.')) : resolve(l)); });
  }
}
