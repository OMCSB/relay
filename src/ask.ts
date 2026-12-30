import { createInterface } from 'node:readline/promises';
import type { Ask } from './links.ts';

export function ttyAsk(): Ask {
  return async (question, detail) => {
    if (!process.stdin.isTTY) {
      console.log(`skipped (no terminal): ${question}`);
      return false;
    }
    console.log(detail);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        // Ctrl-C and Ctrl-D close the interface and leave question() pending for ever.
        rl.once('close', () => reject(new Error('Cancelled')));
        rl.question(`${question} [y/N] `).then(resolve, reject);
      });
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  };
}
