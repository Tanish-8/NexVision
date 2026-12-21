/**
 * Milestone M1 — Core Browser Agent Reliability & Recovery.
 * Tab Navigation Tracker & Lifecycle Manager.
 *
 * Tracks navigation lifecycle events, monotonic document epochs, and tab state
 * for an active agent run. Provides bounded readiness waiting, stale perception
 * invalidation, SPA URL change detection, and deterministic failure handling.
 *
 * Invariants:
 * - Single-tab isolation: filters events strictly for the active tabId.
 * - Monotonic versioning: increments epoch on every full reload or SPA route change.
 * - Stale invalidation: marks any perception or action from a previous epoch as stale.
 * - Zero long sleeps: uses event-driven settle promises with bounded backoff.
 * - Strict restricted-URL protection: immediately aborts on internal browser schemes.
 * - Clean teardown: unregisters all listeners upon disposal.
 */

import { isRestrictedUrl } from './chatContext.js';
import { raceWithAbort, throwIfCancelled } from './taskControl.js';

export type NavigationRecoveryErrorCode =
  | 'PAGE_NEVER_READY'
  | 'INJECTION_FAILED'
  | 'TAB_CLOSED'
  | 'RESTRICTED_URL'
  | 'PERCEPTION_TIMEOUT'
  | 'STALE_ACTION'
  | 'ABORTED';

export class NavigationRecoveryError extends Error {
  readonly code: NavigationRecoveryErrorCode;

  constructor(code: NavigationRecoveryErrorCode, message: string) {
    super(message);
    this.name = 'NavigationRecoveryError';
    this.code = code;
  }
}

export type NavigationEventType =
  | 'navigation_started'
  | 'navigation_completed'
  | 'url_changed'
  | 'tab_closed'
  | 'restricted_navigation';

export interface NavigationEvent {
  readonly type: NavigationEventType;
  readonly tabId: number;
  readonly runId: string;
  readonly epoch: number;
  readonly url?: string;
  readonly timestamp: number;
}

export interface NavigationState {
  readonly tabId: number;
  readonly runId: string;
  readonly epoch: number;
  readonly currentUrl?: string;
  readonly status: 'loading' | 'complete';
  readonly isClosed: boolean;
  readonly isRestricted: boolean;
  readonly navigationCount: number;
  readonly recoveryCount: number;
  readonly lastNavigationTimestamp?: number;
}

export interface TrackerOptions {
  readonly chromeApi?: typeof chrome;
  readonly initialUrl?: string;
  readonly defaultTimeoutMs?: number;
}

export class TabNavigationTracker {
  readonly tabId: number;
  readonly runId: string;

  private _epoch = 1;
  private _currentUrl: string | undefined;
  private _status: 'loading' | 'complete' = 'complete';
  private _isClosed = false;
  private _isRestricted = false;
  private _navigationCount = 0;
  private _recoveryCount = 0;
  private _lastNavigationTimestamp: number | undefined;

  private subscribers = new Set<(event: NavigationEvent) => void>();
  private chromeApi: typeof chrome | undefined;
  private onUpdatedListener?: (
    tabId: number,
    changeInfo: { status?: string; url?: string; [key: string]: any },
    tab?: any
  ) => void;
  private onRemovedListener?: (tabId: number, removeInfo?: any) => void;
  private readyPromise: Promise<void> | null = null;
  private isDisposed = false;

  constructor(tabId: number, runId: string, options?: TrackerOptions) {
    this.tabId = tabId;
    this.runId = runId;
    this._currentUrl = options?.initialUrl;
    if (this._currentUrl) {
      this._isRestricted = isRestrictedUrl(this._currentUrl);
    }

    this.chromeApi = options?.chromeApi ?? (typeof chrome !== 'undefined' ? chrome : undefined);
    this.attachListeners();
  }

  get epoch(): number {
    return this._epoch;
  }

  get currentUrl(): string | undefined {
    return this._currentUrl;
  }

  get status(): 'loading' | 'complete' {
    return this._status;
  }

  get isClosed(): boolean {
    return this._isClosed;
  }

  get isRestricted(): boolean {
    return this._isRestricted;
  }

  get navigationCount(): number {
    return this._navigationCount;
  }

  get recoveryCount(): number {
    return this._recoveryCount;
  }

  get lastNavigationTimestamp(): number | undefined {
    return this._lastNavigationTimestamp;
  }

  /**
   * Returns a snapshot of current tracker state.
   */
  getState(): NavigationState {
    return {
      tabId: this.tabId,
      runId: this.runId,
      epoch: this._epoch,
      currentUrl: this._currentUrl,
      status: this._status,
      isClosed: this._isClosed,
      isRestricted: this._isRestricted,
      navigationCount: this._navigationCount,
      recoveryCount: this._recoveryCount,
      lastNavigationTimestamp: this._lastNavigationTimestamp
    };
  }

  /**
   * Checks whether a perception captured at `candidateEpoch` is stale.
   */
  isStale(candidateEpoch: number): boolean {
    return this._epoch !== candidateEpoch || this._isClosed || this._isRestricted;
  }

  /**
   * Asserts that candidateEpoch is still current and valid.
   */
  assertValid(candidateEpoch: number): void {
    if (this._isClosed) {
      throw new NavigationRecoveryError('TAB_CLOSED', `Tab ${this.tabId} was closed during task execution`);
    }
    if (this._isRestricted) {
      throw new NavigationRecoveryError(
        'RESTRICTED_URL',
        `Cannot inspect or automate restricted URL: ${this._currentUrl ?? 'unknown'}`
      );
    }
    if (this._epoch !== candidateEpoch) {
      throw new NavigationRecoveryError(
        'STALE_ACTION',
        `Page navigated (epoch ${candidateEpoch} -> ${this._epoch}); target is invalidated`
      );
    }
  }

  /**
   * Subscribes to navigation events. Returns an unsubscribe function.
   */
  onNavigation(callback: (event: NavigationEvent) => void): () => void {
    if (this.isDisposed) return () => {};
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  /**
   * Records a completed recovery action.
   */
  recordRecovery(): void {
    this._recoveryCount++;
  }

  /**
   * Manually notifies the tracker of a navigation start (e.g. for testing or explicit trigger).
   */
  notifyNavigationStarted(url?: string): void {
    this._epoch++;
    this._navigationCount++;
    this._status = 'loading';
    this._lastNavigationTimestamp = Date.now();
    if (url) {
      this._currentUrl = url;
      this._isRestricted = isRestrictedUrl(url);
    }
    this.emitEvent({
      type: this._isRestricted ? 'restricted_navigation' : 'navigation_started',
      tabId: this.tabId,
      runId: this.runId,
      epoch: this._epoch,
      url: this._currentUrl,
      timestamp: this._lastNavigationTimestamp
    });
  }

  /**
   * Manually notifies the tracker of a navigation completion.
   */
  notifyNavigationCompleted(url?: string): void {
    this._status = 'complete';
    if (url) {
      this._currentUrl = url;
      this._isRestricted = isRestrictedUrl(url);
    }
    this.emitEvent({
      type: 'navigation_completed',
      tabId: this.tabId,
      runId: this.runId,
      epoch: this._epoch,
      url: this._currentUrl,
      timestamp: Date.now()
    });
  }

  /**
   * Manually notifies the tracker of an SPA URL change.
   */
  notifyUrlChanged(newUrl: string): void {
    if (newUrl === this._currentUrl) return;
    this._epoch++;
    this._navigationCount++;
    this._currentUrl = newUrl;
    this._isRestricted = isRestrictedUrl(newUrl);
    this._lastNavigationTimestamp = Date.now();
    this.emitEvent({
      type: this._isRestricted ? 'restricted_navigation' : 'url_changed',
      tabId: this.tabId,
      runId: this.runId,
      epoch: this._epoch,
      url: this._currentUrl,
      timestamp: this._lastNavigationTimestamp
    });
  }

  /**
   * Manually notifies the tracker of tab closure.
   */
  notifyTabClosed(): void {
    this._isClosed = true;
    this._epoch++;
    this.emitEvent({
      type: 'tab_closed',
      tabId: this.tabId,
      runId: this.runId,
      epoch: this._epoch,
      url: this._currentUrl,
      timestamp: Date.now()
    });
  }

  /**
   * Bounded wait for the document in the target tab to reach 'complete' status
   * and stabilize, without global fixed sleeps.
   */
  waitForReady(options?: { timeoutMs?: number; settleMs?: number; signal?: AbortSignal }): Promise<void> {
    // Task cancellation ends the wait promptly. The shared in-flight wait
    // promise itself is only raced, never poisoned, for other callers.
    if (options?.signal) {
      try {
        throwIfCancelled(options.signal);
      } catch (err) {
        return Promise.reject(err);
      }
      return raceWithAbort(
        this.waitForReady({ timeoutMs: options.timeoutMs, settleMs: options.settleMs }),
        options.signal,
      );
    }
    if (this._isClosed) {
      return Promise.reject(new NavigationRecoveryError('TAB_CLOSED', `Tab ${this.tabId} was closed during task execution`));
    }
    if (this._isRestricted) {
      return Promise.reject(
        new NavigationRecoveryError(
          'RESTRICTED_URL',
          `Cannot inspect or automate restricted URL: ${this._currentUrl ?? 'unknown'}`
        )
      );
    }

    // Reuse in-flight wait promise so multiple calls don't duplicate loops
    if (this.readyPromise) {
      return this.readyPromise;
    }

    if (this._status === 'complete' && !this.chromeApi?.tabs?.get) {
      return Promise.resolve();
    }

    const timeoutMs = options?.timeoutMs ?? 8000;
    const settleMs = options?.settleMs ?? 100;

    this.readyPromise = this.executeWaitRoutine(timeoutMs, settleMs).finally(() => {
      this.readyPromise = null;
    });

    return this.readyPromise;
  }

  private async executeWaitRoutine(timeoutMs: number, settleMs: number): Promise<void> {
    const startTime = Date.now();
    const pollIntervals = [50, 100, 150, 200, 250];
    let attempt = 0;

    while (Date.now() - startTime < timeoutMs) {
      if (this.isDisposed) {
        throw new NavigationRecoveryError('ABORTED', 'Navigation wait aborted (tracker disposed)');
      }
      if (this._isClosed) {
        throw new NavigationRecoveryError('TAB_CLOSED', `Tab ${this.tabId} was closed during task execution`);
      }
      if (this._isRestricted) {
        throw new NavigationRecoveryError(
          'RESTRICTED_URL',
          `Cannot inspect or automate restricted URL: ${this._currentUrl ?? 'unknown'}`
        );
      }

      // Check tab status
      let isTabComplete = this._status === 'complete';
      if (this.chromeApi?.tabs?.get) {
        try {
          const tab = await this.chromeApi.tabs.get(this.tabId);
          if (tab?.url) {
            this._currentUrl = tab.url;
            this._isRestricted = isRestrictedUrl(tab.url);
            if (this._isRestricted) {
              throw new NavigationRecoveryError(
                'RESTRICTED_URL',
                `Cannot inspect or automate restricted URL: ${tab.url}`
              );
            }
          }
          if (tab?.status === 'complete') {
            isTabComplete = true;
            this._status = 'complete';
          } else if (tab?.status === 'loading') {
            isTabComplete = false;
            this._status = 'loading';
          }
        } catch (err: unknown) {
          if (err instanceof NavigationRecoveryError) throw err;
          // Tab may have closed
          if (err instanceof Error && err.message.toLowerCase().includes('no tab with id')) {
            this._isClosed = true;
            throw new NavigationRecoveryError('TAB_CLOSED', `Tab ${this.tabId} was closed during task execution`);
          }
        }
      }

      if (isTabComplete) {
        // Bounded settle debounce to ensure no redirect immediately follows
        if (settleMs > 0) {
          await new Promise((r) => setTimeout(r, settleMs));
          // If status changed to loading during settle delay, continue waiting
          if (this._status === 'loading') {
            continue;
          }
        }
        return;
      }

      const delay = pollIntervals[Math.min(attempt, pollIntervals.length - 1)]!;
      attempt++;
      await new Promise((r) => setTimeout(r, delay));
    }

    throw new NavigationRecoveryError(
      'PAGE_NEVER_READY',
      `Navigation timed out after ${timeoutMs}ms waiting for tab ${this.tabId} to complete loading`
    );
  }

  private attachListeners(): void {
    if (!this.chromeApi?.tabs) return;

    this.onUpdatedListener = (
      updatedTabId: number,
      changeInfo: { status?: string; url?: string; [key: string]: any },
      tab?: any
    ) => {
      if (this.isDisposed || updatedTabId !== this.tabId) return;

      let epochIncremented = false;

      // URL changed (including SPA pushState / replaceState / hashchange)
      if (changeInfo.url && changeInfo.url !== this._currentUrl) {
        this._currentUrl = changeInfo.url;
        this._isRestricted = isRestrictedUrl(changeInfo.url);
        this._epoch++;
        this._navigationCount++;
        this._lastNavigationTimestamp = Date.now();
        epochIncremented = true;

        this.emitEvent({
          type: this._isRestricted ? 'restricted_navigation' : 'url_changed',
          tabId: this.tabId,
          runId: this.runId,
          epoch: this._epoch,
          url: this._currentUrl,
          timestamp: this._lastNavigationTimestamp
        });
      } else if (tab?.url && tab.url !== this._currentUrl) {
        this._currentUrl = tab.url;
        this._isRestricted = isRestrictedUrl(tab.url);
      }

      // Document loading transition
      if (changeInfo.status === 'loading') {
        this._status = 'loading';
        if (!epochIncremented) {
          this._epoch++;
          this._navigationCount++;
          this._lastNavigationTimestamp = Date.now();
          epochIncremented = true;

          this.emitEvent({
            type: this._isRestricted ? 'restricted_navigation' : 'navigation_started',
            tabId: this.tabId,
            runId: this.runId,
            epoch: this._epoch,
            url: this._currentUrl,
            timestamp: this._lastNavigationTimestamp
          });
        }
      } else if (changeInfo.status === 'complete') {
        this._status = 'complete';
        this.emitEvent({
          type: 'navigation_completed',
          tabId: this.tabId,
          runId: this.runId,
          epoch: this._epoch,
          url: this._currentUrl,
          timestamp: Date.now()
        });
      }
    };

    this.onRemovedListener = (removedTabId: number) => {
      if (this.isDisposed || removedTabId !== this.tabId) return;
      this._isClosed = true;
      this._epoch++;
      this.emitEvent({
        type: 'tab_closed',
        tabId: this.tabId,
        runId: this.runId,
        epoch: this._epoch,
        url: this._currentUrl,
        timestamp: Date.now()
      });
    };

    try {
      this.chromeApi.tabs.onUpdated?.addListener(this.onUpdatedListener);
      this.chromeApi.tabs.onRemoved?.addListener(this.onRemovedListener);
    } catch {
      // In restricted or partial mock environments, ignore listener attachment errors
    }
  }

  private emitEvent(event: NavigationEvent): void {
    for (const sub of this.subscribers) {
      try {
        sub(event);
      } catch {
        // Subscribers must not break tracker execution
      }
    }
  }

  /**
   * Dismantles all listeners and releases resources.
   */
  dispose(): void {
    if (this.isDisposed) return;
    this.isDisposed = true;
    this.subscribers.clear();

    if (this.chromeApi?.tabs) {
      try {
        if (this.onUpdatedListener && this.chromeApi.tabs.onUpdated?.removeListener) {
          this.chromeApi.tabs.onUpdated.removeListener(this.onUpdatedListener);
        }
        if (this.onRemovedListener && this.chromeApi.tabs.onRemoved?.removeListener) {
          this.chromeApi.tabs.onRemoved.removeListener(this.onRemovedListener);
        }
      } catch {
        // Ignore removal errors during cleanup
      }
    }
  }
}

/**
 * Factory helper to construct a TabNavigationTracker for a specific task run.
 */
export function createTabNavigationTracker(
  tabId: number,
  runId: string,
  options?: TrackerOptions
): TabNavigationTracker {
  return new TabNavigationTracker(tabId, runId, options);
}
