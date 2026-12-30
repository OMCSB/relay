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

// Transcripts run to megabytes, so only the tail is read.
function tailLines(file: string): string[] {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const buf = Buffer.alloc(Math.min(size, 64 * 1024));
      const read = fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8', 0, read).trimEnd().split('\n');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

function limitMessage(transcript: string): string | undefined {
  const lines = tailLines(transcript).slice(-20);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const { isApiErrorMessage, apiError, message } = JSON.parse(lines[i]);
      if (isApiErrorMessage === true && apiError === 'usage_limit_reached') {
        return message.content.find((c: any) => c.type === 'text').text;
      }
    } catch {
      // partial or unexpected line
    }
  }
  return undefined;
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
