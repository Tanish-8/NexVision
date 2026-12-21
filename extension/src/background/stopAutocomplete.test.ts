/**
 * Stop / auto-completion / interruption regressions (2026-12-21 live test):
 * "click continue" clicked the button but the task card stayed Running at
 * Step 5 with no Stop button, blocking the next task.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./screenshot.js', () => ({
  captureVisibleTab: vi.fn().mockImplementation(async () => ({
    dataUrl: 'data:image/png;base64,abc123',
    format: 'png',
    timestamp: Date.now(),
    dimensions: { width: 1280, height: 800 },
  })),
}));
vi.mock('./service-worker.js', () => ({
  nullVisionAdapter: {
    name: 'NullVisionAdapter',
    perceive: async () => ({ success: true, observations: [] }),
  },
  createDomProvider: vi.fn(),
  DOM_IPC_TIMEOUT_MS: 5000,
}));
vi.mock('./llamaVisionAdapter.js', () => ({
  createLlamaVisionAdapter: () => ({
    name: 'MockLlamaVisionAdapter',
    perceive: async () => ({
      success: false,
      error: { code: 'UNREACHABLE', message: 'llama-server not running in test' },
    }),
  }),
  stripMarkdownFences: (s: string) => s,
}));
vi.mock('./executor.js', () => ({
  executeAction: vi.fn(),
}));

import { runDemoAgentWithProvider } from './demoRunner.js';
import { executeAction } from './executor.js';
import { parseSingleActionGoal } from './openSection.js';
import { routeInstruction } from '../assistant/intentRouter.js';
import { LocalAgentDriver } from './localAgent.js';
import type { PageRepresentation } from '../shared/types.js';

const executeMock = vi.mocked(executeAction);

function page(url: string, title: string, elements: PageRepresentation['elements']): PageRepresentation {
  return {
    schemaVersion: '1.0',
    metadata: { title, url },
    viewport: { width: 1280, height: 800 },
    elements,
  };
}

function button(id: string, name: string, y = 200): PageRepresentation['elements'][number] {
  return {
    id, role: 'button', tagName: 'button',
    accessibleName: name, visibleText: name,
    interactive: true, bounds: { x: 100, y, width: 200, height: 44 },
    state: { visible: true },
  };
}

const dashboard = () => page('https://takeuforward.org/dashboard', 'Dashboard', [
  button('elem-continue', 'Continue'),
  button('elem-prehub', 'Prehub', 260),
]);

const noModel = () => ({
  chat: vi.fn().mockRejectedValue(new Error('model must not be called')),
});

beforeEach(() => {
  vi.clearAllMocks();
  executeMock.mockImplementation(async ({ action }: any) => ({
    success: true,
    actionType: action?.type ?? 'click',
    elementId: action?.target?.elementId ?? 'elem-continue',
    actionId: action?.id ?? 'action-1',
    timestamp: Date.now(),
  }));
});

describe('single-action goal parsing', () => {
  it('parses click/tap/press/open/select and Hinglish equivalents', () => {
    expect(parseSingleActionGoal('click continue')).toEqual({ label: 'continue', verb: 'click' });
    expect(parseSingleActionGoal('tap Continue')).toEqual({ label: 'continue', verb: 'click' });
    expect(parseSingleActionGoal('press the Continue button')).toEqual({ label: 'continue', verb: 'click' });
    expect(parseSingleActionGoal('Continue dabao')).toEqual({ label: 'continue', verb: 'click' });
    expect(parseSingleActionGoal('continue click karo')).toEqual({ label: 'continue', verb: 'click' });
    expect(parseSingleActionGoal('Arrays wala section kholo')).toEqual({ label: 'arrays', verb: 'open' });
    expect(parseSingleActionGoal('select Hindi')).toEqual({ label: 'hindi', verb: 'select' });
  });

  it('never single-actions risky or compound goals', () => {
    expect(parseSingleActionGoal('click pay now')).toBeUndefined();
    expect(parseSingleActionGoal('click delete')).toBeUndefined();
    expect(parseSingleActionGoal('click continue and then open settings')).toBeUndefined();
    expect(parseSingleActionGoal('search for laptops and open the first')).toBeUndefined();
    expect(parseSingleActionGoal('click that one')).toBeUndefined();
  });

  it('routes tap/press/Hinglish click instructions to act', () => {
    expect(routeInstruction('click continue').route).toBe('act');
    expect(routeInstruction('tap continue').route).toBe('act');
    expect(routeInstruction('press continue').route).toBe('act');
    expect(routeInstruction('Continue dabao').route).toBe('act');
  });
});

describe('single-action auto-completion', () => {
  it('"click continue" executes once and terminates Done with no model call or extra loop', async () => {
    const chat = noModel();
    let providerCalls = 0;
    const result = await runDemoAgentWithProvider(
      1, 2, 'click continue',
      async () => { providerCalls++; return dashboard(); },
      undefined, 'run-continue',
      { chatClient: chat, verificationSettleMs: 1 },
    );
    expect(chat.chat).not.toHaveBeenCalled();
    expect(executeMock).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('COMPLETED');
    expect(result.message).toBe('Done — clicked Continue.');
    expect(result.totalSteps).toBe(1);
    // Perception + post-action verification only; no Step 2 perception loop.
    expect(providerCalls).toBe(2);
  });

  it('completes after navigation triggered by the click', async () => {
    let clicked = false;
    executeMock.mockImplementation(async ({ action }: any) => {
      clicked = true;
      return {
        success: true, actionType: 'click',
        elementId: action.target.elementId, actionId: action.id,
        timestamp: Date.now(),
      };
    });
    const result = await runDemoAgentWithProvider(
      1, 2, 'Continue dabao',
      async () => clicked
        ? page('https://takeuforward.org/prep-hub', 'Prep Hub', [button('elem-arrays', 'Arrays')])
        : dashboard(),
      undefined, 'run-continue-nav',
      { chatClient: noModel(), verificationSettleMs: 1 },
    );
    expect(result.status).toBe('COMPLETED');
    expect(result.message).toBe('Done — clicked Continue.');
    expect(result.totalSteps).toBe(1);
  });

  it('completes when the clicked element disappears', async () => {
    let clicked = false;
    executeMock.mockImplementation(async ({ action }: any) => {
      clicked = true;
      return {
        success: true, actionType: 'click',
        elementId: action.target.elementId, actionId: action.id,
        timestamp: Date.now(),
      };
    });
    const result = await runDemoAgentWithProvider(
      1, 2, 'tap continue',
      async () => clicked
        ? page('https://takeuforward.org/dashboard', 'Dashboard', [button('elem-prehub', 'Prehub', 260)])
        : dashboard(),
      undefined, 'run-continue-gone',
      { chatClient: noModel(), verificationSettleMs: 1 },
    );
    expect(result.status).toBe('COMPLETED');
    expect(result.totalSteps).toBe(1);
  });
});

describe('cancellation', () => {
  it('cancel during planning/model call ends Stopped with no action', async () => {
    const controller = new AbortController();
    const chat = { chat: vi.fn(() => new Promise<any>(() => {})) };
    const run = runDemoAgentWithProvider(
      1, 2, 'Search for widgets and open the best one',
      async () => dashboard(),
      undefined, 'run-cancel-planning',
      { chatClient: chat, signal: controller.signal, verificationSettleMs: 1 },
    );
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const result = await run;
    expect(result.status).toBe('CANCELLED');
    expect(result.message).toBe('Stopped.');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('cancel during perception ends Stopped', async () => {
    const controller = new AbortController();
    const run = runDemoAgentWithProvider(
      1, 2, 'click continue',
      () => new Promise<PageRepresentation>(() => {}),
      undefined, 'run-cancel-perception',
      { chatClient: noModel(), signal: controller.signal, verificationSettleMs: 1 },
    );
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    const result = await run;
    expect(result.status).toBe('CANCELLED');
    expect(result.message).toBe('Stopped.');
    expect(executeMock).not.toHaveBeenCalled();
  });

  it('cancel during cross-page navigation ends Stopped', async () => {
    const controller = new AbortController();
    const navigateToUrl = vi.fn(() => new Promise<boolean>(() => {}));
    const run = runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo',
      async () => dashboard(),
      undefined, 'run-cancel-crosspage',
      {
        chatClient: noModel(),
        signal: controller.signal,
        verificationSettleMs: 1,
        navigateToUrl,
        visitedPages: [{
          url: 'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet',
          title: "Striver's A2Z DSA Sheet",
          labels: ['Arrays'],
          visitedAt: Date.now(),
        }],
      },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(navigateToUrl).toHaveBeenCalled();
    controller.abort();
    const result = await run;
    expect(result.status).toBe('CANCELLED');
    expect(result.message).toBe('Stopped.');
  });

  it('an already-aborted signal stops before any perception or action', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = vi.fn(async () => dashboard());
    const result = await runDemoAgentWithProvider(
      1, 2, 'click continue', provider,
      undefined, 'run-pre-cancelled',
      { chatClient: noModel(), signal: controller.signal },
    );
    expect(result.status).toBe('CANCELLED');
    expect(provider).not.toHaveBeenCalled();
    expect(executeMock).not.toHaveBeenCalled();
  });
});

describe('no-progress loop protection', () => {
  it('repeated same action with unchanged page state stops plainly', async () => {
    const propose = vi.spyOn(LocalAgentDriver.prototype, 'proposeStep')
      .mockResolvedValue({
        status: 'ACTION',
        proposal: {
          targetElementId: 'elem-continue',
          actionType: 'click',
          rationale: 'Click continue again',
        },
      } as any);
    try {
      const chat = {
        chat: vi.fn().mockResolvedValue({
          success: false,
          error: { code: 'UNREACHABLE', message: 'offline' },
        }),
      };
      const result = await runDemoAgentWithProvider(
        1, 2, 'Search for widgets',
        async () => dashboard(),
        undefined, 'run-no-progress',
        { chatClient: chat, verificationSettleMs: 1, maxSteps: 8 },
      );
      expect(result.status).toBe('PLAN_FAILED');
      expect(result.message).toContain("page didn't change");
      expect(result.totalSteps).toBe(2);
      expect(executeMock).toHaveBeenCalledTimes(2);
    } finally {
      propose.mockRestore();
    }
  });
});
