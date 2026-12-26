const {
  app,
  BrowserWindow,
  desktopCapturer,
  globalShortcut,
  ipcMain,
  screen,
  session,
} = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

function getCliArgValue(prefix) {
  const match = process.argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
}

const CLI_APP_ARG = getCliArgValue('--app=');
const CLI_DEV = process.argv.includes('--dev');
const CLI_WORKER = process.argv.includes('--worker');
const CLI_LIVE_EXEC = process.argv.includes('--live-exec');
const CLI_TWIN_DEMO = process.argv.includes('--twin-demo');

const APP_MODE =
  (CLI_APP_ARG || process.env.ECHOFORM_APP || 'capture').toLowerCase() ===
  'workforce'
    ? 'workforce'
    : 'capture';
const IS_DEV =
  CLI_DEV || process.env.ECHOFORM_DEV === '1' || process.env.CLONER_DEV === '1';
const WORKER_MODE =
  CLI_WORKER ||
  process.env.ECHOFORM_WORKER === '1' ||
  APP_MODE === 'workforce';
const WORKER_POLL_MS = 1500;
const SERVER_PORT = Number(
  process.env.ECHOFORM_PORT || process.env.CLONER_PORT || 4100
);
const DEV_URL =
  process.env.ECHOFORM_DEV_URL ||
  process.env.CLONER_DEV_URL ||
  'http://localhost:5173';
const PROD_URL = `http://127.0.0.1:${SERVER_PORT}`;
const BASE_URL = (IS_DEV ? DEV_URL : PROD_URL).replace(/\/$/, '');
const WORKER_ID = `echoform-desktop-${os.hostname()}`;

function isAllowedEchoformUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  try {
    const parsed = new URL(targetUrl);
    const allowed = new URL(BASE_URL);
    return parsed.origin === allowed.origin;
  } catch {
    return targetUrl.startsWith(BASE_URL);
  }
}

const DEFAULT_SENSITIVE_BLOCKLIST = [
  '1Password',
  'KeePass',
  'Bitwarden',
  'CyberArk',
  'Keychain Access',
  'Private Banking VIP',
];

let mainWindow = null;
let overlayWindow = null;
let overlayReady = false;
let serverProcess = null;
let isMiniMode = false;
let normalBounds = null;
let sensitiveWindowBlocklist = [...DEFAULT_SENSITIVE_BLOCKLIST];
let workerPollTimer = null;
let workerPollInFlight = false;
let liveDesktopExecution =
  CLI_LIVE_EXEC || process.env.ECHOFORM_DESKTOP_EXECUTE === '1';
let overlayMode = 'act';
let overlayActionSpeed = 'fast';

function matchSensitiveBlocklist(appName, windowTitle) {
  const haystack = `${appName || ''} ${windowTitle || ''}`.toLowerCase();
  if (!haystack.trim()) return null;
  for (const pattern of sensitiveWindowBlocklist) {
    const p = String(pattern || '').trim();
    if (p && haystack.includes(p.toLowerCase())) {
      return p;
    }
  }
  return null;
}

function annotateWindowPrivacy(info) {
  if (!info) return null;
  const matched = matchSensitiveBlocklist(info.appName, info.windowTitle);
  return {
    ...info,
    isSensitiveWindow: Boolean(matched),
    matchedBlocklistRule: matched,
  };
}

function execFileAsync(command, args, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

/**
 * Lightweight cross-platform OS active window detector with Privacy Guard blocklist.
 * Enables Echoform Capture to detect context switches across native apps
 * (e.g. Outlook -> CoreBank terminal -> Excel) while flagging/pausing on sensitive windows.
 */
async function getActiveWindowInfo() {
  const platform = process.platform;
  const timestamp = Date.now();

  try {
    if (platform === 'darwin') {
      const script = [
        'tell application "System Events"',
        '  set frontApp to first application process whose frontmost is true',
        '  set appName to name of frontApp',
        '  set winTitle to ""',
        '  try',
        '    set winTitle to name of front window of frontApp',
        '  end try',
        '  return appName & "|||" & winTitle',
        'end tell',
      ].join('\n');
      const output = await execFileAsync('osascript', ['-e', script]);
      const [appName = '', windowTitle = ''] = output.split('|||');
      if (appName) {
        return annotateWindowPrivacy({
          appName: appName.trim(),
          windowTitle: windowTitle.trim(),
          platform,
          timestamp,
        });
      }
      return null;
    }

    if (platform === 'linux') {
      try {
        const winId = await execFileAsync('xdotool', ['getactivewindow']);
        const windowTitle = await execFileAsync('xdotool', [
          'getwindowname',
          winId,
        ]);
        let appName = '';
        try {
          const pid = await execFileAsync('xdotool', ['getwindowpid', winId]);
          if (pid) {
            appName = await execFileAsync('ps', ['-p', pid, '-o', 'comm=']);
          }
        } catch {
          appName = windowTitle.split(' - ').pop() || 'Desktop App';
        }
        return annotateWindowPrivacy({
          appName: appName.trim() || 'Desktop App',
          windowTitle: windowTitle.trim(),
          platform,
          timestamp,
        });
      } catch {
        const list = await execFileAsync('wmctrl', ['-lp']);
        const firstLine = list.split('\n').find(Boolean);
        if (firstLine) {
          const parts = firstLine.trim().split(/\s+/);
          const windowTitle = parts.slice(4).join(' ');
          return annotateWindowPrivacy({
            appName: windowTitle.split(' - ').pop() || 'Desktop App',
            windowTitle,
            platform,
            timestamp,
          });
        }
        return null;
      }
    }

    if (platform === 'win32') {
      const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class Win32Focus {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
}
"@
$hwnd = [Win32Focus]::GetForegroundWindow()
$sb = New-Object System.Text.StringBuilder 512
[void][Win32Focus]::GetWindowText($hwnd, $sb, $sb.Capacity)
$pidOut = 0
[void][Win32Focus]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
$proc = Get-Process -Id $pidOut -ErrorAction SilentlyContinue
$procName = if ($proc -and $proc.ProcessName) { $proc.ProcessName } else { "" }
$uiControl = ""
try {
  Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
  $el = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($null -ne $el -and $el.Current.Name) {
    $uiControl = [string]$el.Current.Name
  }
} catch {
  $uiControl = ""
}
Write-Output ("{0}|||{1}|||{2}" -f $procName, $sb.ToString(), $uiControl)
`;
      const output = await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        psScript,
      ]);
      const [processName = '', windowTitle = '', uiControl = ''] =
        output.split('|||');
      const trimmedProc = processName.trim();
      const trimmedTitle = windowTitle.trim();
      const trimmedControl = uiControl.trim();
      if (trimmedProc || trimmedTitle) {
        return annotateWindowPrivacy({
          appName: trimmedProc || 'Desktop App',
          processName: trimmedProc || undefined,
          windowTitle: trimmedTitle,
          uiControl: trimmedControl || undefined,
          platform,
          timestamp,
        });
      }
      return null;
    }
  } catch {
    return null;
  }

  return null;
}

function checkHealth(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function syncBlocklistFromBackend(baseUrl) {
  return new Promise((resolve) => {
    const req = http.get(`${baseUrl}/api/admin/security`, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed?.sensitiveWindowBlocklist)) {
            sensitiveWindowBlocklist = parsed.sensitiveWindowBlocklist
              .map((s) => String(s || '').trim())
              .filter(Boolean);
          }
        } catch {
          // Retain default blocklist
        }
        resolve();
      });
    });
    req.on('error', () => resolve());
    req.setTimeout(1500, () => {
      req.destroy();
      resolve();
    });
  });
}

async function waitForHealth(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await checkHealth(url);
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

function resolveServerEntry() {
  const candidates = [
    path.resolve(__dirname, '../server/dist/index.js'),
    path.resolve(process.resourcesPath || '', 'server/dist/index.js'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function ensureBackendServer() {
  if (IS_DEV) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const healthUrl = `${PROD_URL}/api/health`;
  if (await checkHealth(healthUrl)) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const serverEntry = resolveServerEntry();
  if (!serverEntry) {
    console.warn(
      '[Echoform Desktop] Built server/dist/index.js not found. Run `npm run build` in repo root first.'
    );
    return;
  }

  const repoRoot = path.resolve(__dirname, '..');
  const useSystemNode = !app.isPackaged;
  const nodeCommand = useSystemNode
    ? process.platform === 'win32'
      ? 'node.exe'
      : 'node'
    : process.execPath;
  const spawnEnv = {
    ...process.env,
    PORT: String(SERVER_PORT),
  };
  if (!useSystemNode) {
    spawnEnv.ELECTRON_RUN_AS_NODE = '1';
  }
  serverProcess = spawn(nodeCommand, [serverEntry], {
    cwd: repoRoot,
    env: spawnEnv,
    stdio: 'inherit',
  });

  serverProcess.on('exit', () => {
    serverProcess = null;
  });

  const healthy = await waitForHealth(healthUrl, 15000);
  if (healthy) {
    await syncBlocklistFromBackend(PROD_URL);
  }
}

function createMainWindow() {
  const isWorkforce = APP_MODE === 'workforce';
  const windowWidth = isWorkforce ? 1440 : 1180;
  const windowHeight = isWorkforce ? 920 : 800;
  const routePath = isWorkforce ? '/workforce' : '/capture';

  mainWindow = new BrowserWindow({
    width: windowWidth,
    height: windowHeight,
    minWidth: 380,
    minHeight: 140,
    backgroundColor: '#f6f5f1',
    title: isWorkforce
      ? 'Echoform Workforce — Enterprise AI Agents & Operations Portal'
      : 'Echoform Capture — Workstation Workflow Recorder',
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [`--echoform-app-mode=${APP_MODE}`],
    },
  });

  // Security guards: deny navigation or popups outside the Echoform origin
  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedEchoformUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedEchoformUrl(url)) {
      return { action: 'allow' };
    }
    return { action: 'deny' };
  });

  mainWindow.loadURL(`${BASE_URL}${routePath}`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerDisplayAndMediaPermissions() {
  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      const requestingUrl = webContents ? webContents.getURL() : '';
      if (!isAllowedEchoformUrl(requestingUrl)) {
        callback(false);
        return;
      }
      const allowed = [
        'media',
        'display-capture',
        'clipboard-read',
        'clipboard-sanitized-write',
      ];
      callback(allowed.includes(permission));
    }
  );

  if (
    typeof session.defaultSession.setDisplayMediaRequestHandler === 'function'
  ) {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (_request, callback) => {
        try {
          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
          });
          if (sources.length > 0) {
            callback({ video: sources[0], audio: 'loopback' });
          } else {
            callback({});
          }
        } catch {
          callback({});
        }
      },
      { useSystemPicker: true }
    );
  }
}

async function httpJsonRequest(urlString, method = 'GET', bodyObj = null, timeoutMs = 4000) {
  let cookieHeader = '';
  if (app.isReady() && session?.defaultSession?.cookies) {
    try {
      const cookies = await session.defaultSession.cookies.get({ url: urlString });
      if (Array.isArray(cookies) && cookies.length > 0) {
        cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      }
    } catch {
      cookieHeader = '';
    }
  }

  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }

    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const headers = {};
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }

    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json = null;
          if (raw) {
            try {
              json = JSON.parse(raw);
            } catch {
              json = null;
            }
          }
          resolve({ statusCode: res.statusCode || 0, data: json, raw });
        });
      }
    );

    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error('Request timed out'));
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

function translateHotkeyToSendKeys(rawHotkey) {
  if (!rawHotkey || typeof rawHotkey !== 'string') return '';
  const namedKeyMap = {
    enter: '{ENTER}',
    return: '{ENTER}',
    tab: '{TAB}',
    esc: '{ESC}',
    escape: '{ESC}',
    space: ' ',
    backspace: '{BS}',
    bksp: '{BS}',
    del: '{DEL}',
    delete: '{DEL}',
    home: '{HOME}',
    end: '{END}',
    pgup: '{PGUP}',
    pageup: '{PGUP}',
    pgdn: '{PGDN}',
    pagedown: '{PGDN}',
    up: '{UP}',
    down: '{DOWN}',
    left: '{LEFT}',
    right: '{RIGHT}',
  };

  const parts = rawHotkey
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 3);

  const translated = [];
  for (const combo of parts) {
    const compact = combo.replace(/\s+/g, '').toLowerCase();
    if (!compact) continue;
    if (/^(alt\+f4|ctrl\+alt\+del(?:ete)?|win\+|cmd\+|super\+)/i.test(compact)) {
      continue;
    }

    const tokens = combo
      .split('+')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) continue;

    let modifiers = '';
    const keyToken = tokens[tokens.length - 1];
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const mod = tokens[i];
      if (mod === 'ctrl' || mod === 'control') modifiers += '^';
      else if (mod === 'alt' || mod === 'menu') modifiers += '%';
      else if (mod === 'shift') modifiers += '+';
    }

    let keyCode = '';
    if (/^[a-z0-9]$/.test(keyToken)) {
      keyCode = keyToken;
    } else if (/^f([1-9]|1[0-2])$/.test(keyToken)) {
      keyCode = `{${keyToken.toUpperCase()}}`;
    } else if (namedKeyMap[keyToken]) {
      keyCode = namedKeyMap[keyToken];
    }

    if (keyCode) {
      translated.push(`${modifiers}${keyCode}`);
    }
  }

  return translated.join('|||');
}

function execPowerShellWithEnv(psScript, extraEnv = {}, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      {
        timeout: timeoutMs,
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr ? String(stderr).trim() : err.message));
          return;
        }
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function parseRpaSpec(actionScript) {
  if (!actionScript || typeof actionScript !== 'string') {
    return { executionMode: 'dry_run' };
  }
  const match = actionScript.match(/^#\s*ECHOFORM_RPA_SPEC:\s*(\{.*\})\s*$/m);
  if (!match || !match[1]) {
    return { executionMode: 'dry_run' };
  }
  try {
    const parsed = JSON.parse(match[1]);
    return parsed && typeof parsed === 'object' ? parsed : { executionMode: 'dry_run' };
  } catch {
    return { executionMode: 'dry_run' };
  }
}

function speedDelayMs(speed) {
  if (speed === 'deliberate') return 850;
  if (speed === 'balanced') return 420;
  return 190;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    return overlayWindow;
  }
  const { bounds } = screen.getPrimaryDisplay();
  overlayReady = false;
  overlayWindow = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    transparent: true,
    frame: false,
    hasShadow: false,
    focusable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    movable: false,
    webPreferences: {
      preload: path.join(__dirname, 'overlayPreload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.webContents.once('did-finish-load', () => {
    overlayReady = true;
  });
  overlayWindow.on('closed', () => {
    overlayWindow = null;
    overlayReady = false;
  });
  void overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
  return overlayWindow;
}

async function emitOverlayEvent(payload) {
  try {
    const win = ensureOverlayWindow();
    if (!overlayReady) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 750);
        win.webContents.once('did-finish-load', () => {
          clearTimeout(timer);
          overlayReady = true;
          resolve();
        });
      });
    }
    if (win && !win.isDestroyed()) {
      win.webContents.send('echoform:overlay-event', payload);
    }
  } catch {
    // Non-blocking overlay rendering failure
  }
}

async function runTwinCursorDesktopDemo() {
  const { bounds } = screen.getPrimaryDisplay();
  const w = bounds.width || 1280;
  const h = bounds.height || 720;
  const agents = [
    { cursorId: 'demo-fc', label: '[FC] Credit Sentinel', color: '#D9381E', offsetX: 0.24, offsetY: 0.30 },
    { cursorId: 'demo-wr', label: '[WR] Wire Sentinel', color: '#1D6F52', offsetX: 0.56, offsetY: 0.38 },
    { cursorId: 'demo-sw', label: '[SW] SWIFT MCP', color: '#2C4A6E', offsetX: 0.38, offsetY: 0.62 },
  ];
  const waypoints = [
    { dx: 0.0, dy: 0.0, note: 'Inspecting window' },
    { dx: 0.14, dy: -0.06, note: 'Checking field' },
    { dx: 0.08, dy: 0.12, note: 'Validating value' },
    { dx: -0.08, dy: 0.09, note: 'Cross-app sync' },
    { dx: 0.12, dy: 0.02, note: 'UIA Invoke' },
    { dx: -0.04, dy: -0.08, note: 'Complete' },
  ];

  for (let i = 0; i < waypoints.length; i += 1) {
    const wp = waypoints[i];
    for (const ag of agents) {
      const tx = Math.round(bounds.x + w * Math.min(0.86, Math.max(0.12, ag.offsetX + wp.dx)));
      const ty = Math.round(bounds.y + h * Math.min(0.84, Math.max(0.14, ag.offsetY + wp.dy)));
      await emitOverlayEvent({
        type: i === 4 ? 'click' : overlayMode === 'guide' ? 'guide' : 'move',
        cursorId: ag.cursorId,
        label: ag.label,
        color: ag.color,
        mode: overlayMode,
        speed: overlayActionSpeed,
        x: tx,
        y: ty,
        box: { left: tx - 68, top: ty - 22, width: 136, height: 44 },
        callout: overlayMode === 'guide' || i === 4 ? `${ag.label}: ${wp.note}` : undefined,
      });
    }
    await sleepMs(Math.max(420, speedDelayMs(overlayActionSpeed) + 260));
  }
  await sleepMs(900);
  await emitOverlayEvent({ type: 'clear' });
  return { ok: true, cursors: agents.length, physicalMouseMoved: false };
}

async function executeWin32DesktopAction(job, rpaSpec) {
  const targetApp = String(rpaSpec.appName || job.targetApp || 'Desktop Application');
  const targetWin = String(rpaSpec.windowTitle || '');
  const blockedSpec = matchSensitiveBlocklist(targetApp, targetWin);
  if (blockedSpec) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Sensitive window blocklist matched "${blockedSpec}" — OS input aborted.`,
    };
  }

  const activeNow = await getActiveWindowInfo();
  if (activeNow && activeNow.isSensitiveWindow) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Active window matched sensitive blocklist "${activeNow.matchedBlocklistRule || activeNow.appName}" — OS input aborted.`,
    };
  }

  // Phase A: Locate target HWND & UIA control BoundingRectangle WITHOUT moving the user's real mouse.
  const locateScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EchoformLocate {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
}
"@

$targetApp = [string]($env:ECHOFORM_TARGET_APP)
$targetProc = [string]($env:ECHOFORM_TARGET_PROC)
$targetWin = [string]($env:ECHOFORM_TARGET_WIN)
$targetEl = [string]($env:ECHOFORM_TARGET_EL)

$procToken = ($targetProc -replace '\\.exe$', '').Trim()
$appToken = ($targetApp -split ' ')[0].Trim()
$candidates = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 }
$match = $null
if ($procToken) {
  $match = $candidates | Where-Object { $_.ProcessName -like "*$procToken*" } | Select-Object -First 1
}
if (-not $match -and $targetWin) {
  $match = $candidates | Where-Object { $_.MainWindowTitle -like "*$targetWin*" } | Select-Object -First 1
}
if (-not $match -and $appToken) {
  $match = $candidates | Where-Object { $_.ProcessName -like "*$appToken*" -or $_.MainWindowTitle -like "*$appToken*" } | Select-Object -First 1
}

if (-not $match) {
  @{ found = $false; reason = "No running window matched $targetApp" } | ConvertTo-Json -Compress
  exit 0
}

$hwnd = $match.MainWindowHandle
$rect = New-Object EchoformLocate+RECT
[void][EchoformLocate]::GetWindowRect($hwnd, [ref]$rect)
$boxLeft = $rect.Left
$boxTop = $rect.Top
$boxWidth = [Math]::Max(80, $rect.Right - $rect.Left)
$boxHeight = [Math]::Max(40, $rect.Bottom - $rect.Top)
$tx = [int](($rect.Left + $rect.Right) / 2)
$ty = [int](($rect.Top + $rect.Bottom) / 2)
$uiaMatched = $false

if ($targetEl) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root) {
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $targetEl)
      $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      if (-not $el) {
        $idCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $targetEl)
        $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      }
      if ($el) {
        $uiaMatched = $true
        $b = $el.Current.BoundingRectangle
        if (-not [double]::IsInfinity($b.Width) -and $b.Width -gt 0 -and $b.Height -gt 0) {
          $boxLeft = [int]$b.Left
          $boxTop = [int]$b.Top
          $boxWidth = [int]$b.Width
          $boxHeight = [int]$b.Height
          $tx = [int]($b.Left + ($b.Width / 2))
          $ty = [int]($b.Top + ($b.Height / 2))
        }
      }
    }
  } catch {
    $uiaMatched = $false
  }
}

@{
  found = $true
  hwnd = [int64]$hwnd
  processName = $match.ProcessName
  uiaMatched = $uiaMatched
  tx = $tx
  ty = $ty
  boxLeft = $boxLeft
  boxTop = $boxTop
  boxWidth = $boxWidth
  boxHeight = $boxHeight
} | ConvertTo-Json -Compress
`;

  const shouldType =
    rpaSpec.shouldType === true ||
    rpaSpec.action === 'type' ||
    rpaSpec.action === 'copy_paste';
  const rawValueToType = shouldType
    ? String(rpaSpec.inputValue ?? rpaSpec.lookupValue ?? '')
    : '';

  const envPayload = {
    ECHOFORM_TARGET_APP: targetApp,
    ECHOFORM_TARGET_PROC: String(rpaSpec.processName || ''),
    ECHOFORM_TARGET_WIN: targetWin,
    ECHOFORM_TARGET_EL: String(rpaSpec.targetElement || ''),
    ECHOFORM_HOTKEY: String(rpaSpec.hotkey || ''),
    ECHOFORM_SENDKEYS: translateHotkeyToSendKeys(rpaSpec.hotkey),
    ECHOFORM_VALUE: rawValueToType,
  };

  let located;
  try {
    const rawLocate = await execPowerShellWithEnv(locateScript, envPayload, 4500);
    located = JSON.parse(rawLocate);
  } catch (err) {
    return {
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!located || !located.found) {
    return {
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      invokedVia: 'none',
      reason: (located && located.reason) || `No running window matched ${targetApp}`,
    };
  }

  const cursorId = job.agentId || 'echoform-ai';
  const cursorLabel = `[AI] ${targetApp}`;
  const cursorColor = overlayMode === 'guide' ? '#B4690E' : '#D9381E';
  const guideNote = rpaSpec.hotkey
    ? `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp} · press ${rpaSpec.hotkey}`
    : `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp}`;

  // Glide the independent Second AI Cursor on the click-through overlay (physical mouse untouched!)
  await emitOverlayEvent({
    type: overlayMode === 'guide' ? 'guide' : 'move',
    cursorId,
    label: cursorLabel,
    color: cursorColor,
    mode: overlayMode,
    speed: overlayActionSpeed,
    x: located.tx,
    y: located.ty,
    box: {
      left: located.boxLeft,
      top: located.boxTop,
      width: located.boxWidth,
      height: located.boxHeight,
    },
    callout: overlayMode === 'guide' ? guideNote : undefined,
  });
  await sleepMs(speedDelayMs(overlayActionSpeed));

  // Skydive Guide / Point mode: highlight and teach without clicking!
  if (overlayMode === 'guide') {
    await sleepMs(2200);
    return {
      mode: 'skydive_guide_overlay',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      uiaMatched: Boolean(located.uiaMatched),
      cursorTo: [located.tx, located.ty],
      invokedVia: 'guide_callout_only',
    };
  }

  // Phase B: Act via Background UIA FIRST (0 physical mouse steal), else <40ms TwinCursor micro-slice save/restore
  await emitOverlayEvent({
    type: 'click',
    cursorId,
    label: cursorLabel,
    color: cursorColor,
    mode: 'act',
    speed: overlayActionSpeed,
    x: located.tx,
    y: located.ty,
    box: {
      left: located.boxLeft,
      top: located.boxTop,
      width: located.boxWidth,
      height: located.boxHeight,
    },
  });

  const actScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EchoformAct {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
}
"@

$hwnd = [IntPtr][int64]($env:ECHOFORM_TARGET_HWND)
$tx = [int]($env:ECHOFORM_TX)
$ty = [int]($env:ECHOFORM_TY)
$targetEl = [string]($env:ECHOFORM_TARGET_EL)
$hotkey = [string]($env:ECHOFORM_HOTKEY)
$lookupVal = [string]($env:ECHOFORM_VALUE)

$invokedVia = 'none'
$physicalMouseMoved = $false
$keysSent = ''
$uiaDone = $false

# Tier 1: Background UIA patterns (Invoke / Value / Toggle / SelectionItem) — ZERO physical mouse hijack!
if ($targetEl) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root) {
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $targetEl)
      $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      if (-not $el) {
        $idCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $targetEl)
        $el = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      }
      if ($el) {
        if ($lookupVal) {
          $valPat = $null
          if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$valPat)) {
            $valPat.SetValue($lookupVal)
            $invokedVia = 'uia_value_pattern_background'
            $uiaDone = $true
          }
        }
        $invPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
          $invPat.Invoke()
          $invokedVia = 'uia_invoke_pattern_background'
          $uiaDone = $true
        }
        $togPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$togPat)) {
          $togPat.Toggle()
          $invokedVia = 'uia_toggle_pattern_background'
          $uiaDone = $true
        }
        $selPat = $null
        if (-not $uiaDone -and $el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selPat)) {
          $selPat.Select()
          $invokedVia = 'uia_selection_pattern_background'
          $uiaDone = $true
        }
      }
    }
  } catch {
    $uiaDone = $false
  }
}

# Tier 2: TwinCursor <40ms micro-slice borrow & immediate restore (waits for human mouse idle gap first)
if (-not $uiaDone -or $hotkey) {
  $p1 = New-Object EchoformAct+POINT
  $p2 = New-Object EchoformAct+POINT
  $waited = 0
  while ($waited -lt 1200) {
    [void][EchoformAct]::GetCursorPos([ref]$p1)
    Start-Sleep -Milliseconds 120
    [void][EchoformAct]::GetCursorPos([ref]$p2)
    if ($p1.X -eq $p2.X -and $p1.Y -eq $p2.Y) { break }
    $waited += 120
  }

  $origCursor = New-Object EchoformAct+POINT
  [void][EchoformAct]::GetCursorPos([ref]$origCursor)
  $origFg = [EchoformAct]::GetForegroundWindow()

  [void][EchoformAct]::ShowWindow($hwnd, 9)
  [void][EchoformAct]::SetForegroundWindow($hwnd)
  if (-not $uiaDone) {
    [void][EchoformAct]::SetCursorPos($tx, $ty)
    [EchoformAct]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 15
    [EchoformAct]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    $invokedVia = 'twin_cursor_micro_slice_restore'
    $physicalMouseMoved = $true
  }

  $sendKeysRaw = [string]($env:ECHOFORM_SENDKEYS)
  if ($sendKeysRaw) {
    $codes = $sendKeysRaw -split '\|\|\|' | Where-Object { $_ }
    $sentAny = $false
    foreach ($code in $codes) {
      [System.Windows.Forms.SendKeys]::SendWait($code)
      $sentAny = $true
      Start-Sleep -Milliseconds 40
    }
    if ($sentAny) {
      $keysSent = $hotkey.Trim()
    }
  }
  if (-not $uiaDone -and $lookupVal) {
    $escaped = ($lookupVal -replace '([+^%~(){}\\[\\]])', '{$1}')
    [System.Windows.Forms.SendKeys]::SendWait($escaped)
    $keysSent = if ($keysSent) { "$keysSent + value" } else { 'typed_value' }
  }

  # Immediately restore the human's real pointer and active foreground window
  [void][EchoformAct]::SetCursorPos($origCursor.X, $origCursor.Y)
  if ($origFg -ne [IntPtr]::Zero) {
    [void][EchoformAct]::SetForegroundWindow($origFg)
  }
}

@{
  mode = 'twin_cursor_uia'
  windowFocused = $true
  physicalMouseMoved = $physicalMouseMoved
  invokedVia = $invokedVia
  keysSent = $keysSent
} | ConvertTo-Json -Compress
`;

  const rawAct = await execPowerShellWithEnv(
    actScript,
    {
      ...envPayload,
      ECHOFORM_TARGET_HWND: String(located.hwnd),
      ECHOFORM_TX: String(located.tx),
      ECHOFORM_TY: String(located.ty),
    },
    6000
  );

  try {
    const actRes = JSON.parse(rawAct);
    return {
      ...actRes,
      processName: located.processName,
      uiaMatched: Boolean(located.uiaMatched),
      cursorTo: [located.tx, located.ty],
    };
  } catch {
    return { mode: 'twin_cursor_uia', rawOutput: rawAct };
  }
}

async function pollDesktopWorkerJobsOnce() {
  if (workerPollInFlight) return;
  workerPollInFlight = true;
  try {
    const listRes = await httpJsonRequest(
      `${PROD_URL}/api/worker/jobs?status=queued`,
      'GET'
    );
    // Cleanly ignore 401 when auth is enforced and worker is unauthenticated
    if (listRes.statusCode === 401 || listRes.statusCode === 403) {
      return;
    }
    if (listRes.statusCode < 200 || listRes.statusCode >= 300) {
      return;
    }
    const jobs = Array.isArray(listRes.data) ? listRes.data : [];
    for (const job of jobs) {
      if (!job || !job.id) continue;
      const claimRes = await httpJsonRequest(
        `${PROD_URL}/api/worker/jobs/${encodeURIComponent(job.id)}/claim`,
        'POST',
        { workerId: WORKER_ID }
      );
      if (claimRes.statusCode === 401 || claimRes.statusCode === 403) {
        return;
      }
      if (claimRes.statusCode < 200 || claimRes.statusCode >= 300) {
        continue;
      }

      const rpaSpec = parseRpaSpec(job.actionScript);
      const executionMode = rpaSpec.executionMode === 'live' ? 'live' : 'dry_run';
      const targetApp = job.targetApp || rpaSpec.appName || 'Desktop Application';
      const actionPreview = rpaSpec.action
        ? String(rpaSpec.action).slice(0, 120)
        : job.actionScript
          ? String(job.actionScript).slice(0, 120)
          : 'uia.execute';
      console.log(
        `[Echoform Worker] Claimed job ${job.id} (${executionMode}, ${targetApp}: ${actionPreview})`
      );

      let finalStatus = 'completed';
      let resultOutput = `[${WORKER_ID}] Simulated/acknowledged UIA execution (executionMode=${executionMode}) for ${targetApp} (${actionPreview}) at ${new Date().toISOString()}.`;

      if (process.platform === 'win32' && liveDesktopExecution && executionMode === 'live') {
        try {
          const execRes = await executeWin32DesktopAction(job, rpaSpec);
          if (execRes && execRes.blocked) {
            finalStatus = 'failed';
          }
          resultOutput = JSON.stringify({
            workerId: WORKER_ID,
            targetApp,
            action: actionPreview,
            timestamp: new Date().toISOString(),
            ...execRes,
          });
        } catch (err) {
          finalStatus = 'failed';
          resultOutput = JSON.stringify({
            workerId: WORKER_ID,
            mode: 'win32_live_uia',
            targetApp,
            action: actionPreview,
            timestamp: new Date().toISOString(),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      } else if (process.env.ECHOFORM_DESKTOP_WORKER_LIVE === '1') {
        const liveWindow = await getActiveWindowInfo();
        resultOutput = JSON.stringify({
          workerId: WORKER_ID,
          mode: 'live_telemetry',
          executionMode,
          targetApp,
          action: actionPreview,
          timestamp: new Date().toISOString(),
          activeWindow: liveWindow,
        });
      }

      await httpJsonRequest(
        `${PROD_URL}/api/worker/jobs/${encodeURIComponent(job.id)}/result`,
        'POST',
        {
          status: finalStatus,
          workerId: WORKER_ID,
          output: resultOutput,
        }
      );
    }
  } catch {
    // Non-blocking: backend may still be starting or offline
  } finally {
    workerPollInFlight = false;
  }
}

function startDesktopWorkerPoller() {
  if (!WORKER_MODE || workerPollTimer !== null) return;
  console.log(
    `[Echoform Worker] Starting background desktop worker poller (${WORKER_ID}) every ${WORKER_POLL_MS}ms (liveDesktopExecution=${liveDesktopExecution})`
  );
  void pollDesktopWorkerJobsOnce();
  workerPollTimer = setInterval(() => {
    void pollDesktopWorkerJobsOnce();
  }, WORKER_POLL_MS);
}

function stopDesktopWorkerPoller() {
  if (workerPollTimer !== null) {
    clearInterval(workerPollTimer);
    workerPollTimer = null;
  }
  workerPollInFlight = false;
}

function registerIpcHandlers() {
  const getSourcesHandler = async () => {
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    });
    return sources.map((source) => ({
      id: source.id,
      name: source.name,
      displayId: source.display_id || undefined,
      thumbnailDataUrl: source.thumbnail.toDataURL(),
      appIconDataUrl:
        source.appIcon && !source.appIcon.isEmpty()
          ? source.appIcon.toDataURL()
          : null,
    }));
  };

  const getActiveWindowHandler = async () => getActiveWindowInfo();

  const toggleMiniModeHandler = (_event, enable) => {
    if (!mainWindow) return { miniMode: false };

    const targetState = typeof enable === 'boolean' ? enable : !isMiniMode;

    if (targetState && !isMiniMode) {
      normalBounds = mainWindow.getBounds();
      const display = screen.getDisplayMatching(normalBounds);
      const { workArea } = display;
      const miniWidth = 430;
      const miniHeight = 160;

      mainWindow.setAlwaysOnTop(true, 'floating');
      mainWindow.setBounds(
        {
          x: Math.round(workArea.x + workArea.width - miniWidth - 20),
          y: Math.round(workArea.y + 20),
          width: miniWidth,
          height: miniHeight,
        },
        true
      );
      isMiniMode = true;
    } else if (!targetState && isMiniMode) {
      mainWindow.setAlwaysOnTop(false);
      if (normalBounds) {
        mainWindow.setBounds(normalBounds, true);
      } else {
        const w = APP_MODE === 'workforce' ? 1440 : 1180;
        const h = APP_MODE === 'workforce' ? 920 : 800;
        mainWindow.setSize(w, h, true);
        mainWindow.center();
      }
      isMiniMode = false;
    }

    return { miniMode: isMiniMode };
  };

  const setBlocklistHandler = (_event, patterns) => {
    if (Array.isArray(patterns)) {
      sensitiveWindowBlocklist = patterns
        .map((p) => String(p || '').trim())
        .filter(Boolean);
    }
    return { ok: true, count: sensitiveWindowBlocklist.length };
  };

  // Register both echoform:* and legacy cloner:* channels cleanly
  ipcMain.handle('echoform:get-desktop-sources', getSourcesHandler);
  ipcMain.handle('cloner:get-desktop-sources', getSourcesHandler);

  ipcMain.handle('echoform:get-active-window', getActiveWindowHandler);
  ipcMain.handle('cloner:get-active-window', getActiveWindowHandler);

  ipcMain.handle('echoform:toggle-mini-mode', toggleMiniModeHandler);
  ipcMain.handle('cloner:toggle-mini-mode', toggleMiniModeHandler);

  ipcMain.handle('echoform:set-blocklist', setBlocklistHandler);
  ipcMain.handle('cloner:set-blocklist', setBlocklistHandler);

  ipcMain.handle('echoform:get-worker-config', () => ({
    workerMode: WORKER_MODE,
    workerId: WORKER_ID,
    liveDesktopExecution,
    overlayMode,
    overlayActionSpeed,
    platform: process.platform,
    emergencyStopHotkey: 'Ctrl+Shift+X',
  }));

  ipcMain.handle('echoform:set-live-execution', (_event, enabled) => {
    liveDesktopExecution = Boolean(enabled);
    console.log(
      `[Echoform Worker] Live desktop Win32/UIA execution set to ${liveDesktopExecution}`
    );
    return { ok: true, liveDesktopExecution };
  });

  ipcMain.handle('echoform:set-overlay-config', (_event, cfg) => {
    if (cfg && (cfg.overlayMode === 'act' || cfg.overlayMode === 'guide')) {
      overlayMode = cfg.overlayMode;
    }
    if (
      cfg &&
      (cfg.overlayActionSpeed === 'deliberate' ||
        cfg.overlayActionSpeed === 'balanced' ||
        cfg.overlayActionSpeed === 'fast')
    ) {
      overlayActionSpeed = cfg.overlayActionSpeed;
    }
    return { ok: true, overlayMode, overlayActionSpeed };
  });

  ipcMain.handle('echoform:run-twin-cursor-demo', async () => {
    return runTwinCursorDesktopDemo();
  });
}

function registerGlobalShortcuts() {
  globalShortcut.register('CommandOrControl+Shift+R', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWindow = await getActiveWindowInfo();
    const payload = {
      action: 'toggle-recording',
      activeWindow,
    };
    mainWindow.webContents.send('echoform:shortcut', payload);
  });

  globalShortcut.register('CommandOrControl+Shift+M', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const activeWindow = await getActiveWindowInfo();
    const payload = {
      action: 'mark-step',
      activeWindow,
    };
    mainWindow.webContents.send('echoform:shortcut', payload);
  });

  // Emergency kill-switch: immediately disables live OS mouse/UIA execution and hides AI cursors
  globalShortcut.register('CommandOrControl+Shift+X', () => {
    liveDesktopExecution = false;
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.webContents.send('echoform:overlay-event', { type: 'clear' });
    }
    console.warn('[Echoform Worker] EMERGENCY STOP triggered via Ctrl+Shift+X — liveDesktopExecution disabled.');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('echoform:shortcut', {
        action: 'emergency-stop-worker',
      });
    }
  });
}

app.whenReady().then(async () => {
  registerDisplayAndMediaPermissions();
  registerIpcHandlers();
  await ensureBackendServer();
  createMainWindow();
  registerGlobalShortcuts();
  startDesktopWorkerPoller();

  if (CLI_TWIN_DEMO) {
    setTimeout(() => {
      void runTwinCursorDesktopDemo();
    }, 1200);
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('before-quit', () => {
  stopDesktopWorkerPoller();
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
    overlayWindow = null;
  }
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill('SIGTERM');
    serverProcess = null;
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
