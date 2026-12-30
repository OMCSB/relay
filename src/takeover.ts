import fs from 'node:fs';
import path from 'node:path';
import type { Step } from './log.ts';
import type { UsageRow } from './usage.ts';

export interface Due {
  reason: 'handover' | 'limit';
  detail: string;
}

export function findSession(steps: Step[], account: string, sinceMs: number): Step | undefined {
  return steps.findLast((s) => s.event === 'session' && s.account === account && Date.parse(s.ts) >= sinceMs);
}

export function handoverPath(home: string, session: string): string {
  return path.join(home, 'handovers', `${session}.md`);
}

const CHUNK = 256 * 1024;
const MAX_TAIL = 8 * 1024 * 1024;

// Metadata lines pile up after the last turn and transcripts run to megabytes, so read backwards in chunks.
function lastTurn(file: string): any {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const stop = Math.max(0, size - MAX_TAIL);
      let rest = Buffer.alloc(0); // start of a line cut by the chunk boundary
      for (let end = size; end > stop; ) {
        const start = Math.max(stop, end - CHUNK);
        const chunk = Buffer.alloc(end - start);
        fs.readSync(fd, chunk, 0, chunk.length, start);
        const buf = Buffer.concat([chunk, rest]);
        const cut = start === 0 ? 0 : buf.indexOf(10) + 1 || buf.length;
        rest = buf.subarray(0, cut);
        const lines = buf.toString('utf8', cut).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (entry?.type === 'assistant' || entry?.type === 'user') return entry;
          } catch {
            // partially written line
          }
        }
        end = start;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Missing or unreadable transcript.
  }
  return undefined;
}

function limitMessage(transcript: string): string | undefined {
  const turn = lastTurn(transcript);
  if (turn?.isApiErrorMessage !== true || turn.apiError !== 'usage_limit_reached') return undefined;
  const content = turn.message?.content;
  const block = Array.isArray(content) ? content.find((c) => c?.type === 'text') : undefined;
  return block?.text || 'usage limit';
}

export function takeoverDue(
  home: string,
  steps: Step[],
  session: Step,
  usage: UsageRow | undefined,
  nowS: number,
): Due | undefined {
  const id = session.session;
  if (id && fs.existsSync(handoverPath(home, id))) return { reason: 'handover', detail: 'handover note written' };
  const limit = id && steps.findLast((s) => s.event === 'limit' && s.session === id);
  if (limit) return { reason: 'limit', detail: limit.error ?? 'usage limit' };
  const message = session.transcript && limitMessage(session.transcript);
  if (message) return { reason: 'limit', detail: message };
  if (usage?.at === undefined || nowS - usage.at >= 600) return undefined;
  for (const [label, w] of [['5h', usage.short], ['7d', usage.long]] as const) {
    // Past its reset the recorded percent no longer applies.
    if (w && w.pct >= 98 && w.resetsAt > nowS) return { reason: 'limit', detail: `${label} at ${Math.floor(w.pct)}%` };
  }
  return undefined;
}
