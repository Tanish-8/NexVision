/**
 * Live-test fix regressions (2026-12-21, Striver A2Z page):
 * open-section fast path, planner invalid-action repair, planning timeout.
 */
import { describe, it, expect, vi } from 'vitest';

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
  executeAction: vi.fn().mockImplementation(async ({ action }: { action: any }) => ({
    success: true,
    actionType: action?.type ?? 'click',
    elementId: action?.target?.elementId ?? 'elem-arrays',
    actionId: action?.id ?? 'action-1',
    timestamp: Date.now(),
  })),
}));

import { runDemoAgentWithProvider, withPlanningTimeout, PlanningTimeoutError } from './demoRunner.js';
import { parseOpenSectionGoal, findOpenSectionCandidate } from './openSection.js';
import { planNextStep } from '../shared/planner.js';
import type { PageRepresentation } from '../shared/types.js';
import type { ActionTarget } from '../shared/actions.js';

function arraysPage(expanded: boolean): PageRepresentation {
  return {
    schemaVersion: '1.0',
    metadata: {
      title: "Striver's A2Z DSA Sheet",
      url: 'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet?open=1997',
    },
    viewport: { width: 1280, height: 800 },
    elements: [
      {
        id: 'elem-59', role: 'button', tagName: 'button',
        accessibleName: 'Arrays', visibleText: 'Arrays',
        interactive: true, bounds: { x: 200, y: 500, width: 600, height: 50 },
        state: { visible: true, expanded },
        attributes: { 'aria-expanded': expanded ? 'true' : 'false' },
      },
      {
        id: 'elem-fundamentals', role: 'button', tagName: 'button',
        accessibleName: 'Fundamentals', visibleText: 'Fundamentals',
        interactive: true, bounds: { x: 220, y: 560, width: 560, height: 44 },
        state: { visible: expanded },
      },
    ],
  };
}

const arraysTarget: ActionTarget = {
  elementId: 'elem-59',
  point: { x: 500, y: 525 },
  viewportBounds: { x: 200, y: 500, width: 600, height: 50 },
  confidence: 1,
  observationId: 'obs-1',
  role: 'button',
};

describe('open-section fast path parsing/matching', () => {
  it('parses Hinglish and English open-section goals', () => {
    expect(parseOpenSectionGoal('Arrays wala section kholo')).toEqual({ label: 'arrays' });
    expect(parseOpenSectionGoal('open the Arrays section')).toEqual({ label: 'arrays' });
    expect(parseOpenSectionGoal('Sorting dikhao')).toEqual({ label: 'sorting' });
  });

  it('never fast-paths risky or reference-only goals', () => {
    expect(parseOpenSectionGoal('open checkout and pay')).toBeUndefined();
    expect(parseOpenSectionGoal('delete this section')).toBeUndefined();
    expect(parseOpenSectionGoal('open that one')).toBeUndefined();
    expect(parseOpenSectionGoal('search for laptops and open the first')).toBeUndefined();
  });

  it('matches the Arrays button and detects already-expanded', () => {
    const closed = findOpenSectionCandidate(arraysPage(false), [arraysTarget], 'arrays');
    expect(closed?.element.id).toBe('elem-59');
    expect(closed?.alreadyExpanded).toBe(false);
    const open = findOpenSectionCandidate(arraysPage(true), [arraysTarget], 'arrays');
    expect(open?.alreadyExpanded).toBe(true);
  });
});

describe('demoRunner open-section integration', () => {
  it('clicks the Arrays section without any model call', async () => {
    const chat = vi.fn().mockRejectedValue(new Error('model must not be called'));
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo',
      async () => arraysPage(false),
      undefined, 'run-arrays',
      { chatClient: { chat }, maxSteps: 1, verificationSettleMs: 1 },
    );
    expect(chat).not.toHaveBeenCalled();
    expect(result.steps[0]?.plan.actionType).toBe('click');
    expect(result.steps[0]?.plan.targetElementId).toBe('elem-59');
    expect(result.steps[0]?.execution?.success).toBe(true);
  });

  it('reports already-open section as completed without acting or modelling', async () => {
    const chat = vi.fn().mockRejectedValue(new Error('model must not be called'));
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo',
      async () => arraysPage(true),
      undefined, 'run-arrays-open',
      { chatClient: { chat }, verificationSettleMs: 1 },
    );
    expect(chat).not.toHaveBeenCalled();
    expect(result.status).toBe('COMPLETED');
    expect(result.message).toContain('already open');
    expect(result.steps[0]?.execution).toBeUndefined();
  });
});

describe('planner invalid-action repair', () => {
  it('repairs type-on-button into click for an open goal', async () => {
    const page = arraysPage(false);
    const result = await planNextStep(
      {
        goal: { id: 'g1', description: 'Arrays wala section kholo', intent: 'search' },
        context: {
          page,
          availableTargets: [arraysTarget],
          capturedAt: 1000,
          currentTime: 1000,
          stepIndex: 0,
          completion: { satisfied: false },
        },
        options: { minConfidence: 0, strictRoleMatching: false },
      },
      {
        name: 'bad-driver',
        proposeStep: async () => ({
          status: 'ACTION' as const,
          proposal: {
            targetElementId: 'elem-59',
            actionType: 'type' as const,
            payload: { text: 'Arrays', pressEnter: true },
            rationale: 'type Arrays',
          },
        }),
      },
    );
    expect(result.status).toBe('ACTION');
    if (result.status === 'ACTION') {
      expect(result.action.type).toBe('click');
      expect(result.rationale).toContain('Repaired');
    }
  });
});

describe('planning timeout cap', () => {
  it('rejects a hanging planning phase at the cap', async () => {
    await expect(
      withPlanningTimeout(new Promise(() => {}), 20, 'Planning'),
    ).rejects.toBeInstanceOf(PlanningTimeoutError);
  });

  it('passes through fast results', async () => {
    await expect(withPlanningTimeout(Promise.resolve(42), 1000)).resolves.toBe(42);
  });
});
