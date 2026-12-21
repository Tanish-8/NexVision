/**
 * Task cancellation primitives (Stop / interruption support).
 *
 * One AbortController per agent run lives in the service worker; its signal
 * is threaded through perception, planning/model calls, execution and
 * navigation so pressing Stop (or sending a new instruction) ends the run
 * promptly instead of letting it loop in the background.
 */

export class TaskCancelledError extends Error {
  constructor(message = 'Stopped.') {
    super(message);
    this.name = 'TaskCancelledError';
  }
}

export function isTaskCancelledError(err: unknown): boolean {
  return err instanceof TaskCancelledError ||
    (err instanceof Error && err.name === 'TaskCancelledError');
}

/** Throws TaskCancelledError when the signal has been aborted. */
export function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new TaskCancelledError();
}

/**
 * Races a promise against cancellation. The underlying work may still settle
 * later (e.g. an already-dispatched click), but the caller stops waiting and
 * no further actions are taken on its behalf.
 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  throwIfCancelled(signal);
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        onAbort = () => reject(new TaskCancelledError());
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** setTimeout that rejects immediately when the task is cancelled. */
export async function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    throwIfCancelled(signal);
    return;
  }
  await raceWithAbort(new Promise<void>((resolve) => setTimeout(resolve, ms)), signal);
}

/**
 * Forwards an external signal into an internal AbortController (used to
 * combine a task-cancel signal with a per-request timeout controller).
 * Returns a cleanup function that detaches the listener.
 */
export function linkAbortSignal(
  external: AbortSignal | undefined,
  controller: AbortController,
): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort();
    return () => {};
  }
  const onAbort = () => controller.abort();
  external.addEventListener('abort', onAbort, { once: true });
  return () => external.removeEventListener('abort', onAbort);
}
