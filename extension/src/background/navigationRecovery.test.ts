/**
 * Milestone M1: Core Browser Agent Reliability & Recovery — Test Suite.
 *
 * Covers all 12 required M1 scenarios:
 * 1. Full navigation invalidates perception.
 * 2. Navigation causes re-perception.
 * 3. Old actions are rejected after navigation.
 * 4. New element IDs can be used after re-perception.
 * 5. Multiple navigation events do not create duplicate recovery loops.
 * 6. Navigation during an action is handled safely.
 * 7. Navigation followed by content-script reinjection succeeds.
 * 8. SPA URL change triggers appropriate refresh/re-grounding.
 * 9. Tab closure terminates cleanly.
 * 10. Recovery timeout terminates deterministically.
 * 11. Restricted navigation is handled safely.
 * 12. Stale asynchronous perception results are discarded.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  TabNavigationTracker,
  createTabNavigationTracker,
  NavigationRecoveryError
} from './navigationTracker.js';
import {
  runDemoAgentWithProvider,
  verifyActionEffect,
  type DemoRunResult
} from './demoRunner.js';
import { executeAction } from './executor.js';
import { createDomProvider } from './service-worker.js';
import { MessageType } from '../shared/types.js';
import type { PageRepresentation } from '../shared/types.js';
import type { IntendedAction, ActionTarget } from '../shared/actions.js';

function makeTarget(elementId: string, bounds = { x: 10, y: 10, width: 100, height: 40 }): ActionTarget {
  return {
    elementId,
    point: { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
    viewportBounds: bounds,
    confidence: 1.0,
    observationId: `obs-${elementId}`
  };
}

// ---------------------------------------------------------------------------
// Test Fixtures
// ---------------------------------------------------------------------------

const PAGE_A: PageRepresentation = {
  schemaVersion: '1.0',
  metadata: {
    title: 'Page A - Products',
    url: 'https://example.com/products',
    hostname: 'example.com',
    domain: 'example.com'
  },
  viewport: { width: 1280, height: 720 },
  elements: [
    {
      id: 'item-link-a',
      tagName: 'a',
      role: 'link',
      visibleText: 'View Laptop Details',
      interactive: true,
      bounds: { x: 50, y: 100, width: 200, height: 30 }
    }
  ]
};

const PAGE_B: PageRepresentation = {
  schemaVersion: '1.0',
  metadata: {
    title: 'Page B - Laptop Details',
    url: 'https://example.com/products/laptop-123',
    hostname: 'example.com',
    domain: 'example.com'
  },
  viewport: { width: 1280, height: 720 },
  elements: [
    {
      id: 'buy-now-button-b',
      tagName: 'button',
      role: 'button',
      visibleText: 'Buy Now',
      interactive: true,
      bounds: { x: 100, y: 300, width: 150, height: 45 }
    }
  ]
};

const SPA_PAGE_INITIAL: PageRepresentation = {
  schemaVersion: '1.0',
  metadata: {
    title: 'Single Page App',
    url: 'https://spa.example.com/#/home'
  },
  viewport: { width: 1280, height: 720 },
  elements: [
    {
      id: 'spa-nav-btn',
      tagName: 'button',
      role: 'button',
      visibleText: 'Go to Settings',
      interactive: true,
      bounds: { x: 10, y: 10, width: 100, height: 30 }
    }
  ]
};

const SPA_PAGE_UPDATED: PageRepresentation = {
  schemaVersion: '1.0',
  metadata: {
    title: 'SPA Settings',
    url: 'https://spa.example.com/#/settings'
  },
  viewport: { width: 1280, height: 720 },
  elements: [
    {
      id: 'spa-save-btn',
      tagName: 'button',
      role: 'button',
      visibleText: 'Save Preferences',
      interactive: true,
      bounds: { x: 50, y: 200, width: 120, height: 35 }
    }
  ]
};

describe('Milestone M1: Core Browser Agent Reliability & Recovery', () => {
  const originalChrome = globalThis.chrome;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.chrome = originalChrome;
    vi.restoreAllMocks();
  });

  // -------------------------------------------------------------------------
  // 1. Full navigation invalidates perception
  // -------------------------------------------------------------------------
  it('1. Full navigation invalidates current PageRepresentation and monotonic epoch', () => {
    const tracker = createTabNavigationTracker(101, 'run-m1-1', {
      initialUrl: 'https://example.com/page-a'
    });

    const initialEpoch = tracker.epoch;
    expect(initialEpoch).toBe(1);
    expect(tracker.isStale(initialEpoch)).toBe(false);

    // Simulate navigation started on the active tab
    tracker.notifyNavigationStarted('https://example.com/page-b');

    // Epoch must increment monotonically
    expect(tracker.epoch).toBe(2);
    expect(tracker.navigationCount).toBe(1);
    expect(tracker.status).toBe('loading');

    // The initial perception epoch must now be flagged as stale
    expect(tracker.isStale(initialEpoch)).toBe(true);
    expect(() => tracker.assertValid(initialEpoch)).toThrow(NavigationRecoveryError);
    expect(() => tracker.assertValid(initialEpoch)).toThrow(/Page navigated/);

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 2. Navigation causes re-perception
  // -------------------------------------------------------------------------
  it('2. Navigation causes re-perception and returns fresh page representation', async () => {
    let currentPage = PAGE_A;
    const domProvider = vi.fn().mockImplementation(async () => currentPage);

    const tracker = createTabNavigationTracker(101, 'run-m1-2', {
      initialUrl: PAGE_A.metadata.url
    });

    const action: IntendedAction = {
      id: 'act-nav-2',
      type: 'click',
      target: makeTarget('item-link-a')
    };

    // Before action verification, simulate that action triggers navigation to Page B
    currentPage = PAGE_B;
    tracker.notifyNavigationStarted(PAGE_B.metadata.url);
    tracker.notifyNavigationCompleted(PAGE_B.metadata.url);

    const verification = await verifyActionEffect(
      action,
      PAGE_A,
      domProvider,
      10,
      { success: true, actionType: 'click', elementId: 'item-link-a', actionId: 'act-1', timestamp: Date.now() },
      tracker,
      1 // preExecEpoch
    );

    expect(verification.verified).toBe(true);
    expect(verification.message).toContain('Navigated to https://example.com/products/laptop-123');
    expect(verification.afterPage).toBeDefined();
    expect(verification.afterPage?.metadata.url).toBe(PAGE_B.metadata.url);
    expect(verification.afterPage?.elements[0]?.id).toBe('buy-now-button-b');
    expect(tracker.recoveryCount).toBe(1);

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 3. Old actions are rejected after navigation
  // -------------------------------------------------------------------------
  it('3. Old actions planned against previous page are rejected before execution', async () => {
    const tracker = createTabNavigationTracker(101, 'run-m1-3', {
      initialUrl: 'https://example.com/page-a'
    });

    // An action was planned against epoch 1
    const plannedEpoch = tracker.epoch; // 1
    const oldAction: IntendedAction = {
      id: 'act-old-3',
      type: 'click',
      target: makeTarget('item-link-a')
    };

    // User or link navigates the tab before the action executes
    tracker.notifyNavigationStarted('https://example.com/page-b');
    expect(tracker.epoch).toBe(2);

    // Attempting to execute the old action with expectedEpoch: 1 must be rejected
    const execResult = await executeAction(
      { action: oldAction, tabId: 101 },
      { expectedEpoch: plannedEpoch, navigationTracker: tracker }
    );

    expect(execResult.success).toBe(false);
    if (execResult.success) throw new Error('Expected execution failure');
    expect(execResult.reason).toBe('TARGET_NOT_FOUND');
    expect(execResult.message).toContain('target element was invalidated');

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 4. New element IDs can be used after re-perception
  // -------------------------------------------------------------------------
  it('4. New element IDs can be executed successfully after re-perception', async () => {
    const sendMessageMock = vi.fn().mockResolvedValue({
      success: true,
      data: {
        success: true,
        actionType: 'click',
        elementId: 'buy-now-button-b',
        actionId: 'act-new-1',
        timestamp: Date.now()
      }
    });

    globalThis.chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 101, url: PAGE_B.metadata.url, status: 'complete' }),
        sendMessage: sendMessageMock
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-4', {
      initialUrl: PAGE_A.metadata.url
    });

    // Navigate to Page B
    tracker.notifyNavigationStarted(PAGE_B.metadata.url);
    tracker.notifyNavigationCompleted(PAGE_B.metadata.url);
    const newEpoch = tracker.epoch; // 2

    // Action targeting the new element on Page B with newEpoch
    const newAction: IntendedAction = {
      id: 'act-new-4',
      type: 'click',
      target: makeTarget('buy-now-button-b')
    };

    const execResult = await executeAction(
      { action: newAction, tabId: 101 },
      { expectedEpoch: newEpoch, navigationTracker: tracker }
    );

    expect(execResult.success).toBe(true);
    if (!execResult.success) throw new Error('Expected execution success');
    expect(execResult.elementId).toBe('buy-now-button-b');
    expect(sendMessageMock).toHaveBeenCalledOnce();

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 5. Multiple navigation events do not create duplicate recovery loops
  // -------------------------------------------------------------------------
  it('5. Multiple rapid navigation events do not create duplicate recovery loops', async () => {
    let getCallCount = 0;
    const tabStatusSequence = ['loading', 'loading', 'complete'];

    const getMock = vi.fn().mockImplementation(async () => {
      const status = tabStatusSequence[Math.min(getCallCount++, tabStatusSequence.length - 1)];
      return { id: 101, url: 'https://example.com/final', status };
    });

    globalThis.chrome = {
      tabs: {
        get: getMock
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-5', {
      initialUrl: 'https://example.com/start'
    });

    // Rapid successive navigation events (Redirect 1 -> Redirect 2)
    tracker.notifyNavigationStarted('https://example.com/redirect-1');
    tracker.notifyNavigationStarted('https://example.com/redirect-2');
    tracker.notifyNavigationStarted('https://example.com/final');

    expect(tracker.epoch).toBe(4);
    expect(tracker.navigationCount).toBe(3);

    // Call waitForReady concurrently from 3 distinct places
    const waitPromise1 = tracker.waitForReady({ timeoutMs: 2000, settleMs: 50 });
    const waitPromise2 = tracker.waitForReady({ timeoutMs: 2000, settleMs: 50 });
    const waitPromise3 = tracker.waitForReady({ timeoutMs: 2000, settleMs: 50 });

    // They must share the identical in-flight promise
    expect(waitPromise1).toBe(waitPromise2);
    expect(waitPromise2).toBe(waitPromise3);

    await Promise.all([waitPromise1, waitPromise2, waitPromise3]);

    expect(tracker.status).toBe('complete');
    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 6. Navigation during an action is handled safely
  // -------------------------------------------------------------------------
  it('6. Navigation during action execution is handled safely and verified via new page', async () => {
    const tracker = createTabNavigationTracker(101, 'run-m1-6', {
      initialUrl: PAGE_A.metadata.url
    });

    const preExecEpoch = tracker.epoch;

    // Simulate action execution IPC transport failing because page unloads
    const navAction: IntendedAction = {
      id: 'act-nav-6',
      type: 'click',
      target: makeTarget('item-link-a')
    };

    // Navigation started while action was in flight
    tracker.notifyNavigationStarted(PAGE_B.metadata.url);

    // executeAction detects that navigation occurred during execution
    const execResult = await executeAction(
      { action: navAction, tabId: 101 },
      { expectedEpoch: preExecEpoch, navigationTracker: tracker }
    );

    // It was cleanly recognized that navigation occurred rather than throwing unhandled error
    expect(execResult.success).toBe(false);
    if (execResult.success) throw new Error('Expected execution failure');
    expect(execResult.reason).toBe('TARGET_NOT_FOUND');

    // Post-action verification safely recovers and verifies against Page B
    tracker.notifyNavigationCompleted(PAGE_B.metadata.url);
    const domProvider = vi.fn().mockResolvedValue(PAGE_B);

    const verification = await verifyActionEffect(
      navAction,
      PAGE_A,
      domProvider,
      10,
      execResult,
      tracker,
      preExecEpoch
    );

    expect(verification.verified).toBe(true);
    expect(verification.message).toContain('Navigated to https://example.com/products/laptop-123');
    expect(verification.afterPage?.metadata.url).toBe(PAGE_B.metadata.url);

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 7. Navigation followed by content-script reinjection succeeds
  // -------------------------------------------------------------------------
  it('7. Navigation followed by content-script reinjection succeeds cleanly', async () => {
    let scriptInjected = false;
    let messageCalls = 0;

    const executeScriptMock = vi.fn().mockImplementation(async () => {
      scriptInjected = true;
    });

    const sendMessageMock = vi.fn().mockImplementation(async () => {
      messageCalls++;
      if (!scriptInjected) {
        // First call fails because content script was missing in the newly loaded page
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      return { success: true, data: PAGE_B };
    });

    globalThis.chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 101, url: PAGE_B.metadata.url, status: 'complete' }),
        sendMessage: sendMessageMock
      },
      scripting: {
        executeScript: executeScriptMock
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-7', {
      initialUrl: PAGE_B.metadata.url
    });

    const domProvider = createDomProvider(101, tracker);
    const resultPage = await domProvider();

    expect(executeScriptMock).toHaveBeenCalledOnce();
    expect(executeScriptMock).toHaveBeenCalledWith({
      target: { tabId: 101 },
      files: ['content/content-script.js']
    });
    expect(resultPage.metadata.url).toBe(PAGE_B.metadata.url);
    expect(resultPage.elements[0]?.id).toBe('buy-now-button-b');

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 8. SPA URL change triggers appropriate refresh/re-grounding
  // -------------------------------------------------------------------------
  it('8. SPA same-document URL changes trigger appropriate invalidation and re-grounding', async () => {
    const onUpdatedCallbacks: Array<(tabId: number, changeInfo: any, tab: any) => void> = [];

    globalThis.chrome = {
      tabs: {
        onUpdated: {
          addListener: vi.fn().mockImplementation((cb) => onUpdatedCallbacks.push(cb)),
          removeListener: vi.fn()
        },
        onRemoved: {
          addListener: vi.fn(),
          removeListener: vi.fn()
        }
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-8', {
      initialUrl: SPA_PAGE_INITIAL.metadata.url
    });

    expect(tracker.epoch).toBe(1);
    expect(tracker.currentUrl).toBe('https://spa.example.com/#/home');

    // Listen for tracker events
    const events: any[] = [];
    tracker.onNavigation((e) => events.push(e));

    // Simulate SPA route change (history.pushState / hashchange) via onUpdated event without full reload
    const onUpdated = onUpdatedCallbacks[0]!;
    onUpdated(101, { url: SPA_PAGE_UPDATED.metadata.url }, { id: 101, url: SPA_PAGE_UPDATED.metadata.url });

    expect(tracker.epoch).toBe(2);
    expect(tracker.currentUrl).toBe('https://spa.example.com/#/settings');
    expect(tracker.isStale(1)).toBe(true);
    expect(events.some(e => e.type === 'url_changed')).toBe(true);

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 9. Tab closure terminates cleanly
  // -------------------------------------------------------------------------
  it('9. Tab closure terminates cleanly with deterministic failure status', async () => {
    const tracker = createTabNavigationTracker(101, 'run-m1-9', {
      initialUrl: 'https://example.com'
    });

    // Simulate tab closed event
    tracker.notifyTabClosed();

    expect(tracker.isClosed).toBe(true);
    expect(tracker.isStale(1)).toBe(true);

    // waitForReady must reject immediately with TAB_CLOSED
    await expect(tracker.waitForReady()).rejects.toThrow(NavigationRecoveryError);
    await expect(tracker.waitForReady()).rejects.toThrow(/Tab 101 was closed/);

    // runDemoAgentWithProvider must terminate cleanly with NAVIGATION_FAILED
    const domProvider = vi.fn();
    const result = await runDemoAgentWithProvider(
      101,
      202,
      'Search for laptops',
      domProvider,
      undefined,
      'run-m1-9',
      { navigationTracker: tracker }
    );

    expect(result.status).toBe('NAVIGATION_FAILED');
    expect(result.message).toContain('Tab 101 was closed during task execution');
    expect(domProvider).not.toHaveBeenCalled();

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 10. Recovery timeout terminates deterministically
  // -------------------------------------------------------------------------
  it('10. Recovery timeout terminates deterministically without infinite loop', async () => {
    globalThis.chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 101, url: 'https://slow.example.com', status: 'loading' })
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-10', {
      initialUrl: 'https://slow.example.com'
    });
    tracker.notifyNavigationStarted('https://slow.example.com');

    // Bounded timeout of 100ms
    const startMs = Date.now();
    let thrownError: any;
    try {
      await tracker.waitForReady({ timeoutMs: 100, settleMs: 10 });
    } catch (err) {
      thrownError = err;
    }

    const elapsed = Date.now() - startMs;
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(1000); // Must be bounded, no huge global sleep

    expect(thrownError).toBeInstanceOf(NavigationRecoveryError);
    expect(thrownError.code).toBe('PAGE_NEVER_READY');
    expect(thrownError.message).toContain('Navigation timed out');

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 11. Restricted navigation is handled safely
  // -------------------------------------------------------------------------
  it('11. Restricted navigation is detected and terminates safely without injecting scripts', async () => {
    const executeScriptMock = vi.fn();
    globalThis.chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 101, url: 'chrome://extensions', status: 'complete' }),
        sendMessage: vi.fn()
      },
      scripting: {
        executeScript: executeScriptMock
      }
    } as any;

    const tracker = createTabNavigationTracker(101, 'run-m1-11', {
      initialUrl: 'chrome://extensions'
    });

    expect(tracker.isRestricted).toBe(true);

    // Script injection and execution must be rejected
    await expect(tracker.waitForReady()).rejects.toThrow(NavigationRecoveryError);
    await expect(tracker.waitForReady()).rejects.toThrow(/Cannot inspect or automate restricted URL/);

    const domProvider = createDomProvider(101, tracker);
    await expect(domProvider()).rejects.toThrow(/restricted URL/);

    // Script must never be executed on restricted browser pages
    expect(executeScriptMock).not.toHaveBeenCalled();

    // Agent run returns deterministic NAVIGATION_FAILED
    const runResult = await runDemoAgentWithProvider(
      101,
      202,
      'Automate extensions',
      domProvider,
      undefined,
      'run-m1-11',
      { navigationTracker: tracker }
    );

    expect(runResult.status).toBe('NAVIGATION_FAILED');
    expect(runResult.message).toContain('Cannot inspect or automate restricted URL');

    tracker.dispose();
  });

  // -------------------------------------------------------------------------
  // 12. Stale asynchronous perception results are discarded
  // -------------------------------------------------------------------------
  it('12. Stale asynchronous perception results arriving after newer navigation are discarded', async () => {
    let perceptionCall = 0;
    const domProvider = vi.fn().mockImplementation(async () => {
      perceptionCall++;
      if (perceptionCall === 1) {
        // Slow initial perception: while it runs, the page navigates!
        await new Promise(r => setTimeout(r, 40));
        return PAGE_A;
      }
      return PAGE_B;
    });

    const tracker = createTabNavigationTracker(101, 'run-m1-12', {
      initialUrl: PAGE_A.metadata.url
    });

    const initialEpoch = tracker.epoch; // 1

    // Start perception
    const perceptionPromise = domProvider();

    // In the meantime, navigation occurs to Page B
    tracker.notifyNavigationStarted(PAGE_B.metadata.url);
    tracker.notifyNavigationCompleted(PAGE_B.metadata.url);
    expect(tracker.epoch).toBe(2);

    // Perception P1 resolves
    const p1Result = await perceptionPromise;
    expect(p1Result.metadata.url).toBe(PAGE_A.metadata.url);

    // Caller verifies against tracker epoch: P1 is stale!
    expect(tracker.isStale(initialEpoch)).toBe(true);

    // Discard P1 and re-perceive for current epoch 2
    const freshPerception = await domProvider();
    expect(freshPerception.metadata.url).toBe(PAGE_B.metadata.url);
    expect(tracker.isStale(tracker.epoch)).toBe(false);

    tracker.dispose();
  });
});
