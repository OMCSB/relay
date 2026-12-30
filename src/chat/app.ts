import os from 'node:os';
import path from 'node:path';
import { render, useApp, useInput, useStdout } from 'ink';
import React, { useEffect, useRef, useState } from 'react';
import { accountId, type Account, type Config } from '../config.ts';
import { collectUsage } from '../usage.ts';
import { startClaude, type ChatProcess } from './claude.ts';
import { edit, empty, text, type Draft } from './editor.ts';
import { cancelRunning, initialState, reduce, type ChatState, type Item } from './events.ts';
import { View } from './view.ts';

const h = React.createElement;

const THROTTLE_MS = 100;
const TICK_MS = 100;
const USAGE_POLL_MS = 60_000;
const STALL_MS = 30_000;
const CTRL_C_WINDOW_MS = 2_000;
const PANEL_MIN_WIDTH = 110;

export interface AppProps {
  cfg: Config;
  account: Account;
  start: typeof startClaude;
  env: NodeJS.ProcessEnv;
  readUsage?: () => string | undefined;
  now?: () => number;
  cwd?: string;
}

function formatFolder(dir: string): string {
  const home = os.homedir();
  if (dir === home) return '~';
  if (dir.startsWith(home + path.sep)) return '~' + dir.slice(home.length);
  return dir;
}

function draftFromText(raw: string): Draft {
  const lines = raw.split('\n');
  const row = lines.length - 1;
  return { lines, row, col: lines[row].length };
}

function estimateLines(items: Item[]): number {
  let count = 0;
  for (const item of items) {
    if (item.kind === 'user') {
      count += 2 + item.text.split('\n').length;
    } else if (item.kind === 'text') {
      count += (item.parent ? 0 : 2) + item.text.split('\n').length;
    } else {
      count += 1;
    }
  }
  return count;
}

function extractQueued(items: Item[]): { rest: Item[]; queued: string[] } {
  const rest: Item[] = [];
  const queued: string[] = [];
  for (const item of items) {
    if (item.kind === 'user' && item.queued) {
      queued.push(item.text);
    } else {
      rest.push(item);
    }
  }
  return { rest, queued };
}

function isResultEvent(event: unknown): boolean {
  return (
    event !== null &&
    typeof event === 'object' &&
    !Array.isArray(event) &&
    (event as Record<string, unknown>).type === 'result'
  );
}

function readSize(stream: NodeJS.WritableStream): { width: number; height: number } {
  const s = stream as { columns?: number; rows?: number };
  return {
    width: s.columns || 80,
    height: s.rows || 24,
  };
}

export function App(props: AppProps): React.ReactElement {
  const { cfg, account, start, env, readUsage } = props;
  const now = props.now ?? Date.now;
  const cwd = props.cwd ?? process.cwd();
  const settingsPath = path.join(account.dir, 'settings.json');
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [chatState, setChatState] = useState<ChatState>(() => initialState());
  const [draft, setDraft] = useState<Draft>(empty);
  const [focus, setFocus] = useState<'input' | 'transcript' | 'agents'>('input');
  const [selected, setSelected] = useState<number | undefined>(undefined);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [following, setFollowing] = useState<boolean>(true);
  const [newLines, setNewLines] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => now());
  const [crashBanner, setCrashBanner] = useState<string | undefined>(undefined);
  const [stopping, setStopping] = useState<boolean>(false);
  const [usage, setUsage] = useState<string | undefined>(() => readUsage?.());
  const [size, setSize] = useState<{ width: number; height: number }>(() => readSize(stdout));

  const stateRef = useRef<ChatState>(chatState);
  const draftRef = useRef<Draft>(draft);
  const focusRef = useRef<'input' | 'transcript' | 'agents'>(focus);
  const selectedRef = useRef<number | undefined>(selected);
  const followingRef = useRef<boolean>(following);
  const stoppingRef = useRef<boolean>(false);
  const quittingRef = useRef<boolean>(false);
  const procRef = useRef<ChatProcess | null>(null);
  const lastFlushRef = useRef<number>(0);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastLineCountRef = useRef<number>(0);
  const lastCtrlCRef = useRef<number>(0);

  draftRef.current = draft;
  focusRef.current = focus;
  selectedRef.current = selected;
  followingRef.current = following;

  const clearFlushTimer = () => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  };

  const commitState = (next: ChatState, immediate: boolean) => {
    const prevCount = lastLineCountRef.current;
    stateRef.current = next;
    const nextCount = estimateLines(next.items);
    lastLineCountRef.current = nextCount;
    if (!followingRef.current && nextCount > prevCount) {
      setNewLines((n) => n + (nextCount - prevCount));
    }

    const t = Date.now();
    if (immediate || (flushTimerRef.current === null && t - lastFlushRef.current >= THROTTLE_MS)) {
      clearFlushTimer();
      lastFlushRef.current = t;
      setChatState(next);
      return;
    }
    if (flushTimerRef.current === null) {
      const wait = Math.max(1, THROTTLE_MS - (t - lastFlushRef.current));
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        lastFlushRef.current = Date.now();
        setChatState(stateRef.current);
      }, wait);
    }
  };

  const restoreQueuedToDraft = (current: ChatState): ChatState => {
    const { rest, queued } = extractQueued(current.items);
    if (queued.length === 0) return current;
    const existing = text(draftRef.current);
    const combined = existing ? [existing, ...queued].join('\n') : queued.join('\n');
    const nextDraft = draftFromText(combined);
    draftRef.current = nextDraft;
    setDraft(nextDraft);
    return { ...current, items: rest };
  };

  const spawnProcess = (resume?: string): ChatProcess => {
    const proc = start(cfg, account, {
      cwd,
      resume,
      env,
      onEvent(event: unknown) {
        if (quittingRef.current) return;
        const t = now();
        const prevStatus = stateRef.current.status;
        const wasStopping = stoppingRef.current || prevStatus === 'stopping';
        let next = reduce(stateRef.current, event, t, settingsPath);

        if (isResultEvent(event)) {
          if (wasStopping) {
            stoppingRef.current = false;
            setStopping(false);
            next = restoreQueuedToDraft(next);
            commitState(next, true);
            return;
          }
          const qIdx = next.items.findIndex((item) => item.kind === 'user' && item.queued);
          if (qIdx !== -1) {
            const queuedItem = next.items[qIdx] as { kind: 'user'; text: string; queued?: boolean };
            const items = next.items.slice();
            items[qIdx] = { kind: 'user', text: queuedItem.text };
            next = { ...next, status: 'working', items, lastEventMs: t };
            commitState(next, true);
            procRef.current?.send(queuedItem.text);
            return;
          }
          commitState(next, true);
          return;
        }

        commitState(next, false);
      },
      onExit(code: number | null, stderr: string) {
        procRef.current = null;
        clearFlushTimer();
        if (quittingRef.current) return;

        let next: ChatState = { ...cancelRunning(stateRef.current), status: 'stopped' };
        next = restoreQueuedToDraft(next);

        if (stoppingRef.current) {
          stoppingRef.current = false;
          setStopping(false);
          commitState(next, true);
          return;
        }

        const firstLine = stderr.trim().split('\n')[0]?.slice(0, 120) ?? '';
        const codeLabel = code !== null ? `code ${code}` : 'signal';
        const bannerText = firstLine
          ? `Claude stopped (${codeLabel}): ${firstLine}. Enter on empty input resumes the session.`
          : `Claude stopped (${codeLabel}). Enter on empty input resumes the session.`;
        next = {
          ...next,
          items: [
            ...next.items,
            {
              kind: 'notice',
              text: firstLine ? `Claude stopped (${codeLabel}): ${firstLine}` : `Claude stopped (${codeLabel})`,
              tone: 'danger',
            },
          ],
        };
        setCrashBanner(bannerText);
        commitState(next, true);
      },
    });
    procRef.current = proc;
    return proc;
  };

  useEffect(() => {
    spawnProcess();
    return () => {
      quittingRef.current = true;
      clearFlushTimer();
      procRef.current?.interrupt();
    };
  }, []);

  useEffect(() => {
    const onResize = () => {
      setSize(readSize(stdout));
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  useEffect(() => {
    const timer = setInterval(() => {
      setNowMs(now());
    }, TICK_MS);
    return () => clearInterval(timer);
  }, [now]);

  useEffect(() => {
    if (!readUsage) return;
    setUsage(readUsage());
    const timer = setInterval(() => {
      setUsage(readUsage());
    }, USAGE_POLL_MS);
    return () => clearInterval(timer);
  }, [readUsage]);

  const doInterrupt = () => {
    stoppingRef.current = true;
    setStopping(true);
    let next: ChatState = { ...cancelRunning(stateRef.current), status: 'stopping' };
    next = restoreQueuedToDraft(next);
    commitState(next, true);
    procRef.current?.interrupt();
  };

  const toggleExpandAt = (idx: number | undefined) => {
    if (idx === undefined) return;
    const item = stateRef.current.items[idx];
    if (!item || item.kind !== 'tool') return;
    const targetId = item.id;
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(targetId)) next.delete(targetId);
      else next.add(targetId);
      return next;
    });
  };

  useInput((input, key) => {
    const showPanel = size.width >= PANEL_MIN_WIDTH;

    if (key.ctrl && input.toLowerCase() === 'c') {
      const currentText = text(draftRef.current);
      if (currentText.length > 0) {
        lastCtrlCRef.current = 0;
        draftRef.current = empty;
        setDraft(empty);
        return;
      }
      if (stateRef.current.status === 'working') {
        lastCtrlCRef.current = 0;
        doInterrupt();
        return;
      }
      const t = now();
      if (lastCtrlCRef.current > 0 && t - lastCtrlCRef.current <= CTRL_C_WINDOW_MS) {
        quittingRef.current = true;
        exit();
        return;
      }
      lastCtrlCRef.current = t;
      return;
    }

    if (key.ctrl && input.toLowerCase() === 'd') {
      if (text(draftRef.current).length === 0) {
        quittingRef.current = true;
        exit();
      }
      return;
    }

    if (key.tab) {
      const order: ('input' | 'transcript' | 'agents')[] = showPanel
        ? ['input', 'transcript', 'agents']
        : ['input', 'transcript'];
      const next = order[(order.indexOf(focusRef.current) + 1) % order.length];
      setFocus(next);
      return;
    }

    if (key.pageUp || key.pageDown) {
      const total = stateRef.current.items.length;
      if (total === 0) return;
      const lastIdx = total - 1;
      const step = Math.max(1, size.height - 5);
      const base = selectedRef.current ?? lastIdx;
      if (key.pageUp) {
        const next = Math.max(0, base - step);
        selectedRef.current = next;
        followingRef.current = false;
        setSelected(next);
        setFollowing(false);
      } else {
        const next = Math.min(lastIdx, base + step);
        if (next >= lastIdx) {
          selectedRef.current = undefined;
          followingRef.current = true;
          setSelected(undefined);
          setFollowing(true);
          setNewLines(0);
        } else {
          selectedRef.current = next;
          setSelected(next);
        }
      }
      return;
    }

    if (key.escape) {
      if (focusRef.current !== 'input') {
        setFocus('input');
        return;
      }
      if (stateRef.current.status === 'working') {
        doInterrupt();
      }
      return;
    }

    if (focusRef.current === 'transcript') {
      const total = stateRef.current.items.length;
      const lastIdx = Math.max(0, total - 1);
      if (input === 'G') {
        selectedRef.current = undefined;
        followingRef.current = true;
        setFollowing(true);
        setSelected(undefined);
        setNewLines(0);
        return;
      }
      if (key.upArrow) {
        if (total === 0) return;
        const base = selectedRef.current ?? lastIdx;
        const next = Math.max(0, base - 1);
        selectedRef.current = next;
        followingRef.current = false;
        setFollowing(false);
        setSelected(next);
        return;
      }
      if (key.downArrow) {
        if (total === 0) return;
        const base = selectedRef.current ?? lastIdx;
        const next = Math.min(lastIdx, base + 1);
        if (next >= lastIdx) {
          selectedRef.current = undefined;
          followingRef.current = true;
          setFollowing(true);
          setSelected(undefined);
          setNewLines(0);
        } else {
          selectedRef.current = next;
          setSelected(next);
        }
        return;
      }
      if (key.return || input === ' ') {
        toggleExpandAt(selectedRef.current);
        return;
      }
      return;
    }

    if (focusRef.current === 'agents') {
      return;
    }

    if (key.return) {
      const msg = text(draftRef.current);
      if (msg.length === 0) {
        if (!procRef.current && stateRef.current.status === 'stopped') {
          setCrashBanner(undefined);
          commitState({ ...stateRef.current, status: 'starting' }, true);
          spawnProcess(stateRef.current.sessionId);
        }
        return;
      }

      const t = now();
      draftRef.current = empty;
      setDraft(empty);
      lastCtrlCRef.current = 0;

      if (stateRef.current.status === 'working' || stateRef.current.status === 'stopping') {
        const next: ChatState = {
          ...stateRef.current,
          items: [...stateRef.current.items, { kind: 'user', text: msg, queued: true }],
        };
        commitState(next, true);
        return;
      }

      setCrashBanner(undefined);
      let proc = procRef.current;
      if (!proc) {
        proc = spawnProcess(stateRef.current.sessionId);
      }
      const next: ChatState = {
        ...stateRef.current,
        status: 'working',
        lastEventMs: t,
        items: [...stateRef.current.items, { kind: 'user', text: msg }],
      };
      commitState(next, true);
      proc.send(msg);
      return;
    }

    if (key.upArrow && text(draftRef.current).length === 0) {
      const items = stateRef.current.items;
      const lastQueuedIdx = items.findLastIndex((item) => item.kind === 'user' && item.queued);
      if (lastQueuedIdx !== -1) {
        const item = items[lastQueuedIdx] as { kind: 'user'; text: string; queued?: boolean };
        const nextItems = items.slice();
        nextItems.splice(lastQueuedIdx, 1);
        const nextDraft = draftFromText(item.text);
        draftRef.current = nextDraft;
        setDraft(nextDraft);
        commitState({ ...stateRef.current, items: nextItems }, true);
        return;
      }
    }

    lastCtrlCRef.current = 0;
    const nextDraft = edit(draftRef.current, { input, ...key });
    if (nextDraft !== draftRef.current) {
      draftRef.current = nextDraft;
      setDraft(nextDraft);
    }
  });

  const stalled =
    chatState.status === 'working' &&
    chatState.lastEventMs > 0 &&
    nowMs - chatState.lastEventMs >= STALL_MS;

  const activeBanner =
    crashBanner ??
    (stopping || chatState.status === 'stopping'
      ? 'Stopping...'
      : stalled
        ? 'No response for 30 s. Esc to interrupt.'
        : undefined);

  return h(View, {
    state: chatState,
    draft,
    account: accountId(account),
    folder: formatFolder(cwd),
    usage,
    width: size.width,
    height: size.height,
    focus,
    selected,
    expanded,
    following,
    newLines,
    nowMs,
    banner: activeBanner,
    env,
  });
}

export async function runChat(
  cfg: Config,
  home: string,
  account: Account,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const id = accountId(account);
  const readUsage = (): string | undefined => {
    const nowS = Math.floor(Date.now() / 1000);
    const row = collectUsage(cfg, home, nowS).find((r) => r.id === id);
    if (!row?.short) return undefined;
    const pct = row.short.resetsAt !== undefined && row.short.resetsAt <= nowS ? 0 : Math.floor(row.short.pct);
    return `5h ${pct}%`;
  };

  const instance = render(
    h(App, {
      cfg,
      account,
      start: startClaude,
      env,
      readUsage,
    }),
    {
      alternateScreen: true,
      exitOnCtrlC: false,
      maxFps: 10,
    },
  );

  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    instance.unmount();
  };

  const onFatal = (err: unknown) => {
    cleanup();
    throw err;
  };
  const onSigTerm = () => {
    cleanup();
    process.exit(0);
  };

  process.once('uncaughtException', onFatal);
  process.once('unhandledRejection', onFatal);
  process.once('SIGTERM', onSigTerm);

  try {
    await instance.waitUntilExit();
    return 0;
  } finally {
    process.removeListener('uncaughtException', onFatal);
    process.removeListener('unhandledRejection', onFatal);
    process.removeListener('SIGTERM', onSigTerm);
    cleanup();
  }
}
