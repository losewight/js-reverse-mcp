/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ElementHandle, Frame} from '../third_party/index.js';
import {zod} from '../third_party/index.js';
import {ToolError} from '../ToolError.js';

import {ToolCategory} from './categories.js';
import type {Context, Response} from './ToolDefinition.js';
import {
  createToolOutputSchema,
  defineTool,
  timeoutSchema,
} from './ToolDefinition.js';

const MODIFIERS = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] as const;

interface ElementMetadata {
  tagName: string;
  id: string | null;
  role: string | null;
  text: string;
  ariaLabel: string | null;
}

const elementMetadataSchema = zod.object({
  tagName: zod.string(),
  id: zod.string().nullable(),
  role: zod.string().nullable(),
  text: zod.string(),
  ariaLabel: zod.string().nullable(),
});

const targetLocatorSchema = {
  selector: zod
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'CSS selector evaluated only in the currently selected frame. Use select_frame first when the target is inside an iframe. Provide either selector or ref.',
    ),
  ref: zod
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Element ref from take_snapshot (for example, "e12"). Provide either selector or ref.',
    ),
  index: zod
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'Explicit zero-based match index. Required when the target matches more than one element.',
    ),
};

function normalizeAriaRef(ref: string): string {
  return ref.startsWith('aria-ref=') ? ref.slice('aria-ref='.length) : ref;
}

function buildTargetDescriptor(params: {selector?: string; ref?: string}): {
  locatorQuery: string;
  label: string;
} {
  if (params.selector && params.ref) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'Pass either selector or ref, not both.',
    );
  }
  if (!params.selector && !params.ref) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'Either selector or ref must be provided.',
    );
  }
  if (params.ref) {
    const normalized = normalizeAriaRef(params.ref);
    return {
      locatorQuery: `aria-ref=${normalized}`,
      label: `ref=${normalized}`,
    };
  }
  return {
    locatorQuery: `css=${params.selector}`,
    label: params.selector!,
  };
}

function assertNoOpenDialog(context: Context, actionLabel: string): void {
  const openDialog = context.getDialog?.();
  if (openDialog) {
    throw new ToolError(
      'PRECONDITION_FAILED',
      `A browser ${openDialog.type()} dialog is open ("${openDialog.message()}"). Handle it with handle_dialog before ${actionLabel}.`,
    );
  }
}

function appendDialogHintIfOpened(
  context: Context,
  response: Response,
): {type: string; message: string} | undefined {
  const dialog = context.getDialog?.();
  if (!dialog) {
    return undefined;
  }
  const info = {type: dialog.type(), message: dialog.message()};
  response.appendResponseLine(
    `Note: A browser ${info.type} dialog opened ("${info.message}"). Call handle_dialog to accept or dismiss it.`,
  );
  return info;
}

async function withVerifiedElement<T>(
  frame: Frame,
  params: {selector?: string; ref?: string; index?: number},
  action: (
    element: ElementHandle<Node>,
    metadata: ElementMetadata,
  ) => Promise<T>,
): Promise<{
  result: T;
  metadata: ElementMetadata;
  index: number;
  matchedCount: number;
  label: string;
}> {
  const {locatorQuery, label} = buildTargetDescriptor(params);
  const matches = frame.locator(locatorQuery);
  // Resolve one snapshot of handles. Counting and then acting through a
  // Locator would resolve the target twice and could silently choose a
  // replacement node after a DOM update.
  const elements = await matches.elementHandles();
  const count = elements.length;
  const index = params.index ?? 0;
  try {
    if (count === 0) {
      throw new ToolError(
        'NOT_FOUND',
        `No element matches ${params.ref ? label : `selector: ${label}`}`,
      );
    }
    if (params.index === undefined && count !== 1) {
      throw new ToolError(
        'CONFLICT',
        `Target matched ${count} elements. Pass index explicitly to choose one.`,
      );
    }
    if (index >= count) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        `index ${index} is out of range for ${count} matched elements.`,
      );
    }

    const element = elements[index]!;
    if (!(await element.isVisible())) {
      throw new ToolError(
        'PRECONDITION_FAILED',
        `Matched element at index ${index} is not visible.`,
      );
    }

    const metadata = await element.evaluate(node => {
      const domElement = node as Element;
      return {
        tagName: domElement.tagName.toLowerCase(),
        id: domElement.id || null,
        role: domElement.getAttribute('role'),
        text: (domElement.textContent ?? '').trim().slice(0, 200),
        ariaLabel: domElement.getAttribute('aria-label'),
      };
    });

    const result = await action(element, metadata);
    return {result, metadata, index, matchedCount: count, label};
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    if (error instanceof Error && /timed?\s*out|timeout/i.test(error.message)) {
      throw error;
    }
    throw new ToolError(
      'CONFLICT',
      'The verified element changed or detached before the interaction completed. Inspect the current page and retry.',
      {cause: error, retryable: true},
    );
  } finally {
    await Promise.allSettled(elements.map(element => element.dispose()));
  }
}

/**
 * A deliberately small interaction primitive: one verified element, one click.
 * It does not accept arbitrary JavaScript or silently choose among matches.
 */
export const clickElement = defineTool({
  name: 'click_element',
  description:
    'Performs one verified, auditable click in the currently selected frame. Use it when the task requires activating a known button, link, or control after selecting the correct page/frame and identifying a CSS selector or take_snapshot ref; it is the preferred minimal interaction primitive over arbitrary evaluate_script code. The target must resolve to exactly one visible element unless index is explicit. A click can submit data, navigate, or trigger external effects, so confirm=true is required and the result reports the exact resolved element.',
  annotations: {
    title: 'Click Element',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('click').optional(),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int().optional(),
    matchedCount: zod.number().int().optional(),
    element: elementMetadataSchema.optional(),
    dialog: zod
      .object({
        type: zod.string(),
        message: zod.string(),
      })
      .optional(),
  }),
  schema: {
    confirm: zod
      .boolean()
      .default(false)
      .describe(
        'Must be true to authorize this specific click because it can submit data, navigate, or trigger external side effects.',
      ),
    ...targetLocatorSchema,
    button: zod
      .enum(['left', 'middle', 'right'])
      .default('left')
      .describe('Mouse button. Defaults to left.'),
    modifiers: zod
      .array(zod.enum(MODIFIERS))
      .optional()
      .describe('Optional keyboard modifiers held during the click.'),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    if (!request.params.confirm) {
      throw new ToolError(
        'CONFIRMATION_REQUIRED',
        'click_element requires confirm=true because clicking can trigger external side effects.',
      );
    }
    assertNoOpenDialog(context, 'clicking');
    const frame = context.getSelectedFrame();
    const {metadata, index, matchedCount, label} = await withVerifiedElement(
      frame,
      request.params,
      async element => {
        await element.click({
          button: request.params.button,
          modifiers: request.params.modifiers,
          timeout: request.params.timeout,
        });
      },
    );

    response.appendResponseLine(
      `Clicked ${metadata.tagName} matched by ${label} at index ${index}.`,
    );
    const dialog = appendDialogHintIfOpened(context, response);
    response.setStructuredContent({
      action: 'click',
      ...(request.params.selector ? {selector: request.params.selector} : {}),
      ...(request.params.ref
        ? {ref: normalizeAriaRef(request.params.ref)}
        : {}),
      index,
      matchedCount,
      element: metadata,
      ...(dialog ? {dialog} : {}),
    });
  },
});

export const fillElement = defineTool({
  name: 'fill_element',
  description:
    'Fills text into one verified visible input, textarea, or contenteditable element in the currently selected frame using a CSS selector or take_snapshot ref. Fires native input/change events cleanly for React, Vue, and Angular forms; for <select> elements use select_option instead. Requires confirm=true.',
  annotations: {
    title: 'Fill Element',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('fill').optional(),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int().optional(),
    matchedCount: zod.number().int().optional(),
    element: elementMetadataSchema.optional(),
    pressEnter: zod.boolean().optional(),
    dialog: zod
      .object({
        type: zod.string(),
        message: zod.string(),
      })
      .optional(),
  }),
  schema: {
    confirm: zod
      .boolean()
      .default(false)
      .describe(
        'Must be true to authorize filling this element because it modifies page form state.',
      ),
    ...targetLocatorSchema,
    value: zod
      .string()
      .describe(
        'Text to fill into the element. Pass an empty string to clear existing content.',
      ),
    pressEnter: zod
      .boolean()
      .default(false)
      .describe('Press Enter after filling the value. Defaults to false.'),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    if (!request.params.confirm) {
      throw new ToolError(
        'CONFIRMATION_REQUIRED',
        'fill_element requires confirm=true because filling inputs modifies page state.',
      );
    }
    assertNoOpenDialog(context, 'filling an element');
    const frame = context.getSelectedFrame();
    const {metadata, index, matchedCount, label} = await withVerifiedElement(
      frame,
      request.params,
      async (element, info) => {
        if (info.tagName === 'select') {
          throw new ToolError(
            'PRECONDITION_FAILED',
            'Matched element is a <select>; use select_option instead of fill_element.',
          );
        }
        await element.fill(request.params.value, {
          timeout: request.params.timeout,
        });
        if (request.params.pressEnter) {
          await element.press('Enter', {
            timeout: request.params.timeout,
          });
        }
      },
    );

    response.appendResponseLine(
      `Filled ${metadata.tagName} matched by ${label} at index ${index}${request.params.pressEnter ? ' and pressed Enter' : ''}.`,
    );
    const dialog = appendDialogHintIfOpened(context, response);
    response.setStructuredContent({
      action: 'fill',
      ...(request.params.selector ? {selector: request.params.selector} : {}),
      ...(request.params.ref
        ? {ref: normalizeAriaRef(request.params.ref)}
        : {}),
      index,
      matchedCount,
      element: metadata,
      pressEnter: request.params.pressEnter ?? false,
      ...(dialog ? {dialog} : {}),
    });
  },
});

export const selectOption = defineTool({
  name: 'select_option',
  description:
    'Selects one or more options in a verified visible <select> element in the currently selected frame using a CSS selector or take_snapshot ref. By default matches by option value or label; use matchBy to disambiguate value, label, or 0-based option index. Requires confirm=true.',
  annotations: {
    title: 'Select Option',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('select').optional(),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int().optional(),
    matchedCount: zod.number().int().optional(),
    selectedValues: zod.array(zod.string()).optional(),
    element: elementMetadataSchema.optional(),
    dialog: zod
      .object({
        type: zod.string(),
        message: zod.string(),
      })
      .optional(),
  }),
  schema: {
    confirm: zod
      .boolean()
      .default(false)
      .describe(
        'Must be true to authorize changing the selected option on this element.',
      ),
    ...targetLocatorSchema,
    values: zod
      .union([zod.string(), zod.array(zod.string()).min(1)])
      .describe(
        'Option value(s), label(s), or 0-based option index strings to select.',
      ),
    matchBy: zod
      .enum(['auto', 'value', 'label', 'index'])
      .default('auto')
      .describe(
        'How to match values against <option> elements: "auto" (value or label, default), "value", "label", or "index".',
      ),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    if (!request.params.confirm) {
      throw new ToolError(
        'CONFIRMATION_REQUIRED',
        'select_option requires confirm=true because changing selections modifies page state.',
      );
    }
    assertNoOpenDialog(context, 'selecting an option');
    const rawValues = Array.isArray(request.params.values)
      ? request.params.values
      : [request.params.values];
    const matchBy = request.params.matchBy ?? 'auto';
    const mappedObjects:
      | Array<{value?: string; label?: string; index?: number}>
      | undefined =
      matchBy === 'auto'
        ? undefined
        : rawValues.map(item => {
            if (matchBy === 'value') {
              return {value: item};
            }
            if (matchBy === 'label') {
              return {label: item};
            }
            const parsed = Number(item);
            if (!Number.isInteger(parsed) || parsed < 0) {
              throw new ToolError(
                'INVALID_ARGUMENT',
                `Invalid option index "${item}". Expected a non-negative integer string.`,
              );
            }
            return {index: parsed};
          });

    const frame = context.getSelectedFrame();
    const {
      result: selectedValues,
      metadata,
      index,
      matchedCount,
      label,
    } = await withVerifiedElement(
      frame,
      request.params,
      async (element, info) => {
        if (info.tagName !== 'select') {
          throw new ToolError(
            'PRECONDITION_FAILED',
            `Matched element is <${info.tagName}>, not a <select> element.`,
          );
        }
        return await (mappedObjects
          ? element.selectOption(mappedObjects, {
              timeout: request.params.timeout,
            })
          : element.selectOption(rawValues, {
              timeout: request.params.timeout,
            }));
      },
    );

    response.appendResponseLine(
      `Selected [${selectedValues.join(', ')}] on ${metadata.tagName} matched by ${label} at index ${index}.`,
    );
    const dialog = appendDialogHintIfOpened(context, response);
    response.setStructuredContent({
      action: 'select',
      ...(request.params.selector ? {selector: request.params.selector} : {}),
      ...(request.params.ref
        ? {ref: normalizeAriaRef(request.params.ref)}
        : {}),
      index,
      matchedCount,
      selectedValues,
      element: metadata,
      ...(dialog ? {dialog} : {}),
    });
  },
});

export const handleDialog = defineTool({
  name: 'handle_dialog',
  description:
    'Inspects, accepts, or dismisses an open native JavaScript browser dialog (alert, confirm, prompt, or beforeunload) on the selected page. Use action="inspect" to read dialog details without closing it, or action="accept"/"dismiss" to respond and unblock page interaction.',
  annotations: {
    title: 'Handle Dialog',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
  },
  outputSchema: createToolOutputSchema({
    hasDialog: zod.boolean().optional(),
    action: zod.enum(['inspect', 'accept', 'dismiss']).optional(),
    type: zod.string().optional(),
    message: zod.string().optional(),
    defaultValue: zod.string().optional(),
  }),
  schema: {
    action: zod
      .enum(['inspect', 'accept', 'dismiss'])
      .describe(
        'Action for the open browser dialog: "inspect" reads details without closing, "accept" confirms (with optional promptText), and "dismiss" cancels.',
      ),
    promptText: zod
      .string()
      .optional()
      .describe(
        'Optional text to enter when accepting a prompt() dialog. Ignored for non-prompt dialogs or dismiss/inspect.',
      ),
  },
  handler: async (request, response, context) => {
    const dialog = context.getDialog();
    const {action, promptText} = request.params;

    if (!dialog) {
      if (action === 'inspect') {
        response.appendResponseLine(
          'No open browser dialog on the selected page.',
        );
        response.setStructuredContent({
          hasDialog: false,
          action,
        });
        return;
      }
      throw new ToolError(
        'PRECONDITION_FAILED',
        'No open browser dialog to handle on the selected page.',
      );
    }

    const type = dialog.type();
    const message = dialog.message();
    const defaultValue = dialog.defaultValue();

    if (action === 'inspect') {
      response.appendResponseLine(
        `Open ${type} dialog: "${message}"${defaultValue ? ` (default: "${defaultValue}")` : ''}.`,
      );
      response.setStructuredContent({
        hasDialog: true,
        action,
        type,
        message,
        defaultValue,
      });
      return;
    }

    if (action === 'accept') {
      await dialog.accept(promptText);
      context.clearDialog();
      response.appendResponseLine(`Accepted ${type} dialog ("${message}").`);
    } else {
      await dialog.dismiss();
      context.clearDialog();
      response.appendResponseLine(`Dismissed ${type} dialog ("${message}").`);
    }

    response.setStructuredContent({
      hasDialog: false,
      action,
      type,
      message,
      defaultValue,
    });
  },
});
