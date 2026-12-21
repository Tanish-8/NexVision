/**
 * Service-worker task lifecycle: Stop/cancel, new-instruction
 * interruption, single-active invariant, stale-event guards, and status
 * restore data (2026-12-21 live failure: task stuck Running, no Stop,
 * next task rejected as concurrent).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MessageType } from '../shared/types.js';
import { router, _resetAgentRunStateForTesting } from './service-worker.js';
import * as demoRunnerModule from './demoRunner.js';

interface MockRun {
  runId: string;
  goal: string;
  signal: AbortSignal;
  onProgress?: (event: any) => void;
  resolve: (value: any) => void;
}

const sender = {} as chrome.runtime.MessageSender;
let broadcasts: Array<{ type: string; payload: any }>;
let runs: MockRun[];

function installChrome(): void {
  broadcasts = [];
  globalThis.chrome = {
    runtime: {
      sendMessage: vi.fn(async (msg: any) => {
        broadcasts.push(msg);
        return { success: true };
      }),
      getPlatformInfo: vi.fn().mockResolvedValue({ os: 'win', arch: 'x86-64' }),
    },
    tabs: {
      sendMessage: vi.fn().mockResolvedValue({ success: true, data: {} }),
      query: vi.fn().mockResolvedValue([{ id: 101, windowId: 202, active: true }]),
    },
  } as any;
}

/** Signal-aware mock runner: settles CANCELLED when its signal aborts. */
function installRunner(): void {
  runs = [];
  vi.spyOn(demoRunnerModule, 'runDemoAgentWithProvider').mockImplementation(
    ((...args: any[]) => {
      const runId = args[5] as string;
      const signal = args[6]?.signal as AbortSignal;
      return new Promise((resolve) => {
        runs.push({ runId, goal: args[2], signal, onProgress: args[4], resolve });
        signal.addEventListener('abort', () => resolve({
          status: 'CANCELLED', steps: [], totalSteps: 0, message: 'Stopped.',
        }), { once: true });
      });
    }) as any,
  );
}

async function start(runId: string, goal = 'click continue'): Promise<any> {
  return router.route(
    {
      type: MessageType.START_AGENT_REQUEST,
      payload: { tabId: 101, windowId: 202, goalDescription: goal, runId },
      id: `msg-${runId}`,
    },
    sender,
  );
}

async function status(): Promise<any> {
  const res = await router.route(
    { type: MessageType.GET_AGENT_STATUS_REQUEST, payload: {}, id: 'msg-status' },
    sender,
  );
  return res.data;
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe('service-worker task lifecycle', () => {
  const originalChrome = globalThis.chrome;

  beforeEach(() => {
    vi.clearAllMocks();
    _resetAgentRunStateForTesting();
    installChrome();
    installRunner();
  });

  afterEach(() => {
    _resetAgentRunStateForTesting();
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  it('cancel stops the active run promptly with a plain Stopped result', async () => {
    const res = await start('run-a');
    expect(res.success).toBe(true);
    expect((await status()).active).toBe(true);

    const cancel = await router.route(
      { type: MessageType.CANCEL_AGENT_REQUEST, payload: { runId: 'run-a' }, id: 'msg-cancel' },
      sender,
    );
    expect(cancel.success).toBe(true);
    expect(cancel.data).toEqual({ cancelled: true, runId: 'run-a' });
    expect(runs[0]?.signal.aborted).toBe(true);

    const after = await status();
    expect(after.active).toBe(false);
    expect(after.status).toBe('CANCELLED');
    expect(after.message).toBe('Stopped.');

    const terminal = broadcasts.filter(b => b.type === MessageType.AGENT_COMPLETED_EVENT);
    expect(terminal).toHaveLength(1);
    expect(terminal[0]?.payload.runId).toBe('run-a');
    expect(terminal[0]?.payload.result.status).toBe('CANCELLED');
    expect(terminal[0]?.payload.result.message).toBe('Stopped.');
  });

  it('cancel with a mismatched runId does not stop the active run', async () => {
    await start('run-a');
    const cancel = await router.route(
      { type: MessageType.CANCEL_AGENT_REQUEST, payload: { runId: 'run-other' }, id: 'msg-cancel' },
      sender,
    );
    expect(cancel.data.cancelled).toBe(false);
    expect(runs[0]?.signal.aborted).toBe(false);
    expect((await status()).active).toBe(true);
  });

  it('a new instruction interrupts the active run instead of being rejected', async () => {
    await start('run-a', 'click continue');
    const second = await start('run-b', 'open prehub');
    expect(second.success).toBe(true);
    expect(second.data.runId).toBe('run-b');
    expect(second.data.interruptedRunId).toBe('run-a');
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(runs[1]?.signal.aborted).toBe(false);

    const current = await status();
    expect(current.active).toBe(true);
    expect(current.runId).toBe('run-b');
    expect(current.goal).toBe('open prehub');
    expect(current.tabId).toBe(101);
    expect(typeof current.startedAt).toBe('number');
  });

  it('duplicate start with the same runId returns the existing run', async () => {
    await start('run-a');
    const dup = await start('run-a');
    expect(dup.success).toBe(true);
    expect(dup.data.runId).toBe('run-a');
    expect(dup.data.interruptedRunId).toBeUndefined();
    expect(runs).toHaveLength(1);
  });

  it('stale progress from a superseded run is never broadcast', async () => {
    await start('run-a');
    await start('run-b');
    broadcasts = [];

    runs[0]?.onProgress?.({
      runId: 'run-a', stepIndex: 4, phase: 'perception',
      status: 'running', message: 'stale', timestamp: Date.now(),
    });
    expect(broadcasts.filter(b => b.type === MessageType.AGENT_PROGRESS_EVENT)).toHaveLength(0);

    runs[1]?.onProgress?.({
      runId: 'run-b', stepIndex: 0, phase: 'perception',
      status: 'running', message: 'fresh', timestamp: Date.now(),
    });
    const progress = broadcasts.filter(b => b.type === MessageType.AGENT_PROGRESS_EVENT);
    expect(progress).toHaveLength(1);
    expect(progress[0]?.payload.runId).toBe('run-b');
  });

  it('status exposes the terminal result for popup restore', async () => {
    await start('run-a');
    runs[0]?.resolve({
      status: 'COMPLETED', steps: [], totalSteps: 1,
      message: 'Done — clicked Continue.',
    });
    await tick();
    const after = await status();
    expect(after.active).toBe(false);
    expect(after.runId).toBe('run-a');
    expect(after.goal).toBe('click continue');
    expect(after.result.status).toBe('COMPLETED');
    expect(after.message).toBe('Done — clicked Continue.');
  });

  it('RUN_AGENT_STEP shares the single-active lifecycle and interrupts', async () => {
    await start('run-a');
    const stepPromise = router.route(
      {
        type: MessageType.RUN_AGENT_STEP_REQUEST,
        payload: { goalDescription: 'open prehub', tabId: 101, windowId: 202, runId: 'run-step' },
        id: 'msg-step',
      },
      sender,
    );
    await tick(20);
    expect(runs[0]?.signal.aborted).toBe(true);
    expect(runs[1]?.runId).toBe('run-step');
    runs[1]?.resolve({
      status: 'COMPLETED', steps: [], totalSteps: 1, message: 'Done — opened Prehub.',
    });
    const res = await stepPromise;
    expect(res.success).toBe(true);
    expect(res.data.status).toBe('COMPLETED');
    expect((await status()).runId).toBe('run-step');
  });
});
