/**
 * NexVision 2.0 — pure replan / reliability decisions.
 * The executor stays deterministic and grounded; this module only decides
 * what to do after a verified outcome so failures recover instead of stopping
 * or repeating the same failed action.
 */

export type RecoveryDecisionKind =
  | 'retry_reperceive'
  | 'try_alternative'
  | 'wait_settle'
  | 'ask_user'
  | 'confirm'
  | 'stop';

export interface RecoveryInput {
  readonly outcome: 'success' | 'no_change' | 'error' | 'stale_target' | 'low_confidence';
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly failedTargetIds?: readonly string[];
  readonly alternativeTargetIds?: readonly string[];
  readonly confidence?: number;
  readonly irreversible?: boolean;
  readonly userConfirmed?: boolean;
}

export interface RecoveryDecision {
  readonly decision: RecoveryDecisionKind;
  readonly reason: string;
  readonly targetId?: string;
  readonly delayMs?: number;
}

export function requiresConfirmation(instruction: string): boolean {
  const text = (instruction ?? '').toLowerCase();
  if (/^(should|can|could|is it)\b/.test(text)) return false;
  return /\b(pay|payment|checkout|place (?:the )?order|buy now|purchase|delete|erase|transfer|send money|withdraw)\b/.test(text) ||
    /\b(send|email|message)\b.*\bto\b/.test(text) ||
    /\b(submit)\b.*\b(form|application|exam|assignment)\b/.test(text);
}

export function decideRecovery(input: RecoveryInput): RecoveryDecision {
  const maxAttempts = input.maxAttempts ?? 3;
  const failed = new Set(input.failedTargetIds ?? []);
  const alternative = (input.alternativeTargetIds ?? []).find((id) => !failed.has(id));

  if (input.irreversible && !input.userConfirmed) {
    return { decision: 'confirm', reason: 'Irreversible action needs user confirmation first' };
  }
  if (input.outcome === 'success') {
    return { decision: 'stop', reason: 'Outcome verified; nothing more to do' };
  }
  if (input.attempt >= maxAttempts) {
    return {
      decision: 'ask_user',
      reason: `Tried ${input.attempt} time(s) without success; asking instead of looping`,
    };
  }
  if (input.outcome === 'low_confidence' || (input.confidence !== undefined && input.confidence < 0.45)) {
    return alternative
      ? { decision: 'try_alternative', targetId: alternative, reason: 'Low confidence in the first target; trying the next grounded candidate' }
      : { decision: 'ask_user', reason: 'Not confident enough to act; asking the user' };
  }
  if (input.outcome === 'stale_target') {
    return { decision: 'retry_reperceive', delayMs: 350, reason: 'Page changed; re-perceiving before acting again' };
  }
  if (input.outcome === 'no_change') {
    if (input.attempt === 0) {
      return { decision: 'wait_settle', delayMs: 600, reason: 'Page may still be loading; waiting for it to settle' };
    }
    return alternative
      ? { decision: 'try_alternative', targetId: alternative, reason: 'No change after acting; trying a different grounded candidate' }
      : { decision: 'retry_reperceive', delayMs: 350, reason: 'No change detected; re-perceiving the page' };
  }
  // error
  return alternative
    ? { decision: 'try_alternative', targetId: alternative, reason: 'Action failed; trying the next grounded candidate' }
    : { decision: 'retry_reperceive', delayMs: 350, reason: 'Action failed; re-perceiving before any retry' };
}

/** Guard against repeating an action that already failed on the same target. */
export function shouldAttempt(
  targetId: string,
  failedTargetIds: readonly string[] = [],
): boolean {
  return !failedTargetIds.includes(targetId);
}
