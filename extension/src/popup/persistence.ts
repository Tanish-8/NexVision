/**
 * Persistent popup chat (live-test fix: chat vanished on popup close).
 *
 * Stores only the visible conversation + assistant conversation state in
 * chrome.storage.local — on this device only, no cloud, no telemetry.
 * Raw page dumps, screenshots, and research evidence are never persisted;
 * history is capped and a clear control wipes it. Corrupt or unavailable
 * storage degrades gracefully to a fresh session.
 */
import {
  createConversationState,
  deserializeState,
  serializeState,
  type ConversationState,
} from '../assistant/conversationState.js';
import type { ChatMessage } from './popup.js';

export const POPUP_STORAGE_KEY = 'nexvision.popup.v1';
export const MAX_PERSISTED_MESSAGES = 50;
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_PERSISTED_CHARS = 200_000;

export interface PersistedPopupState {
  readonly version: 1;
  readonly messages: readonly ChatMessage[];
  readonly assistantState: ConversationState;
  readonly savedAt: number;
}

function capText(text: unknown): string {
  return typeof text === 'string' ? text.slice(0, MAX_MESSAGE_CHARS) : '';
}

/** Strips anything that should not be persisted (evidence, page dumps). */
export function sanitizeMessageForStorage(msg: ChatMessage): ChatMessage {
  return {
    id: String(msg.id ?? ''),
    sender: msg.sender === 'user' ? 'user' : 'assistant',
    mode: msg.mode === 'task' ? 'task' : 'chat',
    text: capText(msg.text),
    timestamp: typeof msg.timestamp === 'number' ? msg.timestamp : Date.now(),
    ...(msg.isError ? { isError: true } : {}),
    ...(msg.researchContext?.searchedQuery
      ? { researchContext: { searchedQuery: capText(msg.researchContext.searchedQuery) } as ChatMessage['researchContext'] }
      : {}),
    ...(msg.taskData
      ? {
          taskData: {
            runId: String(msg.taskData.runId ?? ''),
            goal: capText(msg.taskData.goal),
            // Preserve the real status (incl. running/cancelled): on reopen
            // the popup reconciles a running card against the background
            // run instead of guessing failed/eternal-Running.
            status: (['running', 'completed', 'failed', 'cancelled'] as const)
              .includes(msg.taskData.status) ? msg.taskData.status : 'failed' as const,
            phases: msg.taskData.phases ?? {},
            ...(msg.taskData.resultText ? { resultText: capText(msg.taskData.resultText) } : {}),
            ...(msg.taskData.startedAt ? { startedAt: msg.taskData.startedAt } : {}),
            ...(msg.taskData.durationMs ? { durationMs: msg.taskData.durationMs } : {}),
            ...(msg.taskData.actionCount ? { actionCount: msg.taskData.actionCount } : {}),
          },
        }
      : {}),
  };
}

export function serializePopupState(
  messages: readonly ChatMessage[],
  assistantState: ConversationState,
): string {
  let capped = messages.slice(-MAX_PERSISTED_MESSAGES).map(sanitizeMessageForStorage);
  let payload: PersistedPopupState = {
    version: 1,
    messages: capped,
    assistantState: deserializeState(serializeState(assistantState)),
    savedAt: Date.now(),
  };
  let json = JSON.stringify(payload);
  while (json.length > MAX_PERSISTED_CHARS && capped.length > 1) {
    capped = capped.slice(1);
    payload = { ...payload, messages: capped };
    json = JSON.stringify(payload);
  }
  return json;
}

export function deserializePopupState(raw: unknown): PersistedPopupState {
  const empty: PersistedPopupState = {
    version: 1,
    messages: [],
    assistantState: createConversationState(),
    savedAt: 0,
  };
  try {
    const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Partial<PersistedPopupState> | null;
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return empty;
    const messages = Array.isArray(parsed.messages)
      ? parsed.messages
          .filter((m): m is ChatMessage => Boolean(m && typeof m === 'object' && typeof (m as ChatMessage).text === 'string'))
          .slice(-MAX_PERSISTED_MESSAGES)
          .map(sanitizeMessageForStorage)
      : [];
    const assistantState = parsed.assistantState
      ? deserializeState(JSON.stringify(parsed.assistantState))
      : createConversationState();
    return {
      version: 1,
      messages,
      assistantState,
      savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : 0,
    };
  } catch {
    return empty;
  }
}

export interface PopupStorageAdapter {
  load(): Promise<PersistedPopupState>;
  save(messages: readonly ChatMessage[], assistantState: ConversationState): Promise<void>;
  clear(): Promise<void>;
}

interface ChromeStorageArea {
  get(keys: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string): Promise<void>;
}

function chromeLocalStorage(): ChromeStorageArea | undefined {
  const area = (globalThis as { chrome?: { storage?: { local?: ChromeStorageArea } } })
    .chrome?.storage?.local;
  return area && typeof area.get === 'function' ? area : undefined;
}

/** chrome.storage.local adapter; every failure is swallowed (fresh session). */
export class ChromePopupStorage implements PopupStorageAdapter {
  constructor(private readonly area: ChromeStorageArea | undefined = chromeLocalStorage()) {}

  async load(): Promise<PersistedPopupState> {
    if (!this.area) return deserializePopupState(undefined);
    try {
      const result = await this.area.get(POPUP_STORAGE_KEY);
      return deserializePopupState(result?.[POPUP_STORAGE_KEY]);
    } catch {
      return deserializePopupState(undefined);
    }
  }

  async save(messages: readonly ChatMessage[], assistantState: ConversationState): Promise<void> {
    if (!this.area) return;
    try {
      await this.area.set({ [POPUP_STORAGE_KEY]: serializePopupState(messages, assistantState) });
    } catch {
      // Quota/unavailable: chat simply will not persist this time.
    }
  }

  async clear(): Promise<void> {
    if (!this.area) return;
    try {
      await this.area.remove(POPUP_STORAGE_KEY);
    } catch {
      // Nothing else to do; in-memory state is cleared by the caller.
    }
  }
}

export class InMemoryPopupStorage implements PopupStorageAdapter {
  private raw: string | undefined;
  async load(): Promise<PersistedPopupState> { return deserializePopupState(this.raw); }
  async save(messages: readonly ChatMessage[], assistantState: ConversationState): Promise<void> {
    this.raw = serializePopupState(messages, assistantState);
  }
  async clear(): Promise<void> { this.raw = undefined; }
}
