/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {zod} from '../third_party/index.js';
import {ToolError} from '../ToolError.js';

import {ToolCategory} from './categories.js';
import {
  createToolOutputSchema,
  defineTool,
  timeoutSchema,
} from './ToolDefinition.js';

const DEFAULT_WAIT_TIMEOUT_MS = 10000;
const POLL_INTERVAL_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitForUrlIncludes(
  getUrl: () => string,
  substring: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    signal?.throwIfAborted();
    if (getUrl().includes(substring)) {
      return;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await delay(Math.min(POLL_INTERVAL_MS, remaining));
  }
  throw new ToolError(
    'TIMEOUT',
    `Timed out after ${timeoutMs}ms waiting for URL to include "${substring}". Current URL: ${getUrl()}`,
    {retryable: true},
  );
}

export const waitFor = defineTool({
  name: 'wait_for',
  description:
    'Waits for a page condition in the selected page or frame: a CSS selector state (visible, hidden, attached, detached), visible text, URL substring match, or document load state (domcontentloaded, load, networkidle). Prefer this over polling loops in evaluate_script when waiting after clicks, SPA transitions, or async form submissions.',
  annotations: {
    title: 'Wait For',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: true,
  },
  outputSchema: createToolOutputSchema({
    url: zod.string().optional(),
    elapsedMs: zod.number().int().optional(),
  }),
  schema: {
    selector: zod
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'CSS selector in the selected frame to wait for according to state.',
      ),
    state: zod
      .enum(['visible', 'hidden', 'attached', 'detached'])
      .default('visible')
      .describe('Target state when selector is provided. Defaults to visible.'),
    text: zod
      .string()
      .min(1)
      .optional()
      .describe('Visible text substring to wait for in any frame of the page.'),
    urlIncludes: zod
      .string()
      .min(1)
      .optional()
      .describe('Substring that the selected page URL must contain.'),
    loadState: zod
      .enum(['domcontentloaded', 'load', 'networkidle'])
      .optional()
      .describe('Page load state to wait for.'),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    const openDialog = context.getDialog?.();
    if (openDialog) {
      throw new ToolError(
        'PRECONDITION_FAILED',
        `A browser ${openDialog.type()} dialog is open ("${openDialog.message()}"). Handle it with handle_dialog before waiting.`,
      );
    }

    const debugger_ = context.debuggerContext;
    if (debugger_?.isEnabled() && debugger_.isPaused()) {
      throw new ToolError(
        'PRECONDITION_FAILED',
        'Execution is paused at a breakpoint. Resume with pause_or_resume(action="resume") before calling wait_for.',
      );
    }

    const {selector, state, text, urlIncludes, loadState, timeout} =
      request.params;
    if (!selector && !text && !urlIncludes && !loadState) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        'At least one wait condition (selector, text, urlIncludes, or loadState) must be provided.',
      );
    }

    const page = context.getSelectedPage();
    const frame = context.getSelectedFrame();
    const totalBudgetMs = timeout ?? DEFAULT_WAIT_TIMEOUT_MS;
    const startTime = Date.now();
    const remainingMs = () =>
      Math.max(1, totalBudgetMs - (Date.now() - startTime));

    if (loadState) {
      await page.waitForLoadState(loadState, {timeout: remainingMs()});
    }

    if (urlIncludes) {
      await waitForUrlIncludes(
        () => page.url(),
        urlIncludes,
        remainingMs(),
        request.signal,
      );
    }

    if (selector) {
      await frame
        .locator(`css=${selector}`)
        .first()
        .waitFor({
          state: state ?? 'visible',
          timeout: remainingMs(),
        });
    }

    if (text) {
      const waitTimeout = remainingMs();
      const frames = page.frames();
      try {
        await Promise.any(
          frames.map(candidateFrame =>
            candidateFrame
              .getByText(text)
              .first()
              .waitFor({state: 'visible', timeout: waitTimeout}),
          ),
        );
      } catch (error) {
        throw new ToolError(
          'TIMEOUT',
          `Timed out after ${waitTimeout}ms waiting for text "${text}".`,
          {cause: error, retryable: true},
        );
      }
    }

    const elapsedMs = Date.now() - startTime;
    const finalUrl = page.url();
    response.appendResponseLine(
      `Wait condition satisfied in ${elapsedMs}ms (URL: ${finalUrl}).`,
    );
    response.setStructuredContent({
      url: finalUrl,
      elapsedMs,
    });
  },
});
