/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {readResponseBodyPreview} from '../../src/domains/network/networkCodec.js';
import {runAbortableOperation} from '../../src/ToolCallRunner.js';
import {
  clickElement,
  fillElement,
  handleDialog,
  pressKey,
  selectOption,
} from '../../src/tools/interaction.js';
import {ALL_TOOLS} from '../../src/tools/registry.js';
import {takeSnapshot} from '../../src/tools/snapshot.js';
import type {
  DialogInterceptMode,
  LastDialogInfo,
} from '../../src/tools/ToolDefinition.js';
import {waitFor} from '../../src/tools/wait.js';

function createResponse() {
  const lines: string[] = [];
  let structured: Record<string, unknown> | undefined;
  return {
    lines,
    get structured() {
      return structured;
    },
    appendResponseLine(value: string) {
      lines.push(value);
    },
    setStructuredContent(value: Record<string, unknown>) {
      structured = value;
    },
  };
}

function createDialogMock(type: string, message: string, defaultValue = '') {
  let acceptedWith: string | undefined;
  let acceptCalls = 0;
  let dismissCalls = 0;
  return {
    dialog: {
      type: () => type,
      message: () => message,
      defaultValue: () => defaultValue,
      accept: async (text?: string) => {
        acceptCalls++;
        acceptedWith = text;
      },
      dismiss: async () => {
        dismissCalls++;
      },
    },
    get acceptedWith() {
      return acceptedWith;
    },
    get acceptCalls() {
      return acceptCalls;
    },
    get dismissCalls() {
      return dismissCalls;
    },
  };
}

test('ALL_TOOLS registers 43 tools including hybrid automation additions', () => {
  const names = new Set(ALL_TOOLS.map(tool => tool.name));
  assert.equal(ALL_TOOLS.length, 43);
  for (const name of [
    'take_snapshot',
    'select_option',
    'wait_for',
    'handle_dialog',
    'set_breakpoint',
    'add_init_script',
    'list_cookies',
    'emulate_device',
    'set_blocked_urls',
    'press_key',
  ]) {
    assert.ok(names.has(name), `expected tool ${name} to be registered`);
  }
  assert.equal(names.has('list_console_messages'), false);
});

test('runAbortableOperation invokes onDrainTimeout when stuck operation does not settle', async () => {
  let drainTimedOut = false;
  const never = new Promise<string>(() => undefined);

  await assert.rejects(
    runAbortableOperation(() => never, {
      timeoutMs: 25,
      timeoutMessage: 'timed out waiting',
      drainTimeoutMs: 25,
      onDrainTimeout: () => {
        drainTimedOut = true;
      },
    }),
    /timed out waiting/,
  );
  assert.equal(drainTimedOut, true);
});

test('take_snapshot captures ARIA snapshot and truncates when exceeding maxChars', async () => {
  const response = createResponse();
  const longYaml = Array.from(
    {length: 60},
    (_, idx) => `- button "Action ${idx}" [ref=e${idx}]`,
  ).join('\n');

  await takeSnapshot.handler(
    {
      params: {
        boxes: false,
        maxChars: 500,
      },
    },
    response as never,
    {
      getSelectedPage: () => ({
        url: () => 'https://example.com',
        mainFrame: () => mainFrame,
        ariaSnapshot: async () => longYaml,
      }),
      getSelectedFrame: () => mainFrame,
    } as never,
  );

  assert.equal(response.structured?.truncated, true);
  assert.equal(response.structured?.url, 'https://example.com');
  assert.ok(
    String(response.structured?.snapshot).length <= 500,
    'snapshot must respect maxChars',
  );
});

const mainFrame = {name: () => ''};

test('click_element, fill_element, and press_key support ref and reject selector+ref conflict', async () => {
  let queriedSelector = '';
  let clicked = 0;
  let filled = '';
  let pressed = '';
  const fakeElement = {
    isVisible: async () => true,
    isEditable: async () => true,
    isDisabled: async () => false,
    focus: async () => undefined,
    evaluate: async (
      fn: (node: unknown, mode?: string) => unknown,
      arg?: string,
    ) => {
      if (arg === 'fill' || arg === 'press' || arg === 'append') {
        return true;
      }
      const fnText = fn.toString();
      if (fnText.includes('innerText') || fnText.includes('node.value')) {
        return filled;
      }
      return {
        tagName: 'input',
        id: 'name',
        role: 'textbox',
        text: '',
        ariaLabel: 'Name',
      };
    },
    click: async () => {
      clicked++;
    },
    fill: async (val: string) => {
      filled = val;
    },
    press: async (key: string) => {
      pressed = key;
    },
    dispose: async () => undefined,
  };
  const fakeFrame = {
    locator: (query: string) => {
      queriedSelector = query;
      return {elementHandles: async () => [fakeElement]};
    },
  };
  const ctx = {
    getSelectedFrame: () => fakeFrame,
    getSelectedPage: () => ({
      keyboard: {type: async () => undefined, press: async () => undefined},
    }),
  };

  await clickElement.handler(
    {params: {ref: 'e12', button: 'left', timeout: undefined}},
    createResponse() as never,
    ctx as never,
  );
  assert.equal(queriedSelector, 'aria-ref=e12');
  assert.equal(clicked, 1);

  await fillElement.handler(
    {
      params: {
        ref: 'aria-ref=e15',
        value: 'hello',
        clear: true,
        timeout: undefined,
      },
    },
    createResponse() as never,
    ctx as never,
  );
  assert.equal(queriedSelector, 'aria-ref=e15');
  assert.equal(filled, 'hello');

  await pressKey.handler(
    {params: {ref: 'e15', key: 'Enter', timeout: undefined}},
    createResponse() as never,
    ctx as never,
  );
  assert.equal(pressed, 'Enter');

  await assert.rejects(
    clickElement.handler(
      {
        params: {
          selector: '#a',
          ref: 'e1',
          button: 'left',
          timeout: undefined,
        },
      },
      createResponse() as never,
      ctx as never,
    ),
    {code: 'INVALID_ARGUMENT'},
  );
});

test('select_option selects by value/label/index and rejects non-select elements', async () => {
  let received: unknown;
  let tagName = 'select';
  const fakeElement = {
    isVisible: async () => true,
    evaluate: async () => ({
      tagName,
      id: 'country',
      role: 'combobox',
      text: 'US',
      ariaLabel: null,
    }),
    selectOption: async (arg: unknown) => {
      received = arg;
      return ['us'];
    },
    dispose: async () => undefined,
  };
  const ctx = {
    getSelectedFrame: () => ({
      locator: () => ({elementHandles: async () => [fakeElement]}),
    }),
  };

  const response = createResponse();
  await selectOption.handler(
    {
      params: {
        ref: 'e9',
        values: '1',
        matchBy: 'index',
        timeout: undefined,
      },
    },
    response as never,
    ctx as never,
  );
  assert.deepEqual(received, [{index: 1}]);
  assert.deepEqual(response.structured?.selectedValues, ['us']);

  tagName = 'div';
  await assert.rejects(
    selectOption.handler(
      {
        params: {
          selector: '#not-select',
          values: 'us',
          matchBy: 'auto',
          timeout: undefined,
        },
      },
      createResponse() as never,
      ctx as never,
    ),
    {code: 'PRECONDITION_FAILED'},
  );
});

test('wait_for rejects empty conditions and waits for URL substring match', async () => {
  await assert.rejects(
    waitFor.handler(
      {params: {state: 'visible', timeout: 500}},
      createResponse() as never,
      {
        debuggerContext: {isEnabled: () => false, isPaused: () => false},
        getSelectedPage: () => ({url: () => 'https://example.com'}),
        getSelectedFrame: () => ({}),
      } as never,
    ),
    {code: 'INVALID_ARGUMENT'},
  );

  let url = 'https://example.com/start';
  setTimeout(() => {
    url = 'https://example.com/done';
  }, 20);
  const response = createResponse();
  await waitFor.handler(
    {params: {urlIncludes: '/done', state: 'visible', timeout: 1000}},
    response as never,
    {
      debuggerContext: {isEnabled: () => false, isPaused: () => false},
      getSelectedPage: () => ({url: () => url}),
      getSelectedFrame: () => ({}),
    } as never,
  );
  assert.equal(response.structured?.url, 'https://example.com/done');
});

test('handle_dialog supports intercept mode, prompt acceptance, and auto_dismiss reset', async () => {
  let mode: DialogInterceptMode = 'auto-dismiss';
  let pending: ReturnType<typeof createDialogMock> | undefined;
  let lastDialog: LastDialogInfo | undefined;

  const ctx = {
    getDialog: () => pending?.dialog,
    getDialogMode: () => mode,
    setDialogMode: (next: DialogInterceptMode) => {
      mode = next;
    },
    getLastDialog: () => lastDialog,
    clearDialog: () => {
      pending = undefined;
    },
    recordDialogHandled: (info: LastDialogInfo) => {
      lastDialog = info;
    },
  };

  await handleDialog.handler(
    {params: {action: 'intercept', keepIntercepting: false}},
    createResponse() as never,
    ctx as never,
  );
  assert.equal(mode, 'intercept');

  const promptMock = createDialogMock('prompt', 'Enter code', '0000');
  pending = promptMock;

  const inspectRes = createResponse();
  await handleDialog.handler(
    {params: {action: 'inspect', keepIntercepting: false}},
    inspectRes as never,
    ctx as never,
  );
  assert.equal(inspectRes.structured?.hasDialog, true);
  assert.equal(inspectRes.structured?.type, 'prompt');

  const acceptRes = createResponse();
  await handleDialog.handler(
    {
      params: {
        action: 'accept',
        promptText: '1234',
        keepIntercepting: false,
      },
    },
    acceptRes as never,
    ctx as never,
  );
  assert.equal(promptMock.acceptCalls, 1);
  assert.equal(promptMock.acceptedWith, '1234');
  assert.equal(mode, 'auto-dismiss');
  assert.equal(lastDialog?.handledBy, 'accept');

  const confirmMock = createDialogMock('confirm', 'Continue?');
  pending = confirmMock;
  await handleDialog.handler(
    {params: {action: 'auto_dismiss', keepIntercepting: false}},
    createResponse() as never,
    ctx as never,
  );
  assert.equal(confirmMock.dismissCalls, 1);
  assert.equal(pending, undefined);
  assert.equal(mode, 'auto-dismiss');
});

test('networkCodec preserves raw JSON literals when served with text/html', async () => {
  const raw = '{\n  "id": 9007199254740993,\n  "ok": true\n}';
  const preview = await readResponseBodyPreview(
    {
      url: () => 'https://example.com/api',
      headers: () => ({'content-type': 'text/html; charset=utf-8'}),
      body: async () => Buffer.from(raw),
    } as never,
    1024,
  );
  assert.equal(preview.text, raw);
});
