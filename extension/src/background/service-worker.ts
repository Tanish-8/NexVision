/**
 * Background service worker for SIH26171 extension.
 * Coordinates between popup and content script.
 */

import { MessageType } from '../shared/types.js';
import { sendToTab, MessageRouter, dispatchMessageToRouter } from '../shared/messaging.js';
import type {
  ExtensionMessage,
  ExtensionResponse,
  PageRepresentation,
  ScreenshotCaptureOptions,
  ScreenshotCaptureResult,
  UnifiedPerceptionRequest,
  ExecuteActionRequest,
  ExecutionResult,
  RunAgentStepRequest,
  StartAgentRequest,
  StartAgentResponseData,
  CancelAgentRequest,
  CancelAgentResponseData,
  AgentProgressEvent,
  AgentCompletedEvent,
  AgentFailedEvent,
  GetAgentStatusResponseData,
  ChatRequest,
  ChatResponseData,
  ChatResearchContext,
  CheckHealthResponseData
} from '../shared/types.js';
import { captureVisibleTab } from './screenshot.js';
import { perceivePage } from './orchestrator.js';
import type {
  DomPerceptionProvider,
  ScreenshotProvider,
  VisualPerceptionAdapter,
  VisualObservation,
  UnifiedPerceptionResult
} from './orchestrator.js';
import { createLlamaVisionAdapter } from './llamaVisionAdapter.js';
import { runDemoAgentWithProvider } from './demoRunner.js';
import type { DemoRunResult, DemoStep } from './demoRunner.js';
import { executeAction } from './executor.js';
import { DefaultLocalLlamaChatClient } from './localAgent.js';
import { sanitizePageRepresentation } from '../privacy/sanitizer.js';
import {
  isRestrictedUrl,
  buildRestrictedPageContext,
  buildUnavailablePageContext,
  buildPageChatContext,
  buildChatUserPrompt,
  guardNumericClaims,
  CHAT_SYSTEM_PROMPT
} from './chatContext.js';
import { executeChatResearch } from './chatResearcher.js';
import { TabNavigationTracker, createTabNavigationTracker } from './navigationTracker.js';
import { extractVisitedLabels } from './crossPageOpen.js';
import {
  mergeVisitedPages,
  sanitizeVisitedPage,
  type VisitedPageMemory,
} from '../assistant/conversationState.js';
import {
  deserializePopupState,
  serializePopupState,
  POPUP_STORAGE_KEY,
} from '../popup/persistence.js';

/** Persists visited-page memory into the popup's local storage record. */
async function persistVisitedPages(pages: readonly VisitedPageMemory[]): Promise<void> {
  try {
    const area = (globalThis as any).chrome?.storage?.local;
    if (!area?.get || !area?.set) return;
    const stored = await area.get(POPUP_STORAGE_KEY);
    const persisted = deserializePopupState(stored?.[POPUP_STORAGE_KEY]);
    const assistantState = mergeVisitedPages(persisted.assistantState, pages);
    await area.set({
      [POPUP_STORAGE_KEY]: serializePopupState(persisted.messages, assistantState),
    });
  } catch {
    // Storage unavailable: visited memory simply will not persist.
  }
}

async function recordVisitedPage(page: PageRepresentation): Promise<void> {
  const clean = sanitizeVisitedPage({
    url: page.metadata?.url,
    title: page.metadata?.title,
    labels: extractVisitedLabels(page),
    visitedAt: Date.now(),
  });
  if (clean) await persistVisitedPages([clean]);
}

function crossPageOptions(
  tabId: number,
  payload?: { contextTerms?: readonly string[]; routeHint?: string; visitedPages?: readonly VisitedPageMemory[] },
) {
  return {
    contextTerms: (payload?.contextTerms ?? []).slice(0, 40),
    routeHint: payload?.routeHint?.slice(0, 120),
    visitedPages: (payload?.visitedPages ?? [])
      .map((p) => sanitizeVisitedPage(p))
      .filter((p): p is VisitedPageMemory => Boolean(p))
      .slice(-30),
    onVisitedPagesUpdated: (pages: readonly VisitedPageMemory[]) => {
      void persistVisitedPages(pages);
    },
    navigateToUrl: async (url: string): Promise<boolean> => {
      try {
        const target = new URL(url);
        const tab = await chrome.tabs.get(tabId);
        if (!tab?.url || new URL(tab.url).origin !== target.origin) return false;
        await chrome.tabs.update(tabId, { url: `${target.origin}${target.pathname}` });
        return true;
      } catch {
        return false;
      }
    },
    navigateBack: async (): Promise<boolean> => {
      try {
        await chrome.tabs.goBack(tabId);
        return true;
      } catch {
        return false;
      }
    },
  };
}


export const router = new MessageRouter();

/**
 * Log when service worker starts
 */
console.log('[SIH26171] Background service worker started');

/**
 * Handle messages from popup — forwards DOM inspection request to content script.
 */
router.register(MessageType.INSPECT_PAGE_REQUEST, async (
  payload: any,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse> => {
  try {
    // Get the active tab
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const activeTab = tabs[0];

    if (!activeTab?.id) {
      return {
        success: false,
        error: 'No active tab found'
      };
    }

    // Send request to content script in the active tab
    const response = await sendToTab<PageRepresentation>(
      activeTab.id,
      MessageType.INSPECT_PAGE_REQUEST,
      payload
    );

    return response;
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Background error'
    };
  }
});

/**
 * Resolves the active browser tab, even when an extension DevTools window is focused.
 */
export async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  // 1. Query active tab in the last focused normal browser window
  let tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true, windowType: 'normal' });
  if (tabs[0]) return tabs[0];

  // 2. Query active tab in the current window
  tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tabs[0]) return tabs[0];

  // 3. When DevTools is focused, find the last focused normal browser window
  if (typeof chrome.windows?.getLastFocused === 'function') {
    try {
      const normalWindow = await chrome.windows.getLastFocused({ windowTypes: ['normal'] });
      if (normalWindow?.id) {
        tabs = await chrome.tabs.query({ active: true, windowId: normalWindow.id });
        if (tabs[0]) return tabs[0];
      }
    } catch {
      // Fall through to normal window query
    }
  }

  // 4. Query active tab in any normal browser window
  tabs = await chrome.tabs.query({ active: true, windowType: 'normal' });
  if (tabs[0]) return tabs[0];

  // 5. Fallback to any active tab
  tabs = await chrome.tabs.query({ active: true });
  return tabs[0];
}

/**
 * DOM IPC timeout in milliseconds.
 * Prevents indefinite hangs when the content script is absent or unresponsive.
 */
export const DOM_IPC_TIMEOUT_MS = 5000;

/**
 * Determines whether an IPC error indicates that the content script is missing
 * or the communication channel could not be established (recoverable transport failure).
 *
 * Does NOT match application-level extraction errors returned by the content script.
 */
export function isMissingReceiverError(errorMsg?: string): boolean {
  if (!errorMsg || typeof errorMsg !== 'string') return false;
  const lower = errorMsg.toLowerCase();
  return (
    lower.includes('could not establish connection') ||
    lower.includes('receiving end does not exist') ||
    lower.includes('message port closed') ||
    lower.includes('connection reset') ||
    lower.includes('frame with id') ||
    lower.includes('recipient does not exist') ||
    lower.includes('no tab with id')
  );
}

/**
 * Create an async DOM perception provider that retrieves PageRepresentation
 * from the content script running in the given tab via IPC.
 *
 * Reuses the existing INSPECT_PAGE_REQUEST / sendToTab path that content-script.ts
 * already handles — no new message type is required.
 *
 * Throws on:
 * - Content script absent or unresponsive (response.success === false)
 * - IPC timeout (DOM_IPC_TIMEOUT_MS exceeded)
 * - Unexpected messaging transport errors
 *
 * The caller (perceivePage) catches these throws and maps them to origin 'dom'.
 */
/**
 * Active script injection tracking map to deduplicate concurrent injections per tab.
 */
const activeInjections = new Map<number, Promise<void>>();

export function createDomProvider(tabId: number, tracker?: TabNavigationTracker): DomPerceptionProvider {
  async function getPageRepresentation(): Promise<PageRepresentation> {
    if (tracker) {
      if (tracker.isClosed) {
        throw new Error(`Tab ${tabId} was closed`);
      }
      if (tracker.isRestricted) {
        throw new Error(`Cannot inject content script into restricted URL: ${tracker.currentUrl ?? 'restricted'}`);
      }
      if (tracker.status === 'loading') {
        await tracker.waitForReady();
      }
    }

    let response: ExtensionResponse<PageRepresentation>;
    try {
      response = await sendToTab<PageRepresentation>(
        tabId,
        MessageType.INSPECT_PAGE_REQUEST
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      response = { success: false, error: msg };
    }

    if (response.success && response.data != null) {
      return response.data;
    }

    const initialError = response.error ?? 'Content script returned failure for DOM perception';

    // If it's NOT a missing receiver transport failure, it's an application-level error
    // (e.g. DOM extraction failure): preserve and throw the original error without reinjection.
    if (!isMissingReceiverError(initialError)) {
      throw new Error(initialError);
    }

    // Recoverable transport failure (receiver missing): attempt injection if scripting API is available
    if (typeof chrome === 'undefined' || !(chrome as any)?.scripting?.executeScript) {
      throw new Error(initialError);
    }

    // Restrict injection on unscriptable browser schemes
    if (typeof chrome !== 'undefined' && chrome?.tabs?.get) {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab?.url && (
          tab.url.startsWith('chrome://') ||
          tab.url.startsWith('chrome-extension://') ||
          tab.url.startsWith('edge://') ||
          tab.url.startsWith('devtools://') ||
          tab.url.startsWith('view-source:') ||
          tab.url.startsWith('about:')
        )) {
          throw new Error(`Cannot inject content script into restricted URL: ${tab.url}`);
        }
      } catch (tabErr: unknown) {
        if (tabErr instanceof Error && tabErr.message.includes('Cannot inject')) {
          throw tabErr;
        }
        // If tabs.get is unavailable or tab doesn't have URL, proceed with executeScript
      }
    }

    // Programmatically inject content script (deduplicated across concurrent callers)
    try {
      if (activeInjections.has(tabId)) {
        await activeInjections.get(tabId);
      } else {
        const injectPromise = (chrome as any).scripting.executeScript({
          target: { tabId },
          files: ['content/content-script.js']
        });
        activeInjections.set(tabId, injectPromise);
        try {
          await injectPromise;
        } finally {
          activeInjections.delete(tabId);
        }
      }
    } catch (injectErr: unknown) {
      const msg = injectErr instanceof Error ? injectErr.message : String(injectErr);
      throw new Error(`Failed to inject content script: ${msg}`);
    }

    // Bounded readiness verification retry (up to 3 attempts with exponential backoff)
    const READINESS_DELAYS_MS = [25, 50, 100];
    let retryResponse: ExtensionResponse<PageRepresentation> | undefined;

    for (const delay of READINESS_DELAYS_MS) {
      await new Promise(r => setTimeout(r, delay));

      try {
        retryResponse = await sendToTab<PageRepresentation>(
          tabId,
          MessageType.INSPECT_PAGE_REQUEST
        );
      } catch (retryErr: unknown) {
        const msg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        retryResponse = { success: false, error: msg };
      }

      if (retryResponse.success && retryResponse.data != null) {
        return retryResponse.data;
      }

      // If it returned an explicit application error, stop retrying immediately
      if (!isMissingReceiverError(retryResponse.error)) {
        throw new Error(retryResponse.error ?? 'Content script returned failure for DOM perception after injection');
      }
    }

    throw new Error(retryResponse?.error ?? 'Content script failed to respond after injection');
  }

  return async (): Promise<PageRepresentation> => {
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const timeoutPromise = new Promise<never>((_, reject) => {
      timerId = setTimeout(
        () => reject(new Error(`DOM perception timed out after ${DOM_IPC_TIMEOUT_MS}ms`)),
        DOM_IPC_TIMEOUT_MS
      );
    });

    const ipcPromise = getPageRepresentation();

    try {
      return await Promise.race([ipcPromise, timeoutPromise]);
    } finally {
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      // Attach no-op error handler to suppress unhandled rejections if ipcPromise settles after timeout
      ipcPromise.catch(() => {});
    }
  };
}

/**
 * Minimal local null implementation of VisualPerceptionAdapter.
 * Always returns zero observations (success).
 *
 * Phase 2D runtime adapter — enables the full pipeline without a real vision model.
 * Replace with a real adapter in a future phase.
 *
 * Declared locally to preserve the extension TypeScript project boundary
 * (extension/tsconfig.json rootDir: ./src). The vision workspace is NOT imported here.
 */
export const nullVisionAdapter: VisualPerceptionAdapter = {
  name: 'NullVisionAdapter',
  async perceive(_input) {
    return {
      success: true,
      observations: [] as VisualObservation[]
    };
  }
};

/**
 * Handle screenshot capture requests.
 */
router.register(MessageType.CAPTURE_SCREENSHOT_REQUEST, async (
  payload: ScreenshotCaptureOptions | undefined,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<ScreenshotCaptureResult>> => {
  try {
    const activeTab = await getActiveTab();

    if (!activeTab) {
      return {
        success: false,
        error: 'No active tab found'
      };
    }

    const result = await captureVisibleTab(activeTab.windowId, payload);
    return {
      success: true,
      data: result
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Screenshot capture failed'
    };
  }
});

/**
 * Handle unified perception requests (Phase 2D / Phase 2E-2B).
 *
 * Orchestrates DOM perception (via content-script IPC), screenshot capture,
 * and vision processing into a single UnifiedPerceptionResult using the Phase 2C
 * perceivePage() orchestrator with Phase 2E-2B real local llama.cpp vision adapter.
 *
 * NOTE: CSS viewport dimensions (from DOM perception) are used as image dimensions
 * passed to the vision adapter. On high-DPI displays, captureVisibleTab captures at
 * physical device pixel dimensions (e.g. 2× on Retina). DOM CSS-pixel coordinates
 * versus screenshot physical-pixel coordinates may differ; coordinate normalization
 * is deferred to Phase 3.
 *
 * Privacy guarantees:
 * - Screenshot dataUrl is NOT forwarded in the result (stripped by perceivePage).
 * - No form values, passwords, cookies, localStorage, or sessionStorage are read.
 */
router.register(MessageType.UNIFIED_PERCEPTION_REQUEST, async (
  _payload: UnifiedPerceptionRequest | undefined,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<UnifiedPerceptionResult>> => {
  try {
    const activeTab = await getActiveTab();

    if (!activeTab?.id) {
      return {
        success: false,
        error: 'No active tab found'
      };
    }

    const domProvider: DomPerceptionProvider = createDomProvider(activeTab.id);

    const screenshotProvider: ScreenshotProvider = async () => {
      // captureVisibleTab uses activeTab.windowId; this is set by getActiveTab().
      const result = await captureVisibleTab(activeTab.windowId);
      return {
        format: result.format,
        timestamp: result.timestamp,
        dataUrl: result.dataUrl,  // passed to vision adapter; NOT forwarded in final result
        dimensions: result.dimensions
      };
    };

    const visionAdapter = createLlamaVisionAdapter();
    const result = await perceivePage(domProvider, screenshotProvider, visionAdapter);

    return {
      success: true,
      data: result
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unified perception failed'
    };
  }
});

/**
 * Handle action execution requests.
 */
router.register<ExecuteActionRequest>(MessageType.EXECUTE_ACTION_REQUEST, async (
  payload: ExecuteActionRequest,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<ExecutionResult>> => {
  try {
    const result = await executeAction(payload);
    return {
      success: true,
      data: result
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Action execution failed'
    };
  }
});

/**
 * Broadcast an event to extension listeners (popup, sidepanel, options).
 * Safely catches any rejections if no receiver is currently open.
 */
function broadcastEvent<T>(type: string, payload: T): void {
  try {
    if (typeof chrome !== 'undefined' && chrome?.runtime?.sendMessage) {
      chrome.runtime.sendMessage({ type, payload }).catch(() => {
        // Safe: popup or listener might not be open right now
      });
    }
  } catch {
    // Ignore runtime unavailable errors
  }
}

interface AgentRunState {
  runId: string;
  /** Monotonic generation: stale async completions can never overwrite a newer run. */
  generation: number;
  tabId: number;
  goal: string;
  active: boolean;
  status: string;
  steps: DemoStep[];
  result?: DemoRunResult;
  lastError?: string;
  startedAt: number;
  controller: AbortController;
  /** Settlement promise for interruption/cancel waits. */
  promise?: Promise<DemoRunResult | undefined>;
}

let currentAgentRun: AgentRunState | null = null;
let agentGeneration = 0;

/**
 * How long a new instruction waits for the interrupted run to settle before
 * starting anyway. Cancellation is checked at every stage, so a healthy run
 * settles in milliseconds; the cap only guards a wedged await. The aborted
 * run can take no further actions either way (signal checks precede them),
 * and generation guards keep its late events from touching the new run.
 */
export const INTERRUPT_SETTLE_TIMEOUT_MS = 3000;
/** Cap for the cancel handler's settlement wait (status accuracy). */
export const CANCEL_SETTLE_TIMEOUT_MS = 3000;

/**
 * Heartbeat interval in milliseconds to keep the MV3 Service Worker alive
 * during long-running background local inference.
 *
 * Chromium MV3 service workers terminate after ~30 seconds of inactivity.
 * Periodic calls to chrome.* APIs reset the idle timer.
 */
export const KEEPALIVE_INTERVAL_MS = 15000;

let keepaliveTimer: ReturnType<typeof setInterval> | null = null;

/**
 * Returns true if the agent keepalive heartbeat is currently active.
 */
export function isAgentKeepaliveActive(): boolean {
  return keepaliveTimer !== null;
}

/**
 * Starts the keepalive heartbeat timer if not already active.
 * Periodically calls chrome.runtime.getPlatformInfo() while an agent run is active.
 */
export function startAgentKeepalive(intervalMs: number = KEEPALIVE_INTERVAL_MS): void {
  if (keepaliveTimer !== null) {
    return; // Prevent duplicate keepalive intervals
  }

  keepaliveTimer = setInterval(() => {
    if (!currentAgentRun || !currentAgentRun.active) {
      stopAgentKeepalive();
      return;
    }

    try {
      if (typeof chrome !== 'undefined' && chrome.runtime?.getPlatformInfo) {
        const promise = chrome.runtime.getPlatformInfo();
        if (promise && typeof (promise as any).catch === 'function') {
          (promise as Promise<any>).catch(() => {});
        }
      }
    } catch {
      // Ignore heartbeat errors
    }
  }, intervalMs);
}

/**
 * Stops and clears the keepalive heartbeat timer.
 */
export function stopAgentKeepalive(): void {
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

/**
 * Test helper to reset current agent run state and keepalive.
 */
export function _resetAgentRunStateForTesting(): void {
  stopAgentKeepalive();
  if (currentAgentRun?.active) currentAgentRun.controller.abort();
  currentAgentRun = null;
  agentGeneration++;
}

/** Aborts a run's cancellation signal. Returns true if it was active. */
function cancelRun(run: AgentRunState): boolean {
  if (!run.active) return false;
  if (!run.controller.signal.aborted) run.controller.abort();
  return true;
}

/** Waits for a run to settle, bounded so a wedged await cannot block forever. */
async function awaitRunSettled(run: AgentRunState, timeoutMs: number): Promise<void> {
  if (!run.promise) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      run.promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

type StartRunOutcome =
  | { ok: true; run: AgentRunState; interruptedRunId?: string }
  | { ok: false; error: string };

/**
 * Single-active-task lifecycle shared by START_AGENT_REQUEST and
 * RUN_AGENT_STEP_REQUEST. Starting a run while another is active cancels
 * the previous run first (new-instruction interruption) and waits for it
 * to settle, so two runs never race on the same tab. A duplicate start
 * with the same runId returns the existing run instead of racing itself.
 */
async function startAgentRun(
  payload: StartAgentRequest,
): Promise<StartRunOutcome> {
  let tabId = payload?.tabId;
  let windowId = payload?.windowId;

  if (tabId === undefined) {
    const activeTab = await getActiveTab();
    tabId = activeTab?.id;
    windowId = activeTab?.windowId;
  }

  if (typeof tabId !== 'number' || isNaN(tabId)) {
    return { ok: false, error: 'No active tab found for demo agent' };
  }

  const runId = (payload?.runId && typeof payload.runId === 'string' && payload.runId.trim())
    ? payload.runId.trim()
    : `agent-run-${Date.now()}`;
  const goalDescription = (payload?.goalDescription ?? '').trim() ||
    'Search for laptops under ₹50,000';

  const previous = currentAgentRun;
  if (previous?.active && previous.runId === runId) {
    return { ok: true, run: previous };
  }

  let interruptedRunId: string | undefined;
  if (previous?.active) {
    interruptedRunId = previous.runId;
    cancelRun(previous);
    await awaitRunSettled(previous, INTERRUPT_SETTLE_TIMEOUT_MS);
  }

  const run: AgentRunState = {
    runId,
    generation: ++agentGeneration,
    tabId,
    goal: goalDescription,
    active: true,
    status: 'STARTING',
    steps: [],
    startedAt: Date.now(),
    controller: new AbortController(),
  };
  currentAgentRun = run;
  startAgentKeepalive();

  const isCurrent = () =>
    currentAgentRun === run && currentAgentRun.generation === run.generation;

  run.promise = (async (): Promise<DemoRunResult | undefined> => {
    const tracker = createTabNavigationTracker(tabId, runId);
    try {
      const domProvider: DomPerceptionProvider = createDomProvider(tabId, tracker);
      const result = await runDemoAgentWithProvider(
        tabId,
        windowId,
        goalDescription,
        domProvider,
        (progress: AgentProgressEvent) => {
          // Progress from a superseded run never touches current state/UI.
          if (!isCurrent()) return;
          run.status = `${progress.phase}:${progress.status}`;
          broadcastEvent(MessageType.AGENT_PROGRESS_EVENT, progress);
        },
        runId,
        {
          ...crossPageOptions(tabId, payload),
          navigationTracker: tracker,
          signal: run.controller.signal,
        }
      );

      if (isCurrent()) {
        run.active = false;
        run.status = result.status;
        run.steps = [...result.steps];
        run.result = result;
      }
      // Terminal events are broadcast even for a superseded run so its
      // task card can settle accurately; the popup guards its controls
      // by runId, so this cannot overwrite the newer task.
      broadcastEvent<AgentCompletedEvent>(MessageType.AGENT_COMPLETED_EVENT, {
        runId,
        result,
        timestamp: Date.now()
      });
      if (result.visitedPages?.length) {
        await persistVisitedPages(result.visitedPages);
      }
      return result;
    } catch (err) {
      if (run.controller.signal.aborted) {
        // Cancellation surfaced as a throw instead of a CANCELLED result:
        // report it plainly as stopped, never as a failure.
        const result: DemoRunResult = {
          status: 'CANCELLED',
          steps: run.steps,
          totalSteps: run.steps.length,
          message: 'Stopped.',
        };
        if (isCurrent()) {
          run.active = false;
          run.status = result.status;
          run.result = result;
        }
        broadcastEvent<AgentCompletedEvent>(MessageType.AGENT_COMPLETED_EVENT, {
          runId,
          result,
          timestamp: Date.now()
        });
        return result;
      }
      const errorMsg = err instanceof Error ? err.message : 'Agent run failed unexpectedly';
      if (isCurrent()) {
        run.active = false;
        run.status = 'FAILED';
        run.lastError = errorMsg;
      }
      broadcastEvent<AgentFailedEvent>(MessageType.AGENT_FAILED_EVENT, {
        runId,
        error: errorMsg,
        steps: run.steps,
        timestamp: Date.now()
      });
      return undefined;
    } finally {
      tracker.dispose();
      if (!currentAgentRun?.active) stopAgentKeepalive();
    }
  })();

  return { ok: true, run, interruptedRunId };
}

/**
 * Handle asynchronous, job-based agent run requests (START_AGENT_REQUEST).
 *
 * Responds with an acknowledgment and runId so the original sendResponse
 * channel is never kept pending across long-running LLM inference. If a
 * previous run is still active it is cancelled first (the new instruction
 * interrupts it) and its runId is reported as interruptedRunId.
 *
 * Bounded execution (runDemoAgentWithProvider) continues independently in the background,
 * broadcasting AGENT_PROGRESS_EVENT, AGENT_COMPLETED_EVENT, or AGENT_FAILED_EVENT.
 */
router.register<StartAgentRequest>(MessageType.START_AGENT_REQUEST, async (
  payload: StartAgentRequest,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<StartAgentResponseData>> => {
  try {
    const outcome = await startAgentRun(payload);
    if (!outcome.ok) {
      return { success: false, error: outcome.error };
    }
    return {
      success: true,
      data: {
        runId: outcome.run.runId,
        startedAt: outcome.run.startedAt,
        ...(outcome.interruptedRunId
          ? { interruptedRunId: outcome.interruptedRunId }
          : {}),
      }
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to start demo agent'
    };
  }
});

/**
 * Handle Stop requests (CANCEL_AGENT_REQUEST) from the popup Stop button.
 * Aborts the active run's signal; the runner checks it before/after
 * perception, planning/model calls, execution and navigation, and ends
 * with a plain "Stopped." result. No further actions are taken.
 */
router.register<CancelAgentRequest>(MessageType.CANCEL_AGENT_REQUEST, async (
  payload: CancelAgentRequest,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<CancelAgentResponseData>> => {
  const run = currentAgentRun;
  if (!run?.active || (payload?.runId && payload.runId !== run.runId)) {
    return {
      success: true,
      data: { cancelled: false, runId: run?.runId },
    };
  }
  cancelRun(run);
  await awaitRunSettled(run, CANCEL_SETTLE_TIMEOUT_MS);
  return {
    success: true,
    data: { cancelled: true, runId: run.runId },
  };
});

/**
 * Handle agent status query requests (GET_AGENT_STATUS_REQUEST).
 * Allows popup to immediately inspect the current or latest agent run upon reopening,
 * including its goal and terminal result so a reopened popup restores the
 * running card (with Stop) or settles it accurately instead of showing
 * an eternal "Running".
 */
router.register(MessageType.GET_AGENT_STATUS_REQUEST, async (): Promise<ExtensionResponse<GetAgentStatusResponseData>> => {
  if (!currentAgentRun) {
    return {
      success: true,
      data: { active: false }
    };
  }
  return {
    success: true,
    data: {
      active: currentAgentRun.active,
      runId: currentAgentRun.runId,
      status: currentAgentRun.status,
      steps: currentAgentRun.steps,
      lastError: currentAgentRun.lastError,
      goal: currentAgentRun.goal,
      tabId: currentAgentRun.tabId,
      startedAt: currentAgentRun.startedAt,
      result: currentAgentRun.result,
      message: currentAgentRun.result?.message,
    }
  };
});

/**
 * Handle bounded demo agent run requests (RUN_AGENT_STEP_REQUEST).
 *
 * Shares the single-active-task lifecycle: it cancels any active run
 * first, registers itself as the current run (so Stop/status work), and
 * awaits its own result before responding.
 *
 * Privacy invariants: sanitizePageRepresentation() is called inside
 * runDemoAgentWithProvider() before any data reaches the model.
 */
router.register<RunAgentStepRequest>(MessageType.RUN_AGENT_STEP_REQUEST, async (
  payload: RunAgentStepRequest,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse> => {
  try {
    const outcome = await startAgentRun(payload);
    if (!outcome.ok) {
      return { success: false, error: outcome.error };
    }
    const result = await outcome.run.promise;
    if (!result) {
      return {
        success: false,
        error: outcome.run.lastError ?? 'Demo agent failed',
      };
    }
    return { success: true, data: result };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Demo agent failed'
    };
  }
});

/**
 * Handle health check requests for the local llama-server.
 */
router.register(MessageType.CHECK_HEALTH_REQUEST, async (): Promise<ExtensionResponse<CheckHealthResponseData>> => {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);
    const res = await fetch('http://127.0.0.1:8080/health', { signal: controller.signal });
    clearTimeout(timeout);
    if (res.ok) {
      const data = await res.json().catch(() => ({ status: 'ok' }));
      return {
        success: true,
        data: {
          online: true,
          status: data.status || 'ok',
          model: 'qwen2.5-vl-3b',
          host: '127.0.0.1',
          port: 8080
        }
      };
    }
    return {
      success: true,
      data: {
        online: false,
        status: `HTTP ${res.status}`
      }
    };
  } catch (err) {
    return {
      success: true,
      data: {
        online: false,
        status: err instanceof Error ? err.message : 'Offline'
      }
    };
  }
});

/**
 * Handle direct AI chat requests with the local LLM.
 */
router.register<ChatRequest>(MessageType.CHAT_REQUEST, async (
  payload: ChatRequest,
  _sender: chrome.runtime.MessageSender
): Promise<ExtensionResponse<ChatResponseData>> => {
  try {
    const userMessage = (payload?.message ?? '').trim();
    if (!userMessage) {
      return {
        success: false,
        error: 'Message cannot be empty'
      };
    }

    // 1. Resolve target tab and metadata
    let tabId = payload?.tabId;
    let windowId = payload?.windowId;
    let tabUrl: string | undefined;
    let tabTitle: string | undefined;

    if (tabId === undefined) {
      const activeTab = await getActiveTab();
      tabId = activeTab?.id;
      windowId = activeTab?.windowId;
      tabUrl = activeTab?.url;
      tabTitle = activeTab?.title;
    } else {
      try {
        if (typeof chrome !== 'undefined' && chrome?.tabs?.get) {
          const tab = await chrome.tabs.get(tabId);
          tabUrl = tab?.url;
          tabTitle = tab?.title;
        }
      } catch {
        // Tab query fallback
      }
    }

    // 2. Extract and sanitize webpage context
    let pageContextText: string | undefined;
    let researchContext: ChatResearchContext | undefined;

    if (tabUrl && isRestrictedUrl(tabUrl)) {
      pageContextText = buildRestrictedPageContext(tabUrl, tabTitle);
    } else if (typeof tabId === 'number' && !isNaN(tabId)) {
      try {
        const domProvider = createDomProvider(tabId);
        let rawPage: import('../shared/types.js').PageRepresentation;
        try {
          rawPage = await domProvider();
        } catch (firstErr) {
          // If content script was not ready or attached, attempt programmatic injection
          if (typeof chrome !== 'undefined' && (chrome as any)?.scripting?.executeScript) {
            try {
              await (chrome as any).scripting.executeScript({
                target: { tabId },
                files: ['content/content-script.js']
              });
              await new Promise(r => setTimeout(r, 100));
              rawPage = await domProvider();
            } catch {
              throw firstErr;
            }
          } else {
            throw firstErr;
          }
        }

        if (rawPage) {
          // Privacy boundary: sanitize all textual content before LLM exposure
          const sanitized = sanitizePageRepresentation(rawPage);
          void recordVisitedPage(sanitized.pageRepresentation);
          pageContextText = buildPageChatContext(sanitized.pageRepresentation);
          if (!tabTitle && sanitized.pageRepresentation.metadata?.title) {
            tabTitle = sanitized.pageRepresentation.metadata.title;
          }
          if (!tabUrl && sanitized.pageRepresentation.metadata?.url) {
            tabUrl = sanitized.pageRepresentation.metadata.url;
          }

          // Phase 4/5: URL-Aware Contextual Intelligence & Bounded Site Research
          if (tabId && !isRestrictedUrl(tabUrl || '')) {
            try {
              const researchResult = await executeChatResearch({
                userMessage,
                tabId,
                initialPage: sanitized.pageRepresentation,
                domProvider,
                actionExecutor: (req) => executeAction(req, { timeoutMs: 5000 }),
                maxHops: 1
              });

              if (researchResult.isResearched) {
                pageContextText = researchResult.synthesizedContext;
                if (researchResult.newPage?.metadata?.title) {
                  tabTitle = researchResult.newPage.metadata.title;
                }
                if (researchResult.newPage?.metadata?.url) {
                  tabUrl = researchResult.newPage.metadata.url;
                }
              }

              researchContext = {
                intent: researchResult.intent,
                searchedQuery: researchResult.searchQuery,
                sourcesVisited: researchResult.sourcesVisited,
                evidenceCount: researchResult.facts.length,
                verifiedFacts: researchResult.facts
              };
            } catch {
              // Graceful fallback to initial page context
            }
          }
        }
      } catch (domErr) {
        const errMsg = domErr instanceof Error ? domErr.message : String(domErr);
        pageContextText = buildUnavailablePageContext(tabUrl, tabTitle, errMsg);
      }
    }

    // 3. Build grounded prompt
    const userPrompt = buildChatUserPrompt(userMessage, payload?.history, pageContextText);

    // 4. Query local model
    const client = new DefaultLocalLlamaChatClient();
    const response = await client.chat({
      systemPrompt: CHAT_SYSTEM_PROMPT,
      userPrompt,
      maxTokens: 512,
      temperature: 0.3
    });

    if (response.success) {
      return {
        success: true,
        data: {
          reply: guardNumericClaims(response.content.trim(), pageContextText ?? '', userMessage),
          model: 'qwen2.5-vl-3b',
          pageTitle: tabTitle,
          pageUrl: tabUrl,
          researchContext
        }
      };
    } else {
      return {
        success: false,
        error: response.error.message || 'Local AI inference failed'
      };
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Failed to communicate with local AI server'
    };
  }
});

/**
 * Register Chrome runtime listeners.
 * Guarded so the module can be imported in test environments where
 * chrome is not defined at module load time. The exported helper
 * functions (createDomProvider, DOM_IPC_TIMEOUT_MS, nullVisionAdapter)
 * are always available regardless of this guard.
 */
if (typeof chrome !== 'undefined' && chrome?.runtime?.onMessage) {
  /**
   * Listen for messages from popup / other extension pages.
   */
  chrome.runtime.onMessage.addListener(
    <T = any>(message: ExtensionMessage, sender: chrome.runtime.MessageSender, sendResponse: (response: ExtensionResponse) => void) => {
      if (!message || typeof message !== 'object' || !router.hasHandler(message.type)) {
        return false;
      }
      return dispatchMessageToRouter(router, message, sender, sendResponse);
    }
  );

  /**
   * Handle extension installation/update.
   */
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    switch (reason) {
      case 'install':
        console.log('[SIH26171] Extension installed');
        break;
      case 'update':
        console.log('[SIH26171] Extension updated');
        break;
    }
  });

  /**
   * Notify popup that extension is ready.
   */
  chrome.runtime.onStartup.addListener(() => {
    console.log('[SIH26171] Extension started');
  });
}
