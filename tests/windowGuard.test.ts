/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {
  buildWindowGuardAhkScript,
  findAutoHotkeyExecutable,
  resolveTargetProcessName,
  startWindowGuard,
} from '../src/windowGuard.js';

test('findAutoHotkeyExecutable prefers explicit env override when present', () => {
  const custom = 'D:\\Tools\\AutoHotkey64.exe';
  const found = findAutoHotkeyExecutable(
    {
      JS_REVERSE_AHK_PATH: custom,
      LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    },
    filePath => filePath === custom,
  );
  assert.equal(found, custom);
});

test('findAutoHotkeyExecutable resolves user-scope winget install path', () => {
  const expected =
    'C:\\Users\\demo\\AppData\\Local\\Programs\\AutoHotkey\\v2\\AutoHotkey64.exe';
  const found = findAutoHotkeyExecutable(
    {LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local'},
    filePath => filePath === expected,
  );
  assert.equal(found, expected);
});

test('findAutoHotkeyExecutable returns undefined when missing', () => {
  const found = findAutoHotkeyExecutable(
    {LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local'},
    () => false,
  );
  assert.equal(found, undefined);
});

test('resolveTargetProcessName defaults to chrome.exe and extracts executable basename', () => {
  assert.equal(resolveTargetProcessName(), 'chrome.exe');
  assert.equal(
    resolveTargetProcessName('C:\\Cloak\\bin\\CloakBrowser.exe'),
    'cloakbrowser.exe',
  );
  assert.equal(resolveTargetProcessName('invalid name;rm'), 'chrome.exe');
});

test('buildWindowGuardAhkScript includes Win+D override, cloak filter, and focus guard', () => {
  const script = buildWindowGuardAhkScript();
  assert.match(script, /#Requires AutoHotkey v2\.0/);
  assert.match(script, /A_MenuMaskKey := "vkE8"/);
  assert.match(script, /EVENT_SYSTEM_FOREGROUND := 0x0003/);
  assert.match(script, /DWMWA_CLOAKED := 14/);
  assert.match(script, /#d::/);
  assert.match(script, /ProcessExist\(ParentPid\)/);
  assert.match(script, /ProcessGetParent\(current\)/);
  assert.match(script, /IsDescendantOfParent\(pid, ParentPid\)/);
  assert.match(script, /DirDelete\(scriptDir, true\)/);
});

test('buildWindowGuardAhkScript passes AutoHotkey v2 syntax validation when installed', t => {
  const ahkExe =
    process.platform === 'win32' ? findAutoHotkeyExecutable() : undefined;
  if (!ahkExe) {
    t.skip('AutoHotkey v2 executable not available');
    return;
  }

  const tempDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'js-reverse-ahk-test-'),
  );
  const scriptPath = path.join(tempDir, 'pin-bottom.ahk');
  try {
    fs.writeFileSync(scriptPath, buildWindowGuardAhkScript(), 'utf8');
    const result = spawnSync(
      ahkExe,
      ['/validate', '/ErrorStdOut=UTF-8', scriptPath],
      {encoding: 'utf8'},
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    fs.rmSync(tempDir, {recursive: true, force: true});
  }
});

test('startWindowGuard is a no-op outside win32', async () => {
  const guard = await startWindowGuard({platform: 'linux'});
  assert.equal(guard, undefined);
});
