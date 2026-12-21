/**
 * Phase 5A — Local AI Agent / Task Understanding Integration.
 *
 * Connects local LLM inference infrastructure to the authoritative Phase 3A
 * Planner architecture by implementing the PlannerDriver contract.
 *
 * Invariants:
 * - Implements PlannerDriver; delegates ALL validation, coordinate resolution,
 *   role compatibility, and IntendedAction creation to Phase 3A planNextStep().
 * - Reasoning layer only: NO browser execution, NO clicks, NO typing, NO DOM mutation (Phase 6).
 * - NO autonomous loops, NO SEE->THINK->ACT loops, NO recovery loops (Phase 7).
 * - Strictly local LLM inference: connects only to local llama-server (default 127.0.0.1:8080).
 * - Privacy-first: model receives only an allowlisted, sanitized DTO.
 * - Never forwards raw DOM, passwords, input values, cookies, storage, or screenshot bytes.
 * - Single atomic action per cycle: exactly one of 'click' | 'type' | 'focus', or 'COMPLETED'.
 * - Strict JSON advisory response parsing; rejects prose, malformed JSON, and out-of-bounds values.
 */

import type { ActionType, ActionTarget } from '../shared/actions.js';
import type { PageElement } from '../shared/types.js';
import {
  type AdvisoryProposalResult,
  type AdvisoryStepProposal,
  type PhaseExecutionState,
  type PhaseIntent,
  type PlannerDriver,
  type PlannerGoal,
  type PlannerInput,
  type PlannerResult,
  type SafeModelHistoryStep,
  type TaskArchetype,
  type TaskFieldParameter,
  type TaskPhase,
  type TaskPlan,
  validateTaskPlan,
  resolveActivePhase,
  planNextStep,
  isMediaContentGoal,
  isProfileOrChannelCandidate,
  isMediaContentCandidate,
  cleanSearchQueryCandidate,
  extractTimestampFromElement,
  isLatestSelectionConstraint,
  validateAndNormalizeSearchQuery,
  type SearchQueryValidationResult
} from '../shared/planner.js';

import { stripMarkdownFences } from './llamaVisionAdapter.js';
import { linkAbortSignal } from './taskControl.js';
import { redactText, sanitizeUrl, REDACTION_TOKENS } from '../privacy/index.js';
import { resolveRelativeDate } from '../shared/temporal.js';

// Re-export authoritative planner contracts for consumers
export type {
  AdvisoryProposalResult,
  AdvisoryStepProposal,
  PhaseExecutionState,
  PhaseIntent,
  PlannerDriver,
  PlannerInput,
  PlannerResult,
  SafeModelHistoryStep,
  TaskArchetype,
  TaskFieldParameter,
  TaskPhase,
  TaskPlan
};
export { planNextStep, resolveActivePhase };

// ---------------------------------------------------------------------------
// 1. Allowlisted Model-Facing DTO (Privacy Boundary)
// ---------------------------------------------------------------------------

/**
 * Safe, allowlisted representation of a candidate target for LLM consumption.
 * Contains NO arbitrary DOM attributes, credentials, or raw input values.
 */
export interface ModelCandidateTarget {
  readonly elementId: string;
  readonly role?: string;
  readonly accessibleName?: string;
  readonly visibleText?: string;
  readonly placeholder?: string;
  readonly attributes?: Record<string, string>;
  readonly interactive?: boolean;
  readonly confidence: number;
  /** Whether the element currently has focus (propagated from PageElement.state.focused). */
  readonly focused?: boolean;
  /** Whether the element has an href or is an anchor tag representing a navigation destination. */
  readonly hasHref?: boolean;
  readonly bounds?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
}

/**
 * Safe, allowlisted history step for LLM consumption.
 * Contains NO typed text or PII — structural summary only.
 * The typed text from a previous TypeAction is intentionally omitted to preserve the privacy boundary.
 */
export interface ModelHistoryStep {
  readonly stepIndex: number;
  readonly actionType: 'click' | 'type' | 'focus';
  readonly targetElementId: string;
  readonly targetRole?: string;
  readonly perceivedOutcome?: 'success' | 'no_change' | 'error';
}

/**
 * Safe, allowlisted page metadata for LLM consumption.
 */
export interface ModelPageContext {
  readonly title?: string;
  readonly url?: string;
}

/**
 * Explicit model-facing DTO constructed from PlannerInput.
 * Blind serialization of raw structures is prohibited.
 */
export interface ModelPromptPayload {
  readonly goal: {
    readonly id: string;
    readonly description: string;
    readonly intent?: string;
    readonly targetHint?: string;
    readonly parameters?: Record<string, string>;
    readonly taskPlan?: TaskPlan;
  };
  /** Conceptual overall user goal when taskPlan is present */
  readonly overallGoal?: string;
  /** Structured active-phase context instructing the model on the current objective */
  readonly currentPhase?: {
    readonly index: number;
    readonly intent: PhaseIntent;
    readonly objective: string;
    readonly targetHint?: string;
    readonly allowedActions?: readonly ActionType[];
    readonly field?: {
      readonly fieldName: string;
      readonly targetValue?: string;
      readonly rawTargetValue?: string;
    };
  };
  /** High-level progress: summary of previously completed phases */
  readonly completedPhases?: readonly {
    readonly index: number;
    readonly intent: PhaseIntent;
    readonly description: string;
  }[];
  /** High-level progress: summary of upcoming phases */
  readonly remainingPhases?: readonly {
    readonly index: number;
    readonly intent: PhaseIntent;
    readonly description: string;
  }[];
  readonly page: ModelPageContext;
  readonly availableTargets: readonly ModelCandidateTarget[];
  readonly stepIndex?: number;
  /** Structural action history for the current goal. No typed text is included. */
  readonly history?: readonly (ModelHistoryStep | SafeModelHistoryStep)[];
  readonly phaseState?: PhaseExecutionState;
}

// ---------------------------------------------------------------------------
// 2. Prompt Compaction
// ---------------------------------------------------------------------------

/**
 * Maximum number of candidate targets sent to the model per prompt.
 *
 * Keeps the user-prompt within the default llama-server context window
 * (-c 4096) even for large pages with 100+ interactive elements.
 * Interactive elements are ranked by search-relevance before the cap is applied,
 * so high-priority targets (textboxes, searchboxes, buttons) are always included.
 */
export const MAX_MODEL_CANDIDATES = 20;

/**
 * Roles that are most likely to be the primary target for common tasks.
 * Listed in descending priority order. Preserved as the backward-compatible baseline.
 */
export const SEARCH_ROLE_PRIORITY: ReadonlyMap<string, number> = new Map([
  ['searchbox', 10],
  ['textbox', 9],
  ['combobox', 8],
  ['button', 7],
  ['link', 6],
  ['checkbox', 5],
  ['radio', 4],
  ['select', 3],
  ['option', 2]
]);

/**
 * Returns role priority conditioned on the active PhaseIntent.
 * When intent is undefined or 'custom', falls back to SEARCH_ROLE_PRIORITY for 100% backward compatibility.
 */
export function getPhaseRolePriority(
  intent: PhaseIntent | undefined,
  role: string | undefined
): number {
  const normalizedRole = (role ?? '').toLowerCase();
  if (!intent || intent === 'custom') {
    return SEARCH_ROLE_PRIORITY.get(normalizedRole) ?? 0;
  }

  switch (intent) {
    case 'open_surface':
      // Open a creation interface, modal, drawer, menu, dialog
      // Prefer buttons, button-like controls, and links
      // Suppress searchboxes and generic text inputs
      switch (normalizedRole) {
        case 'button': return 10;
        case 'link': return 6;
        case 'menuitem': return 8;
        case 'tab': return 7;
        case 'combobox': return 2;
        case 'searchbox': return 1;
        case 'textbox': return 1;
        default: return 2;
      }

    case 'fill_field':
      // Fill a specific field
      // Prefer textboxes, textareas, comboboxes
      // Strongly suppress global searchbox unless field itself is search
      switch (normalizedRole) {
        case 'textbox': return 10;
        case 'combobox': return 8;
        case 'searchbox': return 2; // Strongly suppressed
        case 'button': return 3;
        case 'checkbox': return 4;
        case 'radio': return 4;
        case 'link': return 2;
        default: return 2;
      }

    case 'select_option':
      // Select an option from dropdown, picker, or radio group
      // Prefer select, combobox, radio, checkbox, option
      switch (normalizedRole) {
        case 'select': return 10;
        case 'combobox': return 10;
        case 'option': return 9;
        case 'radio': return 9;
        case 'checkbox': return 8;
        case 'button': return 5;
        case 'textbox': return 2;
        case 'searchbox': return 1;
        default: return 2;
      }

    case 'submit':
      // Primary form action controls
      // Prefer buttons
      switch (normalizedRole) {
        case 'button': return 10;
        case 'link': return 4;
        case 'textbox': return 1;
        case 'searchbox': return 1;
        default: return 2;
      }

    case 'select_result':
      // Pick a search result or destination item
      // Prefer links and destination-bearing controls
      switch (normalizedRole) {
        case 'link': return 10;
        case 'button': return 5;
        case 'searchbox': return 1;
        case 'textbox': return 1;
        case 'combobox': return 1;
        case 'listbox': return 1;
        case 'option': return 1;
        default: return 2;
      }

    case 'search':
      // The ONLY phase where searchbox remains strongly preferred
      switch (normalizedRole) {
        case 'searchbox': return 10;
        case 'textbox': return 8;
        case 'combobox': return 7;
        case 'button': return 6;
        case 'link': return 3;
        case 'option': return 1;
        case 'menuitem': return 1;
        case 'listbox': return 1;
        default: return 2;
      }

    case 'navigate':
      // Navigation controls
      switch (normalizedRole) {
        case 'link': return 10;
        case 'button': return 7;
        case 'tab': return 7;
        case 'menuitem': return 7;
        case 'searchbox': return 1;
        case 'textbox': return 1;
        default: return 2;
      }

    case 'verify_outcome':
      // Neutral baseline
      return 5;

    default:
      return SEARCH_ROLE_PRIORITY.get(normalizedRole) ?? 0;
  }
}

/**
 * Returns a relevance score for a candidate in the context of a goal description and active phase.
 * Higher is more relevant. Pure function: no side-effects, no privacy data emitted.
 *
 * Scoring:
 * 1. Base role priority: phase-conditioned via `getPhaseRolePriority()` (or `SEARCH_ROLE_PRIORITY` if no phase).
 * 2. Field name match: when activePhase.fieldParameter exists, substantial bonus (+16) for matching candidate label.
 * 3. Target hint match: when activePhase.targetHint exists, substantial bonus (+12) for matching candidate label.
 * 4. Phase semantic adjustments:
 *    - open_surface: +10 for semantic creation verbs; searchbox and unrelated textboxes suppressed (-15).
 *    - fill_field: searchbox suppressed (-18) unless field is search; matching fieldName preferred over generic keywords.
 *    - select_option: +6 for controls matching option roles; textboxes/searchboxes suppressed (-18).
 *    - submit: +10 for form submission verbs; searchboxes/textboxes suppressed (-18); unrelated navigation suppressed (-10).
 *    - select_result: +8 for destination-bearing links/anchors; searchbox suppressed (-18); decorative buttons depressed (-4).
 *    - search: searchbox is strongly preferred (+8 bonus).
 *    - navigate: +6 for links matching destination; searchbox suppressed (-15).
 *    - verify_outcome: neutral baseline.
 * 5. Goal keyword match: (+5 per match, capped at 15).
 * 6. accessibleName presence bonus (+2).
 * 7. Post-search click bonus (+8 for links with keyword matches) preserved for backward compatibility.
 */
export function scoreCandidateRelevance(
  role: string | undefined,
  accessibleName: string | undefined,
  visibleText: string | undefined,
  goalKeywords: readonly string[],
  isPostSearchClick: boolean = false,
  hasHref: boolean = false,
  activePhase?: TaskPhase,
  candidateContext?: { placeholder?: string; attributes?: Record<string, string> }
): number {
  const normalizedRole = (role ?? '').toLowerCase();
  const attrRole = (candidateContext?.attributes?.['role'] ?? '').toLowerCase();
  const inputType = (candidateContext?.attributes?.['type'] ?? '').toLowerCase();
  const hasAriaAutocomplete = candidateContext?.attributes?.['aria-autocomplete'] !== undefined;
  const labelParts = [
    accessibleName ?? '',
    visibleText ?? '',
    candidateContext?.placeholder ?? '',
    candidateContext?.attributes?.['aria-label'] ?? '',
    candidateContext?.attributes?.['name'] ?? '',
    candidateContext?.attributes?.['title'] ?? ''
  ];
  const labelText = labelParts.filter(Boolean).join(' ').toLowerCase();
  const isSearchControl =
    normalizedRole === 'searchbox' ||
    inputType === 'search' ||
    (labelText.includes('search') && (normalizedRole === 'textbox' || normalizedRole === 'combobox' || normalizedRole === 'input')) ||
    (hasAriaAutocomplete && (normalizedRole === 'combobox' || normalizedRole === 'textbox'));

  const isSuggestionCandidate =
    normalizedRole === 'option' ||
    normalizedRole === 'menuitem' ||
    normalizedRole === 'listbox' ||
    attrRole === 'option' ||
    attrRole === 'menuitem' ||
    attrRole === 'listbox';

  let score = getPhaseRolePriority(activePhase?.intent, role);

  // In post-search click phase (or when intent is select_result), navigation destination candidates
  // receive higher base priority than generic buttons.
  const isResultSelection = activePhase?.intent === 'select_result' || isPostSearchClick;
  if (isResultSelection && (role === 'link' || hasHref)) {
    score = Math.max(score, 10);
  }

  if (accessibleName !== undefined) score += 2;

  // Keyword hits from goal
  let keywordHits = 0;
  // During search phase, suppress keyword bonus for autocomplete suggestions so they do NOT
  // outrank or compete with the actual search input merely because they contain query keywords.
  const isSearchPhase = activePhase?.intent === 'search';
  const shouldScoreKeywords = !(isSearchPhase && isSuggestionCandidate);

  if (shouldScoreKeywords) {
    for (const kw of goalKeywords) {
      if (kw.length > 2 && labelText.includes(kw)) {
        keywordHits++;
      }
    }
  }
  score += Math.min(keywordHits * 5, 15);

  // Post-search click destination bonus
  if (isResultSelection && (role === 'link' || hasHref) && keywordHits > 0) {
    score += 8;
  }

  // Phase-aware media content vs profile/channel distinction
  if (isResultSelection) {
    const candidateElement: PageElement = {
      id: 'candidate',
      role: (role as any) ?? undefined,
      accessibleName,
      visibleText,
      attributes: candidateContext?.attributes ?? (hasHref ? { href: '#' } : undefined)
    };
    const isMedia =
      isMediaContentGoal(activePhase?.description, activePhase?.targetHint) ||
      goalKeywords.some(k => ['play', 'watch', 'video', 'stream', 'listen'].includes(k.toLowerCase()));
    if (isMedia) {
      if (isMediaContentCandidate(candidateElement)) {
        score += 25; // Strongly prefer content items for play/watch goals
      } else if (isProfileOrChannelCandidate(candidateElement)) {
        score -= 30; // Strongly penalize profile/channel links when media content requested
      }
    }
  }

  // --- Phase-Conditioned Semantic Adjustments ---
  if (activePhase) {
    const intent = activePhase.intent;
    const targetHint = activePhase.targetHint?.toLowerCase().trim();
    const fieldParam = activePhase.fieldParameter;
    const fieldName = fieldParam?.fieldName?.toLowerCase().trim();
    const targetValue = fieldParam?.targetValue?.toLowerCase().trim();

    // 1. Target hint matching
    const matchesTargetHint = Boolean(targetHint && targetHint.length > 1 && labelText.includes(targetHint));
    if (matchesTargetHint) {
      score += 12;
    }

    // 2. Field parameter matching
    if (fieldName && fieldName.length > 1) {
      if (labelText.includes(fieldName)) {
        score += 16;
      } else {
        const fieldTokens = fieldName.split(/[\s_-]+/).filter(t => t.length > 1);
        const matchesToken = fieldTokens.some(t => labelText.includes(t));
        if (matchesToken) {
          score += 10;
        }
      }
    }

    // Safe targetValue matching (only if targetValue is non-empty and passes privacy check)
    if (targetValue && targetValue.length > 2 && isSafeTypeActionText(targetValue)) {
      if (labelText.includes(targetValue)) {
        score += 4;
      }
    }

    // 3. Intent-specific adjustments
    switch (intent) {
      case 'open_surface': {
        const isOpenSemantic = /\b(?:create|add|new|open|settings|start|compose|launch)\b/.test(labelText);
        if (isOpenSemantic && (role === 'button' || role === 'link' || role === 'menuitem' || role === 'tab')) {
          score += 10;
        }
        if (isSearchControl) {
          score -= 15; // Strongly suppress global searchbox
        } else if (normalizedRole === 'textbox') {
          score -= 15; // Suppress unrelated textboxes
        }
        // Suppress generic content links that don't match targetHint or open semantic terms
        if ((role === 'link' || hasHref) && !isOpenSemantic && !matchesTargetHint) {
          score -= 6;
        }
        break;
      }

      case 'fill_field': {
        const isSearchField = fieldName ? (fieldName.includes('search') || fieldName.includes('query')) : false;
        if (isSearchControl && !isSearchField) {
          score -= 18; // Strongly suppress global searchbox when filling non-search fields
        }
        if (normalizedRole === 'button' && !matchesTargetHint) {
          score -= 5; // Suppress buttons when looking to fill a field
        }
        break;
      }

      case 'select_option': {
        if (isSearchControl || normalizedRole === 'textbox') {
          score -= 18; // Strongly suppress searchboxes and ordinary textboxes
        }
        if (normalizedRole === 'select' || normalizedRole === 'combobox' || normalizedRole === 'radio' || normalizedRole === 'checkbox' || normalizedRole === 'option') {
          score += 6;
        }
        break;
      }

      case 'submit': {
        const isSubmitSemantic = /\b(?:submit|save|done|confirm|send|apply|finish|ok|create)\b/.test(labelText);
        if (isSubmitSemantic && role === 'button') {
          score += 10;
        }
        if (isSearchControl || normalizedRole === 'textbox') {
          score -= 18; // Suppress searchbox and textboxes
        }
        if ((role === 'link' || hasHref) && !matchesTargetHint && !isSubmitSemantic) {
          score -= 10; // Suppress unrelated navigation links
        }
        break;
      }

      case 'select_result': {
        if (isSearchControl || normalizedRole === 'textbox') {
          score -= 18; // Suppress searchbox and textboxes
        }
        // Strongly prefer real navigation links/anchors, result rows, or list items over generic decorative buttons
        const isResultRole = hasHref || role === 'link' || (role as string) === 'row' || (role as string) === 'listitem';
        if (isResultRole) {
          score += 8;
        } else if (role === 'button') {
          score -= 4; // Generic decorative buttons depressed relative to destination links
        }

        // Recency bonus for latest selection goals
        if (activePhase && isLatestSelectionConstraint(undefined, activePhase.description, activePhase.targetHint)) {
          const timestamp = extractTimestampFromElement({
            id: 'candidate',
            role: (role as any) ?? undefined,
            accessibleName,
            visibleText,
            attributes: candidateContext?.attributes
          });
          if (timestamp !== undefined) {
            score += 15;
          }
        }
        break;
      }

      case 'search': {
        if (normalizedRole === 'searchbox' || isSearchControl) {
          score += 20; // Strongly prioritize the search input
        } else if (isSuggestionCandidate) {
          score -= 30; // Strongly suppress autocomplete/search suggestions
        } else if (normalizedRole === 'button' || normalizedRole === 'image') {
          // Explicit search submit button: valid fallback
          if (labelText.includes('search') || labelText.includes('find') || labelText.includes('go') || labelText.includes('submit')) {
            score += 5;
          }
        }
        break;
      }

      case 'navigate': {
        if (isSearchControl || normalizedRole === 'textbox') {
          score -= 15;
        }
        if (role === 'link' || hasHref) {
          score += 6;
        }
        break;
      }

      case 'verify_outcome': {
        // Neutral baseline. Do not artificially bias towards any element unless targetHint explicitly matches.
        break;
      }
    }
  }

  return score;
}

/**
 * Strips high-entropy transport and layout attributes (such as tracking href URLs and CSS classes)
 * from candidate targets before serializing them for the model prompt.
 *
 * Preserves semantic attributes needed for task grounding (e.g. data-txn, data-merchant, data-amount,
 * data-date, data-detail, data-timestamp, type, name, role, title, alt, aria-label, aria-expanded,
 * aria-checked, aria-selected, aria-modal, aria-autocomplete).
 *
 * Caps individual attribute values to prevent prompt token exhaustion.
 */
export function compactCandidateAttributes(
  rawAttributes?: Record<string, string>
): Record<string, string> | undefined {
  if (!rawAttributes || typeof rawAttributes !== 'object') {
    return undefined;
  }

  // Explicitly excluded transport/presentation attributes that bloat prompt tokens
  const EXCLUDED_ATTRIBUTES = new Set([
    'class',
    'href',
    'aria-describedby',
    'aria-controls',
    'aria-labelledby'
  ]);

  const MAX_ATTR_VALUE_LENGTH = 100;
  const compacted: Record<string, string> = {};

  for (const [key, rawValue] of Object.entries(rawAttributes)) {
    const lowerKey = key.toLowerCase();
    if (EXCLUDED_ATTRIBUTES.has(lowerKey)) {
      continue;
    }
    if (typeof rawValue !== 'string') {
      continue;
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      continue;
    }
    // Cap attribute length to prevent high-entropy bloat while preserving semantic value
    compacted[key] = trimmed.length > MAX_ATTR_VALUE_LENGTH
      ? trimmed.slice(0, MAX_ATTR_VALUE_LENGTH)
      : trimmed;
  }

  return Object.keys(compacted).length > 0 ? compacted : undefined;
}

/**
 * Compacts and ranks candidate targets before model serialization.
 *
 * 1. Ranks by `scoreCandidateRelevance` with phase-conditioned priority and keyword hits.
 * 2. Caps the list at `MAX_MODEL_CANDIDATES`.
 * 3. Omits `bounds` from the model-facing DTO (the model needs elementId, not pixels).
 *
 * Privacy: this function operates AFTER sanitization — it never receives or
 * forwards raw/unsanitized text. It only reorders and truncates the already-sanitized list.
 *
 * @param candidates  Already-sanitized ModelCandidateTarget[] (may include bounds).
 * @param goalDescription  Sanitized goal description used for keyword scoring.
 * @param limit  Maximum number of candidates to return. Default: MAX_MODEL_CANDIDATES.
 * @param optionsOrPostSearch  Optional post-search click phase indicator or options object with activePhase.
 */
export function compactCandidatesForModel(
  candidates: readonly ModelCandidateTarget[],
  goalDescription: string,
  limit: number = MAX_MODEL_CANDIDATES,
  optionsOrPostSearch?: { isPostSearchClick?: boolean; activePhase?: TaskPhase } | boolean
): ModelCandidateTarget[] {
  if (candidates.length === 0) return [];

  const isPostSearchClick = typeof optionsOrPostSearch === 'boolean'
    ? optionsOrPostSearch
    : optionsOrPostSearch?.isPostSearchClick ?? false;

  const activePhase = typeof optionsOrPostSearch === 'object' && optionsOrPostSearch !== null
    ? optionsOrPostSearch.activePhase
    : undefined;

  // Tokenize the sanitized goal description into keywords
  const goalKeywords = goalDescription
    .toLowerCase()
    .split(/[\s,;.!?]+/)
    .filter(w => w.length > 2);

  // Score each candidate (bounds intentionally excluded from output).
  // Focused elements receive a +8 bonus so the model sees them near the top
  // when it is already on a step that requires typing.
  const scored = candidates.map(c => ({
    candidate: c,
    score: scoreCandidateRelevance(
      c.role,
      c.accessibleName,
      c.visibleText,
      goalKeywords,
      isPostSearchClick,
      c.hasHref === true || Boolean(c.attributes?.['href']),
      activePhase,
      {
        placeholder: c.placeholder,
        attributes: c.attributes
      }
    ) + (c.focused === true ? 8 : 0)
  }));

  // Stable descending sort (preserve original order among equal-scored candidates)
  scored.sort((a, b) => b.score - a.score);

  // Cap and strip bounds from model-facing DTO; preserve focused, hasHref, and placeholder flags.
  return scored.slice(0, limit).map(({ candidate: c }) => {
    const compactedAttrs = compactCandidateAttributes(c.attributes);
    return {
      elementId: c.elementId,
      ...(c.role !== undefined ? { role: c.role } : {}),
      ...(c.accessibleName !== undefined ? { accessibleName: c.accessibleName } : {}),
      ...(c.visibleText !== undefined ? { visibleText: c.visibleText } : {}),
      ...(c.placeholder !== undefined ? { placeholder: c.placeholder } : {}),
      ...(compactedAttrs !== undefined ? { attributes: compactedAttrs } : {}),
      ...(c.focused === true ? { focused: true } : {}),
      ...(c.hasHref === true ? { hasHref: true } : {}),
      confidence: c.confidence
      // bounds intentionally omitted — the executor resolves the element by id,
      // not by pixel coordinates. Omitting bounds saves ~40 chars/candidate.
    };
  });
}

// ---------------------------------------------------------------------------
// 3. System Instruction & Prompt Construction
// ---------------------------------------------------------------------------

export const LOCAL_AGENT_SYSTEM_PROMPT =
  'You are an on-device browser-agent planning assistant for NexVision. Given a user goal and sanitized page context, select exactly ONE next atomic action.\n' +
  'Strict rules:\n' +
  '1. You may ONLY select an element from the provided availableTargets by its elementId.\n' +
  '2. Supported action types are ONLY: "click", "type", "focus".\n' +
  '3. NEVER invent element IDs or synthesize coordinates.\n' +
  '4. Do NOT request or expose private or sensitive values.\n' +
  '5. If the goal is already satisfied, return a COMPLETED response.\n' +
  '6. Exactly ONE action per response.\n' +
  '7. Return strictly valid JSON only. Do NOT output markdown code blocks or prose outside JSON.\n\n' +
  'Action selection guidance:\n' +
  '8. Use "click" for buttons, links, and initial element activation.\n' +
  '9. Use "type" for entering text into textbox, searchbox, and input elements. Typed text must come directly from the user task, not from private profile data or guessed information.\n' +
  '10. If a relevant input element is already focused (focused:true) or was successfully activated in a previous step (see history), do NOT repeat "click" — use "type" immediately when text entry is the next task requirement.\n' +
  '11. Set pressEnter:true in payload when submitting a search query is appropriate.\n' +
  '12. Do not repeat an action that already succeeded in history unless current page state provides clear evidence that repeating it is necessary.\n' +
  '13. When typing a COMPLETE search query or replacement value into an input, ALWAYS type the ENTIRE intended text as a single "type" action — do NOT split the text across multiple steps. For example, to search for "laptops under 50000", type the full string in one action, not in parts.\n' +
  '14. When typing into an input that may already contain text (e.g. after a previous "type" action on the same element, or when the input is focused), set clearFirst:true in the payload to replace the existing content rather than append to it.\n' +
  '15. When a "currentPhase" is specified in the prompt, focus exclusively on fulfilling that phase\'s objective and targetHint/field. Your actionType MUST be one of currentPhase.allowedActions.\n' +
  '16. When the current phase is a "search" phase, always target the primary search input using "type" with pressEnter:true and clearFirst:true to submit the search. Do NOT click autocomplete suggestions, search suggestion dropdown options, or search prediction links.\n' +
  '17. When currentPhase.field.targetValue is provided, and the selected action is a "type" action targeting that field, payload.text MUST equal the exact currentPhase.field.targetValue. Do NOT append entity words (such as transaction, payment, order) or temporal/selection constraints (such as latest, most recent) or other descriptive words to the structured field target. For example, if currentPhase.field.targetValue is "Amazon", payload.text must be "Amazon" (NOT "Amazon transaction", "latest Amazon transaction", or "Amazon payment").\n\n' +
  'Schema for action:\n' +
  '{"type": "ACTION", "targetElementId": "<id>", "actionType": "click"|"type"|"focus", "payload": {"text": "...", "clearFirst": true, "pressEnter": true}, "rationale": "<brief reason>", "estimatedProgress": 0.5}\n\n' +
  'Schema for completion:\n' +
  '{"type": "COMPLETED", "rationale": "<brief reason>"}';

/**
 * Small deterministic helper specifically targeting obvious credential/bearer/token patterns
 * in free-form text. Replaces obvious secrets with REDACTION_TOKENS.AUTH_TOKEN.
 * Does NOT build a generic PII classifier.
 */
const OBVIOUS_CREDENTIAL_PATTERNS = [
  // Bearer tokens (e.g. "Bearer eyJ...", "bearer secret-tok-12345")
  /bearer\s+[a-zA-Z0-9_\-\.+=/]+/gi,
  // Obvious token prefixes (e.g. sk-..., ghp_..., gho_..., glpat-...)
  /\b(?:sk-[a-zA-Z0-9]{20,}|gh[pousr]_[a-zA-Z0-9]{30,}|glpat-[a-zA-Z0-9_\-]{20,})\b/g,
  // JWT tokens (3 dot-separated base64 segments)
  /\beyJ[a-zA-Z0-9_\-]{8,}\.eyJ[a-zA-Z0-9_\-]{8,}\.[a-zA-Z0-9_\-]{8,}\b/g,
  // Explicit key-value assignments for sensitive credentials (e.g. api_key=..., auth_token: ...)
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|password|passwd)\s*[:=]\s*['"]?[a-zA-Z0-9_\-\.+=/]{6,}['"]?/gi,
  // Session/token query-like patterns
  /\b(?:session_?id|access_?token|auth_?token|jwt)=[a-zA-Z0-9_\-\.+=/]{8,}\b/gi
];

/**
 * Deterministically redacts obvious bearer/auth/token credentials from text.
 */
export function redactObviousCredentials(text: string): string {
  let result = text;
  for (const pattern of OBVIOUS_CREDENTIAL_PATTERNS) {
    result = result.replace(pattern, REDACTION_TOKENS.AUTH_TOKEN);
  }
  return result;
}

/**
 * Sanitizes free-form text:
 * 1. Uses existing privacy engine redactText() (emails, validated Luhn cards, ITU-T phones).
 * 2. Uses deterministic credential/token helper for obvious auth/bearer secrets.
 */
export function sanitizeFreeFormText(text: string | undefined): string | undefined {
  if (text === undefined || text === null || text === '') {
    return text;
  }
  const redacted = redactText(text) ?? text;
  return redactObviousCredentials(redacted);
}

/**
 * Checks whether a model-generated type-action text is safe to use.
 *
 * A value is safe when:
 * - It is a semantic profile reference (e.g. 'profile.email', 'profile.firstName',
 *   'profile.phone'). These are unresolved pointers, never raw PII.
 * - Passing the text through sanitizeFreeFormText() does NOT alter it, meaning the
 *   existing privacy engine and credential redactor found nothing to redact.
 *
 * A value is unsafe (returns false) when:
 * - The privacy sanitizer would alter the text (e.g. it contains a raw email address,
 *   phone number, Luhn-valid card number, bearer token, or API key).
 *
 * This is deliberately narrow: it does NOT build a second general-purpose PII classifier.
 * It reuses the authoritative sanitizeFreeFormText() already used for model input.
 */
export function isSafeTypeActionText(text: string): boolean {
  // Semantic profile references are always safe (unresolved vault pointers)
  if (isSemanticProfileReference(text.trim())) {
    return true;
  }
  // Safe when sanitization leaves the text unchanged
  const sanitized = sanitizeFreeFormText(text);
  return sanitized === text;
}

/**
 * Sensitive goal parameter keys per Requirement 3:
 * - password, passwd, secret, token, auth, credential, cookie
 * - card, cvv, cvc, email, phone, telephone
 * - name, firstName, lastName, address, street, postal, zip
 */
const SENSITIVE_PARAM_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'auth',
  'credential',
  'cookie',
  'card',
  'cvv',
  'cvc',
  'email',
  'phone',
  'telephone',
  'name',
  'firstname',
  'lastname',
  'address',
  'street',
  'postal',
  'zip'
]);

/**
 * Identifies sensitive parameter keys.
 */
export function isSensitiveParameterKey(key: string): boolean {
  if (typeof key !== 'string') return false;
  const lower = key.trim().toLowerCase();
  if (SENSITIVE_PARAM_KEYS.has(lower)) {
    return true;
  }
  // Strip non-alphanumeric characters (e.g. first_name -> firstname, zip-code -> zipcode)
  const alphaOnly = lower.replace(/[^a-z0-9]/g, '');
  if (SENSITIVE_PARAM_KEYS.has(alphaOnly)) {
    return true;
  }
  // Check common compound patterns
  return (
    /(?:^|[_\-.])(?:password|passwd|secret|token|auth|credential|cookie|card|cvv|cvc|email|phone|telephone|firstname|lastname|address|street|postal|zip)(?:[_\-.]|$)/i.test(lower) ||
    /^(?:user_?name|full_?name|first_?name|last_?name|phone_?number|zip_?code|postal_?code|email_?address|card_?number|credit_?card|billing_?address|shipping_?address)$/i.test(lower) ||
    /(?:password|passwd|secret|credential|cookie|cvv|cvc)/i.test(lower)
  );
}

/**
 * Checks if a value is a semantic profile reference (e.g., 'profile.email', 'profile.firstName').
 * Semantic profile references represent unresolved vault pointers rather than raw PII.
 */
export function isSemanticProfileReference(value: unknown): boolean {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return /^profile\.[a-zA-Z0-9_.-]+$/i.test(trimmed);
}

/**
 * Filters goal parameters to ensure they are privacy-safe.
 * - Sensitive parameter keys with raw values are NOT copied into the model-facing payload.
 * - Semantic profile references (e.g. 'profile.email', 'profile.firstName', 'profile.phone') are strictly preserved.
 * - Non-sensitive parameter values are sanitized using redactText() and credential redaction.
 * - Recursively handles simple JSON-compatible objects if present.
 */
export function filterSafeGoalParameters(
  params?: Record<string, unknown>
): Record<string, string> | undefined {
  if (!params || typeof params !== 'object') {
    return undefined;
  }

  const safeParams: Record<string, string> = {};

  for (const [key, rawValue] of Object.entries(params)) {
    if (typeof key !== 'string') {
      continue;
    }

    if (typeof rawValue === 'string') {
      const trimmed = rawValue.trim();

      // Semantic profile references (e.g. 'profile.email', 'profile.firstName') are strictly preserved
      if (isSemanticProfileReference(trimmed)) {
        safeParams[key] = trimmed;
        continue;
      }

      // Sensitive parameter keys must NOT be copied into the model-facing payload
      if (isSensitiveParameterKey(key)) {
        continue;
      }

      // Non-sensitive parameter keys: redact free-form PII / credentials
      const sanitized = sanitizeFreeFormText(trimmed);
      if (sanitized !== undefined && sanitized !== '') {
        safeParams[key] = sanitized;
      }
    } else if (typeof rawValue === 'number' || typeof rawValue === 'boolean') {
      if (isSensitiveParameterKey(key)) {
        continue;
      }
      safeParams[key] = String(rawValue);
    } else if (typeof rawValue === 'object' && rawValue !== null && !Array.isArray(rawValue)) {
      if (isSensitiveParameterKey(key)) {
        continue;
      }
      const nestedSafe = filterSafeGoalParameters(rawValue as Record<string, unknown>);
      if (nestedSafe && Object.keys(nestedSafe).length > 0) {
        safeParams[key] = JSON.stringify(nestedSafe);
      }
    }
  }

  return Object.keys(safeParams).length > 0 ? safeParams : undefined;
}

/**
 * Builds the allowlisted model-facing DTO from PlannerInput.
 * Deterministic: preserves candidate ordering and allowlists safe fields only.
 * Sanitizes all model-facing free-form text (goal description, targetHint, page title,
 * page URL via sanitizeUrl, and candidate accessibleName / visibleText).
 */
export function buildModelPromptPayload(input: PlannerInput): ModelPromptPayload {
  const pageRep = input.context.page;

  // Build element lookup map for enriching candidate targets
  const elementMap = new Map<string, PageElement>();
  if (Array.isArray(pageRep.elements)) {
    for (const el of pageRep.elements) {
      if (el && typeof el.id === 'string') {
        elementMap.set(el.id, el);
      }
    }
  }

  // Allowlisted candidate targets (preserves input order deterministically)
  const candidateTargets: ModelCandidateTarget[] = [];
  for (const target of input.context.availableTargets) {
    if (!target || typeof target.elementId !== 'string') {
      continue;
    }

    const matchedElement = elementMap.get(target.elementId);
    const role = target.role || matchedElement?.role;
    const rawAccessibleName = matchedElement?.accessibleName;

    // Check if element could contain sensitive user input
    const isPassword =
      matchedElement?.inputType?.toLowerCase() === 'password' ||
      matchedElement?.role?.toLowerCase() === 'password' ||
      target.role?.toLowerCase() === 'password';

    const isInputOrTextarea =
      isPassword ||
      matchedElement?.inputType?.toLowerCase() === 'hidden' ||
      matchedElement?.tagName?.toLowerCase() === 'input' ||
      matchedElement?.tagName?.toLowerCase() === 'textarea';

    // Never forward visibleText for password or input/textarea elements
    const rawVisibleText = isInputOrTextarea ? undefined : matchedElement?.visibleText;

    // Sanitize accessibleName and visibleText with privacy sanitizer
    const accessibleName =
      rawAccessibleName !== undefined && rawAccessibleName.trim() !== ''
        ? sanitizeFreeFormText(rawAccessibleName.trim())
        : undefined;

    const visibleText =
      rawVisibleText !== undefined && rawVisibleText.trim() !== ''
        ? sanitizeFreeFormText(rawVisibleText.trim())
        : undefined;

    const hasHref = Boolean(
      matchedElement?.attributes?.['href'] ||
      matchedElement?.tagName?.toLowerCase() === 'a'
    );

    // Defensively sanitize any sensitive attributes in candidate target
    const sanitizedAttributes: Record<string, string> | undefined = matchedElement?.attributes
      ? Object.fromEntries(
          Object.entries(matchedElement.attributes).map(([key, val]) => [
            key,
            sanitizeFreeFormText(val) ?? val
          ])
        )
      : undefined;

    const sanitizedPlaceholder =
      matchedElement?.placeholder !== undefined && matchedElement.placeholder.trim() !== ''
        ? sanitizeFreeFormText(matchedElement.placeholder.trim())
        : undefined;

    candidateTargets.push({
      elementId: target.elementId,
      ...(role !== undefined ? { role } : {}),
      ...(accessibleName !== undefined
        ? { accessibleName }
        : (sanitizedPlaceholder ? { accessibleName: sanitizedPlaceholder } : {})),
      ...(visibleText !== undefined ? { visibleText } : {}),
      ...(sanitizedPlaceholder !== undefined ? { placeholder: sanitizedPlaceholder } : {}),
      ...(sanitizedAttributes !== undefined ? { attributes: sanitizedAttributes } : {}),
      confidence: target.confidence,
      // Propagate focus state so the model can skip redundant click→focus steps
      ...(matchedElement?.state?.focused === true ? { focused: true } : {}),
      ...(hasHref ? { hasHref: true } : {}),
      bounds: {
        x: target.viewportBounds.x,
        y: target.viewportBounds.y,
        width: target.viewportBounds.width,
        height: target.viewportBounds.height
      }
    });
  }

  const safeParameters = filterSafeGoalParameters(input.goal.parameters);

  // Build safe history: structural summary only, typed text is never included.
  // Preserves privacy while giving the model context on action history and phase progression.
  const safeHistory: (ModelHistoryStep | SafeModelHistoryStep)[] = [];
  if (Array.isArray(input.history)) {
    for (const h of input.history) {
      if (!h || typeof h.stepIndex !== 'number') continue;
      const historyStep: SafeModelHistoryStep = {
        stepIndex: h.stepIndex,
        actionType: h.action.type,
        targetElementId: h.action.target.elementId,
        ...(h.action.target.role !== undefined ? { targetRole: h.action.target.role } : {}),
        ...(h.perceivedOutcome !== undefined
          ? { perceivedOutcome: sanitizeFreeFormText(h.perceivedOutcome) ?? h.perceivedOutcome }
          : {}),
        ...(h.phaseIndex !== undefined ? { phaseIndex: h.phaseIndex } : {}),
        ...(h.phaseIntent !== undefined ? { phaseIntent: h.phaseIntent } : {}),
        ...(h.fulfilledParameter !== undefined ? { fulfilledParameter: sanitizeFreeFormText(h.fulfilledParameter) } : {})
      };
      safeHistory.push(historyStep);
    }
  }

  // Resolve active task phase context
  const activePhase = resolveActivePhase(input.goal, input.context, input.history);
  const plan = input.goal.taskPlan;

  let currentPhaseContext: ModelPromptPayload['currentPhase'] | undefined;
  let completedPhasesContext: ModelPromptPayload['completedPhases'] | undefined;
  let remainingPhasesContext: ModelPromptPayload['remainingPhases'] | undefined;

  if (activePhase) {
    currentPhaseContext = {
      index: activePhase.phaseIndex,
      intent: activePhase.intent,
      objective: sanitizeFreeFormText(activePhase.description) || activePhase.description,
      ...(activePhase.targetHint ? { targetHint: sanitizeFreeFormText(activePhase.targetHint) } : {}),
      ...(activePhase.allowedActions ? { allowedActions: activePhase.allowedActions } : {}),
      ...(activePhase.fieldParameter ? {
        field: {
          fieldName: sanitizeFreeFormText(activePhase.fieldParameter.fieldName) || activePhase.fieldParameter.fieldName,
          ...(activePhase.fieldParameter.targetValue ? {
            targetValue: sanitizeFreeFormText(activePhase.fieldParameter.targetValue)
          } : {}),
          ...(activePhase.fieldParameter.rawTargetValue ? {
            rawTargetValue: sanitizeFreeFormText(activePhase.fieldParameter.rawTargetValue)
          } : {})
        }
      } : {})
    };

    if (plan && Array.isArray(plan.phases)) {
      const completedIds = new Set(input.context?.phaseState?.completedPhaseIds ?? []);
      completedPhasesContext = plan.phases
        .filter(p => completedIds.has(p.phaseId) || (completedIds.size === 0 && p.phaseIndex < activePhase.phaseIndex))
        .map(p => ({
          index: p.phaseIndex,
          intent: p.intent,
          description: sanitizeFreeFormText(p.description) || p.description
        }));
      remainingPhasesContext = plan.phases
        .filter(p => p.phaseIndex > activePhase.phaseIndex && !completedIds.has(p.phaseId))
        .map(p => ({
          index: p.phaseIndex,
          intent: p.intent,
          description: sanitizeFreeFormText(p.description) || p.description
        }));
    }
  }

  // Sanitize goal description and targetHint
  const sanitizedDescription = sanitizeFreeFormText(input.goal.description) || '';
  const sanitizedTargetHint =
    input.goal.targetHint !== undefined
      ? sanitizeFreeFormText(input.goal.targetHint)
      : undefined;

  // Sanitize page title and URL
  const sanitizedTitle =
    pageRep.metadata?.title !== undefined
      ? sanitizeFreeFormText(pageRep.metadata.title)
      : undefined;

  const sanitizedUrlValue =
    pageRep.metadata?.url !== undefined
      ? sanitizeUrl(pageRep.metadata.url)
      : undefined;

  return {
    ...(currentPhaseContext ? {
      overallGoal: sanitizedDescription,
      currentPhase: currentPhaseContext,
      completedPhases: completedPhasesContext ?? [],
      remainingPhases: remainingPhasesContext ?? []
    } : {}),
    goal: {
      id: input.goal.id,
      description: sanitizedDescription,
      ...(input.goal.intent !== undefined ? { intent: input.goal.intent } : {}),
      ...(sanitizedTargetHint !== undefined ? { targetHint: sanitizedTargetHint } : {}),
      ...(safeParameters !== undefined ? { parameters: safeParameters } : {}),
      ...(!currentPhaseContext && input.goal.taskPlan ? { taskPlan: input.goal.taskPlan } : {})
    },
    page: {
      ...(sanitizedTitle !== undefined ? { title: sanitizedTitle } : {}),
      ...(sanitizedUrlValue !== undefined ? { url: sanitizedUrlValue } : {})
    },
    availableTargets: candidateTargets,
    ...(input.context.stepIndex !== undefined ? { stepIndex: input.context.stepIndex } : {}),
    ...(safeHistory.length > 0 ? { history: safeHistory } : {})
  };
}

/**
 * Serializes the user prompt deterministically into JSON format.
 *
 * The candidates list is compacted (ranked + capped at MAX_MODEL_CANDIDATES,
 * bounds omitted) before serialization so that the prompt always fits within
 * the default llama-server context window (-c 4096).
 */
export function buildAgentUserPrompt(input: PlannerInput): string {
  const payload = buildModelPromptPayload(input);

  const desc = (input.goal?.description ?? '').toLowerCase();
  const isCompound = /\b(?:search|find|look\s+up|query|lookup)\b/i.test(desc) &&
    /\b(?:play|watch|open|click|navigate|go\s+to|select|view|read|listen|launch|start|stream)\b/i.test(desc);

  const hasSearchHistory = Array.isArray(input.history) && input.history.some(
    h => (h.action?.type === 'type' || (h as any).actionType === 'type') &&
      h.perceivedOutcome === 'success'
  );

  const isPostSearchClick = input.goal?.intent?.toLowerCase() === 'click' && (isCompound || hasSearchHistory);
  const activePhase = resolveActivePhase(input.goal, input.context, input.history);

  // Compact the already-sanitized candidate list before serialization, conditioned on activePhase
  const compacted: ModelPromptPayload = {
    ...payload,
    availableTargets: compactCandidatesForModel(
      payload.availableTargets,
      payload.goal.description,
      MAX_MODEL_CANDIDATES,
      { isPostSearchClick, activePhase }
    )
  };
  return JSON.stringify(compacted);
}

// ---------------------------------------------------------------------------
// 3. Strict Output Parsing into AdvisoryProposalResult
// ---------------------------------------------------------------------------

const SUPPORTED_ACTION_TYPES: readonly ActionType[] = ['click', 'type', 'focus'];

/**
 * Normalizes lower-level or slightly divergent model action proposals into the
 * canonical ACTION / COMPLETED schema before strict validation.
 *
 * Supported normalizations:
 * 1. Lowercase/simple action type as discriminator:
 *    {"type": "click"|"type"|"focus", ...} -> {"type": "ACTION", "actionType": "click"|"type"|"focus", ...}
 * 2. Fallback discriminator from "action" or "actionType" if "type" is omitted.
 * 3. Fallback target element ID from "elementId" or "target" if "targetElementId" is omitted.
 * 4. Root-level "text" normalized into "payload.text" for type actions.
 * 5. Case normalization for action types ("CLICK" -> "click").
 *
 * Invariants:
 * - Never invents element IDs, coordinates, or actions.
 * - Unknown or invalid proposal types are preserved so standard validation rejects them.
 */
export function normalizeModelProposal(
  rawObj: Record<string, unknown>
): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...rawObj };

  // Strict: type discriminator must be present as a string
  if (typeof normalized['type'] !== 'string') {
    return normalized;
  }

  const rawType = normalized['type'].trim();
  if (rawType === '') {
    return normalized;
  }

  const upperType = rawType.toUpperCase();
  const lowerType = rawType.toLowerCase();

  // Canonical COMPLETED
  if (upperType === 'COMPLETED') {
    normalized['type'] = 'COMPLETED';
    return normalized;
  }

  // Canonical ACTION or lower-level action ("click" | "type" | "focus")
  const isDirectActionType = (SUPPORTED_ACTION_TYPES as readonly string[]).includes(lowerType);
  const isCanonicalAction = upperType === 'ACTION';

  if (isDirectActionType || isCanonicalAction) {
    normalized['type'] = 'ACTION';

    // Resolve actionType
    if (isDirectActionType) {
      normalized['actionType'] = lowerType;
    } else if (typeof normalized['actionType'] === 'string') {
      const lowerActionType = normalized['actionType'].trim().toLowerCase();
      if ((SUPPORTED_ACTION_TYPES as readonly string[]).includes(lowerActionType)) {
        normalized['actionType'] = lowerActionType;
      }
    } else if (typeof normalized['action'] === 'string') {
      const lowerAction = normalized['action'].trim().toLowerCase();
      if ((SUPPORTED_ACTION_TYPES as readonly string[]).includes(lowerAction)) {
        normalized['actionType'] = lowerAction;
      }
    }

    // Resolve targetElementId (preserve exact ID without inventing)
    if (
      typeof normalized['targetElementId'] !== 'string' ||
      normalized['targetElementId'].trim() === ''
    ) {
      if (
        typeof normalized['elementId'] === 'string' &&
        normalized['elementId'].trim() !== ''
      ) {
        normalized['targetElementId'] = normalized['elementId'].trim();
      } else if (
        typeof normalized['target'] === 'string' &&
        normalized['target'].trim() !== ''
      ) {
        normalized['targetElementId'] = normalized['target'].trim();
      }
    }

    // Resolve payload for "type" action
    if (normalized['actionType'] === 'type') {
      const normalizeBoolean = (val: unknown): boolean | undefined => {
        if (typeof val === 'boolean') return val;
        if (typeof val === 'string') {
          const lower = val.trim().toLowerCase();
          if (lower === 'true') return true;
          if (lower === 'false') return false;
        }
        return undefined;
      };

      if (
        (typeof normalized['payload'] !== 'object' || normalized['payload'] === null) &&
        typeof normalized['text'] === 'string'
      ) {
        const clearFirst = normalizeBoolean(normalized['clearFirst']);
        const pressEnter = normalizeBoolean(normalized['pressEnter']);
        normalized['payload'] = {
          text: normalized['text'],
          ...(clearFirst !== undefined ? { clearFirst } : {}),
          ...(pressEnter !== undefined ? { pressEnter } : {})
        };
      } else if (typeof normalized['payload'] === 'object' && normalized['payload'] !== null) {
        const payloadObj = { ...(normalized['payload'] as Record<string, unknown>) };
        const pressEnterVal = payloadObj['pressEnter'] !== undefined
          ? payloadObj['pressEnter']
          : normalized['pressEnter'];
        const normalizedPressEnter = normalizeBoolean(pressEnterVal);
        if (normalizedPressEnter !== undefined) {
          payloadObj['pressEnter'] = normalizedPressEnter;
        }

        const clearFirstVal = payloadObj['clearFirst'] !== undefined
          ? payloadObj['clearFirst']
          : normalized['clearFirst'];
        const normalizedClearFirst = normalizeBoolean(clearFirstVal);
        if (normalizedClearFirst !== undefined) {
          payloadObj['clearFirst'] = normalizedClearFirst;
        }

        normalized['payload'] = payloadObj;
      }
    }

    // Fallback rationale from summary/reason if rationale is missing
    if (
      typeof normalized['rationale'] !== 'string' ||
      normalized['rationale'].trim() === ''
    ) {
      if (
        typeof normalized['summary'] === 'string' &&
        normalized['summary'].trim() !== ''
      ) {
        normalized['rationale'] = normalized['summary'].trim();
      } else if (
        typeof normalized['reason'] === 'string' &&
        normalized['reason'].trim() !== ''
      ) {
        normalized['rationale'] = normalized['reason'].trim();
      }
    }

    // Parse numeric estimatedProgress if supplied as valid numeric string
    if (typeof normalized['estimatedProgress'] === 'string') {
      const parsedNum = Number(normalized['estimatedProgress']);
      if (Number.isFinite(parsedNum) && parsedNum >= 0 && parsedNum <= 1) {
        normalized['estimatedProgress'] = parsedNum;
      }
    }

    return normalized;
  }

  // Preserve raw type so parseAdvisoryResponse produces standard error message
  normalized['type'] = rawType;
  return normalized;
}

/**
 * Determines whether a target element matches the field or search input required by the active phase.
 * Pure function: deterministic, no side effects, no privacy data emitted.
 */
export function doesTargetCorrespondToPhaseField(
  activePhase: TaskPhase,
  pageElement?: PageElement,
  actionTarget?: ActionTarget
): boolean {
  const targetId = (actionTarget?.elementId ?? pageElement?.id ?? '').toLowerCase();
  const role = (pageElement?.role ?? actionTarget?.role ?? '').toLowerCase();
  const tagName = (pageElement?.tagName ?? '').toLowerCase();
  const inputType = (pageElement?.inputType ?? pageElement?.attributes?.['type'] ?? '').toLowerCase();

  const isInputLike =
    role === 'searchbox' ||
    role === 'textbox' ||
    role === 'combobox' ||
    tagName === 'input' ||
    tagName === 'textarea' ||
    targetId.includes('search') ||
    targetId.includes('input') ||
    targetId.includes('textbox') ||
    (!pageElement && !actionTarget);

  if (!isInputLike && role !== '' && tagName !== '') {
    return false;
  }

  // 1. Search phase: any text entry/search input target corresponds to the search input
  if (activePhase.intent === 'search') {
    return true;
  }

  // 2. Structured fieldParameter with fieldName
  const fieldName = activePhase.fieldParameter?.fieldName?.toLowerCase().trim();
  if (!fieldName) {
    return activePhase.intent === 'fill_field';
  }

  if (fieldName === 'search' || fieldName === 'query') {
    return isInputLike;
  }

  const labelParts = [
    targetId,
    pageElement?.accessibleName ?? '',
    pageElement?.visibleText ?? '',
    pageElement?.placeholder ?? '',
    pageElement?.attributes?.['name'] ?? '',
    pageElement?.attributes?.['aria-label'] ?? '',
    pageElement?.attributes?.['title'] ?? '',
    pageElement?.attributes?.['id'] ?? ''
  ];
  const combinedText = labelParts.filter(Boolean).join(' ').toLowerCase();

  if (combinedText.includes(fieldName)) {
    return true;
  }

  const tokens = fieldName.split(/[\s_-]+/).filter((t) => t.length > 1);
  if (tokens.length > 0 && tokens.some((t) => combinedText.includes(t))) {
    return true;
  }

  const hint = activePhase.targetHint?.toLowerCase().trim();
  if (hint && hint.length > 1 && combinedText.includes(hint)) {
    return true;
  }

  return false;
}

/**
 * Normalizes an action proposal against the active phase contract:
 * When activePhase.fieldParameter?.targetValue is defined and the model proposes
 * a type action on the target corresponding to that field/search input,
 * payload.text is deterministically normalized to activePhase.fieldParameter.targetValue.
 * For search phases, clearFirst: true and pressEnter: true are also enforced.
 */
export function normalizeActionProposalForPhase(
  proposal: AdvisoryStepProposal,
  activePhase?: TaskPhase,
  pageElements?: readonly PageElement[],
  availableTargets?: readonly ActionTarget[],
  goal?: PlannerGoal
): AdvisoryStepProposal {
  if (proposal.actionType !== 'type') {
    return proposal;
  }

  const targetId = proposal.targetElementId;
  const pageElement = pageElements?.find((e) => e.id === targetId);
  const actionTarget = availableTargets?.find((t) => t.elementId === targetId);

  const isSearchPhase = activePhase?.intent === 'search';
  const isSearchRole =
    actionTarget?.role === 'searchbox' ||
    pageElement?.role === 'searchbox' ||
    pageElement?.attributes?.['role'] === 'searchbox';
  const isSearchTarget = doesTargetCorrespondToPhaseField(
    activePhase ?? { phaseId: 'p-search', phaseIndex: 0, intent: 'search', description: 'search' },
    pageElement,
    actionTarget
  );

  // If this action targets a search field or occurs during a search phase:
  // Deterministically validate and normalize the query candidate.
  if (isSearchPhase || isSearchRole || isSearchTarget) {
    const rawCandidate =
      proposal.payload?.text ??
      activePhase?.fieldParameter?.targetValue ??
      '';

    const validation = validateAndNormalizeSearchQuery(
      rawCandidate,
      goal?.description,
      activePhase?.description,
      pageElements
    );

    if (validation.valid && validation.query) {
      return {
        ...proposal,
        payload: {
          ...proposal.payload,
          text: validation.query,
          clearFirst: true,
          pressEnter: true
        }
      };
    }
  }

  if (
    !activePhase?.fieldParameter?.targetValue ||
    activePhase.fieldParameter.targetValue.trim() === ''
  ) {
    return proposal;
  }

  if (!doesTargetCorrespondToPhaseField(activePhase, pageElement, actionTarget)) {
    return proposal;
  }

  return {
    ...proposal,
    payload: {
      ...proposal.payload,
      text: activePhase.fieldParameter.targetValue,
      ...(activePhase.intent === 'search'
        ? {
            clearFirst: true,
            pressEnter: true
          }
        : {})
    }
  };
}

/**
 * Scans a string for balanced top-level curly-brace candidate substrings `{ ... }`.
 * Tracks string literals (including escaped quotes) so that braces inside strings
 * do not alter object depth.
 */
export function findTopLevelJsonObjectCandidates(text: string): string[] {
  const candidates: string[] = [];
  let depth = 0;
  let inString = false;
  let isEscaped = false;
  let startIndex = -1;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (inString) {
      if (isEscaped) {
        isEscaped = false;
      } else if (char === '\\') {
        isEscaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      if (depth === 0) {
        startIndex = i;
      }
      depth++;
    } else if (char === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && startIndex !== -1) {
          candidates.push(text.slice(startIndex, i + 1));
          startIndex = -1;
        }
      }
    }
  }

  return candidates;
}

/**
 * Safely extracts a single JSON object from raw model output when direct parsing fails.
 *
 * Supports:
 * - Markdown code fences surrounded by conversational preamble or notes
 * - Raw JSON objects embedded in conversational preamble or wrapper text
 *
 * Invariants:
 * - Deterministic and safe.
 * - Rejects plain prose.
 * - Rejects malformed or truncated JSON (never guesses missing fields or closing braces).
 * - Rejects ambiguous responses containing multiple distinct valid JSON objects.
 * - Returns null if a single valid JSON object cannot be extracted.
 */
/**
 * Safely parses a JSON candidate string, applying targeted sanitization for
 * small-model formatting quirks (e.g. pipe syntax in arrays or trailing commas)
 * if strict JSON.parse fails.
 */
export function tryParseJsonCandidate(candidate: string): Record<string, unknown> | null {
  if (!candidate || typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  try {
    const direct = JSON.parse(trimmed);
    if (typeof direct === 'object' && direct !== null && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    // Attempt standard small-model JSON syntax repairs
  }

  // Pre-sanitize candidate:
  // 1. Replace smart quotes: “ and ” with "
  let sanitized = trimmed.replace(/[\u201C\u201D]/g, '"');

  // 2. Repair pipe-separated array elements (e.g. ["click"|"type"|"focus"] -> ["click", "type", "focus"])
  sanitized = sanitized.replace(/\[\s*"([^"]+)"(?:\s*\|\s*"([^"]+)")+\s*\]/g, (_m) => {
    const parts = _m.replace(/[\[\]]/g, '').split(/\s*\|\s*/).map(p => p.trim());
    return `[${parts.join(', ')}]`;
  });

  // 3. Remove trailing commas before } or ]
  sanitized = sanitized.replace(/,\s*([}\]])/g, '$1');

  try {
    const parsed = JSON.parse(sanitized);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Still not valid JSON
  }

  return null;
}

export function extractSingleJsonObject(raw: string): Record<string, unknown> | null {
  // Strategy 1: Check for markdown code fences
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)\s*```/gi;
  const fenceMatches = [...raw.matchAll(fenceRegex)];

  if (fenceMatches.length > 0) {
    const validFenceObjects: Record<string, unknown>[] = [];
    for (const match of fenceMatches) {
      const inner = match[1].trim();
      const parsed = tryParseJsonCandidate(inner);
      if (parsed) {
        validFenceObjects.push(parsed);
      }
    }

    if (validFenceObjects.length === 1) {
      return validFenceObjects[0];
    }
    if (validFenceObjects.length > 1) {
      // Ambiguous multiple fenced JSON objects
      return null;
    }
  }

  // Strategy 2: Scan for top-level balanced curly-brace candidate substrings
  const candidates = findTopLevelJsonObjectCandidates(raw);
  const validObjects: Record<string, unknown>[] = [];

  for (const candidate of candidates) {
    const parsed = tryParseJsonCandidate(candidate);
    if (parsed) {
      validObjects.push(parsed);
    }
  }

  // Exactly one valid JSON object must be found
  if (validObjects.length === 1) {
    return validObjects[0];
  }

  return null;
}

/**
 * Strictly parses and validates raw model text output into an AdvisoryProposalResult.
 * Rejects prose, missing types, invalid action types, out-of-range numbers, and malformed payloads.
 * Safely extracts a single JSON object if wrapped in markdown fences or known preamble/wrapper text.
 */
export function parseAdvisoryResponse(rawContent: string): AdvisoryProposalResult {
  if (typeof rawContent !== 'string' || rawContent.trim() === '') {
    return {
      status: 'FAILED',
      reason: 'Model returned empty or non-string response'
    };
  }

  // Strip code fences if present (per local llama-server JSON convention)
  const cleaned = stripMarkdownFences(rawContent);

  let parsed: unknown;
  let directParseSucceeded = false;
  try {
    parsed = JSON.parse(cleaned);
    directParseSucceeded = true;
  } catch {
    // Direct parse failed; attempt safe single JSON object extraction
  }

  if (directParseSucceeded) {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        status: 'FAILED',
        reason: 'Model output must be a non-null JSON object'
      };
    }
  } else {
    const extracted = extractSingleJsonObject(rawContent);
    if (!extracted) {
      return {
        status: 'FAILED',
        reason: 'Failed to parse model output as valid JSON'
      };
    }
    parsed = extracted;
  }

  const obj = normalizeModelProposal(parsed as Record<string, unknown>);

  // 1. Validate type discriminator
  if (typeof obj['type'] !== 'string') {
    return {
      status: 'FAILED',
      reason: 'Model response missing required "type" property'
    };
  }

  const type = obj['type'].trim();

  // 2. Handle COMPLETED
  if (type === 'COMPLETED') {
    const summary =
      typeof obj['rationale'] === 'string' && obj['rationale'].trim() !== ''
        ? obj['rationale'].trim()
        : typeof obj['summary'] === 'string' && obj['summary'].trim() !== ''
          ? obj['summary'].trim()
          : 'Goal completed according to model reasoning';

    return {
      status: 'COMPLETED',
      summary
    };
  }

  // 3. Handle ACTION
  if (type === 'ACTION') {
    // Validate targetElementId
    if (
      typeof obj['targetElementId'] !== 'string' ||
      obj['targetElementId'].trim() === ''
    ) {
      return {
        status: 'FAILED',
        reason: 'Model ACTION proposal missing required non-empty "targetElementId"'
      };
    }
    const targetElementId = obj['targetElementId'].trim();

    // Validate actionType
    if (
      typeof obj['actionType'] !== 'string' ||
      !SUPPORTED_ACTION_TYPES.includes(obj['actionType'] as ActionType)
    ) {
      return {
        status: 'FAILED',
        reason: `Unsupported actionType "${String(obj['actionType'])}". Supported: ${SUPPORTED_ACTION_TYPES.join(', ')}`
      };
    }
    const actionType = obj['actionType'] as ActionType;

    // Validate estimatedProgress if present
    let estimatedProgress: number | undefined;
    if (obj['estimatedProgress'] !== undefined && obj['estimatedProgress'] !== null) {
      const prog = obj['estimatedProgress'];
      if (
        typeof prog !== 'number' ||
        !Number.isFinite(prog) ||
        prog < 0 ||
        prog > 1
      ) {
        return {
          status: 'FAILED',
          reason: `Invalid estimatedProgress "${String(prog)}": must be a finite number between 0 and 1`
        };
      }
      estimatedProgress = prog;
    }

    // Validate payload
    let payload: AdvisoryStepProposal['payload'];
    if (actionType === 'type') {
      if (typeof obj['payload'] !== 'object' || obj['payload'] === null) {
        return {
          status: 'FAILED',
          reason: 'Action "type" requires a payload object with a "text" string'
        };
      }

      const rawPayload = obj['payload'] as Record<string, unknown>;
      if (typeof rawPayload['text'] !== 'string') {
        return {
          status: 'FAILED',
          reason: 'payload.text must be a string for "type" actions'
        };
      }

      if (
        rawPayload['clearFirst'] !== undefined &&
        typeof rawPayload['clearFirst'] !== 'boolean'
      ) {
        return {
          status: 'FAILED',
          reason: 'payload.clearFirst must be a boolean when supplied'
        };
      }

      if (
        rawPayload['pressEnter'] !== undefined &&
        typeof rawPayload['pressEnter'] !== 'boolean'
      ) {
        return {
          status: 'FAILED',
          reason: 'payload.pressEnter must be a boolean when supplied'
        };
      }

      // Output-side privacy safety: reject type payloads containing raw PII or credentials.
      // isSafeTypeActionText() passes the text through the existing sanitizeFreeFormText()
      // privacy sanitizer; it allows ordinary task text and semantic profile references
      // while rejecting any text that sanitization would alter (email, phone, card, token).
      if (!isSafeTypeActionText(rawPayload['text'] as string)) {
        return {
          status: 'FAILED',
          reason: 'Model proposed sensitive PII or credentials in type action payload'
        };
      }

      payload = {
        text: rawPayload['text'],
        ...(rawPayload['clearFirst'] !== undefined
          ? { clearFirst: rawPayload['clearFirst'] as boolean }
          : {}),
        ...(rawPayload['pressEnter'] !== undefined
          ? { pressEnter: rawPayload['pressEnter'] as boolean }
          : {})
      };
    }

    const rationale =
      typeof obj['rationale'] === 'string' && obj['rationale'].trim() !== ''
        ? obj['rationale'].trim()
        : `Action '${actionType}' planned for target '${targetElementId}'`;

    return {
      status: 'ACTION',
      proposal: {
        targetElementId,
        actionType,
        ...(payload !== undefined ? { payload } : {}),
        rationale,
        ...(estimatedProgress !== undefined ? { estimatedProgress } : {})
      }
    };
  }

  // Unrecognized type
  return {
    status: 'FAILED',
    reason: `Unrecognized proposal type "${type}". Expected "ACTION" or "COMPLETED"`
  };
}

// ---------------------------------------------------------------------------
// 4. Local LLM Client Abstraction & Factory
// ---------------------------------------------------------------------------

/**
 * Options for configuring local llama inference.
 */
export interface LocalLlamaAgentOptions {
  /** Host address. Default: '127.0.0.1' */
  readonly host?: string;
  /** Port number. Default: 8080 */
  readonly port?: number;
  /** Request timeout in milliseconds. Default: 120000 (120s) */
  readonly timeoutMs?: number;
  /** Model identifier. Default: 'qwen2.5-vl-3b' */
  readonly modelId?: string;
  /** Custom base URL override (useful for testing) */
  readonly baseUrl?: string;
  /** Custom fetch implementation (useful for testing) */
  readonly fetchFn?: typeof fetch;
  /** Sampling temperature. Default: 0.1 */
  readonly temperature?: number;
  /** Max completion tokens. Default: 1024 */
  readonly maxTokens?: number;
}

/**
 * Interface for dependency-injected local chat inference.
 */
export interface LocalLlamaChatClient {
  chat(request: {
    systemPrompt: string;
    userPrompt: string;
    temperature?: number;
    maxTokens?: number;
    /** Task cancellation signal; aborts the in-flight local model fetch. */
    signal?: AbortSignal;
  }): Promise<
    | { success: true; content: string }
    | { success: false; error: { code: string; message: string } }
  >;
}

/**
 * Default local llama chat client communicating with external llama-server.
 */
export class DefaultLocalLlamaChatClient implements LocalLlamaChatClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly modelId: string;
  private readonly temperature: number;
  private readonly maxTokens: number;
  private readonly fetchFn: typeof fetch;

  constructor(options?: LocalLlamaAgentOptions) {
    const host = options?.host?.trim() || '127.0.0.1';
    const port = options?.port ?? 8080;

    this.baseUrl = options?.baseUrl?.trim() || `http://${host}:${port}`;
    this.timeoutMs = options?.timeoutMs ?? 120000;
    this.modelId = options?.modelId?.trim() || 'qwen2.5-vl-3b';
    this.temperature = options?.temperature ?? 0.1;
    this.maxTokens = options?.maxTokens ?? 1024;
    this.fetchFn =
      options?.fetchFn ||
      (typeof globalThis.fetch === 'function'
        ? globalThis.fetch.bind(globalThis)
        : globalThis.fetch);

    if (typeof this.fetchFn !== 'function') {
      throw new Error('fetch is not available in the current environment');
    }
  }

  async chat(request: {
    systemPrompt: string;
    userPrompt: string;
    temperature?: number;
    maxTokens?: number;
    signal?: AbortSignal;
  }): Promise<
    | { success: true; content: string }
    | { success: false; error: { code: string; message: string } }
  > {
    if (request.signal?.aborted) {
      return { success: false, error: { code: 'CANCELLED', message: 'Stopped.' } };
    }
    const endpoint = `${this.baseUrl}/v1/chat/completions`;
    const controller = new AbortController();
    const unlinkSignal = linkAbortSignal(request.signal, controller);
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);

    const payload = {
      model: this.modelId,
      messages: [
        {
          role: 'system',
          content: request.systemPrompt
        },
        {
          role: 'user',
          content: request.userPrompt
        }
      ],
      temperature: request.temperature ?? this.temperature,
      max_tokens: request.maxTokens ?? this.maxTokens
    };

    try {
      const response = await this.fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload),
        signal: controller.signal
      });

      if (!response.ok) {
        let serverErrorDetail = '';
        if (typeof response.json === 'function') {
          try {
            const errorJson = await response.json();
            if (errorJson?.error && typeof errorJson.error === 'object') {
              const err = errorJson.error;
              if (typeof err.message === 'string' && err.message.trim().length > 0) {
                serverErrorDetail = err.message.trim();
              } else if (typeof err.type === 'string' && err.type.trim().length > 0) {
                serverErrorDetail = err.type.trim();
              }
            } else if (typeof errorJson?.message === 'string' && errorJson.message.trim().length > 0) {
              serverErrorDetail = errorJson.message.trim();
            }
          } catch {
            // Non-JSON response body or stream error; ignore safely
          }
        }

        const isContextOverflow =
          response.status === 400 &&
          (serverErrorDetail.includes('exceed_context_size_error') ||
           serverErrorDetail.toLowerCase().includes('context size') ||
           serverErrorDetail.toLowerCase().includes('exceeds the available context size'));

        const statusDesc = response.statusText ? ` ${response.statusText}` : '';
        const detailSuffix = serverErrorDetail ? `: ${serverErrorDetail}` : '';

        return {
          success: false,
          error: {
            code: isContextOverflow ? 'CONTEXT_LENGTH_EXCEEDED' : 'HTTP_ERROR',
            message: `Local inference server returned HTTP ${response.status}${statusDesc}${detailSuffix}`
          }
        };
      }

      let responseBody: any;
      try {
        responseBody = await response.json();
      } catch (jsonError: unknown) {
        if (request.signal?.aborted) {
          return { success: false, error: { code: 'CANCELLED', message: 'Stopped.' } };
        }
        if (controller.signal.aborted) {
          return {
            success: false,
            error: {
              code: 'TIMEOUT',
              message: `Local inference timed out after ${this.timeoutMs}ms`
            }
          };
        }
        return {
          success: false,
          error: {
            code: 'INVALID_RESPONSE',
            message: 'Local inference server returned invalid JSON response body'
          }
        };
      }

      const content = responseBody?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || content.trim() === '') {
        return {
          success: false,
          error: {
            code: 'EMPTY_CONTENT',
            message: 'Local inference server returned response without text content'
          }
        };
      }

      return {
        success: true,
        content
      };
    } catch (fetchError: unknown) {
      if (request.signal?.aborted) {
        return { success: false, error: { code: 'CANCELLED', message: 'Stopped.' } };
      }
      if (controller.signal.aborted) {
        return {
          success: false,
          error: {
            code: 'TIMEOUT',
            message: `Local inference timed out after ${this.timeoutMs}ms`
          }
        };
      }

      return {
        success: false,
        error: {
          code: 'UNREACHABLE',
          message: `Local inference server is offline or unreachable on ${this.baseUrl}: ${String(fetchError)}`
        }
      };
    } finally {
      clearTimeout(timeoutId);
      unlinkSignal();
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Local Agent PlannerDriver Implementation
// ---------------------------------------------------------------------------

/**
 * Local AI agent advisory driver implementing the Phase 3A PlannerDriver contract.
 * Generates structured AdvisoryStepProposal outputs for Phase 3A validation.
 */
export class LocalAgentDriver implements PlannerDriver {
  readonly name: string = 'LocalAgentDriver';
  private readonly client: LocalLlamaChatClient;
  private readonly signal?: AbortSignal;

  constructor(
    clientOrOptions?: LocalLlamaChatClient | LocalLlamaAgentOptions,
    options?: { signal?: AbortSignal },
  ) {
    if (clientOrOptions && 'chat' in clientOrOptions) {
      this.client = clientOrOptions;
    } else {
      this.client = new DefaultLocalLlamaChatClient(clientOrOptions);
    }
    this.signal = options?.signal;
  }

  /**
   * Proposes the next advisory step for a given PlannerInput context.
   */
  async proposeStep(input: PlannerInput): Promise<AdvisoryProposalResult> {
    // 1. Safe allowlisted prompt construction
    const userPrompt = buildAgentUserPrompt(input);
    const parsedPayload = JSON.parse(userPrompt);
    console.log(
      `[NexVision LocalAgent] Step ${input.context.stepIndex}: ` +
      `targets=${parsedPayload.availableTargets?.length ?? 0}, ` +
      `historySteps=${parsedPayload.history?.length ?? 0}`
    );

    // 2. Asynchronous local inference call
    const chatResult = await this.client.chat({
      systemPrompt: LOCAL_AGENT_SYSTEM_PROMPT,
      userPrompt,
      signal: this.signal
    });

    if (!chatResult.success) {
      console.log(
        `[NexVision LocalAgent] Step ${input.context.stepIndex}: inference failed (${chatResult.error.message})`
      );
      return {
        status: 'FAILED',
        reason: chatResult.error.message
      };
    }

    // 3. Strict response parsing
    const parsed = parseAdvisoryResponse(chatResult.content);

    const actionType = parsed.status === 'ACTION' ? parsed.proposal.actionType : 'none';
    const targetId = parsed.status === 'ACTION' ? parsed.proposal.targetElementId : 'none';

    console.log(
      `[NexVision LocalAgent] Step ${input.context.stepIndex}: inference response received ` +
      `(length=${chatResult.content.length}, parseStatus=${parsed.status}, action=${actionType}, targetId=${targetId})`
    );

    // 4. Respect explicit completion preconditions
    if (parsed.status === 'COMPLETED') {
      const activePhase = resolveActivePhase(input.goal, input.context, input.history);
      if (input.context.completion?.satisfied !== true && activePhase?.intent !== 'verify_outcome') {
        if (activePhase?.intent === 'select_result') {
          return {
            status: 'FAILED',
            reason: 'NO_MATCHING_RESULTS'
          };
        }
        return {
          status: 'FAILED',
          reason: 'UNSUPPORTED_GOAL'
        };
      }
    }

    // 5. Action allowlist enforcement (Phase C)
    if (parsed.status === 'ACTION') {
      const activePhase = resolveActivePhase(input.goal, input.context, input.history);
      if (activePhase?.allowedActions && activePhase.allowedActions.length > 0) {
        if (!activePhase.allowedActions.includes(parsed.proposal.actionType)) {
          return {
            status: 'FAILED',
            reason: `INCOMPATIBLE_ACTION_FOR_PHASE: Proposed action '${parsed.proposal.actionType}' is not allowed in active phase '${activePhase.intent}' (allowed: ${activePhase.allowedActions.join(', ')})`
          };
        }
      }

      // 6. Search-phase query validation & targetValue normalization
      const isSearchTarget =
        activePhase?.intent === 'search' ||
        input.context.page.elements.find((e) => e.id === parsed.proposal.targetElementId)?.role === 'searchbox' ||
        input.context.availableTargets.find((t) => t.elementId === parsed.proposal.targetElementId)?.role === 'searchbox';

      if (parsed.proposal.actionType === 'type' && isSearchTarget) {
        const queryValidation = validateAndNormalizeSearchQuery(
          parsed.proposal.payload?.text,
          input.goal.description,
          activePhase?.description,
          input.context.page.elements
        );
        if (!queryValidation.valid) {
          return {
            status: 'FAILED',
            reason: queryValidation.reason ?? 'AMBIGUOUS_SEARCH_QUERY: Cannot safely resolve search target from instruction'
          };
        }
      }

      const normalizedProposal = normalizeActionProposalForPhase(
        parsed.proposal,
        activePhase,
        input.context.page.elements,
        input.context.availableTargets,
        input.goal
      );
      return {
        ...parsed,
        proposal: normalizedProposal
      };
    }

    return parsed;
  }
}

/**
 * Factory function creating a LocalAgentDriver.
 */
export function createLocalAgentDriver(
  clientOrOptions?: LocalLlamaChatClient | LocalLlamaAgentOptions
): LocalAgentDriver {
  return new LocalAgentDriver(clientOrOptions);
}

// ---------------------------------------------------------------------------
// 6. High-Level LocalAgent Wrapper
// ---------------------------------------------------------------------------

/**
 * High-level LocalAgent combining LocalAgentDriver with the authoritative
 * Phase 3A planNextStep() validation pipeline.
 */
export class LocalAgent {
  readonly driver: LocalAgentDriver;

  constructor(clientOrOptions?: LocalLlamaChatClient | LocalLlamaAgentOptions) {
    this.driver = new LocalAgentDriver(clientOrOptions);
  }

  /**
   * Plans the next validated step by delegating to Phase 3A planNextStep().
   */
  async planNextStep(input: PlannerInput): Promise<PlannerResult> {
    return planNextStep(input, this.driver);
  }
}

/**
 * Factory function creating a LocalAgent.
 */
export function createLocalAgent(
  clientOrOptions?: LocalLlamaChatClient | LocalLlamaAgentOptions
): LocalAgent {
  return new LocalAgent(clientOrOptions);
}

// ---------------------------------------------------------------------------
// 7. Phase B — Upfront Task Understanding & Decomposition
// ---------------------------------------------------------------------------

export const TASK_DECOMPOSITION_SYSTEM_PROMPT =
  'You are an expert browser-agent task decomposer for NexVision. ' +
  'Given a user\'s natural-language goal, decompose it into a structured task plan consisting of a linear sequence of high-level semantic phases.\n' +
  'Strict rules:\n' +
  '1. Decompose the goal based on its semantic intent, NOT website-specific selectors or internal IDs.\n' +
  '2. Allowed archetypes: "search_and_act", "form_submission", "navigation_act", "data_extraction", "generic_workflow".\n' +
  '3. Allowed phase intents: "open_surface", "search", "select_result", "fill_field", "select_option", "submit", "navigate", "verify_outcome", "custom".\n' +
  '4. Allowed low-level actions in phases: array of string literals from ["click", "type", "focus"] (e.g. ["click", "type"]). Never use pipe characters inside JSON.\n' +
  '5. Do NOT invent CSS selectors, element IDs, or coordinate values.\n' +
  '6. Extract explicit parameters into fieldParameter (fieldName and targetValue) and extractedParameters when present.\n' +
  '7. The plan must contain at least 1 phase and at most 8 phases.\n' +
  '8. Phase indices must be 0-indexed and sequential (0, 1, 2, ...).\n' +
  '9. Return STRICTLY valid JSON only matching the schema below. No conversational prose, markdown outside the JSON, trailing commas, or pipe characters.\n' +
  '10. For goals requesting to find or inspect a specific record/item with selection constraints (e.g. "Find my latest Amazon transaction", "Find most recent salary transaction"): create a "search" phase (with fieldParameter targetValue containing ONLY the entity to search, excluding selection constraints like "latest") followed by a "select_result" phase to select the matching record.\n\n' +
  'Schema:\n' +
  '{\n' +
  '  "planId": "<unique_id>",\n' +
  '  "archetype": "search_and_act"|"form_submission"|"navigation_act"|"data_extraction"|"generic_workflow",\n' +
  '  "summary": "<brief summary of goal>",\n' +
  '  "phases": [\n' +
  '    {\n' +
  '      "phaseId": "phase-0",\n' +
  '      "phaseIndex": 0,\n' +
  '      "intent": "open_surface"|"search"|"select_result"|"fill_field"|"select_option"|"submit"|"navigate"|"verify_outcome"|"custom",\n' +
  '      "description": "<what this phase achieves>",\n' +
  '      "targetHint": "<optional descriptive label/keyword of element to target>",\n' +
  '      "fieldParameter": {"fieldName": "<field>", "targetValue": "<value>"},\n' +
  '      "allowedActions": ["click", "type"],\n' +
  '      "expectedOutcome": "<expected state after phase>"\n' +
  '    }\n' +
  '  ],\n' +
  '  "currentPhaseIndex": 0,\n' +
  '  "extractedParameters": {"<key>": "<value>"}\n' +
  '}';

/**
 * Builds the text-only user prompt for task decomposition.
 * Strictly local: receives only the goal description.
 * NEVER forwards DOM, screenshots, page elements, or browser state.
 */
export function buildTaskDecompositionUserPrompt(goalDescription: string): string {
  return JSON.stringify({
    goal: goalDescription.trim()
  });
}

/**
 * Produces a privacy-safe summary of a TaskPlan for logging.
 * Strips raw field values and extractedParameters to ensure no user-provided
 * sensitive values are ever written to console, logs, or error streams.
 */
export function summarizeTaskPlanForLogs(plan: TaskPlan | undefined): string {
  if (!plan) return 'undefined';
  const paramKeys = plan.extractedParameters ? Object.keys(plan.extractedParameters) : [];
  const phaseSummary = plan.phases.map(p => `${p.phaseIndex}:${p.intent}`).join(' -> ');
  return (
    `[TaskPlan ${plan.planId}] archetype=${plan.archetype}, ` +
    `phases=${plan.phases.length} (${phaseSummary}), ` +
    `extractedParamKeys=[${paramKeys.join(', ')}]`
  );
}

/**
 * Normalizes model-generated task plan objects before strict validation.
 * Performs gentle defaults (planId, currentPhaseIndex, phaseIndex) without
 * repairing fundamentally broken or truncated structures.
 */
export function normalizeDecomposedTaskPlan(
  rawObj: Record<string, unknown>,
  goalDescription?: string,
  referenceDate?: Date | string | number
): Record<string, unknown> {
  const norm: Record<string, unknown> = { ...rawObj };

  // Ensure planId exists
  if (typeof norm['planId'] !== 'string' || norm['planId'].trim() === '') {
    norm['planId'] = `plan-decomp-${Date.now()}`;
  }

  // Ensure userGoal exists if missing
  if (typeof norm['userGoal'] !== 'string' || norm['userGoal'].trim() === '') {
    if (typeof goalDescription === 'string' && goalDescription.trim() !== '') {
      norm['userGoal'] = goalDescription.trim();
    }
  }

  // Ensure summary exists if missing (defaults to userGoal or goalDescription)
  if (typeof norm['summary'] !== 'string' || norm['summary'].trim() === '') {
    if (typeof norm['userGoal'] === 'string' && norm['userGoal'].trim() !== '') {
      norm['summary'] = norm['userGoal'].trim();
    } else if (typeof goalDescription === 'string' && goalDescription.trim() !== '') {
      norm['summary'] = goalDescription.trim();
    }
  }

  // Ensure currentPhaseIndex is an integer defaulting to 0
  if (typeof norm['currentPhaseIndex'] !== 'number' || !Number.isInteger(norm['currentPhaseIndex'])) {
    norm['currentPhaseIndex'] = 0;
  }

  // Normalize phases array
  if (Array.isArray(norm['phases'])) {
    norm['phases'] = norm['phases'].map((p: unknown, idx: number) => {
      if (typeof p !== 'object' || p === null) return p;
      const phaseObj: Record<string, unknown> = { ...(p as Record<string, unknown>) };

      // Ensure phaseIndex is set
      if (typeof phaseObj['phaseIndex'] !== 'number' || !Number.isInteger(phaseObj['phaseIndex'])) {
        phaseObj['phaseIndex'] = idx;
      }

      // Ensure phaseId is set
      if (typeof phaseObj['phaseId'] !== 'string' || phaseObj['phaseId'].trim() === '') {
        phaseObj['phaseId'] = `phase-${idx}`;
      }

      // Wrap allowedActions in array if model output a single string like "click"
      if (typeof phaseObj['allowedActions'] === 'string') {
        phaseObj['allowedActions'] = [phaseObj['allowedActions'].trim().toLowerCase()];
      }

      // Deterministic select_option capability normalization:
      // select_option is a semantic intent; the correct low-level primitive depends on
      // the grounded target control (native <select> → type, radio/checkbox → click).
      // The LLM cannot know the control type at decomposition time, so we always
      // ensure both 'click' and 'type' are available and let the planner/driver
      // deterministically select the appropriate primitive at grounding time.
      if (phaseObj['intent'] === 'select_option') {
        const currentActions = Array.isArray(phaseObj['allowedActions'])
          ? (phaseObj['allowedActions'] as string[]).map(a => typeof a === 'string' ? a.trim().toLowerCase() : '')
          : [];
        const hasClick = currentActions.includes('click');
        const hasType = currentActions.includes('type');
        if (!hasClick || !hasType) {
          const normalized = new Set(currentActions.filter(a => a.length > 0));
          normalized.add('click');
          normalized.add('type');
          phaseObj['allowedActions'] = Array.from(normalized);
        }
      }

      // Deterministic search phase capability normalization:
      // A search phase requires text entry (type) with pressEnter submission.
      // Ensure 'type' is always present in allowedActions for search phases.
      if (phaseObj['intent'] === 'search') {
        const currentActions = Array.isArray(phaseObj['allowedActions'])
          ? (phaseObj['allowedActions'] as string[]).map(a => typeof a === 'string' ? a.trim().toLowerCase() : '')
          : [];
        if (!currentActions.includes('type')) {
          const normalized = new Set(currentActions.filter(a => a.length > 0));
          normalized.add('type');
          phaseObj['allowedActions'] = Array.from(normalized);
        }
      }

      // Clean up empty placeholder fieldParameter (e.g. {} or { fieldName: "", targetValue: "" })
      if (typeof phaseObj['fieldParameter'] === 'object' && phaseObj['fieldParameter'] !== null) {
        const fp = phaseObj['fieldParameter'] as Record<string, unknown>;
        const fieldName = typeof fp['fieldName'] === 'string' ? fp['fieldName'].trim() : '';
        const targetValue = typeof fp['targetValue'] === 'string' ? fp['targetValue'].trim() : '';
        if (fieldName === '' && targetValue === '') {
          delete phaseObj['fieldParameter'];
        } else if (targetValue !== '') {
          // Deterministic temporal grounding: resolve relative date expressions into canonical YYYY-MM-DD
          const resolved = resolveRelativeDate(targetValue, referenceDate);
          if (resolved !== targetValue) {
            fp['rawTargetValue'] = targetValue;
            fp['targetValue'] = resolved;
          }
        }
      }

      return phaseObj;
    });

    // Deterministic item-retrieval / search query normalization:
    // If goal seeks a specific item (e.g. "Find my latest Amazon transaction and show its details"),
    // extract clean search entity ("Amazon") and ensure:
    // 1. Search phase has fieldParameter with targetValue = cleanEntity, targetHint = cleanEntity, description = "Search for " + cleanEntity.
    // 2. Select phase preserves selection constraint and entity noun.
    if (goalDescription && Array.isArray(norm['phases']) && norm['phases'].length > 0) {
      const queryValidation = validateAndNormalizeSearchQuery('', goalDescription);
      const cleanEntity = queryValidation.query;
      const queryAnalysis = cleanSearchQueryCandidate(goalDescription);
      const isItemRetrieval = Boolean(
        cleanEntity && (queryAnalysis.constraint || queryAnalysis.entityNoun || queryAnalysis.amountFilter || queryAnalysis.temporalFilter)
      );

      if (isItemRetrieval && cleanEntity) {
        const phases = norm['phases'] as Array<Record<string, unknown>>;

        // If an open_surface phase was generated before search for an item retrieval goal,
        // remove it so search is phase 0, since the dashboard/search surface is already active.
        const openSurfaceIdx = phases.findIndex(p => p['intent'] === 'open_surface');
        const searchIdx = phases.findIndex(p => p['intent'] === 'search');
        if (openSurfaceIdx !== -1 && searchIdx !== -1 && openSurfaceIdx < searchIdx) {
          phases.splice(openSurfaceIdx, 1);
          phases.forEach((p, idx) => {
            p['phaseIndex'] = idx;
            p['phaseId'] = `phase-${idx}`;
          });
        }

        // 1. Normalize all search phase metadata consistently
        const searchPhase = phases.find(p => p['intent'] === 'search');
        if (searchPhase) {
          if (!searchPhase['fieldParameter'] || typeof searchPhase['fieldParameter'] !== 'object') {
            searchPhase['fieldParameter'] = {
              fieldName: 'search',
              targetValue: cleanEntity
            };
          } else {
            const fp = searchPhase['fieldParameter'] as Record<string, unknown>;
            fp['targetValue'] = cleanEntity;
            if (!fp['fieldName']) {
              fp['fieldName'] = 'search';
            }
          }
          searchPhase['targetHint'] = cleanEntity;
          searchPhase['description'] = `Search for ${cleanEntity}`;
        }

        // 2. Normalize or append select_result phase, preserving temporal/selection constraint
        const selectPhase = (norm['phases'] as Array<Record<string, unknown>>).find(p => p['intent'] === 'select_result');
        const selectDescription = `Select the ${queryAnalysis.constraint ?? 'matching'} ${cleanEntity} ${queryAnalysis.entityNoun ?? 'transaction'}`;
        if (selectPhase) {
          selectPhase['targetHint'] = cleanEntity;
          if (!selectPhase['description'] || selectPhase['description'] === '') {
            selectPhase['description'] = selectDescription;
          }
        } else {
          const nextIdx = (norm['phases'] as Array<Record<string, unknown>>).length;
          (norm['phases'] as Array<Record<string, unknown>>).push({
            phaseId: `phase-${nextIdx}`,
            phaseIndex: nextIdx,
            intent: 'select_result',
            description: selectDescription,
            targetHint: cleanEntity,
            allowedActions: ['click'],
            expectedOutcome: 'Matching result selected and details displayed'
          });
        }
      } else if (!cleanEntity && queryAnalysis.constraint && queryAnalysis.entityNoun) {
        // Goal seeks a record without a merchant filter (e.g. "Show the details of my latest transaction").
        // No search input is needed. Ensure the primary active phase is select_result.
        const phases = norm['phases'] as Array<Record<string, unknown>>;
        const selectDesc = `Select the ${queryAnalysis.constraint} ${queryAnalysis.entityNoun}`;
        const searchIdx = phases.findIndex(p => p['intent'] === 'search');
        if (searchIdx !== -1) {
          phases.splice(searchIdx, 1);
          phases.forEach((p, idx) => {
            p['phaseIndex'] = idx;
            p['phaseId'] = `phase-${idx}`;
          });
        }
        const selectPhase = phases.find(p => p['intent'] === 'select_result');
        if (!selectPhase) {
          phases.unshift({
            phaseId: 'phase-0',
            phaseIndex: 0,
            intent: 'select_result',
            description: selectDesc,
            allowedActions: ['click'],
            expectedOutcome: 'Latest transaction selected and details displayed'
          });
        } else {
          selectPhase['description'] = selectDesc;
        }
      }
    }
  }

  // Normalize extractedParameters if present
  if (typeof norm['extractedParameters'] === 'object' && norm['extractedParameters'] !== null) {
    const ep = norm['extractedParameters'] as Record<string, unknown>;
    for (const [key, val] of Object.entries(ep)) {
      if (typeof val === 'string' && val.trim() !== '') {
        ep[key] = resolveRelativeDate(val, referenceDate);
      }
    }
  }

  return norm;
}

export interface TaskDecompositionOptions {
  readonly client?: LocalLlamaChatClient;
  /** Task cancellation signal; aborts decomposition model calls. */
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly referenceDate?: Date | string | number;
}

/**
 * Decomposes a raw natural-language user goal into a validated TaskPlan using a local,
 * text-only LLM inference call.
 *
 * Invariants:
 * - Text-only: receives only goalDescription. NEVER receives DOM, screenshots, page elements, or browser state.
 * - Local inference: communicates with local llama-server via LocalLlamaChatClient.
 * - Strict validation: validates the model response with validateTaskPlan().
 * - Safe fallback: on any error (inference failure, timeout, malformed JSON, validation failure),
 *   returns undefined so caller cleanly falls back to existing single-step planning.
 * - Privacy-safe: logging strips raw parameter values.
 */
export async function decomposeTaskGoal(
  goalDescription: string,
  optionsOrClient?: LocalLlamaChatClient | TaskDecompositionOptions
): Promise<TaskPlan | undefined> {
  if (typeof goalDescription !== 'string' || goalDescription.trim() === '') {
    return undefined;
  }

  const client: LocalLlamaChatClient =
    optionsOrClient && 'chat' in optionsOrClient
      ? optionsOrClient
      : (optionsOrClient as TaskDecompositionOptions)?.client ?? new DefaultLocalLlamaChatClient();

  const userPrompt = buildTaskDecompositionUserPrompt(goalDescription);

  try {
    const chatResult = await client.chat({
      systemPrompt: TASK_DECOMPOSITION_SYSTEM_PROMPT,
      userPrompt,
      temperature: (optionsOrClient as TaskDecompositionOptions)?.temperature ?? 0.1,
      maxTokens: (optionsOrClient as TaskDecompositionOptions)?.maxTokens ?? 1024,
      signal: (optionsOrClient as TaskDecompositionOptions)?.signal
    });

    if (!chatResult.success) {
      console.warn(`[NexVision Decomposer] Task decomposition inference failed: ${chatResult.error.message}`);
      return undefined;
    }

    let raw = chatResult.content;
    const parseAttempt = (text: string): Record<string, unknown> | null => {
      if (typeof text !== 'string' || text.trim() === '') return null;
      const cleaned = stripMarkdownFences(text).trim();
      const direct = tryParseJsonCandidate(cleaned);
      if (direct) return direct;
      return extractSingleJsonObject(text);
    };

    let parsedObj = parseAttempt(raw);

    if (!parsedObj) {
      try {
        const retryResult = await client.chat({
          systemPrompt: TASK_DECOMPOSITION_SYSTEM_PROMPT,
          userPrompt,
          temperature: 0,
          maxTokens: (optionsOrClient as TaskDecompositionOptions)?.maxTokens ?? 1024,
          signal: (optionsOrClient as TaskDecompositionOptions)?.signal
        });
        if (retryResult.success && typeof retryResult.content === 'string') {
          parsedObj = parseAttempt(retryResult.content);
        }
      } catch {
        // Retry failed; fall through
      }
    }

    if (!parsedObj) {
      const queryAnalysis = cleanSearchQueryCandidate(goalDescription);
      const fallbackEntity = queryAnalysis.merchant ?? (queryAnalysis.query && queryAnalysis.query.length > 0 ? queryAnalysis.query : undefined);
      if (fallbackEntity && (queryAnalysis.isLatest || queryAnalysis.constraint || queryAnalysis.entityNoun || queryAnalysis.amountFilter || queryAnalysis.temporalFilter)) {
        parsedObj = {
          planId: `plan-decomp-fallback-${Date.now()}`,
          archetype: 'search_and_act',
          userGoal: goalDescription.trim(),
          summary: `Search for ${fallbackEntity} and view details`,
          phases: [
            {
              phaseId: 'phase-0',
              phaseIndex: 0,
              intent: 'search',
              description: `Search for ${fallbackEntity}`,
              targetHint: fallbackEntity,
              fieldParameter: {
                fieldName: 'search',
                targetValue: fallbackEntity
              },
              allowedActions: ['type'],
              expectedOutcome: `Search results for ${fallbackEntity} displayed`
            },
            {
              phaseId: 'phase-1',
              phaseIndex: 1,
              intent: 'select_result',
              description: `Select the ${queryAnalysis.constraint ?? 'matching'} ${fallbackEntity} ${queryAnalysis.entityNoun ?? 'record'}`,
              targetHint: fallbackEntity,
              allowedActions: ['click'],
              expectedOutcome: `Matching ${fallbackEntity} selected and details displayed`
            }
          ],
          currentPhaseIndex: 0,
          extractedParameters: {}
        };
        console.log(`[NexVision Decomposer] Applied deterministic TaskPlan fallback for '${fallbackEntity}'`);
      }
    }

    if (!parsedObj) {
      console.warn('[NexVision Decomposer] Failed to extract valid JSON from decomposition response');
      return undefined;
    }

    const referenceDate = (optionsOrClient as TaskDecompositionOptions)?.referenceDate;
    // Gentle structural normalization and deterministic temporal grounding
    const normalized = normalizeDecomposedTaskPlan(parsedObj, goalDescription, referenceDate);

    // Strict validation using Phase A validator
    const validationError = validateTaskPlan(normalized);
    if (validationError !== null) {
      console.warn(`[NexVision Decomposer] Task plan validation rejected: ${validationError}`);
      return undefined;
    }

    const validPlan = normalized as unknown as TaskPlan;
    console.log(`[NexVision Decomposer] ${summarizeTaskPlanForLogs(validPlan)}`);
    return validPlan;
  } catch (err: unknown) {
    console.warn(`[NexVision Decomposer] Unexpected error during task decomposition: ${String(err)}`);
    return undefined;
  }
}

