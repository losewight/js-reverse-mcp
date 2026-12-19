/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ElementHandle, Frame} from '../third_party/index.js';
import {zod} from '../third_party/index.js';
import {ToolError} from '../ToolError.js';

import {ToolCategory} from './categories.js';
import {
  type Context,
  createToolOutputSchema,
  defineTool,
  type Response,
  timeoutSchema,
} from './ToolDefinition.js';

const MODIFIERS = ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] as const;

const ELEMENT_METADATA_SCHEMA = zod.object({
  tagName: zod.string(),
  id: zod.string().nullable(),
  role: zod.string().nullable(),
  text: zod.string(),
  ariaLabel: zod.string().nullable(),
});

const DIALOG_HINT_SCHEMA = zod.object({
  type: zod.string(),
  message: zod.string(),
});

interface ElementMetadata {
  tagName: string;
  id: string | null;
  role: string | null;
  text: string;
  ariaLabel: string | null;
}

const TARGET_LOCATOR_SCHEMA = {
  selector: zod
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'CSS selector evaluated in the selected frame. Provide either selector or ref.',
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
      'Zero-based match index. Required when selector or ref matches more than one element.',
    ),
};

function normalizeAriaRef(ref: string): string {
  return ref.startsWith('aria-ref=') ? ref.slice('aria-ref='.length) : ref;
}

function buildTargetDescriptor(params: {selector?: string; ref?: string}): {
  locatorQuery: string;
  label: string;
} {
  if (params.selector !== undefined && params.ref !== undefined) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'Pass either selector or ref, not both.',
    );
  }
  if (params.selector === undefined && params.ref === undefined) {
    throw new ToolError(
      'INVALID_ARGUMENT',
      'Either selector or ref must be provided.',
    );
  }
  if (params.ref !== undefined) {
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

function throwIfAbortedBeforeAction(
  signal: AbortSignal | undefined,
  actionLabel: string,
): void {
  if (!signal?.aborted) {
    return;
  }
  const reason = signal.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : reason === undefined
        ? 'Operation was cancelled'
        : String(reason);
  const code = /timed?\s*out|timeout/i.test(message) ? 'TIMEOUT' : 'CANCELLED';
  throw new ToolError(
    code,
    `${message} (aborted before dispatching ${actionLabel}; no action was performed).`,
    {cause: reason, retryable: true},
  );
}

async function verifyFocus(
  element: ElementHandle<Node>,
  index: number,
  mode: 'press' | 'fill' | 'append',
): Promise<void> {
  const focused = await element.evaluate((node, action) => {
    // A contenteditable descendant shares its editing host's focus. Keep the
    // original handle for selection and input, including for shadow trees.
    if (action !== 'press' && node instanceof HTMLElement) {
      let host = node;
      while (host.isContentEditable && host.parentElement?.isContentEditable) {
        host = host.parentElement;
      }
      if (action === 'fill') host.focus();
      node = host;
    }
    const root = node.getRootNode();
    return (
      (root instanceof Document || root instanceof ShadowRoot) &&
      root.activeElement === node
    );
  }, mode);
  if (focused) return;
  if (mode === 'press') {
    throw new ToolError(
      'PRECONDITION_FAILED',
      `Matched element at index ${index} cannot receive keyboard focus.`,
    );
  }
  throw new ToolError(
    'CONFLICT',
    `Matched element at index ${index} did not retain focus.` +
      (mode === 'append'
        ? ' Typing stopped. The field may contain a partial value.'
        : ''),
    {retryable: false},
  );
}

async function withVerifiedVisibleElement<T = void>(
  frame: Frame,
  target: {selector?: string; ref?: string},
  explicitIndex: number | undefined,
  actionLabel: string,
  signal: AbortSignal | undefined,
  act: (element: ElementHandle<Node>, metadata: ElementMetadata) => Promise<T>,
): Promise<{
  index: number;
  matchedCount: number;
  metadata: ElementMetadata;
  label: string;
  result: T;
}> {
  throwIfAbortedBeforeAction(signal, actionLabel);
  const {locatorQuery, label} = buildTargetDescriptor(target);
  const matches = frame.locator(locatorQuery);
  // Resolve one snapshot of handles. Counting and then acting through a
  // Locator would resolve the selector twice and could silently choose a
  // replacement node after a DOM update.
  const elements = await matches.elementHandles();
  const count = elements.length;
  const index = explicitIndex ?? 0;
  let dispatched = false;

  try {
    throwIfAbortedBeforeAction(signal, actionLabel);
    if (count === 0) {
      throw new ToolError(
        'NOT_FOUND',
        `No element matches ${target.ref !== undefined ? label : `selector: ${label}`}`,
      );
    }
    if (explicitIndex === undefined && count !== 1) {
      throw new ToolError(
        'CONFLICT',
        `Target "${label}" matched ${count} elements. Pass index explicitly to choose one.`,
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
    throwIfAbortedBeforeAction(signal, actionLabel);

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

    // Final cancellation gate immediately before dispatching the irreversible
    // side effect: never click/fill/press/select after timeout or cancellation.
    throwIfAbortedBeforeAction(signal, actionLabel);
    dispatched = true;

    // Keep the exact verified node pinned; an ElementHandle fails if the node
    // detaches instead of silently resolving a replacement element.
    const result = await act(element, metadata);
    return {index, matchedCount: count, metadata, label, result};
  } catch (error) {
    if (error instanceof ToolError) {
      throw error;
    }
    if (error instanceof Error && /timed?\s*out|timeout/i.test(error.message)) {
      throw error;
    }
    if (signal?.aborted) {
      throw error;
    }
    throw new ToolError(
      'CONFLICT',
      dispatched
        ? `The verified element changed, detached, or could not complete the ${actionLabel}. Side effects may have already occurred; inspect current state before retrying.`
        : `The verified element changed or detached before dispatching the ${actionLabel}.`,
      {cause: error, retryable: !dispatched},
    );
  } finally {
    await Promise.allSettled(elements.map(element => element.dispose()));
  }
}

/**
 * A deliberately small interaction primitive: one verified element, one click.
 */
export const clickElement = defineTool({
  name: 'click_element',
  description:
    'Dispatches one real CDP mouse click on a single visible element in the selected frame (by CSS selector or take_snapshot ref). Fails with CONFLICT if target matches multiple elements and index is omitted, or PRECONDITION_FAILED if the matched element is not visible.',
  annotations: {
    title: 'Click Element',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('click'),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int(),
    matchedCount: zod.number().int(),
    element: ELEMENT_METADATA_SCHEMA,
    dialog: DIALOG_HINT_SCHEMA.optional(),
  }),
  schema: {
    ...TARGET_LOCATOR_SCHEMA,
    button: zod
      .enum(['left', 'middle', 'right'])
      .default('left')
      .describe('Mouse button (default: "left").'),
    modifiers: zod
      .array(zod.enum(MODIFIERS))
      .optional()
      .describe('Optional keyboard modifiers held during the click.'),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    assertNoOpenDialog(context, 'clicking');
    const frame = context.getSelectedFrame();
    const {index, matchedCount, metadata, label} =
      await withVerifiedVisibleElement(
        frame,
        request.params,
        request.params.index,
        'click',
        request.signal,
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
      ...(request.params.selector !== undefined
        ? {selector: request.params.selector}
        : {}),
      ...(request.params.ref !== undefined
        ? {ref: normalizeAriaRef(request.params.ref)}
        : {}),
      index,
      matchedCount,
      element: metadata,
      ...(dialog ? {dialog} : {}),
    });
  },
});

/**
 * Real CDP text input on one verified, visible editable element.
 */
export const fillElement = defineTool({
  name: 'fill_element',
  description:
    'Focuses one visible editable element in the selected frame (by CSS selector or take_snapshot ref) and inputs text via real CDP events (isTrusted=true). Replaces existing value by default (clear=true); clear=false appends keystrokes without clearing and requires a non-empty value. A focus change or value mismatch can return CONFLICT after partial input. Fails with CONFLICT on multiple matches unless index is set, or PRECONDITION_FAILED if not visible or not editable.',
  annotations: {
    title: 'Fill Element',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('fill'),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int(),
    matchedCount: zod.number().int(),
    charLength: zod.number().int(),
    cleared: zod.boolean(),
    element: ELEMENT_METADATA_SCHEMA,
    dialog: DIALOG_HINT_SCHEMA.optional(),
  }),
  schema: {
    ...TARGET_LOCATOR_SCHEMA,
    value: zod
      .string()
      .describe(
        'Text to input. Empty string is valid only when clear=true (clears the field).',
      ),
    clear: zod
      .boolean()
      .optional()
      .default(true)
      .describe(
        'Replace existing value when true (default); append keystrokes when false.',
      ),
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    assertNoOpenDialog(context, 'filling an element');
    const {
      selector,
      ref,
      value,
      index: explicitIndex,
      clear,
      timeout,
    } = request.params;
    if (!clear && value.length === 0) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        'value must be non-empty when clear=false.',
      );
    }

    const frame = context.getSelectedFrame();
    const {index, matchedCount, metadata, label} =
      await withVerifiedVisibleElement(
        frame,
        {selector, ref},
        explicitIndex,
        'fill',
        request.signal,
        async element => {
          if (!(await element.isEditable())) {
            throw new ToolError(
              'PRECONDITION_FAILED',
              `Matched element at index ${explicitIndex ?? 0} is not editable.`,
            );
          }
          const readValue = () =>
            element.evaluate(node => {
              if (
                node instanceof HTMLInputElement ||
                node instanceof HTMLTextAreaElement
              )
                return node.value;
              if (node instanceof HTMLElement && node.isContentEditable)
                return node.innerText;
              return null;
            });
          const before = clear ? '' : await readValue();
          throwIfAbortedBeforeAction(request.signal, 'fill');
          await verifyFocus(element, explicitIndex ?? 0, 'fill');
          throwIfAbortedBeforeAction(request.signal, 'fill');
          if (clear) {
            await element.fill(value, {timeout});
          } else {
            // Collapse any existing text selection to the end so append mode
            // inserts after existing content rather than overwriting selected text.
            const collapsed = await element.evaluate(node => {
              if (
                node instanceof HTMLInputElement ||
                node instanceof HTMLTextAreaElement
              ) {
                const len = node.value.length;
                try {
                  node.setSelectionRange(len, len);
                  return true;
                } catch {
                  // Input types such as number/email reject setSelectionRange;
                  // reassigning value clears the active selection and places the
                  // caret at the end without firing extra user input events.
                  const current = node.value;
                  node.value = '';
                  node.value = current;
                  return true;
                }
              } else if (
                node instanceof HTMLElement &&
                node.isContentEditable
              ) {
                const selection = window.getSelection();
                if (selection) {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  range.collapse(false);
                  selection.removeAllRanges();
                  selection.addRange(range);
                }
                return true;
              }
              return false;
            });
            if (!collapsed) {
              await element.press('ArrowRight', {timeout});
            }
            const keyboard = context.getSelectedPage().keyboard;
            const start = Date.now();
            for (const char of value) {
              await verifyFocus(element, explicitIndex ?? 0, 'append');
              request.signal?.throwIfAborted();
              if (timeout && Date.now() - start >= timeout) {
                throw new ToolError(
                  'TIMEOUT',
                  'Typing timed out. The field may contain a partial value.',
                  {retryable: false},
                );
              }
              await keyboard.type(char);
            }
          }
          const expected = (before ?? '') + value;
          const after = await readValue();
          if (after !== null && after !== expected.replace(/\r\n?/g, '\n')) {
            throw new ToolError(
              'CONFLICT',
              'The field did not retain the requested value. Inspect the page before retrying.',
              {retryable: false},
            );
          }
        },
      );

    response.appendResponseLine(
      `${clear ? 'Filled' : 'Typed into'} ${metadata.tagName} matched by ${label} at index ${index} (${value.length} chars).`,
    );
    const dialog = appendDialogHintIfOpened(context, response);
    response.setStructuredContent({
      action: 'fill',
      ...(selector !== undefined ? {selector} : {}),
      ...(ref !== undefined ? {ref: normalizeAriaRef(ref)} : {}),
      index,
      matchedCount,
      charLength: value.length,
      cleared: clear,
      element: metadata,
      ...(dialog ? {dialog} : {}),
    });
  },
});

/**
 * Select one or more options in a native <select> element.
 */
export const selectOption = defineTool({
  name: 'select_option',
  description:
    'Selects one or more options in a verified visible <select> element in the selected frame using a CSS selector or take_snapshot ref. By default matches option value or label; use matchBy to disambiguate value, label, or 0-based option index.',
  annotations: {
    title: 'Select Option',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('select'),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int(),
    matchedCount: zod.number().int(),
    selectedValues: zod.array(zod.string()),
    element: ELEMENT_METADATA_SCHEMA,
    dialog: DIALOG_HINT_SCHEMA.optional(),
  }),
  schema: {
    ...TARGET_LOCATOR_SCHEMA,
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
    } = await withVerifiedVisibleElement(
      frame,
      request.params,
      request.params.index,
      'select',
      request.signal,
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
      ...(request.params.selector !== undefined
        ? {selector: request.params.selector}
        : {}),
      ...(request.params.ref !== undefined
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

/**
 * Real CDP key press on a verified visible element or the currently focused element.
 */
export const pressKey = defineTool({
  name: 'press_key',
  description:
    'Dispatches one real CDP keyboard press (isTrusted=true), such as Enter, Escape, Tab, or Control+A. When selector or ref is provided, verifies and focuses that single visible element in the selected frame first; when omitted, dispatches to the currently focused element on the selected page. index is invalid without selector or ref.',
  annotations: {
    title: 'Press Key',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
  outputSchema: createToolOutputSchema({
    action: zod.literal('press_key'),
    key: zod.string(),
    selector: zod.string().optional(),
    ref: zod.string().optional(),
    index: zod.number().int().optional(),
    matchedCount: zod.number().int().optional(),
    element: ELEMENT_METADATA_SCHEMA.optional(),
    dialog: DIALOG_HINT_SCHEMA.optional(),
  }),
  schema: {
    key: zod
      .string()
      .trim()
      .min(1)
      .describe(
        'Key or shortcut chord (e.g. "Enter", "Escape", "Tab", "Backspace", "ArrowDown", "Control+A").',
      ),
    ...TARGET_LOCATOR_SCHEMA,
    ...timeoutSchema,
  },
  handler: async (request, response, context) => {
    assertNoOpenDialog(context, 'pressing a key');
    const {key, selector, ref, index: explicitIndex, timeout} = request.params;
    if (selector !== undefined && ref !== undefined) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        'Pass either selector or ref, not both.',
      );
    }
    if (
      explicitIndex !== undefined &&
      selector === undefined &&
      ref === undefined
    ) {
      throw new ToolError(
        'INVALID_ARGUMENT',
        'index requires selector or ref.',
      );
    }

    if (selector !== undefined || ref !== undefined) {
      const frame = context.getSelectedFrame();
      const {index, matchedCount, metadata, label} =
        await withVerifiedVisibleElement(
          frame,
          {selector, ref},
          explicitIndex,
          'key press',
          request.signal,
          async element => {
            const isDisabled = await element.isDisabled().catch(() => false);
            if (isDisabled) {
              throw new ToolError(
                'PRECONDITION_FAILED',
                `Matched element at index ${explicitIndex ?? 0} is disabled and cannot receive keyboard focus.`,
              );
            }
            await element.focus();
            await verifyFocus(element, explicitIndex ?? 0, 'press');
            throwIfAbortedBeforeAction(request.signal, 'key press');
            await element.press(key, {timeout});
          },
        );
      response.appendResponseLine(
        `Pressed "${key}" on ${metadata.tagName} matched by ${label} at index ${index}.`,
      );
      const dialog = appendDialogHintIfOpened(context, response);
      response.setStructuredContent({
        action: 'press_key',
        key,
        ...(selector !== undefined ? {selector} : {}),
        ...(ref !== undefined ? {ref: normalizeAriaRef(ref)} : {}),
        index,
        matchedCount,
        element: metadata,
        ...(dialog ? {dialog} : {}),
      });
      return;
    }

    throwIfAbortedBeforeAction(request.signal, 'key press');
    const page = context.getSelectedPage();
    await page.keyboard.press(key);
    response.appendResponseLine(`Pressed "${key}" on the active element.`);
    const dialog = appendDialogHintIfOpened(context, response);
    response.setStructuredContent({
      action: 'press_key',
      key,
      ...(dialog ? {dialog} : {}),
    });
  },
});

const LAST_DIALOG_SCHEMA = zod.object({
  type: zod.string(),
  message: zod.string(),
  defaultValue: zod.string(),
  handledBy: zod.enum(['auto-dismiss', 'accept', 'dismiss']),
  timestamp: zod.number(),
});

/**
 * Inspects or responds to native browser dialogs. Pages default to auto-dismiss
 * to avoid hangs; call action="intercept" before triggering a confirm/prompt
 * that must be inspected, accepted, or filled with promptText.
 */
export const handleDialog = defineTool({
  name: 'handle_dialog',
  description:
    'Manages native JavaScript dialogs (alert, confirm, prompt, beforeunload) on the selected page. Pages default to "auto-dismiss" so dialogs never hang automation. Call action="intercept" before triggering a dialog that needs accept/promptText; then inspect, accept, or dismiss it (mode resets to auto-dismiss unless keepIntercepting=true). Call action="auto_dismiss" to restore default mode and dismiss any pending dialog.',
  annotations: {
    title: 'Handle Dialog',
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
  },
  outputSchema: createToolOutputSchema({
    mode: zod.enum(['auto-dismiss', 'intercept']),
    hasDialog: zod.boolean(),
    action: zod.enum([
      'inspect',
      'accept',
      'dismiss',
      'intercept',
      'auto_dismiss',
    ]),
    type: zod.string().optional(),
    message: zod.string().optional(),
    defaultValue: zod.string().optional(),
    lastDialog: LAST_DIALOG_SCHEMA.optional(),
  }),
  schema: {
    action: zod
      .enum(['inspect', 'accept', 'dismiss', 'intercept', 'auto_dismiss'])
      .describe(
        '"inspect" reports mode, pending dialog, and lastDialog; "intercept" holds upcoming dialogs on this page; "auto_dismiss" restores auto-dismiss and closes any pending dialog; "accept"/"dismiss" responds to the pending dialog.',
      ),
    promptText: zod
      .string()
      .optional()
      .describe(
        'Optional text entered when accepting a prompt() dialog. Ignored for other actions or dialog types.',
      ),
    keepIntercepting: zod
      .boolean()
      .default(false)
      .describe(
        'When true with action="accept" or "dismiss", keep intercept mode active for subsequent dialogs instead of resetting to auto-dismiss.',
      ),
  },
  handler: async (request, response, context) => {
    const {action, promptText, keepIntercepting} = request.params;
    const currentMode = context.getDialogMode?.() ?? 'auto-dismiss';
    const pendingDialog = context.getDialog?.();
    const lastDialog = context.getLastDialog?.();

    if (action === 'intercept') {
      context.setDialogMode?.('intercept');
      response.appendResponseLine(
        'Dialog mode set to "intercept" on the selected page. Upcoming dialogs will pause for handle_dialog.',
      );
      response.setStructuredContent({
        mode: 'intercept',
        hasDialog: Boolean(pendingDialog),
        action,
        ...(pendingDialog
          ? {
              type: pendingDialog.type(),
              message: pendingDialog.message(),
              defaultValue: pendingDialog.defaultValue(),
            }
          : {}),
        ...(lastDialog ? {lastDialog} : {}),
      });
      return;
    }

    if (action === 'auto_dismiss') {
      context.setDialogMode?.('auto-dismiss');
      let dismissedType: string | undefined;
      let dismissedMessage: string | undefined;
      let dismissedDefaultValue: string | undefined;
      let updatedLastDialog = lastDialog;
      if (pendingDialog) {
        dismissedType = pendingDialog.type();
        dismissedMessage = pendingDialog.message();
        dismissedDefaultValue = pendingDialog.defaultValue();
        try {
          await pendingDialog.dismiss();
        } finally {
          context.clearDialog?.();
        }
        updatedLastDialog = {
          type: dismissedType,
          message: dismissedMessage,
          defaultValue: dismissedDefaultValue,
          handledBy: 'dismiss',
          timestamp: Date.now(),
        };
        context.recordDialogHandled?.(updatedLastDialog);
      }
      response.appendResponseLine(
        dismissedType
          ? `Dismissed pending ${dismissedType} dialog and restored auto-dismiss mode.`
          : 'Dialog mode set to "auto-dismiss" on the selected page.',
      );
      response.setStructuredContent({
        mode: 'auto-dismiss',
        hasDialog: false,
        action,
        ...(dismissedType
          ? {
              type: dismissedType,
              message: dismissedMessage,
              defaultValue: dismissedDefaultValue,
            }
          : {}),
        ...(updatedLastDialog ? {lastDialog: updatedLastDialog} : {}),
      });
      return;
    }

    if (action === 'inspect') {
      if (pendingDialog) {
        const type = pendingDialog.type();
        const message = pendingDialog.message();
        const defaultValue = pendingDialog.defaultValue();
        response.appendResponseLine(
          `Open ${type} dialog (mode=${currentMode}): "${message}"${defaultValue ? ` (default: "${defaultValue}")` : ''}.`,
        );
        response.setStructuredContent({
          mode: currentMode,
          hasDialog: true,
          action,
          type,
          message,
          defaultValue,
          ...(lastDialog ? {lastDialog} : {}),
        });
        return;
      }
      response.appendResponseLine(
        `No pending browser dialog on the selected page (mode=${currentMode})${
          lastDialog
            ? `. Last dialog: ${lastDialog.type} "${lastDialog.message}" (${lastDialog.handledBy})`
            : ''
        }.`,
      );
      response.setStructuredContent({
        mode: currentMode,
        hasDialog: false,
        action,
        ...(lastDialog ? {lastDialog} : {}),
      });
      return;
    }

    if (!pendingDialog) {
      throw new ToolError(
        'PRECONDITION_FAILED',
        `No pending browser dialog to handle on the selected page (mode=${currentMode}). Call handle_dialog(action="intercept") before triggering a dialog.`,
      );
    }

    const type = pendingDialog.type();
    const message = pendingDialog.message();
    const defaultValue = pendingDialog.defaultValue();
    try {
      if (action === 'accept') {
        await pendingDialog.accept(type === 'prompt' ? promptText : undefined);
      } else {
        await pendingDialog.dismiss();
      }
    } finally {
      context.clearDialog?.();
    }

    const handledInfo = {
      type,
      message,
      defaultValue,
      handledBy: action,
      timestamp: Date.now(),
    };
    context.recordDialogHandled?.(handledInfo);

    const nextMode = keepIntercepting ? 'intercept' : 'auto-dismiss';
    context.setDialogMode?.(nextMode);

    response.appendResponseLine(
      `${action === 'accept' ? 'Accepted' : 'Dismissed'} ${type} dialog: "${message}" (mode=${nextMode}).`,
    );
    response.setStructuredContent({
      mode: nextMode,
      hasDialog: false,
      action,
      type,
      message,
      defaultValue,
      lastDialog: handledInfo,
    });
  },
});
