/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {spawn, type ChildProcess} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {Debugger} from './third_party/index.js';

const DEFAULT_TARGET_EXE = 'chrome.exe';
const SAFE_EXE_NAME_RE = /^[a-z0-9._-]+$/i;
const HOOK_WARMUP_MS = 150;
const STOP_GRACE_MS = 500;

export interface WindowGuardHandle {
  stop(): Promise<void>;
}

export interface WindowGuardOptions {
  targetExecutablePath?: string;
  logger?: Debugger;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

export function findAutoHotkeyExecutable(
  env: NodeJS.ProcessEnv = process.env,
  existsSync: (filePath: string) => boolean = fs.existsSync,
): string | undefined {
  const candidates: string[] = [];
  if (env.JS_REVERSE_AHK_PATH) {
    candidates.push(env.JS_REVERSE_AHK_PATH);
  }

  const localAppData =
    env.LOCALAPPDATA ?? path.win32.join(os.homedir(), 'AppData', 'Local');
  const programFiles = env.ProgramFiles ?? 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';

  candidates.push(
    path.win32.join(
      localAppData,
      'Programs',
      'AutoHotkey',
      'v2',
      'AutoHotkey64.exe',
    ),
    path.win32.join(programFiles, 'AutoHotkey', 'v2', 'AutoHotkey64.exe'),
    path.win32.join(programFilesX86, 'AutoHotkey', 'v2', 'AutoHotkey64.exe'),
  );

  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function resolveTargetProcessName(
  targetExecutablePath?: string,
): string {
  if (!targetExecutablePath) {
    return DEFAULT_TARGET_EXE;
  }
  const baseName = path.win32.basename(targetExecutablePath).trim();
  if (!baseName || !SAFE_EXE_NAME_RE.test(baseName)) {
    return DEFAULT_TARGET_EXE;
  }
  return baseName.toLowerCase();
}

export function buildWindowGuardAhkScript(): string {
  return `#Requires AutoHotkey v2.0
#SingleInstance Off
#NoTrayIcon
A_MenuMaskKey := "vkE8"

global ParentPid := (A_Args.Length >= 1 && IsInteger(A_Args[1])) ? Integer(A_Args[1]) : ProcessGetParent()
global TargetExe := (A_Args.Length >= 2 && A_Args[2] != "") ? StrLower(A_Args[2]) : "chrome.exe"
global SavedWindows := []
global LastIntentionalSwitchTick := 0
global LastNonTargetWindow := 0
global HwndCurrent := DllCall("GetForegroundWindow", "Ptr")
global IsReverting := false
global PidMatchCache := Map()

if (HwndCurrent && !IsTargetProcessWindow(HwndCurrent)) {
    LastNonTargetWindow := HwndCurrent
}

EVENT_SYSTEM_FOREGROUND := 0x0003
WINEVENT_OUTOFCONTEXT := 0x0000

global WinEventCallback := CallbackCreate(OnForegroundChanged, "F", 7)
global WinEventHook := DllCall("SetWinEventHook"
    , "UInt", EVENT_SYSTEM_FOREGROUND
    , "UInt", EVENT_SYSTEM_FOREGROUND
    , "Ptr", 0
    , "Ptr", WinEventCallback
    , "UInt", 0
    , "UInt", 0
    , "UInt", WINEVENT_OUTOFCONTEXT
    , "Ptr")

OnExit(Cleanup)
SetTimer(CheckParentAlive, 1000)
SetTimer(PinTargetBottom, 400)
PinTargetBottom()

~*LButton::TrackMouseSwitch()
~*RButton::TrackMouseSwitch()
~!Tab::TrackKeyboardSwitch()
~!+Tab::TrackKeyboardSwitch()
~#Tab::TrackKeyboardSwitch()

#d:: {
    global SavedWindows, LastNonTargetWindow

    hasMinimizedSaved := false
    for hwnd in SavedWindows {
        try {
            if WinExist("ahk_id " hwnd) && (WinGetMinMax("ahk_id " hwnd) = -1) {
                hasMinimizedSaved := true
                break
            }
        }
    }

    if (hasMinimizedSaved) {
        i := SavedWindows.Length
        while (i >= 1) {
            hwnd := SavedWindows[i]
            try {
                if WinExist("ahk_id " hwnd) && (WinGetMinMax("ahk_id " hwnd) = -1) {
                    WinRestore("ahk_id " hwnd)
                    LastNonTargetWindow := hwnd
                }
            }
            i -= 1
        }
        SavedWindows := []
        PinTargetBottom(true)
        return
    }

    SavedWindows := []
    for hwnd in WinGetList() {
        try {
            if !IsNormalAppWindow(hwnd)
                continue
            if (WinGetMinMax("ahk_id " hwnd) = -1)
                continue
            if (IsTargetProcessWindow(hwnd))
                continue
            SavedWindows.Push(hwnd)
            WinMinimize("ahk_id " hwnd)
        }
    }

    activeHwnd := DllCall("GetForegroundWindow", "Ptr")
    if (activeHwnd && IsTargetProcessWindow(activeHwnd)) {
        try WinActivate("ahk_class Shell_TrayWnd")
    }
    PinTargetBottom(true)
}

CheckParentAlive() {
    global ParentPid
    if (!ParentPid || !ProcessExist(ParentPid)) {
        ExitApp()
    }
}

PinTargetBottom(force := false) {
    global TargetExe
    for hwnd in WinGetList("ahk_exe " TargetExe) {
        try {
            if !IsTargetProcessWindow(hwnd)
                continue
            if !(WinGetStyle("ahk_id " hwnd) & 0x10000000)
                continue
            if (WinGetTitle("ahk_id " hwnd) = "")
                continue
            if (WinGetMinMax("ahk_id " hwnd) = -1)
                continue
            if (!force && WinActive("ahk_id " hwnd))
                continue
            ; 1 = HWND_BOTTOM, 0x0013 = SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE
            DllCall("SetWindowPos", "Ptr", hwnd, "Ptr", 1, "Int", 0, "Int", 0, "Int", 0, "Int", 0, "UInt", 0x0013)
        }
    }
}

TrackMouseSwitch(*) {
    global LastIntentionalSwitchTick
    try {
        MouseGetPos(, , &hoverWin)
        if (!hoverWin)
            return
        if (IsTargetProcessWindow(hoverWin)) {
            LastIntentionalSwitchTick := A_TickCount
            return
        }
        cls := WinGetClass("ahk_id " hoverWin)
        if (IsSwitchUiClass(cls)) {
            LastIntentionalSwitchTick := A_TickCount
        }
    }
}

TrackKeyboardSwitch(*) {
    global LastIntentionalSwitchTick
    LastIntentionalSwitchTick := A_TickCount
}

OnForegroundChanged(hWinEventHook, event, hwnd, idObject, idChild, dwEventThread, dwmsEventTime) {
    global HwndCurrent, LastNonTargetWindow, LastIntentionalSwitchTick, IsReverting

    if (IsReverting || !hwnd || !WinExist("ahk_id " hwnd))
        return

    try {
        isTarget := IsTargetProcessWindow(hwnd)
        wasTarget := HwndCurrent ? IsTargetProcessWindow(HwndCurrent) : false

        if (isTarget) {
            if (!wasTarget && (A_TickCount - LastIntentionalSwitchTick) > 900) {
                IsReverting := true
                try {
                    DllCall("SetWindowPos", "Ptr", hwnd, "Ptr", 1, "Int", 0, "Int", 0, "Int", 0, "Int", 0, "UInt", 0x0013)
                    if (LastNonTargetWindow && WinExist("ahk_id " LastNonTargetWindow) && WinGetMinMax("ahk_id " LastNonTargetWindow) != -1) {
                        WinActivate("ahk_id " LastNonTargetWindow)
                    } else {
                        try WinActivate("ahk_class Shell_TrayWnd")
                    }
                    HwndCurrent := DllCall("GetForegroundWindow", "Ptr")
                } finally {
                    IsReverting := false
                }
                return
            }
            HwndCurrent := hwnd
            return
        }

        cls := WinGetClass("ahk_id " hwnd)
        if (!IsSwitchUiClass(cls) && cls != "Progman" && cls != "WorkerW") {
            LastNonTargetWindow := hwnd
        }
        if (wasTarget) {
            PinTargetBottom(true)
        }
        HwndCurrent := hwnd
    }
}

IsDescendantOfParent(pid, rootPid) {
    global PidMatchCache
    if (!pid || !rootPid)
        return false
    if (pid = rootPid)
        return true

    now := A_TickCount
    if (PidMatchCache.Has(pid)) {
        entry := PidMatchCache[pid]
        if ((now - entry.tick) <= 2000)
            return entry.matched
    }

    matched := false
    current := pid
    loop 8 {
        try {
            parent := ProcessGetParent(current)
        } catch {
            matched := false
            break
        }
        if (!parent || parent = current) {
            matched := false
            break
        }
        if (parent = rootPid) {
            matched := true
            break
        }
        current := parent
    }

    if (PidMatchCache.Count > 256)
        PidMatchCache.Clear()
    PidMatchCache[pid] := {matched: matched, tick: now}
    return matched
}

IsTargetProcessWindow(hWnd) {
    global TargetExe, ParentPid
    try {
        if (StrLower(WinGetProcessName("ahk_id " hWnd)) != TargetExe)
            return false
        pid := WinGetPID("ahk_id " hWnd)
        return IsDescendantOfParent(pid, ParentPid)
    } catch {
        return false
    }
}

IsSwitchUiClass(cls) {
    return cls = "Shell_TrayWnd"
        || cls = "Shell_SecondaryTrayWnd"
        || cls = "TaskListThumbnailWnd"
        || cls = "XamlExplorerHostIslandWindow"
        || cls = "MultitaskingViewFrame"
        || cls = "ForegroundStaging"
        || cls = "Windows.UI.Core.CoreWindow"
}

IsNormalAppWindow(hWnd) {
    static GA_ROOTOWNER := 3
    static WS_VISIBLE := 0x10000000
    static WS_EX_TOOLWINDOW := 0x80
    static WS_EX_APPWINDOW := 0x40000
    static DWMWA_CLOAKED := 14

    if !(WinGetStyle("ahk_id " hWnd) & WS_VISIBLE)
        return false

    cls := WinGetClass("ahk_id " hWnd)
    if (cls = "Progman" || cls = "WorkerW" || cls = "Shell_TrayWnd" || cls = "Shell_SecondaryTrayWnd")
        return false

    if (WinGetTitle("ahk_id " hWnd) = "")
        return false

    hOwner := DllCall("GetAncestor", "Ptr", hWnd, "UInt", GA_ROOTOWNER, "Ptr")
    hPopup := DllCall("GetLastActivePopup", "Ptr", hOwner, "Ptr")
    if (hOwner = hWnd && hPopup != hWnd)
        return false

    exStyle := WinGetExStyle("ahk_id " hWnd)
    if (exStyle & WS_EX_TOOLWINDOW) && !(exStyle & WS_EX_APPWINDOW)
        return false

    cloaked := 0
    hr := DllCall("DwmApi\\DwmGetWindowAttribute", "Ptr", hWnd, "UInt", DWMWA_CLOAKED, "UInt*", &cloaked, "UInt", 4)
    if (hr = 0 && cloaked)
        return false

    return true
}

Cleanup(ExitReason, ExitCode) {
    global WinEventHook, WinEventCallback
    if (WinEventHook)
        DllCall("UnhookWinEvent", "Ptr", WinEventHook)
    if (WinEventCallback)
        CallbackFree(WinEventCallback)
    try {
        SplitPath(A_ScriptFullPath, , &scriptDir)
        if (scriptDir != "" && InStr(scriptDir, "js-reverse-guard-")) {
            DirDelete(scriptDir, true)
        }
    }
}
`;
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function waitForProcessExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<void> {
  if (child.exitCode !== null || child.killed) {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('exit', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    child.once('exit', done);
  });
}

export async function startWindowGuard(
  options: WindowGuardOptions = {},
): Promise<WindowGuardHandle | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') {
    return undefined;
  }

  const ahkExe = findAutoHotkeyExecutable(options.env);
  if (!ahkExe) {
    options.logger?.(
      'pinBottom enabled, but AutoHotkey v2 (AutoHotkey64.exe) was not found; skipping window guard.',
    );
    return undefined;
  }

  const targetExe = resolveTargetProcessName(options.targetExecutablePath);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'js-reverse-guard-'));
  const scriptPath = path.join(tempDir, 'pin-bottom.ahk');
  fs.writeFileSync(scriptPath, buildWindowGuardAhkScript(), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const child = spawn(ahkExe, [scriptPath, String(process.pid), targetExe], {
    stdio: 'ignore',
    windowsHide: true,
    detached: false,
  });

  let stopped = false;
  const cleanupDir = () => {
    try {
      fs.rmSync(tempDir, {recursive: true, force: true});
    } catch {
      // Ignore transient file lock cleanup errors on Windows.
    }
  };

  child.once('error', error => {
    options.logger?.('Window guard process error', error);
    cleanupDir();
  });

  // Give SetWinEventHook a brief moment to register before Chrome spawns.
  await delay(HOOK_WARMUP_MS);
  if (child.exitCode !== null) {
    options.logger?.(
      `Window guard exited prematurely with code ${child.exitCode}`,
    );
    cleanupDir();
    return undefined;
  }

  options.logger?.(
    `Started AutoHotkey window guard for ${targetExe} (parentPid=${process.pid}, pid=${child.pid ?? 'unknown'})`,
  );

  return {
    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      try {
        if (child.exitCode === null) {
          child.kill();
          await waitForProcessExit(child, STOP_GRACE_MS);
        }
      } catch (error) {
        options.logger?.('Failed to terminate window guard cleanly', error);
      } finally {
        cleanupDir();
      }
    },
  };
}
