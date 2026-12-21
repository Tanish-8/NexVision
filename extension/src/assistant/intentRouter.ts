/**
 * NexVision 2.0 — natural-instruction router + goal compiler.
 *
 * Pure and deterministic: works without any model so simple wording, typos and
 * common Hinglish never depend on exact commands. A local model may optionally
 * refine the result through the structured contract at the bottom of this file;
 * refinement is never required and never leaves the device.
 */

export type AssistantRoute = 'answer' | 'research' | 'act' | 'clarify' | 'confirm';
export type RiskLevel = 'low' | 'medium' | 'high';

export interface AssistantEntityRef {
  readonly id: string;
  readonly title: string;
  readonly price?: number;
  readonly url?: string;
  readonly kind?: string;
  readonly timestamp?: number;
}

export interface GoalConstraints {
  readonly budgetMax?: number;
  readonly currency?: string;
  readonly sort?: 'cheapest' | 'latest' | 'best_rated' | 'best';
  readonly quantity?: number;
  readonly latestOnly?: boolean;
}

export interface CompiledGoal {
  readonly original: string;
  readonly normalized: string;
  readonly route: AssistantRoute;
  /** Canonical instruction handed to the existing chat/agent paths. */
  readonly goal: string;
  readonly actionVerb?: string;
  readonly object?: string;
  readonly constraints: GoalConstraints;
  readonly slots: Readonly<Record<string, string>>;
  readonly missing: readonly string[];
  readonly clarificationQuestion?: string;
  readonly requiresConfirmation: boolean;
  readonly risk: RiskLevel;
  readonly confidence: number;
  readonly successCriteria: readonly string[];
  readonly referencedEntity?: AssistantEntityRef;
  readonly rationale: string;
}

export interface RouterContext {
  readonly entities?: readonly AssistantEntityRef[];
  readonly sessionGoal?: string;
  readonly preferences?: Readonly<Record<string, string>>;
}

const TYPO_FIXES: Readonly<Record<string, string>> = {
  opne: 'open', opn: 'open', clik: 'click', serch: 'search', seach: 'search',
  chepest: 'cheapest', cheapst: 'cheapest', laptpo: 'laptop', lapto: 'laptop',
  phnoe: 'phone', summarise: 'summarize', summrise: 'summarize', pls: 'please',
  plz: 'please', dikhaao: 'dikhao', kholoo: 'kholo', walaa: 'wala', wala: 'wala',
  latst: 'latest', recnt: 'recent', compar: 'compare', reccomend: 'recommend',
  recommed: 'recommend', budjet: 'budget', pric: 'price', dowload: 'download',
};

/** Phrase-level Hinglish -> intent markers. Object words are preserved. */
const HINGLISH_PHRASES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\byeh wala kholo\b/g, 'open this one'],
  [/\bye wala kholo\b/g, 'open this one'],
  [/\bdusra wala kholo\b/g, 'open second one'],
  [/\bdusra wala\b/g, 'second one'],
  [/\bteesra wala\b/g, 'third one'],
  [/\bsasta wala dikhao\b/g, 'show cheapest one'],
  [/\bsasta wala\b/g, 'cheapest one'],
  [/\bsabse sasta\b/g, 'cheapest'],
  [/\bkholo\b/g, 'open'],
  [/\b(?:click|tap|press) karo\b/g, 'click'],
  [/\bdabao\b/g, 'click'],
  [/\bdaba do\b/g, 'click'],
  [/\bdikhao\b/g, 'show'],
  [/\bbatao\b/g, 'tell me'],
  [/\bsamjhao\b/g, 'explain'],
  [/\bband karo\b/g, 'close'],
  [/\bchalao\b/g, 'play'],
  [/\bdhoondo\b/g, 'find'],
  [/\bkitne ka hai\b/g, 'what is the price'],
  [/\bkitna hai\b/g, 'how much is it'],
];

export function normalizeInstruction(input: string): string {
  let text = ` ${(input ?? '').toLowerCase().trim()} `;
  for (const [pattern, replacement] of HINGLISH_PHRASES) {
    text = text.replace(pattern, replacement);
  }
  text = text
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .map((word) => TYPO_FIXES[word.replace(/[^a-z]/g, '')] ?? word)
    .join(' ');
  return text.replace(/^(?:hey|hi|hello|nexvision|leo)[, ]+/i, '').trim();
}

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
  }
  return dp[a.length][b.length];
}

const ACTION_VERBS = [
  'open', 'click', 'tap', 'press', 'play', 'pause', 'fill', 'type', 'select', 'navigate',
  'download', 'close', 'scroll', 'submit', 'login', 'logout', 'add', 'remove',
  'search', 'find', 'show', 'go', 'book', 'send', 'delete', 'pay', 'buy',
] as const;

export function detectActionVerb(normalized: string): string | undefined {
  const words = normalized.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  for (const word of words.slice(0, 6)) {
    if ((ACTION_VERBS as readonly string[]).includes(word)) return word;
    if (word.length >= 4) {
      const fuzzy = ACTION_VERBS.find((v) => Math.abs(v.length - word.length) <= 1 && levenshtein(word, v) <= 1);
      if (fuzzy) return fuzzy;
    }
  }
  return undefined;
}

export function extractConstraints(normalized: string): GoalConstraints {
  const constraints: { -readonly [K in keyof GoalConstraints]: GoalConstraints[K] } = {};
  const budget = normalized.match(
    /(?:under|below|less than|max(?:imum)?|budget(?: of)?|upto|up to|within)\s*(₹|rs\.?|inr|\$)?\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lac)?/i,
  ) ?? normalized.match(/(₹|rs\.?|inr|\$)\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lac)?/i);
  if (budget) {
    let amount = Number(budget[2].replace(/,/g, ''));
    if (budget[3]?.toLowerCase() === 'k') amount *= 1_000;
    if (/lakh|lac/i.test(budget[3] ?? '')) amount *= 100_000;
    if (Number.isFinite(amount) && amount > 0) {
      constraints.budgetMax = amount;
      constraints.currency = budget[1]?.includes('$') ? 'USD' : 'INR';
    }
  }
  if (/\b(cheapest|sasta|lowest price|kam price)\b/.test(normalized)) constraints.sort = 'cheapest';
  else if (/\b(latest|newest|most recent|recent wala)\b/.test(normalized)) {
    constraints.sort = 'latest';
    constraints.latestOnly = true;
  } else if (/\b(best rated|highest rated|top rated)\b/.test(normalized)) constraints.sort = 'best_rated';
  else if (/\b(best|top|recommend|suggest)\b/.test(normalized)) constraints.sort = 'best';

  const quantity = normalized.match(/\b(?:top|first|show|give|list)\s+(\d{1,2})\b/) ??
    normalized.match(/\b(\d{1,2})\s+(?:options|results|products|laptops|phones|items)\b/);
  if (quantity) constraints.quantity = Math.min(10, Math.max(1, Number(quantity[1])));
  return constraints;
}

const ORDINALS: Readonly<Record<string, number>> = {
  first: 0, second: 1, third: 2, fourth: 3, fifth: 4,
  '1st': 0, '2nd': 1, '3rd': 2, '4th': 3, '5th': 4,
};

export function resolveEntityReference(
  normalized: string,
  entities: readonly AssistantEntityRef[] = [],
): AssistantEntityRef | undefined {
  if (!entities.length) return undefined;
  for (const [word, index] of Object.entries(ORDINALS)) {
    if (new RegExp(`\\b${word}\\b`).test(normalized)) return entities[index];
  }
  if (/\b(cheapest|cheaper|sasta|lowest)\b/.test(normalized)) {
    const priced = entities.filter((e) => typeof e.price === 'number');
    if (priced.length) return [...priced].sort((a, b) => (a.price ?? 0) - (b.price ?? 0))[0];
  }
  if (/\b(latest|newest|most recent)\b/.test(normalized)) {
    const timed = entities.filter((e) => typeof e.timestamp === 'number');
    if (timed.length) return [...timed].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
    return entities[entities.length - 1];
  }
  if (/\b(that one|this one|that|this|it|yeh wala|same one)\b/.test(normalized)) {
    return entities[0];
  }
  return undefined;
}

const RISKY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(pay|payment|checkout|place (?:the )?order|buy now|purchase)\b/, 'payment or purchase'],
  [/\b(delete|remove permanently|erase)\b/, 'deletion'],
  [/\b(send|email|message)\b.*\b(to|him|her|them)\b/, 'sending a message'],
  [/\b(transfer|send money|withdraw)\b/, 'money transfer'],
  [/\b(book|reserve)\b.*\b(ticket|flight|hotel|seat)\b/, 'booking'],
  [/\b(submit)\b.*\b(form|application|exam|assignment)\b/, 'form submission'],
];

function isQuestion(normalized: string): boolean {
  return /\?$/.test(normalized) ||
    /^(what|why|how|when|where|who|which|is|are|can|could|should|do|does|did)\b/.test(normalized);
}

function compileGoalText(
  original: string,
  normalized: string,
  route: AssistantRoute,
  constraints: GoalConstraints,
  entity?: AssistantEntityRef,
): string {
  if (entity && route === 'act') {
    return `Open the result titled "${entity.title}"${entity.url ? ` (${entity.url})` : ''}. Original instruction: ${original}`;
  }
  const extras: string[] = [];
  if (constraints.budgetMax) {
    extras.push(`maximum budget ${constraints.currency === 'USD' ? '$' : '₹'}${constraints.budgetMax.toLocaleString('en-IN')}`);
  }
  if (constraints.sort) extras.push(`sort/prefer by ${constraints.sort.replace('_', ' ')}`);
  if (constraints.quantity) extras.push(`show top ${constraints.quantity} options`);
  // Agent tasks keep the user's exact goal (the planner handles constraints);
  // research goals get an explicit constraint summary for grounded answers.
  if (!extras.length || route !== 'research') return original.trim();
  const base = `Research and compare options for: ${original.trim().replace(/\.+$/, '')}`;
  return `${base}. Constraints: ${extras.join('; ')}.`;
}

export function routeInstruction(input: string, context: RouterContext = {}): CompiledGoal {
  const original = (input ?? '').trim();
  const normalized = normalizeInstruction(original);
  const constraints = extractConstraints(normalized);
  const actionVerb = detectActionVerb(normalized);
  const entity = resolveEntityReference(normalized, context.entities ?? []);
  const slots: Record<string, string> = {};
  if (constraints.budgetMax) slots.budget = String(constraints.budgetMax);
  if (entity) slots.referencedEntity = entity.title;

  const finish = (
    route: AssistantRoute,
    confidence: number,
    rationale: string,
    extra: Partial<CompiledGoal> = {},
  ): CompiledGoal => ({
    original,
    normalized,
    route,
    goal: compileGoalText(original, normalized, route, constraints, entity),
    actionVerb,
    constraints,
    slots,
    missing: [],
    requiresConfirmation: route === 'confirm',
    risk: route === 'confirm' ? 'high' : 'low',
    confidence,
    successCriteria: route === 'act'
      ? ['Requested page state is reached and verified']
      : route === 'research'
        ? ['Answer is grounded in page evidence', 'Constraints are respected']
        : ['User question is answered concisely'],
    referencedEntity: entity,
    rationale,
    ...extra,
  });

  if (!normalized) {
    return finish('clarify', 0.2, 'Empty instruction', {
      missing: ['instruction'],
      clarificationQuestion: 'What would you like me to do?',
    });
  }

  // Vague references with nothing to refer to: ask one useful question.
  const referenceOnly = /^(open|show|play|click)?\s*(that one|this one|second one|third one|cheapest one|latest one|it|that)$/.test(normalized);
  if (referenceOnly && !entity) {
    return finish('clarify', 0.55, 'Reference without a known result', {
      missing: ['referenced item'],
      clarificationQuestion: 'Which item do you mean? Tell me its name or position.',
    });
  }
  if (/^(do it|help me|help|something good|find something(?: good| nice)?|open it|fix it)$/.test(normalized)) {
    return finish('clarify', 0.45, 'Instruction is too vague to act safely', {
      missing: ['specific goal'],
      clarificationQuestion: 'What exactly should I find or do on this page?',
    });
  }

  // Risky / irreversible: confirm first, unless it is only a question about it.
  if (!/^(should|can|could|is it|what happens)/.test(normalized)) {
    for (const [pattern, label] of RISKY_PATTERNS) {
      if (pattern.test(normalized)) {
        const missing: string[] = [];
        if (/\bbook\b/.test(normalized) && !/\b(to|from|on|for)\b/.test(normalized)) missing.push('destination/date');
        if (/\bsend\b/.test(normalized) && !/\bto\b/.test(normalized)) missing.push('recipient');
        return finish('confirm', 0.9, `Irreversible action: ${label}`, {
          risk: 'high',
          missing,
          clarificationQuestion: missing.length
            ? `Before I proceed, what is the ${missing[0]}?`
            : `This involves ${label}. Should I go ahead?`,
          successCriteria: ['User confirms before execution', 'Outcome is verified after execution'],
        });
      }
    }
  }

  const compoundAct = /\b(search|find|look up)\b.*\b(and|then)\b.*\b(open|play|click|watch|select)\b/.test(normalized);
  const discovery = /\b(best|top|cheapest|recommend|suggest|compare|versus|vs|price|cost|under|below|budget|options)\b/.test(normalized) &&
    /\b(laptop|phone|camera|headphone|watch|product|item|device|monitor|tv|shoe|book|course|plan)s?\b/.test(normalized);
  const researchVerb = /\b(research|compare|find|search|show|look for|recommend|suggest)\b/.test(normalized);

  if (compoundAct) return finish('act', 0.88, 'Compound search-and-act instruction');
  if (discovery && !/\b(open|play|click)\b/.test(normalized)) {
    return finish('research', 0.87, 'Product discovery/comparison needs evidence gathering');
  }
  if (researchVerb && /\b(best|compare|options|under|cheap|price)\b/.test(normalized)) {
    return finish('research', 0.8, 'Research-style instruction');
  }

  if (entity && /\b(open|show|play|click|select)\b/.test(normalized)) {
    return finish('act', 0.92, 'Resolved reference to a known result');
  }

  const directAct = /^(open|click|tap|press|play|pause|fill|type|select|go to|navigate|download|close|scroll|login|logout|add)\b/.test(normalized) ||
    /\b(open|click|tap|press|play|fill|select)\s+(the|this|that|my)\b/.test(normalized);
  if (directAct) {
    return finish('act', 0.86, 'Direct browser action', {
      risk: /\b(add to cart|download|login)\b/.test(normalized) ? 'medium' : 'low',
    });
  }

  if (/\b(summarize|explain|tell me|what is this page|what does this mean|translate)\b/.test(normalized) || isQuestion(normalized)) {
    return finish('answer', 0.85, 'Question or explanation request');
  }
  if (researchVerb) return finish('research', 0.68, 'Search/find instruction without a direct action target');
  if (actionVerb) return finish('act', 0.62, 'Imperative instruction');

  // Short noun phrases are usually discovery; anything else is answered.
  if (normalized.split(' ').length <= 4 && /\b(laptop|phone|shoe|watch|camera)s?\b/.test(normalized)) {
    return finish('research', 0.6, 'Short product phrase');
  }
  return finish('answer', 0.58, 'Default conversational answer');
}

/** Optional local-model refinement contract. Deterministic routing is the fallback. */
export function buildGoalRefinementPrompt(compiled: CompiledGoal): { system: string; user: string } {
  return {
    system:
      'You refine a browser-assistant instruction locally. Reply with JSON only: ' +
      '{"route":"answer|research|act|clarify|confirm","goal":"...","missing":["..."],"confidence":0.0}. ' +
      'Never invent personal data. Ask for clarification when the goal is ambiguous.',
    user: JSON.stringify({
      instruction: compiled.original,
      deterministicRoute: compiled.route,
      constraints: compiled.constraints,
      referencedEntity: compiled.referencedEntity?.title,
    }),
  };
}

export function parseGoalRefinement(raw: string, fallback: CompiledGoal): CompiledGoal {
  try {
    const parsed = JSON.parse(raw.replace(/^```(?:json)?|```$/g, '').trim()) as Record<string, unknown>;
    const routes: AssistantRoute[] = ['answer', 'research', 'act', 'clarify', 'confirm'];
    if (!routes.includes(parsed.route as AssistantRoute)) return fallback;
    const route = parsed.route as AssistantRoute;
    // A model may never downgrade a confirmation gate.
    if (fallback.route === 'confirm' && route !== 'confirm') return fallback;
    return {
      ...fallback,
      route,
      goal: typeof parsed.goal === 'string' && parsed.goal.trim() ? parsed.goal.trim() : fallback.goal,
      missing: Array.isArray(parsed.missing) ? parsed.missing.filter((m): m is string => typeof m === 'string') : fallback.missing,
      confidence: typeof parsed.confidence === 'number'
        ? Math.min(1, Math.max(0, parsed.confidence))
        : fallback.confidence,
      requiresConfirmation: route === 'confirm',
      rationale: `${fallback.rationale}; refined by local model`,
    };
  } catch {
    return fallback;
  }
}
