/**
 * Deterministic fast path for "open/expand/show <named section>" goals.
 *
 * Live-test root cause: a Hinglish open-section goal fell through to the
 * LLM planner with a default "search" intent, which proposed typing into
 * a button and failed after ~100s. Opening a visible named section is a
 * grounded click, not a reasoning problem: match the label against
 * visible interactive candidates and click — no model call needed.
 * Risky labels/goals never take this path; confirmation gates still apply
 * upstream in the intent router.
 */
import type { PageElement, PageRepresentation } from '../shared/types.js';
import type { ActionTarget } from '../shared/actions.js';
import { normalizeInstruction } from '../assistant/intentRouter.js';

const RISKY = /\b(pay|payment|checkout|buy|purchase|delete|erase|remove|send|submit|transfer|withdraw|book|reserve|confirm order|place order)\b/i;
const OPEN_VERB = /\b(open|expand|show|click|select|view)\b/;
const REFERENCE_ONLY = /^(that|this|it|second|third|first|cheapest|latest|same)( one)?$/;

export interface OpenSectionGoal {
  readonly label: string;
}

/** Parses "Arrays wala section kholo" / "open the Arrays section" etc. */
export function parseOpenSectionGoal(goalDescription: string): OpenSectionGoal | undefined {
  const original = (goalDescription ?? '').trim();
  if (!original || RISKY.test(original)) return undefined;
  // Compound search-and-act goals need the full planner.
  if (/\b(search|find|look up)\b.*\b(and|then)\b/i.test(original)) return undefined;
  const normalized = normalizeInstruction(original);
  if (!OPEN_VERB.test(normalized)) return undefined;
  const label = normalized
    .replace(/\b(open|expand|show|click|select|view)\b/g, ' ')
    .replace(/\b(wala|wali|section|the|a|an|please|kar do|karo|me|to)\b/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label || REFERENCE_ONLY.test(label)) return undefined;
  if (label.split(' ').length > 6) return undefined;
  if (RISKY.test(label)) return undefined;
  return { label };
}

function normalizeLabel(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface OpenSectionCandidate {
  readonly target: ActionTarget;
  readonly element: PageElement;
  readonly alreadyExpanded: boolean;
  readonly score: number;
}

/**
 * Finds the best visible interactive candidate whose accessible name or
 * visible text matches the requested label (exact > prefix > contains >
 * all label tokens present). Returns undefined when nothing matches
 * confidently, so the caller falls back to normal planning.
 */
export function findOpenSectionCandidate(
  page: PageRepresentation,
  targets: readonly ActionTarget[],
  label: string,
): OpenSectionCandidate | undefined {
  const wanted = normalizeLabel(label);
  if (!wanted) return undefined;
  const wantedTokens = wanted.split(' ').filter(Boolean);
  const targetById = new Map(targets.map((t) => [t.elementId, t]));
  let best: OpenSectionCandidate | undefined;

  for (const element of page.elements ?? []) {
    if (element.state?.visible === false || element.state?.disabled === true) continue;
    const target = targetById.get(element.id);
    if (!target) continue;
    const role = element.role ?? target.role;
    const clickable =
      element.interactive === true ||
      role === 'button' || role === 'link' || role === 'tab' || role === 'menuitem' ||
      element.tagName?.toLowerCase() === 'button' || element.tagName?.toLowerCase() === 'a';
    if (!clickable) continue;
    // Never fast-path text inputs: opening a section is a click.
    if (role === 'textbox' || role === 'searchbox' || element.tagName?.toLowerCase() === 'input' ||
        element.tagName?.toLowerCase() === 'textarea') continue;

    const names = [element.accessibleName, element.visibleText]
      .map((n) => normalizeLabel(n ?? ''))
      .filter(Boolean);
    if (!names.length) continue;
    if (names.some((n) => RISKY.test(n))) continue;

    let score = 0;
    for (const name of names) {
      if (name === wanted) score = Math.max(score, 100);
      else if (name.startsWith(`${wanted} `)) score = Math.max(score, 85);
      else if (name.includes(wanted)) score = Math.max(score, 70);
      else if (wantedTokens.length > 1 && wantedTokens.every((t) => name.split(' ').includes(t))) {
        score = Math.max(score, 60);
      }
    }
    if (score < 60) continue;
    // Prefer buttons/tabs (section toggles) over generic links on ties.
    if (role === 'button' || role === 'tab') score += 5;
    const alreadyExpanded =
      element.state?.expanded === true || element.attributes?.['aria-expanded'] === 'true';
    if (!best || score > best.score) {
      best = { target, element, alreadyExpanded, score };
    }
  }
  return best;
}
