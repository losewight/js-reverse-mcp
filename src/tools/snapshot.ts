/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {zod} from '../third_party/index.js';
import {ToolError} from '../ToolError.js';

import {ToolCategory} from './categories.js';
import {createToolOutputSchema, defineTool} from './ToolDefinition.js';

const DEFAULT_MAX_SNAPSHOT_CHARS = 12000;

function truncateSnapshot(
  text: string,
  maxChars: number,
): {snapshot: string; truncated: boolean; omittedChars: number} {
  if (text.length <= maxChars) {
    return {snapshot: text, truncated: false, omittedChars: 0};
  }
  const slice = text.slice(0, maxChars);
  const lastNewline = slice.lastIndexOf('\n');
  const cut = lastNewline > Math.floor(maxChars * 0.5) ? lastNewline : maxChars;
  return {
    snapshot: text.slice(0, cut),
    truncated: true,
    omittedChars: text.length - cut,
  };
}

export const takeSnapshot = defineTool({
  name: 'take_snapshot',
  description:
    'Captures a read-only accessibility (ARIA) tree snapshot of the selected frame or a CSS-scoped container, returning element roles, accessible names, states, and stable [ref=eN] identifiers for click_element, fill_element, and select_option. Prefer this over evaluate_script or take_screenshot when discovering interactive controls, inputs, buttons, or form structure. Use selector (such as "main" or "form") or depth on complex pages to avoid sidebar noise and truncation.',
  annotations: {
    title: 'Take Snapshot',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
  },
  outputSchema: createToolOutputSchema({
    url: zod.string().optional(),
    selector: zod.string().optional(),
    matchedCount: zod.number().int().optional(),
    index: zod.number().int().optional(),
    charLength: zod.number().int().optional(),
    truncated: zod.boolean().optional(),
    snapshot: zod.string().optional(),
  }),
  schema: {
    selector: zod
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional CSS selector in the selected frame to scope the snapshot to a specific container (for example, "main", "form", or "#content").',
      ),
    index: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based match index when selector matches multiple elements. Defaults to 0.',
      ),
    depth: zod
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Optional maximum tree depth to capture. Omit for full depth.'),
    boxes: zod
      .boolean()
      .default(false)
      .describe(
        'Include viewport bounding boxes [box=x,y,width,height] for elements. Defaults to false.',
      ),
    maxChars: zod
      .number()
      .int()
      .min(500)
      .max(100000)
      .default(DEFAULT_MAX_SNAPSHOT_CHARS)
      .describe(
        `Maximum inline snapshot characters (default: ${DEFAULT_MAX_SNAPSHOT_CHARS}). Narrow with selector or depth when output is truncated.`,
      ),
  },
  handler: async (request, response, context) => {
    const openDialog = context.getDialog?.();
    if (openDialog) {
      throw new ToolError(
        'PRECONDITION_FAILED',
        `A browser ${openDialog.type()} dialog is open ("${openDialog.message()}"). Handle it with handle_dialog before taking a snapshot.`,
      );
    }

    const page = context.getSelectedPage();
    const frame = context.getSelectedFrame();
    const {selector, index, depth, boxes, maxChars} = request.params;
    const effectiveMaxChars = maxChars ?? DEFAULT_MAX_SNAPSHOT_CHARS;
    const snapshotOptions = {
      mode: 'ai' as const,
      ...(depth !== undefined ? {depth} : {}),
      ...(boxes ? {boxes: true} : {}),
    };

    let rawSnapshot: string;
    let matchedCount: number | undefined;
    let resolvedIndex: number | undefined;

    if (selector) {
      const locator = frame.locator(`css=${selector}`);
      matchedCount = await locator.count();
      if (matchedCount === 0) {
        throw new ToolError(
          'NOT_FOUND',
          `No element matches selector: ${selector}`,
        );
      }
      resolvedIndex = index ?? 0;
      if (resolvedIndex >= matchedCount) {
        throw new ToolError(
          'INVALID_ARGUMENT',
          `index ${resolvedIndex} is out of range for ${matchedCount} matched elements.`,
        );
      }
      rawSnapshot = await locator
        .nth(resolvedIndex)
        .ariaSnapshot(snapshotOptions);
    } else if (frame === page.mainFrame()) {
      rawSnapshot = await page.ariaSnapshot(snapshotOptions);
    } else {
      rawSnapshot = await frame.locator(':root').ariaSnapshot(snapshotOptions);
    }

    const {snapshot, truncated, omittedChars} = truncateSnapshot(
      rawSnapshot,
      effectiveMaxChars,
    );

    if (
      selector &&
      matchedCount !== undefined &&
      matchedCount > 1 &&
      index === undefined
    ) {
      response.appendResponseLine(
        `Selector "${selector}" matched ${matchedCount} elements; showing index 0. Pass index to inspect another match.`,
      );
    }
    if (truncated) {
      response.appendResponseLine(
        `Snapshot is ${rawSnapshot.length} chars; truncated to ${snapshot.length} chars (${omittedChars} chars omitted). Scope with selector or depth, or raise maxChars.`,
      );
    }
    response.appendResponseLine('```yaml');
    response.appendResponseLine(snapshot);
    response.appendResponseLine('```');

    response.setStructuredContent({
      url: page.url(),
      ...(selector ? {selector, matchedCount, index: resolvedIndex} : {}),
      charLength: rawSnapshot.length,
      truncated,
      snapshot,
    });
  },
});
