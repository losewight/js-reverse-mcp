/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

interface RunAbortableOperationOptions {
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  drainTimeoutMs?: number;
  onDrainTimeout?: () => Promise<void> | void;
}

type SettledResult<T> =
  | {status: 'fulfilled'; value: T}
  | {status: 'rejected'; reason: unknown};

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new Error(
    signal.reason === undefined
      ? 'Tool call was cancelled'
      : String(signal.reason),
  );
}

/**
 * Races an operation against an optional AbortSignal and timeout without
 * leaving unhandled rejections when the guard rejects first.
 */
export async function raceWithSignalAndTimeout<T>(
  promise: Promise<T>,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    timeoutMessage?: string;
  } = {},
): Promise<T> {
  const {signal, timeoutMs, timeoutMessage = 'Operation timed out'} = options;
  if (signal?.aborted) {
    throw abortError(signal);
  }
  if (!signal && (timeoutMs === undefined || timeoutMs <= 0)) {
    return await promise;
  }

  // Swallow late rejections if timeout/abort settles first.
  void promise.catch(() => undefined);

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const guardPromise = new Promise<never>((_, reject) => {
    if (signal) {
      onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, {once: true});
    }
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        reject(new Error(timeoutMessage));
      }, timeoutMs);
    }
  });

  try {
    return await Promise.race([promise, guardPromise]);
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Runs a tool operation with a linked cancellation signal.
 *
 * Cancellation is observable immediately by the operation, but this function
 * waits for the underlying promise to drain (up to `drainTimeoutMs` when set)
 * so callers can safely release exclusivity locks without wedging forever.
 */
export async function runAbortableOperation<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  options: RunAbortableOperationOptions,
): Promise<T> {
  const controller = new AbortController();
  const externalSignal = options.signal;

  const abortFromExternalSignal = () => {
    controller.abort(abortError(externalSignal!));
  };
  if (externalSignal?.aborted) {
    abortFromExternalSignal();
  } else {
    externalSignal?.addEventListener('abort', abortFromExternalSignal, {
      once: true,
    });
  }

  const timeoutId = setTimeout(() => {
    controller.abort(new Error(options.timeoutMessage));
  }, options.timeoutMs);

  const settled: Promise<SettledResult<T>> = Promise.resolve()
    .then(() => {
      controller.signal.throwIfAborted();
      return operation(controller.signal);
    })
    .then(
      value => ({status: 'fulfilled', value}) as const,
      reason => ({status: 'rejected', reason}) as const,
    );

  const aborted = new Promise<'aborted'>(resolve => {
    if (controller.signal.aborted) {
      resolve('aborted');
      return;
    }
    controller.signal.addEventListener('abort', () => resolve('aborted'), {
      once: true,
    });
  });

  try {
    const first = await Promise.race([settled, aborted]);
    if (first === 'aborted' || controller.signal.aborted) {
      // Drain the operation before returning so the caller can safely release
      // its mutex, bounded by drainTimeoutMs when configured to prevent deadlocks.
      if (first === 'aborted') {
        if (options.drainTimeoutMs === undefined) {
          await settled;
        } else {
          const drained = await raceWithSignalAndTimeout(
            settled.then(() => true),
            {
              timeoutMs: options.drainTimeoutMs,
              timeoutMessage: 'Operation drain timed out',
            },
          ).catch(() => false);
          if (!drained) {
            try {
              await options.onDrainTimeout?.();
            } catch {
              // Best-effort cleanup; preserve the original timeout/abort error.
            }
          }
        }
      }
      throw abortError(controller.signal);
    }

    if (first.status === 'rejected') {
      throw first.reason;
    }
    return first.value;
  } finally {
    clearTimeout(timeoutId);
    externalSignal?.removeEventListener('abort', abortFromExternalSignal);
  }
}
