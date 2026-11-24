/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {test} from 'node:test';

import {ToolError} from '../../src/ToolError.js';
import {
  clickElement,
  fillElement,
  handleDialog,
  selectOption,
} from '../../src/tools/interaction.js';
import {navigatePage} from '../../src/tools/pages.js';
import {evaluateScript} from '../../src/tools/script.js';
import {takeSnapshot} from '../../src/tools/snapshot.js';
import {waitFor} from '../../src/tools/wait.js';

function createResponse() {
  const lines: string[] = [];
  let structured: Record<string, unknown> = {};
  return {
    lines,
    getStructured: () => structured,
    appendResponseLine(line: string) {
      lines.push(line);
    },
    setStructuredContent(value: Record<string, unknown>) {
      structured = value;
    },
    setIncludePages() {
      return undefined;
    },
  };
}

test('take_snapshot captures scoped ARIA snapshot and truncates cleanly', async () => {
  const res = createResponse();
  let capturedSelector = '';
  let capturedOpts: Record<string, unknown> = {};

  await takeSnapshot.handler(
    {
      params: {
        selector: 'main',
        depth: 3,
        boxes: false,
        maxChars: 500,
      },
    },
    res as never,
    {
      getDialog: () => undefined,
      getSelectedPage: () => ({
        url: () => 'https://example.test/form',
        mainFrame: () => ({}),
      }),
      getSelectedFrame: () => ({
        locator: (sel: string) => {
          capturedSelector = sel;
          return {
            count: async () => 2,
            nth: (idx: number) => {
              assert.equal(idx, 0);
              return {
                ariaSnapshot: async (opts: Record<string, unknown>) => {
                  capturedOpts = opts;
                  return Array.from(
                    {length: 30},
                    (_, i) => `- button "Item ${i}" [ref=e${i}]`,
                  ).join('\n');
                },
              };
            },
          };
        },
      }),
    } as never,
  );

  assert.equal(capturedSelector, 'css=main');
  assert.deepEqual(capturedOpts, {mode: 'ai', depth: 3});
  assert.equal(res.getStructured().truncated, true);
  assert.match(res.lines.join('\n'), /matched 2 elements; showing index 0/);
  assert.match(res.lines.join('\n'), /```yaml/);
});

test('take_snapshot fails fast when an open browser dialog blocks the page', async () => {
  await assert.rejects(
    takeSnapshot.handler(
      {params: {boxes: false, maxChars: 12000}},
      createResponse() as never,
      {
        getDialog: () => ({
          type: () => 'confirm',
          message: () => 'Confirm submit?',
        }),
      } as never,
    ),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === 'PRECONDITION_FAILED' &&
      error.message.includes('handle_dialog'),
  );
});

test('click_element resolves aria-ref targets and reports opened dialog', async () => {
  const res = createResponse();
  let usedLocator = '';
  let clicked = false;
  const element = {
    isVisible: async () => true,
    evaluate: async () => ({
      tagName: 'button',
      id: 'submit',
      role: 'button',
      text: 'Submit',
      ariaLabel: null,
    }),
    click: async () => {
      clicked = true;
    },
    dispose: async () => undefined,
  };

  let dialogOpen = false;
  await clickElement.handler(
    {
      params: {
        confirm: true,
        ref: 'e12',
        button: 'left',
        timeout: undefined,
      },
    },
    res as never,
    {
      getDialog: () =>
        dialogOpen
          ? {type: () => 'confirm', message: () => 'Are you sure?'}
          : undefined,
      getSelectedFrame: () => ({
        locator: (sel: string) => {
          usedLocator = sel;
          return {
            elementHandles: async () => [element],
          };
        },
      }),
    } as never,
  );

  assert.equal(usedLocator, 'aria-ref=e12');
  assert.equal(clicked, true);
  assert.equal(dialogOpen, false);

  dialogOpen = true;
  const res2 = createResponse();
  await clickElement.handler(
    {
      params: {
        confirm: true,
        ref: 'aria-ref=e12',
        button: 'left',
        timeout: undefined,
      },
    },
    res2 as never,
    {
      getDialog: () =>
        res2.lines.length > 0
          ? {type: () => 'confirm', message: () => 'Are you sure?'}
          : undefined,
      getSelectedFrame: () => ({
        locator: () => ({elementHandles: async () => [element]}),
      }),
    } as never,
  );
  assert.match(res2.lines.join('\n'), /Call handle_dialog/);
});

test('fill_element requires confirm, rejects <select>, and fills text inputs', async () => {
  await assert.rejects(
    fillElement.handler(
      {
        params: {
          confirm: false,
          selector: 'input',
          value: 'x',
          pressEnter: false,
          timeout: undefined,
        },
      },
      createResponse() as never,
      {} as never,
    ),
    (error: unknown) =>
      error instanceof ToolError && error.code === 'CONFIRMATION_REQUIRED',
  );

  const selectHandle = {
    isVisible: async () => true,
    evaluate: async () => ({
      tagName: 'select',
      id: 'type',
      role: null,
      text: '',
      ariaLabel: null,
    }),
    dispose: async () => undefined,
  };
  await assert.rejects(
    fillElement.handler(
      {
        params: {
          confirm: true,
          selector: '#type',
          value: 'NS',
          pressEnter: false,
          timeout: undefined,
        },
      },
      createResponse() as never,
      {
        getDialog: () => undefined,
        getSelectedFrame: () => ({
          locator: () => ({elementHandles: async () => [selectHandle]}),
        }),
      } as never,
    ),
    (error: unknown) =>
      error instanceof ToolError &&
      error.code === 'PRECONDITION_FAILED' &&
      error.message.includes('select_option'),
  );

  let filledWith = '';
  let pressedKey = '';
  const inputHandle = {
    isVisible: async () => true,
    evaluate: async () => ({
      tagName: 'input',
      id: 'email',
      role: 'textbox',
      text: '',
      ariaLabel: 'Email',
    }),
    fill: async (val: string) => {
      filledWith = val;
    },
    press: async (key: string) => {
      pressedKey = key;
    },
    dispose: async () => undefined,
  };
  const res = createResponse();
  await fillElement.handler(
    {
      params: {
        confirm: true,
        selector: '#email',
        value: 'a@b.test',
        pressEnter: true,
        timeout: undefined,
      },
    },
    res as never,
    {
      getDialog: () => undefined,
      getSelectedFrame: () => ({
        locator: () => ({elementHandles: async () => [inputHandle]}),
      }),
    } as never,
  );
  assert.equal(filledWith, 'a@b.test');
  assert.equal(pressedKey, 'Enter');
  assert.equal(res.getStructured().action, 'fill');
});

test('select_option validates <select> element and matchBy options', async () => {
  let receivedArgs: unknown;
  const selectHandle = {
    isVisible: async () => true,
    evaluate: async () => ({
      tagName: 'select',
      id: 'type',
      role: 'combobox',
      text: '',
      ariaLabel: null,
    }),
    selectOption: async (values: unknown) => {
      receivedArgs = values;
      return ['NS'];
    },
    dispose: async () => undefined,
  };
  const res = createResponse();
  await selectOption.handler(
    {
      params: {
        confirm: true,
        ref: 'e5',
        values: 'NS',
        matchBy: 'label',
        timeout: undefined,
      },
    },
    res as never,
    {
      getDialog: () => undefined,
      getSelectedFrame: () => ({
        locator: () => ({elementHandles: async () => [selectHandle]}),
      }),
    } as never,
  );

  assert.deepEqual(receivedArgs, [{label: 'NS'}]);
  assert.deepEqual(res.getStructured().selectedValues, ['NS']);
});

test('handle_dialog supports inspect, accept, and dismiss', async () => {
  const inspectEmpty = createResponse();
  await handleDialog.handler(
    {params: {action: 'inspect'}},
    inspectEmpty as never,
    {getDialog: () => undefined} as never,
  );
  assert.equal(inspectEmpty.getStructured().hasDialog, false);

  await assert.rejects(
    handleDialog.handler(
      {params: {action: 'accept'}},
      createResponse() as never,
      {getDialog: () => undefined} as never,
    ),
    (error: unknown) =>
      error instanceof ToolError && error.code === 'PRECONDITION_FAILED',
  );

  let acceptedPrompt: string | undefined;
  let cleared = 0;
  const fakeDialog = {
    type: () => 'prompt',
    message: () => 'Enter code',
    defaultValue: () => '123',
    accept: async (text?: string) => {
      acceptedPrompt = text;
    },
    dismiss: async () => undefined,
  };
  const inspectRes = createResponse();
  await handleDialog.handler(
    {params: {action: 'inspect'}},
    inspectRes as never,
    {getDialog: () => fakeDialog} as never,
  );
  assert.equal(inspectRes.getStructured().hasDialog, true);

  const acceptRes = createResponse();
  await handleDialog.handler(
    {params: {action: 'accept', promptText: '999'}},
    acceptRes as never,
    {
      getDialog: () => fakeDialog,
      clearDialog: () => {
        cleared++;
      },
    } as never,
  );
  assert.equal(acceptedPrompt, '999');
  assert.equal(cleared, 1);
  assert.equal(acceptRes.getStructured().hasDialog, false);
});

test('wait_for waits on URL/loadState/selector/text and rejects empty conditions', async () => {
  await assert.rejects(
    waitFor.handler(
      {params: {state: 'visible', timeout: undefined}},
      createResponse() as never,
      {
        getDialog: () => undefined,
        debuggerContext: {isEnabled: () => false},
      } as never,
    ),
    (error: unknown) =>
      error instanceof ToolError && error.code === 'INVALID_ARGUMENT',
  );

  let checks = 0;
  let selectorState = '';
  const res = createResponse();
  await waitFor.handler(
    {
      params: {
        urlIncludes: '/done',
        selector: '#ok',
        state: 'visible',
        loadState: 'load',
        timeout: 2000,
      },
    },
    res as never,
    {
      getDialog: () => undefined,
      debuggerContext: {isEnabled: () => false, isPaused: () => false},
      getSelectedPage: () => ({
        url: () =>
          ++checks >= 2
            ? 'https://example.test/done'
            : 'https://example.test/init',
        waitForLoadState: async () => undefined,
        frames: () => [],
      }),
      getSelectedFrame: () => ({
        locator: () => ({
          first: () => ({
            waitFor: async (opts: {state: string}) => {
              selectorState = opts.state;
            },
          }),
        }),
      }),
    } as never,
  );

  assert.equal(selectorState, 'visible');
  assert.equal(res.getStructured().url, 'https://example.test/done');
});

test('evaluate_script enforces explicit short timeout via termination', async () => {
  let terminated = 0;
  await assert.rejects(
    evaluateScript.handler(
      {
        params: {
          confirm: true,
          function: 'async () => new Promise(() => {})',
          mainWorld: true,
          confirmOverwrite: false,
          timeout: 25,
        },
      },
      createResponse() as never,
      {
        getDialog: () => undefined,
        debuggerContext: {
          isEnabled: () => true,
          isPaused: () => false,
          terminateExecution: async () => {
            terminated++;
          },
        },
        getSelectedFrame: () => ({
          evaluate: () => new Promise(() => undefined),
        }),
      } as never,
    ),
    (error: unknown) => error instanceof ToolError && error.code === 'TIMEOUT',
  );
  assert.equal(terminated, 1);
});

test('navigate_page forwards waitUntil and reports redirect final URL', async () => {
  const res = createResponse();
  let passedWaitUntil = '';
  await navigatePage.handler(
    {
      params: {
        type: 'url',
        url: 'https://example.test/login',
        waitUntil: 'networkidle',
        timeout: undefined,
      },
    },
    res as never,
    {
      getSelectedPage: () => ({
        goto: async (_url: string, opts: {waitUntil: string}) => {
          passedWaitUntil = opts.waitUntil;
          return null;
        },
        url: () => 'https://example.test/home',
      }),
      debuggerContext: {
        isEnabled: () => false,
        isPaused: () => false,
      },
    } as never,
  );

  assert.equal(passedWaitUntil, 'networkidle');
  assert.match(
    res.lines.join('\n'),
    /final URL: https:\/\/example\.test\/home/,
  );
});
