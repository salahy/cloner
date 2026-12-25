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
let serverProcess = null;
let isMiniMode = false;
let normalBounds = null;
let sensitiveWindowBlocklist = [...DEFAULT_SENSITIVE_BLOCKLIST];
let workerPollTimer = null;
let workerPollInFlight = false;
let liveDesktopExecution =
  CLI_LIVE_EXEC || process.env.ECHOFORM_DESKTOP_EXECUTE === '1';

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
  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: repoRoot,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      PORT: String(SERVER_PORT),
    },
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

function httpJsonRequest(urlString, method = 'GET', bodyObj = null, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(urlString);
    } catch (err) {
      reject(err);
      return;
    }

    const payload = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || 80,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : undefined,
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

async function executeWin32DesktopAction(job, rpaSpec) {
  const targetApp = String(rpaSpec.appName || job.targetApp || 'Desktop Application');
  const targetWin = String(rpaSpec.windowTitle || '');
  const blockedSpec = matchSensitiveBlocklist(targetApp, targetWin);
  if (blockedSpec) {
    return {
      blocked: true,
      mode: 'win32_live_uia',
      reason: `Sensitive window blocklist matched "${blockedSpec}" — OS input aborted.`,
    };
  }

  const activeNow = await getActiveWindowInfo();
  if (activeNow && activeNow.isSensitiveWindow) {
    return {
      blocked: true,
      mode: 'win32_live_uia',
      reason: `Active window matched sensitive blocklist "${activeNow.matchedBlocklistRule || activeNow.appName}" — OS input aborted.`,
    };
  }

  // All dynamic values are read strictly from child environment variables (zero string interpolation).
  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class EchoformWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
}
"@

$targetApp = [string]($env:ECHOFORM_TARGET_APP)
$targetProc = [string]($env:ECHOFORM_TARGET_PROC)
$targetWin = [string]($env:ECHOFORM_TARGET_WIN)
$targetEl = [string]($env:ECHOFORM_TARGET_EL)
$hotkey = [string]($env:ECHOFORM_HOTKEY)
$lookupVal = [string]($env:ECHOFORM_VALUE)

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
  @{
    mode = 'win32_live_uia'
    windowFocused = $false
    processName = ''
    uiaMatched = $false
    invokedVia = 'none'
    reason = "No running window matched $targetApp"
  } | ConvertTo-Json -Compress
  exit 0
}

$hwnd = $match.MainWindowHandle
[void][EchoformWin32]::ShowWindow($hwnd, 9)
[void][EchoformWin32]::SetForegroundWindow($hwnd)
Start-Sleep -Milliseconds 90

$rect = New-Object EchoformWin32+RECT
[void][EchoformWin32]::GetWindowRect($hwnd, [ref]$rect)
$tx = [int](($rect.Left + $rect.Right) / 2)
$ty = [int](($rect.Top + $rect.Bottom) / 2)
$uiaMatched = $false
$matchedElement = $null

if ($targetEl) {
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    if ($root) {
      $nameCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $targetEl)
      $matchedElement = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
      if (-not $matchedElement) {
        $idCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $targetEl)
        $matchedElement = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
      }
      if ($matchedElement) {
        $uiaMatched = $true
        $b = $matchedElement.Current.BoundingRectangle
        if (-not [double]::IsInfinity($b.Width) -and $b.Width -gt 0 -and $b.Height -gt 0) {
          $tx = [int]($b.Left + ($b.Width / 2))
          $ty = [int]($b.Top + ($b.Height / 2))
        }
      }
    }
  } catch {
    $uiaMatched = $false
  }
}

$startPt = New-Object EchoformWin32+POINT
[void][EchoformWin32]::GetCursorPos([ref]$startPt)
$steps = 16
for ($i = 1; $i -le $steps; $i++) {
  $t = $i / [double]$steps
  $eased = 1 - [Math]::Pow(1 - $t, 3)
  $nx = [int]($startPt.X + (($tx - $startPt.X) * $eased))
  $ny = [int]($startPt.Y + (($ty - $startPt.Y) * $eased))
  [void][EchoformWin32]::SetCursorPos($nx, $ny)
  Start-Sleep -Milliseconds 14
}

$invokedVia = 'mouse_click'
if ($matchedElement) {
  try {
    $invPat = $null
    if ($matchedElement.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invPat)) {
      $invPat.Invoke()
      $invokedVia = 'uia_invoke_pattern'
    } else {
      [EchoformWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds 25
      [EchoformWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
    }
  } catch {
    [EchoformWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 25
    [EchoformWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  }
} else {
  [EchoformWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 25
  [EchoformWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
}

$keysSent = ''
if ($hotkey) {
  $norm = $hotkey.Trim().ToLower()
  $sendCode = switch ($norm) {
    'ctrl+c' { '^c' }
    'ctrl+v' { '^v' }
    'ctrl+s' { '^s' }
    'enter'  { '{ENTER}' }
    'tab'    { '{TAB}' }
    default  { '' }
  }
  if ($sendCode) {
    [System.Windows.Forms.SendKeys]::SendWait($sendCode)
    $keysSent = $hotkey.Trim()
  }
}
if ($lookupVal) {
  $escaped = ($lookupVal -replace '([+^%~(){}\\[\\]])', '{$1}')
  [System.Windows.Forms.SendKeys]::SendWait($escaped)
  $keysSent = if ($keysSent) { "$keysSent + value" } else { 'typed_value' }
}

@{
  mode = 'win32_live_uia'
  windowFocused = $true
  processName = $match.ProcessName
  uiaMatched = $uiaMatched
  cursorFrom = @($startPt.X, $startPt.Y)
  cursorTo = @($tx, $ty)
  invokedVia = $invokedVia
  keysSent = $keysSent
} | ConvertTo-Json -Compress
`;

  const rawOut = await execPowerShellWithEnv(
    psScript,
    {
      ECHOFORM_TARGET_APP: targetApp,
      ECHOFORM_TARGET_PROC: String(rpaSpec.processName || ''),
      ECHOFORM_TARGET_WIN: targetWin,
      ECHOFORM_TARGET_EL: String(rpaSpec.targetElement || ''),
      ECHOFORM_HOTKEY: String(rpaSpec.hotkey || ''),
      ECHOFORM_VALUE: String(rpaSpec.lookupValue || ''),
    },
    6000
  );

  try {
    return JSON.parse(rawOut);
  } catch {
    return { mode: 'win32_live_uia', rawOutput: rawOut };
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

  // Emergency kill-switch: immediately disables live OS mouse/UIA execution
  globalShortcut.register('CommandOrControl+Shift+X', () => {
    liveDesktopExecution = false;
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
