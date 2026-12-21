/**
 * Cross-page opening regressions: dashboard -> sheet -> Arrays,
 * visited-memory route, backtracking, ambiguity clarification,
 * risky/external exclusion, search fallback, visited persistence.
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
vi.mock('./executor.js', () => ({ executeAction: vi.fn() }));

import { executeAction } from './executor.js';
import { runDemoAgentWithProvider } from './demoRunner.js';
import { scoreRouteCandidates, decideRoute } from './crossPageOpen.js';
import {
  createConversationState,
  rememberVisitedPage,
  serializeState,
  deserializeState,
} from '../assistant/conversationState.js';
import { serializePopupState, deserializePopupState } from '../popup/persistence.js';
import type { PageElement, PageRepresentation } from '../shared/types.js';
import type { ActionTarget } from '../shared/actions.js';

const mockExecute = vi.mocked(executeAction);

function el(
  id: string,
  label: string,
  opts: Partial<PageElement> = {},
): PageElement {
  return {
    id,
    role: 'link',
    tagName: 'a',
    accessibleName: label,
    visibleText: label,
    interactive: true,
    bounds: { x: 20, y: 100, width: 160, height: 36 },
    state: { visible: true },
    ...opts,
  };
}

function page(
  url: string,
  title: string,
  elements: PageElement[],
  extra: Partial<PageRepresentation['metadata']> = {},
): PageRepresentation {
  return {
    schemaVersion: '1.0',
    metadata: { url, title, ...extra },
    viewport: { width: 1280, height: 800 },
    elements,
  };
}

function dashboardPage(): PageRepresentation {
  return page('https://takeuforward.org/dashboard', 'Dashboard', [
    el('nav-dashboard', 'Dashboard', { attributes: { href: '/dashboard' } }),
    el('nav-prephub', 'Prephub', { attributes: { href: '/prep-hub' } }),
    el('nav-practice', 'Practice', { attributes: { href: '/practice' } }),
    el('nav-blogs', 'Blogs', { attributes: { href: '/blogs' } }),
    el('card-striver', "Striver's A2Z DSA Sheet", {
      attributes: { href: '/prep-hub/strivers-a2z-dsa-sheet' },
      bounds: { x: 700, y: 700, width: 320, height: 140 },
    }),
    el('card-topics', 'Explore Popular Topics', {
      attributes: { href: '/topics' },
      bounds: { x: 300, y: 700, width: 320, height: 140 },
    }),
  ]);
}

function sheetPage(expanded = false): PageRepresentation {
  return page(
    'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet?open=1997',
    "Striver's A2Z DSA Sheet",
    [
      el('elem-arrays', 'Arrays', {
        role: 'button', tagName: 'button',
        bounds: { x: 200, y: 500, width: 600, height: 50 },
        state: { visible: true, expanded },
        attributes: { 'aria-expanded': expanded ? 'true' : 'false' },
      }),
      el('elem-sorting', 'Sorting', {
        role: 'button', tagName: 'button',
        bounds: { x: 200, y: 560, width: 600, height: 50 },
      }),
    ],
  );
}

interface Site {
  current: string;
  clicks: string[];
  typed: string[];
  provider: () => Promise<PageRepresentation>;
}

function setupSite(
  pages: Record<string, PageRepresentation>,
  transitions: Record<string, string>,
  start: string,
): Site {
  const site: Site = {
    current: start,
    clicks: [],
    typed: [],
    provider: async () => pages[site.current] as PageRepresentation,
  };
  mockExecute.mockImplementation(async ({ action }: any) => {
    const elementId = action?.target?.elementId ?? '';
    if (action?.type === 'type') site.typed.push(action?.payload?.text ?? '');
    else site.clicks.push(elementId);
    const next = transitions[elementId];
    if (next) site.current = next;
    // Opening Arrays expands it in place.
    if (elementId === 'elem-arrays' && pages[site.current]) {
      pages[site.current] = sheetPage(true);
    }
    return {
      success: true,
      actionType: action?.type ?? 'click',
      elementId,
      actionId: action?.id ?? 'a1',
      timestamp: Date.now(),
    } as any;
  });
  return site;
}

const noModel = () => ({
  chat: vi.fn().mockResolvedValue({
    success: true,
    content: '{"choice": null, "confidence": 0.2}',
  }),
});

beforeEach(() => {
  mockExecute.mockReset();
});

describe('route scoring safety', () => {
  it('ranks the sheet card first and excludes risky/external routes', () => {
    const p = page('https://takeuforward.org/dashboard', 'Dashboard', [
      ...dashboardPage().elements,
      el('nav-upgrade', 'Upgrade to Plus', { attributes: { href: '/upgrade' } }),
      el('nav-logout', 'Logout', { attributes: { href: '/logout' } }),
      el('ext-sheet', 'DSA Sheet', { attributes: { href: 'https://evil.example/sheet' } }),
    ]);
    const targets: ActionTarget[] = p.elements.map((e) => ({
      elementId: e.id,
      point: { x: 0, y: 0 },
      viewportBounds: e.bounds as any,
      confidence: 1,
      observationId: `obs-${e.id}`,
      role: e.role,
    }));
    const candidates = scoreRouteCandidates(p, targets, {
      label: 'arrays',
      contextTerms: ['striver', 'a2z', 'dsa', 'sheet'],
    });
    expect(candidates[0]?.element.id).toBe('card-striver');
    expect(candidates.map((c) => c.element.id)).not.toContain('nav-upgrade');
    expect(candidates.map((c) => c.element.id)).not.toContain('nav-logout');
    expect(candidates.map((c) => c.element.id)).not.toContain('ext-sheet');
    expect(decideRoute(candidates).kind).toBe('route');
  });
});

describe('cross-page opening integration', () => {
  it('dashboard -> Striver sheet -> Arrays (Hinglish), no model needed', async () => {
    const site = setupSite(
      { dashboard: dashboardPage(), sheet: sheetPage(false) },
      { 'card-striver': 'sheet', 'nav-prephub': 'sheet' },
      'dashboard',
    );
    const chat = noModel();
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-cross',
      {
        chatClient: chat,
        contextTerms: ['striver', 'a2z', 'dsa', 'sheet'],
        verificationSettleMs: 1,
      },
    );
    expect(result.status).toBe('COMPLETED');
    expect(result.message).toBe('Done — opened Arrays.');
    expect(site.clicks).toEqual(['card-striver', 'elem-arrays']);
    expect(result.routePath).toContain("Striver's A2Z DSA Sheet");
    // Visited memory recorded without query strings.
    expect(result.visitedPages?.map((p) => p.url)).toContain(
      'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet',
    );
    expect(result.visitedPages?.some((p) => p.labels.includes('Arrays'))).toBe(true);
  });

  it('reports already-open after navigating', async () => {
    const site = setupSite(
      { dashboard: dashboardPage(), sheet: sheetPage(true) },
      { 'card-striver': 'sheet' },
      'dashboard',
    );
    const result = await runDemoAgentWithProvider(
      1, 2, 'open the Arrays section', site.provider,
      undefined, 'run-cross-open',
      { chatClient: noModel(), contextTerms: ['striver', 'sheet'], verificationSettleMs: 1 },
    );
    expect(result.status).toBe('COMPLETED');
    expect(result.message).toContain('already open');
    expect(site.clicks).toEqual(['card-striver']);
  });

  it('uses visited-page memory for a direct same-origin route', async () => {
    const dashNoCard = page('https://takeuforward.org/dashboard', 'Dashboard', [
      el('nav-prephub', 'Prephub', { attributes: { href: '/prep-hub' } }),
      el('nav-blogs', 'Blogs', { attributes: { href: '/blogs' } }),
    ]);
    const site = setupSite(
      { dashboard: dashNoCard, sheet: sheetPage(false) },
      {},
      'dashboard',
    );
    const navigateToUrl = vi.fn(async (url: string) => {
      expect(url).toBe('https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet');
      site.current = 'sheet';
      return true;
    });
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-visited',
      {
        chatClient: noModel(),
        visitedPages: [{
          url: 'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet?open=1997',
          title: "Striver's A2Z DSA Sheet",
          labels: ['Arrays', 'Sorting'],
          visitedAt: Date.now(),
        }],
        navigateToUrl,
        verificationSettleMs: 1,
      },
    );
    expect(result.status).toBe('COMPLETED');
    expect(navigateToUrl).toHaveBeenCalledOnce();
    expect(site.clicks).toEqual(['elem-arrays']);
  });

  it('backtracks from a wrong route and tries the alternative', async () => {
    const dash = page('https://example.org/dashboard', 'Dashboard', [
      el('card-wrong', 'DSA Sheet', {
        attributes: { href: '/wrong-sheet' },
        bounds: { x: 700, y: 500, width: 320, height: 140 },
      }),
      el('nav-prep', 'Prep Hub', { attributes: { href: '/prep-hub' } }),
    ]);
    const wrong = page('https://example.org/wrong-sheet', 'Wrong', [
      el('nav-home', 'Dashboard', { attributes: { href: '/dashboard' } }),
    ]);
    const prep = page('https://example.org/prep-hub', 'Prep Hub', [
      el('card-sheet', "Striver's A2Z DSA Sheet", {
        attributes: { href: '/prep-hub/strivers-a2z-dsa-sheet' },
        bounds: { x: 700, y: 500, width: 320, height: 140 },
      }),
    ]);
    const site = setupSite(
      { dashboard: dash, wrong, prep, sheet: sheetPage(false) },
      { 'card-wrong': 'wrong', 'nav-prep': 'prep', 'card-sheet': 'sheet' },
      'dashboard',
    );
    const navigateBack = vi.fn(async () => {
      site.current = 'dashboard';
      return true;
    });
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-backtrack',
      {
        chatClient: noModel(),
        contextTerms: ['dsa', 'sheet'],
        navigateBack,
        verificationSettleMs: 1,
      },
    );
    expect(result.status).toBe('COMPLETED');
    expect(navigateBack).toHaveBeenCalled();
    expect(site.clicks).toEqual(['card-wrong', 'nav-prep', 'card-sheet', 'elem-arrays']);
  });

  it('asks one clarification for ambiguous routes instead of guessing', async () => {
    const dash = page('https://example.org/dashboard', 'Dashboard', [
      el('card-a', 'DSA Sheet Alpha', {
        attributes: { href: '/sheet-alpha' },
        bounds: { x: 700, y: 400, width: 320, height: 140 },
      }),
      el('card-b', 'DSA Sheet Beta', {
        attributes: { href: '/sheet-beta' },
        bounds: { x: 700, y: 600, width: 320, height: 140 },
      }),
    ]);
    const site = setupSite({ dashboard: dash }, {}, 'dashboard');
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-ambiguous',
      { chatClient: noModel(), contextTerms: ['dsa', 'sheet'], verificationSettleMs: 1 },
    );
    expect(result.status).toBe('NEEDS_CLARIFICATION');
    expect(result.clarificationQuestion).toContain('Which one should I open?');
    expect(result.clarificationOptions?.length).toBeGreaterThanOrEqual(2);
    expect(site.clicks).toEqual([]);
  });

  it('asks where to look when no route exists', async () => {
    const dash = page('https://example.org/dashboard', 'Dashboard', [
      el('nav-blogs', 'Blogs', { attributes: { href: '/blogs' } }),
      el('nav-planly', 'Planly', { attributes: { href: '/planly' } }),
    ]);
    const site = setupSite({ dashboard: dash }, {}, 'dashboard');
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-noroute',
      { chatClient: noModel(), verificationSettleMs: 1 },
    );
    expect(result.status).toBe('NEEDS_CLARIFICATION');
    expect(result.clarificationQuestion).toContain('Which page or section');
    expect(site.clicks).toEqual([]);
  });

  it('uses a clearly-present site search box as fallback', async () => {
    const dash = page(
      'https://example.org/dashboard', 'Dashboard',
      [
        el('search-box', 'Search', {
          role: 'searchbox', tagName: 'input', inputType: 'search',
          placeholder: 'Search topics',
          bounds: { x: 400, y: 80, width: 360, height: 40 },
        }),
        el('nav-blogs', 'Blogs', { attributes: { href: '/blogs' } }),
      ],
      { searchControls: [{ elementId: 'search-box', role: 'searchbox', placeholder: 'Search topics' }] },
    );
    const site = setupSite(
      { dashboard: dash, sheet: sheetPage(false) },
      { 'search-box': 'sheet' },
      'dashboard',
    );
    const result = await runDemoAgentWithProvider(
      1, 2, 'Arrays wala section kholo', site.provider,
      undefined, 'run-search',
      { chatClient: noModel(), verificationSettleMs: 1 },
    );
    expect(result.status).toBe('COMPLETED');
    expect(site.typed.join(' ')).toContain('arrays');
    expect(site.clicks).toEqual(['elem-arrays']);
  });
});

describe('visited-page memory persistence', () => {
  it('sanitizes query/fragment, caps, round-trips, and clears with chat state', () => {
    let state = createConversationState();
    state = rememberVisitedPage(state, {
      url: 'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet?open=1997#arrays',
      title: "Striver's A2Z DSA Sheet",
      labels: ['Arrays', 'Arrays', 'Sorting'],
      visitedAt: 123,
    });
    expect(state.visitedPages[0]?.url).toBe(
      'https://takeuforward.org/prep-hub/strivers-a2z-dsa-sheet',
    );
    expect(state.visitedPages[0]?.labels).toEqual(['Arrays', 'Sorting']);

    const restored = deserializeState(serializeState(state));
    expect(restored.visitedPages).toEqual(state.visitedPages);

    const popup = deserializePopupState(serializePopupState([], state));
    expect(popup.assistantState.visitedPages).toEqual(state.visitedPages);

    // Clear-chat resets conversation state, including visited memory.
    expect(createConversationState().visitedPages).toEqual([]);
  });
});
