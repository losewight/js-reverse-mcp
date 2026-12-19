/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {ToolError} from './ToolError.js';

interface RunAbortableOperationOptions {
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  drainTimeoutMs?: number;
  onDrainTimeout?: () => void;
}

interface RaceWithSignalAndTimeoutOptions {
  timeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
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
 * Races an operation against an AbortSignal and a timeout without waiting
 * for the underlying promise to settle once cancelled or timed out.
 */
export async function raceWithSignalAndTimeout<T>(
  promise: Promise<T>,
  options: RaceWithSignalAndTimeoutOptions,
): Promise<T> {
  const {signal, timeoutMs, timeoutMessage} = options;
  if (signal?.aborted) {
    // Prevent unhandled rejections if the caller never observes `promise`.
    promise.catch(() => undefined);
    throw abortError(signal);
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const race = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      promise.catch(() => undefined);
      reject(
        new ToolError('TIMEOUT', timeoutMessage, {
          retryable: true,
        }),
      );
    }, timeoutMs);

    if (signal) {
      onAbort = () => {
        promise.catch(() => undefined);
        reject(abortError(signal));
      };
      signal.addEventListener('abort', onAbort, {once: true});
    }
  });

  try {
    return await Promise.race([promise, race]);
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
 * Cancellation is observable immediately by the operation. By default this
 * waits for the underlying promise to drain; when `drainTimeoutMs` is set,
 * a stuck operation stops blocking the caller after that grace period and
 * triggers `onDrainTimeout` so callers can recycle poisoned state.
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
      let finalResult: SettledResult<T> | undefined;
      if (first !== 'aborted') {
        finalResult = first;
      } else if (options.drainTimeoutMs === undefined) {
        finalResult = await settled;
      } else {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const drained = await Promise.race([
          settled.then(() => true),
          new Promise<false>(resolve => {
            drainTimer = setTimeout(
              () => resolve(false),
              options.drainTimeoutMs,
            );
          }),
        ]);
        if (drainTimer) {
          clearTimeout(drainTimer);
        }
        if (drained) {
          finalResult = await settled;
        } else {
          settled.catch(() => undefined);
          options.onDrainTimeout?.();
        }
      }
      if (
        finalResult?.status === 'rejected' &&
        finalResult.reason instanceof ToolError &&
        (finalResult.reason.code === 'TIMEOUT' ||
          finalResult.reason.code === 'CANCELLED')
      ) {
        throw finalResult.reason;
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
