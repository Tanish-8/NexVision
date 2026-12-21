/**
 * NexVision 2.0 — answer-first, necessary-only response composition.
 * Internal pipeline jargon is stripped by default; detail stays available
 * separately instead of being dumped into the chat or spoken aloud.
 */

export interface ComposedResponse {
  readonly text: string;
  readonly voiceText: string;
  readonly detail?: string;
}

const JARGON = [
  /\bDOM perception\b/gi, /\bprivacy sanitization\b/gi, /\belement grounding\b/gi,
  /\bpostcondition verification\b/gi, /\bTaskPlan\b/g, /\bphase \d+[a-z]?\b/gi,
  /\bllama-server\b/gi, /\bcontent script\b/gi, /\bservice worker\b/gi,
];

export function stripJargon(text: string): string {
  let out = text ?? '';
  for (const pattern of JARGON) out = out.replace(pattern, 'checking the page');
  return out.replace(/\s+/g, ' ').trim();
}

function firstSentences(text: string, maxChars: number, maxSentences = Number.POSITIVE_INFINITY): string {
  const clean = stripJargon(text).replace(/[*_`#>]/g, '').trim();
  const sentences = clean.match(/[^.!?]+[.!?]+/g) ?? [clean];
  if (clean.length <= maxChars && sentences.length <= maxSentences) return clean;
  let out = '';
  let used = 0;
  for (const sentence of sentences) {
    if (used >= maxSentences) break;
    if ((out + sentence).trim().length > maxChars) break;
    out += sentence;
    used++;
  }
  return (out.trim() || `${clean.slice(0, maxChars - 1)}…`).trim();
}

export function composeAnswer(
  answer: string,
  detail?: string,
  options?: { detailRequested?: boolean },
): ComposedResponse {
  // Necessary-only by default: at most 2 short sentences for simple Q&A.
  // Longer answers only when the user explicitly asked for detail.
  const text = (options?.detailRequested
    ? firstSentences(answer, 900, 6)
    : firstSentences(answer, 340, 2)) || 'I could not find that on this page.';
  return {
    text,
    voiceText: firstSentences(text, 220),
    detail: detail && detail.trim() !== text ? detail.trim() : undefined,
  };
}

export function composeProgress(step: string): ComposedResponse {
  const text = stripJargon(step) || 'Working on it…';
  return { text, voiceText: firstSentences(text, 120) };
}

export function composeFinal(result: string, detail?: string): ComposedResponse {
  const clean = firstSentences(result, 500);
  const text = /^(done|completed|opened|found|added)/i.test(clean) ? clean : `Done — ${clean}`;
  return { text, voiceText: firstSentences(text, 220), detail };
}

export function composeClarification(question: string): ComposedResponse {
  // Exactly one question: keep the first question sentence only.
  const first = (question.match(/[^?]+\?/)?.[0] ?? question).trim();
  const text = first.endsWith('?') ? first : `${first}?`;
  return { text, voiceText: text };
}

export function composeConfirmation(actionDescription: string): ComposedResponse {
  const text = `Before I ${stripJargon(actionDescription).replace(/\.$/, '')}, should I go ahead?`;
  return { text, voiceText: text };
}

export function composeError(error: string, nextStep?: string): ComposedResponse {
  const clean = stripJargon(error).replace(/^⚠️\s*/, '');
  const text = nextStep ? `${clean} ${nextStep}` : clean;
  return { text: firstSentences(text, 400), voiceText: firstSentences(text, 200) };
}
