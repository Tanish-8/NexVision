/**
 * Cross-page opening: bounded same-site route search for
 * "open/expand/show <named section>" goals when the target is not on
 * the current page.
 *
 * Deterministic scoring over grounded visible candidates comes first;
 * the local model is only a timeout-capped fallback that chooses among
 * grounded candidates (never invents URLs/elements). Risky and
 * external-origin routes are excluded by default. Ambiguous or missing
 * routes become one plain clarification instead of a guess.
 */
import type { PageElement, PageRepresentation } from '../shared/types.js';
import type { ActionTarget } from '../shared/actions.js';
import {
  sanitizeVisitedUrl,
  type VisitedPageMemory,
} from '../assistant/conversationState.js';

export const MAX_CROSS_PAGE_HOPS = 4;
export const CROSS_PAGE_DEADLINE_MS = 75_000;
export const ROUTE_MODEL_TIMEOUT_MS = 8_000;

const RISKY_ROUTE =
  /\b(pay|payment|checkout|buy|purchase|delete|erase|remove|send|submit order|place order|confirm order|transfer|withdraw|book|reserve|logout|log out|sign out|upgrade|subscribe|donate|unsubscribe|close account)\b/i;
const CONTAINER_TERMS = new Set([
  'course', 'courses', 'sheet', 'sheets', 'prep', 'practice', 'topics', 'topic',
  'dashboard', 'catalog', 'catalogue', 'library', 'modules', 'module',
  'lessons', 'lesson', 'learn', 'learning', 'study', 'subjects', 'subject',
  'sections', 'section', 'chapters', 'chapter', 'hub', 'home', 'overview',
  'explore', 'browse', 'all', 'list', 'index', 'guide', 'roadmap',
]);
const STOP_TERMS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'for', 'in', 'on', 'me', 'my',
  'please', 'open', 'expand', 'show', 'click', 'select', 'view', 'wala',
  'wali', 'kholo', 'dikhao', 'section', 'page', 'that', 'this', 'one',
]);

export function normalizeRouteText(text: string | undefined): string {
  return (text ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function routeTerms(text: string | undefined): string[] {
  return [...new Set(normalizeRouteText(text).split(' ').filter(
    (t) => t.length >= 2 && !STOP_TERMS.has(t),
  ))];
}

function hrefPathTerms(href: string | undefined): string[] {
  if (!href) return [];
  try {
    const url = new URL(href);
    return routeTerms(url.pathname.replace(/[-_/]+/g, ' '));
  } catch {
    return routeTerms(href.replace(/[-_/]+/g, ' '));
  }
}

export function pageKey(url: string | undefined): string {
  return sanitizeVisitedUrl(url) ?? '';
}

export interface RouteCandidate {
  readonly target: ActionTarget;
  readonly element: PageElement;
  readonly label: string;
  readonly href?: string;
  /** Sanitized destination (origin+path) when known, else label key. */
  readonly destinationKey: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

export interface RouteScoringOptions {
  readonly label: string;
  readonly contextTerms?: readonly string[];
  readonly routeHint?: string;
  readonly visitedKeys?: ReadonlySet<string>;
  readonly triedKeys?: ReadonlySet<string>;
}

function elementLabel(element: PageElement): string {
  return (element.accessibleName || element.visibleText || '').replace(/\s+/g, ' ').trim();
}

function isRouteClickable(element: PageElement, target: ActionTarget): boolean {
  if (element.state?.visible === false || element.state?.disabled === true) return false;
  const role = element.role ?? target.role;
  const tag = element.tagName?.toLowerCase();
  if (role === 'textbox' || role === 'searchbox' || tag === 'input' || tag === 'textarea') {
    return false;
  }
  return element.interactive === true ||
    role === 'link' || role === 'button' || role === 'tab' || role === 'menuitem' ||
    tag === 'a' || tag === 'button';
}

/**
 * Scores visible same-site navigation candidates for reaching a page
 * that contains the target. Exact target label > context terms >
 * href path terms > weak generic container terms.
 */
export function scoreRouteCandidates(
  page: PageRepresentation,
  targets: readonly ActionTarget[],
  options: RouteScoringOptions,
): RouteCandidate[] {
  const currentUrl = page.metadata?.url;
  const currentKey = pageKey(currentUrl);
  let currentOrigin = '';
  try { currentOrigin = currentUrl ? new URL(currentUrl).origin : ''; } catch { /* ignore */ }

  const targetTerms = routeTerms(options.label);
  const hintTerms = routeTerms(options.routeHint);
  const contextTerms = [...new Set([
    ...(options.contextTerms ?? []).flatMap((t) => routeTerms(t)),
    ...hintTerms,
  ])].filter((t) => !targetTerms.includes(t));
  const targetById = new Map(targets.map((t) => [t.elementId, t]));
  const relevantById = new Map(
    (page.metadata?.relevantLinks ?? [])
      .filter((l) => l.elementId)
      .map((l) => [l.elementId as string, l]),
  );
  const byDestination = new Map<string, RouteCandidate>();

  for (const element of page.elements ?? []) {
    const target = targetById.get(element.id);
    if (!target || !isRouteClickable(element, target)) continue;
    const label = elementLabel(element);
    if (!label || label.length > 120) continue;
    if (RISKY_ROUTE.test(label)) continue;

    const rawHref = element.attributes?.href || relevantById.get(element.id)?.href;
    let href: string | undefined;
    let destinationKey = `label:${normalizeRouteText(label)}`;
    if (rawHref) {
      try {
        const resolved = new URL(rawHref, currentUrl || undefined);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
        // Same-origin safe navigation only by default.
        if (currentOrigin && resolved.origin !== currentOrigin) continue;
        href = `${resolved.origin}${resolved.pathname}`;
        destinationKey = href;
        if (href === currentKey) continue; // already here
      } catch {
        continue;
      }
    }
    if (options.visitedKeys?.has(destinationKey)) continue;
    if (options.triedKeys?.has(`${currentKey}|${destinationKey}`)) continue;

    const labelNorm = normalizeRouteText(label);
    const labelTokens = new Set(labelNorm.split(' ').filter(Boolean));
    const pathTerms = hrefPathTerms(href);
    const pathSet = new Set(pathTerms);
    let score = 0;
    const reasons: string[] = [];

    // Target terms in the route label are the strongest signal.
    if (targetTerms.length && targetTerms.every((t) => labelTokens.has(t))) {
      score += 70; reasons.push('target in label');
    } else {
      const hits = targetTerms.filter((t) => labelTokens.has(t)).length;
      if (hits) { score += hits * 25; reasons.push('target term in label'); }
    }
    if (targetTerms.some((t) => pathSet.has(t))) {
      score += 35; reasons.push('target in path');
    }

    // Conversation / hint context (e.g. "striver a2z dsa sheet").
    const hintHits = hintTerms.filter((t) => labelTokens.has(t) || pathSet.has(t));
    if (hintHits.length) {
      score += Math.min(60, hintHits.length * 22);
      reasons.push('matches your hint');
    }
    const contextLabelHits = contextTerms.filter((t) => labelTokens.has(t));
    const contextPathHits = contextTerms.filter((t) => pathSet.has(t) && !labelTokens.has(t));
    if (contextLabelHits.length) {
      score += Math.min(48, contextLabelHits.length * 14);
      reasons.push('matches conversation context');
    }
    if (contextPathHits.length) {
      score += Math.min(24, contextPathHits.length * 8);
      reasons.push('context in path');
    }

    // Weak generic container signals (label + path).
    const containerHits = new Set([
      ...[...labelTokens].filter((t) => CONTAINER_TERMS.has(t)),
      ...pathTerms.filter((t) => CONTAINER_TERMS.has(t)),
    ]);
    if (containerHits.size) {
      score += Math.min(24, containerHits.size * 7);
      reasons.push('looks like a content container');
    }

    // Structural signals: descriptive content cards over tiny nav items.
    const role = element.role ?? target.role;
    if (role === 'link') score += 4;
    if (relevantById.get(element.id)?.category === 'navigation') score += 4;
    const words = labelNorm.split(' ').filter(Boolean).length;
    if (words >= 3 && words <= 8) score += 6;
    const bounds = element.bounds;
    if (bounds && bounds.width * bounds.height >= 30_000 && bounds.x >= 180) {
      score += 10; reasons.push('content card');
    }
    if (/^(home|dashboard|menu|back|next|previous)$/.test(labelNorm)) score -= 12;

    if (score <= 0) continue;
    const candidate: RouteCandidate = {
      target, element, label, href, destinationKey, score, reasons,
    };
    const existing = byDestination.get(destinationKey);
    if (!existing || candidate.score > existing.score) {
      byDestination.set(destinationKey, candidate);
    }
  }

  return [...byDestination.values()].sort((a, b) => b.score - a.score);
}

export type RouteDecision =
  | { readonly kind: 'route'; readonly candidate: RouteCandidate; readonly alternatives: readonly RouteCandidate[] }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly RouteCandidate[] }
  | { readonly kind: 'none'; readonly candidates: readonly RouteCandidate[] };

export function decideRoute(candidates: readonly RouteCandidate[]): RouteDecision {
  const [top, second] = candidates;
  if (!top || top.score < 18) return { kind: 'none', candidates };
  const margin = top.score - (second?.score ?? 0);
  const confident = (top.score >= 28 && margin >= 8) || (top.score >= 60 && margin >= 5);
  if (confident) {
    return { kind: 'route', candidate: top, alternatives: candidates.slice(1, 4) };
  }
  if (second && second.score >= 18 && margin < 8) {
    return { kind: 'ambiguous', candidates: candidates.slice(0, 3) };
  }
  return { kind: 'none', candidates };
}

/** A previously visited same-origin page where the target label was seen. */
export function findVisitedRoute(
  visitedPages: readonly VisitedPageMemory[] | undefined,
  label: string,
  currentUrl: string | undefined,
): VisitedPageMemory | undefined {
  const wanted = normalizeRouteText(label);
  const currentKey = pageKey(currentUrl);
  let origin = '';
  try { origin = currentUrl ? new URL(currentUrl).origin : ''; } catch { /* ignore */ }
  const matches = (visitedPages ?? []).filter((page) => {
    if (page.url === currentKey) return false;
    try {
      if (origin && new URL(page.url).origin !== origin) return false;
    } catch { return false; }
    return page.labels.some((l) => normalizeRouteText(l) === wanted) ||
      normalizeRouteText(page.title).includes(wanted);
  });
  return matches.sort((a, b) => b.visitedAt - a.visitedAt)[0];
}

export interface SearchRoute {
  readonly target: ActionTarget;
  readonly element: PageElement;
  readonly query: string;
}

/** Clearly-present safe site search box, used only as a fallback route. */
export function findSearchRoute(
  page: PageRepresentation,
  targets: readonly ActionTarget[],
  label: string,
  contextTerms: readonly string[] = [],
): SearchRoute | undefined {
  const targetById = new Map(targets.map((t) => [t.elementId, t]));
  const controlIds = new Set(
    (page.metadata?.searchControls ?? []).map((c) => c.elementId).filter(Boolean),
  );
  for (const element of page.elements ?? []) {
    if (element.state?.visible === false || element.state?.disabled === true) continue;
    const target = targetById.get(element.id);
    if (!target) continue;
    const role = element.role ?? target.role;
    const hint = normalizeRouteText(
      `${element.accessibleName ?? ''} ${element.placeholder ?? ''} ${element.attributes?.placeholder ?? ''}`,
    );
    const isSearch = role === 'searchbox' || controlIds.has(element.id) ||
      element.inputType === 'search' ||
      ((role === 'textbox' || element.tagName?.toLowerCase() === 'input') &&
        /\bsearch\b/.test(hint));
    if (!isSearch) continue;
    if (element.inputType === 'password') continue;
    const context = contextTerms.flatMap((t) => routeTerms(t))
      .filter((t) => !routeTerms(label).includes(t))
      .slice(0, 3)
      .join(' ');
    return { target, element, query: `${context} ${label}`.trim() };
  }
  return undefined;
}

/** Labels worth remembering from a perceived page (sections/items/nav). */
export function extractVisitedLabels(page: PageRepresentation): string[] {
  const labels: string[] = [];
  for (const element of page.elements ?? []) {
    if (element.state?.visible === false) continue;
    const role = element.role;
    if (role !== 'button' && role !== 'link' && role !== 'tab' &&
        role !== 'heading' && role !== 'menuitem') continue;
    const label = elementLabel(element);
    if (!label || label.length > 80 || RISKY_ROUTE.test(label)) continue;
    if (!labels.includes(label)) labels.push(label);
    if (labels.length >= 30) break;
  }
  return labels;
}

export function ambiguousRouteQuestion(
  label: string,
  candidates: readonly RouteCandidate[],
): string {
  const names = candidates.slice(0, 3).map((c) => `"${c.label}"`).join(', ');
  return `I found a few possible places for ${label}: ${names}. Which one should I open?`;
}

export function noRouteQuestion(label: string): string {
  return `I couldn't find ${label} from here. Which page or section should I look in?`;
}
