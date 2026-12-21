/**
 * NexVision 2.0 — local conversation state / entity memory.
 * Pure functions + a storage-adapter interface. The popup persists this
 * state (with chat messages) in chrome.storage.local so reopening the
 * popup restores the conversation; storage stays on-device only.
 */
import {
  normalizeInstruction,
  resolveEntityReference,
  type AssistantEntityRef,
  type CompiledGoal,
} from './intentRouter.js';

/**
 * Small local visited-page memory used only as a cross-page route hint.
 * Stores origin+path (never query/fragment), title, and visible
 * section/item labels seen on that page. No page dumps or screenshots.
 */
export interface VisitedPageMemory {
  /** Sanitized origin + pathname, e.g. https://example.org/prep/sheet */
  readonly url: string;
  readonly title?: string;
  readonly labels: readonly string[];
  readonly visitedAt: number;
}

export interface ConversationState {
  readonly sessionGoal?: string;
  readonly entities: readonly AssistantEntityRef[];
  readonly preferences: Readonly<Record<string, string>>;
  readonly completedSteps: readonly string[];
  readonly pendingGoal?: CompiledGoal;
  readonly visitedPages: readonly VisitedPageMemory[];
  readonly summary: string;
  readonly turnCount: number;
}

export function createConversationState(): ConversationState {
  return {
    entities: [], preferences: {}, completedSteps: [], visitedPages: [],
    summary: '', turnCount: 0,
  };
}

const MAX_ENTITIES = 20;
const MAX_STEPS = 20;
export const MAX_VISITED_PAGES = 30;
export const MAX_VISITED_LABELS = 30;

/** Origin+path only; query strings and fragments are never stored. */
export function sanitizeVisitedUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    return `${url.origin}${url.pathname}`;
  } catch {
    return undefined;
  }
}

function cleanVisitedLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined;
  const clean = label.replace(/\s+/g, ' ').trim().slice(0, 80);
  return clean.length >= 2 ? clean : undefined;
}

export function sanitizeVisitedPage(page: Partial<VisitedPageMemory> | undefined): VisitedPageMemory | undefined {
  const url = sanitizeVisitedUrl(page?.url);
  if (!url) return undefined;
  const labels = [...new Set(
    (Array.isArray(page?.labels) ? page.labels : [])
      .map(cleanVisitedLabel)
      .filter((l): l is string => Boolean(l)),
  )].slice(0, MAX_VISITED_LABELS);
  return {
    url,
    ...(typeof page?.title === 'string' && page.title.trim()
      ? { title: page.title.replace(/\s+/g, ' ').trim().slice(0, 120) }
      : {}),
    labels,
    visitedAt: typeof page?.visitedAt === 'number' ? page.visitedAt : Date.now(),
  };
}

export function rememberVisitedPage(
  state: ConversationState,
  page: Partial<VisitedPageMemory>,
): ConversationState {
  const clean = sanitizeVisitedPage(page);
  if (!clean) return state;
  const existing = state.visitedPages.find((p) => p.url === clean.url);
  const merged: VisitedPageMemory = {
    ...clean,
    title: clean.title ?? existing?.title,
    labels: [...new Set([...(existing?.labels ?? []), ...clean.labels])]
      .slice(0, MAX_VISITED_LABELS),
  };
  const rest = state.visitedPages.filter((p) => p.url !== clean.url);
  return { ...state, visitedPages: [...rest, merged].slice(-MAX_VISITED_PAGES) };
}

export function mergeVisitedPages(
  state: ConversationState,
  pages: readonly Partial<VisitedPageMemory>[] | undefined,
): ConversationState {
  let next = state;
  for (const page of pages ?? []) next = rememberVisitedPage(next, page);
  return next;
}

export function rememberEntities(
  state: ConversationState,
  entities: readonly AssistantEntityRef[],
): ConversationState {
  const byId = new Map(state.entities.map((e) => [e.id, e]));
  for (const entity of entities) {
    if (entity?.id && entity?.title) byId.set(entity.id, entity);
  }
  return { ...state, entities: [...byId.values()].slice(-MAX_ENTITIES) };
}

export function recordTurn(
  state: ConversationState,
  turn: {
    user: string;
    assistant?: string;
    compiled?: CompiledGoal;
    entities?: readonly AssistantEntityRef[];
    completedStep?: string;
  },
): ConversationState {
  let next: ConversationState = {
    ...state,
    sessionGoal: turn.compiled?.goal ?? state.sessionGoal,
    pendingGoal: turn.compiled && (turn.compiled.route === 'clarify' || turn.compiled.route === 'confirm')
      ? turn.compiled
      : undefined,
    completedSteps: turn.completedStep
      ? [...state.completedSteps, turn.completedStep].slice(-MAX_STEPS)
      : state.completedSteps,
    turnCount: state.turnCount + 1,
  };
  if (turn.entities?.length) next = rememberEntities(next, turn.entities);
  next = { ...next, summary: summarizeState(next) };
  return next;
}

export function setPreference(
  state: ConversationState,
  key: string,
  value: string,
): ConversationState {
  return { ...state, preferences: { ...state.preferences, [key]: value } };
}

/** Resolve "that one" / "second one" / "cheaper one" / "latest one" / Hinglish refs. */
export function resolveReference(
  text: string,
  state: ConversationState,
): AssistantEntityRef | undefined {
  return resolveEntityReference(normalizeInstruction(text), state.entities);
}

/** Deterministic compaction: what the assistant needs, nothing more. */
export function summarizeState(state: ConversationState, maxChars = 600): string {
  const parts: string[] = [];
  if (state.sessionGoal) parts.push(`Goal: ${state.sessionGoal}`);
  if (state.entities.length) {
    parts.push(
      `Results: ${state.entities.slice(0, 5).map((e, i) =>
        `${i + 1}. ${e.title}${typeof e.price === 'number' ? ` (₹${e.price.toLocaleString('en-IN')})` : ''}`,
      ).join('; ')}`,
    );
  }
  const prefs = Object.entries(state.preferences);
  if (prefs.length) parts.push(`Preferences: ${prefs.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  if (state.completedSteps.length) {
    parts.push(`Done: ${state.completedSteps.slice(-3).join('; ')}`);
  }
  const summary = parts.join(' | ');
  return summary.length <= maxChars ? summary : `${summary.slice(0, maxChars - 1)}…`;
}

export interface ConversationStorageAdapter {
  load(): Promise<ConversationState | undefined>;
  save(state: ConversationState): Promise<void>;
  clear(): Promise<void>;
}

export class InMemoryConversationStorage implements ConversationStorageAdapter {
  private state: ConversationState | undefined;
  async load(): Promise<ConversationState | undefined> { return this.state; }
  async save(state: ConversationState): Promise<void> { this.state = state; }
  async clear(): Promise<void> { this.state = undefined; }
}

export function serializeState(state: ConversationState): string {
  return JSON.stringify(state);
}

export function deserializeState(raw: string): ConversationState {
  try {
    const parsed = JSON.parse(raw) as Partial<ConversationState>;
    return {
      sessionGoal: typeof parsed.sessionGoal === 'string' ? parsed.sessionGoal : undefined,
      entities: Array.isArray(parsed.entities)
        ? parsed.entities.filter((e): e is AssistantEntityRef =>
            Boolean(e && typeof e.id === 'string' && typeof e.title === 'string')).slice(-MAX_ENTITIES)
        : [],
      preferences: parsed.preferences && typeof parsed.preferences === 'object'
        ? Object.fromEntries(
            Object.entries(parsed.preferences as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string')
              .slice(0, 20),
          ) as Record<string, string>
        : {},
      completedSteps: Array.isArray(parsed.completedSteps)
        ? parsed.completedSteps.filter((s): s is string => typeof s === 'string').slice(-MAX_STEPS)
        : [],
      pendingGoal: parsed.pendingGoal && typeof parsed.pendingGoal === 'object' &&
          typeof (parsed.pendingGoal as CompiledGoal).goal === 'string' &&
          typeof (parsed.pendingGoal as CompiledGoal).original === 'string' &&
          ((parsed.pendingGoal as CompiledGoal).route === 'clarify' ||
           (parsed.pendingGoal as CompiledGoal).route === 'confirm')
        ? (parsed.pendingGoal as CompiledGoal)
        : undefined,
      visitedPages: Array.isArray(parsed.visitedPages)
        ? parsed.visitedPages
            .map((p) => sanitizeVisitedPage(p as Partial<VisitedPageMemory>))
            .filter((p): p is VisitedPageMemory => Boolean(p))
            .slice(-MAX_VISITED_PAGES)
        : [],
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : 0,
    };
  } catch {
    return createConversationState();
  }
}
