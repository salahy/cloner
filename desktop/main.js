const {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  screen,
  session,
} = require('electron');
const { execFile, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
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
const WORKER_HEARTBEAT_MS = 20000;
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

function getWorkerBearerToken() {
  return String(process.env.ECHOFORM_WORKER_TOKEN || '').trim();
}

function describeWorkerAuthMode() {
  return getWorkerBearerToken()
    ? 'dedicated bearer token (ECHOFORM_WORKER_TOKEN)'
    : 'session cookies';
}

function isWorkerJobsPath(pathname) {
  return (
    typeof pathname === 'string' &&
    (pathname === '/api/worker/jobs' || pathname.startsWith('/api/worker/jobs/'))
  );
}

function isTrustedWorkerAuthHost(parsedUrl) {
  if (!parsedUrl) return false;
  try {
    const prodOrigin = new URL(PROD_URL).origin;
    if (parsedUrl.origin === prodOrigin) return true;
  } catch {
    // Fall through to loopback check
  }
  return parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost';
}

// Give each mode its own Chromium profile. Running `desktop:capture` and
// `desktop:workforce:live` side by side otherwise shares one userData dir,
// which on Windows causes LevelDB/cookie lock contention in the 2nd instance.
try {
  app.setPath(
    'userData',
    path.join(
      app.getPath('appData'),
      APP_MODE === 'workforce' ? 'Echoform Workforce' : 'Echoform Capture'
    )
  );
} catch (err) {
  console.warn('[Echoform Desktop] Could not set per-mode userData path:', err);
}

function isAllowedEchoformUrl(targetUrl) {
  if (!targetUrl || typeof targetUrl !== 'string') return false;
  try {
    const parsed = new URL(targetUrl);
    const allowed = new URL(BASE_URL);
    return parsed.origin === allowed.origin;
  } catch {
    return false;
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
let overlayOrigin = { x: 0, y: 0 };
let serverProcess = null;
let isMiniMode = false;
let normalBounds = null;
let sensitiveWindowBlocklist = [...DEFAULT_SENSITIVE_BLOCKLIST];
let workerPollTimer = null;
let workerPollInFlight = false;
let activeJobHeartbeat = null;
let liveDesktopExecution =
  CLI_LIVE_EXEC || process.env.ECHOFORM_DESKTOP_EXECUTE === '1';
let overlayMode = 'act';
let overlayActionSpeed = 'fast';
// Emergency stop (kill switch) state + in-flight PowerShell children so the
// kill switch can terminate an action that is already running.
let emergencyStopActive = false;
let emergencyStopAccelerator = null;
const activePsChildren = new Set();
const skippedLiveJobIds = new Set();
let workerAuthWarned = false;
let isQuitting = false;

process.on('uncaughtException', (err) => {
  console.error('[Echoform Desktop] Uncaught exception in main process:', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('[Echoform Desktop] Unhandled promise rejection in main process:', reason);
});

const MAX_BLOCKLIST_ENTRIES = 500;
const MAX_BLOCKLIST_PATTERN_LEN = 200;

/**
 * Normalizes a blocklist coming from IPC or the backend. The built-in defaults
 * are ALWAYS kept, so a renderer (or an empty server config) can never wipe
 * the Privacy Guard.
 */
function sanitizeBlocklist(patterns) {
  const merged = [...DEFAULT_SENSITIVE_BLOCKLIST];
  if (Array.isArray(patterns)) {
    for (const p of patterns) {
      if (typeof p !== 'string') continue;
      const trimmed = p.trim().slice(0, MAX_BLOCKLIST_PATTERN_LEN);
      if (trimmed) merged.push(trimmed);
    }
  }
  const seen = new Set();
  const out = [];
  for (const p of merged) {
    const key = p.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
    if (out.length >= MAX_BLOCKLIST_ENTRIES) break;
  }
  return out;
}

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

// Per-request timeouts for the persistent PowerShell host (active window probe vs live UIA / Outlook COM action).
const ACTIVE_WINDOW_TIMEOUT_MS = 5000;
const PS_ACTION_TIMEOUT_MS = 15000;
const PS_OUTLOOK_TIMEOUT_MS = 25000;
const PS_BOOT_TIMEOUT_MS = 10000;

const PS_READY_SENTINEL = '__ECHOFORM_PS_READY__';
const PS_BOOT_ERROR_PREFIX = '__ECHOFORM_PS_BOOT_ERROR__';
const PS_RES_PREFIX = '__ECHOFORM_PS_RES_';
const PS_DONE_PREFIX = '__ECHOFORM_PS_DONE_';

function makeEmergencyStopError() {
  const err = new Error('emergency_stop');
  err.code = 'EMERGENCY_STOP';
  return err;
}

/**
 * Serializes any JSON-compatible value into a single-line, pure 7-bit ASCII JSON string
 * using \uXXXX escapes for non-ASCII characters. Prevents mojibake over redirected
 * Windows PowerShell 5.1 stdin pipes and guarantees zero string interpolation.
 */
function serializeJsonAsciiSafe(value) {
  return JSON.stringify(value).replace(/[\u007F-\uFFFF]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

/**
 * Wraps a PowerShell script as a single-line Base64 UTF-8 invocation for `powershell.exe -Command -`.
 * Executing as one line avoids multi-line console parser / here-string edge cases on redirected stdin.
 */
function buildPsHostBootstrapCommand(scriptSource) {
  const b64 = Buffer.from(scriptSource, 'utf8').toString('base64');
  return `& ([scriptblock]::Create([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))))\r\n`;
}

/**
 * Extracts the framed JSON response envelope emitted before `__ECHOFORM_PS_DONE_<id>__`,
 * ignoring any stray warnings or unrelated stdout lines.
 */
function parseFramedPsResponse(lines, reqId) {
  const resPrefix = `${PS_RES_PREFIX}${reqId}__`;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] || '').replace(/^\uFEFF/, '').trim();
    if (!line) continue;
    if (line.startsWith(resPrefix)) {
      return JSON.parse(line.slice(resPrefix.length));
    }
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = String(lines[i] || '').replace(/^\uFEFF/, '').trim();
    if (!line || !line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object') {
        return parsed;
      }
    } catch {
      // Ignore stray non-JSON stdout line
    }
  }
  throw new Error(`Malformed or missing JSON response for PowerShell request ${reqId}`);
}

// Shared PowerShell host runtime compiled ONCE at persistent host startup (and reused by the
// one-shot fallback if persistent host initialization ever fails on a constrained workstation).
const PS_HOST_CORE_SCRIPT = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'
$script:EchoformUtf8 = New-Object System.Text.UTF8Encoding($false)
try { [Console]::InputEncoding = $script:EchoformUtf8 } catch {}
try { [Console]::OutputEncoding = $script:EchoformUtf8 } catch {}
$OutputEncoding = $script:EchoformUtf8

Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationClient -ErrorAction SilentlyContinue
Add-Type -AssemblyName UIAutomationTypes -ErrorAction SilentlyContinue

if (-not ('EchoformWin32' -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public class EchoformWin32 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("shcore.dll")] public static extern int SetProcessDpiAwareness(int awareness);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static void EnableDpiAwareness() {
    try { if (SetProcessDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return; } catch {}
    try { if (SetProcessDpiAwareness(2) == 0) return; } catch {}
    try { SetProcessDPIAware(); } catch {}
  }
  public static bool IsWindowActiveOrOwned(IntPtr target) {
    IntPtr fg = GetForegroundWindow();
    if (fg == IntPtr.Zero) return false;
    if (fg == target) return true;
    if (GetAncestor(fg, 2) == target) return true;
    if (GetAncestor(fg, 3) == target) return true;
    return false;
  }
  public static bool TryFocusWindow(IntPtr target) {
    if (!IsWindow(target)) return false;
    if (IsIconic(target)) ShowWindow(target, 9);
    if (IsWindowActiveOrOwned(target)) return true;
    SetForegroundWindow(target);
    if (IsWindowActiveOrOwned(target)) return true;
    IntPtr fg = GetForegroundWindow();
    uint curTid = GetCurrentThreadId();
    uint dummy;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out dummy) : 0;
    uint targetTid = GetWindowThreadProcessId(target, out dummy);
    bool attachedFg = false;
    bool attachedTarget = false;
    try {
      if (fgTid != 0 && fgTid != curTid) attachedFg = AttachThreadInput(curTid, fgTid, true);
      if (targetTid != 0 && targetTid != curTid && targetTid != fgTid) attachedTarget = AttachThreadInput(curTid, targetTid, true);
      BringWindowToTop(target);
      SetForegroundWindow(target);
    } finally {
      if (attachedTarget) AttachThreadInput(curTid, targetTid, false);
      if (attachedFg) AttachThreadInput(curTid, fgTid, false);
    }
    for (int i = 0; i < 6; i++) {
      if (IsWindowActiveOrOwned(target)) return true;
      Thread.Sleep(25);
    }
    return IsWindowActiveOrOwned(target);
  }
}
"@
}

[EchoformWin32]::EnableDpiAwareness()

function ConvertTo-EchoformAsciiJson {
  param([string]$Json)
  if ([string]::IsNullOrEmpty($Json)) { return $Json }
  $evaluator = [System.Text.RegularExpressions.MatchEvaluator]{
    param($m)
    '\\u' + ([int][char]$m.Value[0]).ToString('x4')
  }
  return [System.Text.RegularExpressions.Regex]::Replace($Json, '[^\\x00-\\x7F]', $evaluator)
}

function Normalize-EchoformSearchText {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
  $s = $Text.ToLowerInvariant()
  # Strip Arabic diacritics (tashkeel) and tatweel
  $s = [System.Text.RegularExpressions.Regex]::Replace($s, '[\\u064B-\\u065F\\u0670\\u0640]', '')
  # Normalize Arabic letter variants (Alef with Hamza/Madda -> Alef, Teh Marbuta -> Heh, Alef Maksura -> Yeh)
  $s = [System.Text.RegularExpressions.Regex]::Replace($s, '[\\u0622\\u0623\\u0625]', ([string][char]0x0627))
  $s = $s.Replace([char]0x0629, [char]0x0647)
  $s = $s.Replace([char]0x0649, [char]0x064A)
  $s = [System.Text.RegularExpressions.Regex]::Replace($s, '\\s+', ' ').Trim()
  return $s
}

function Test-EchoformQueryMatch {
  param(
    [string]$Haystack,
    [string]$Query
  )
  $normQuery = Normalize-EchoformSearchText $Query
  if (-not $normQuery) { return $true }
  $normHay = Normalize-EchoformSearchText $Haystack
  if (-not $normHay) { return $false }
  if ($normHay.IndexOf($normQuery, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    return $true
  }
  $tokens = @($normQuery.Split([char[]]@(' '), [System.StringSplitOptions]::RemoveEmptyEntries))
  if ($tokens.Count -le 1) { return $false }
  foreach ($tok in $tokens) {
    if ($normHay.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
      return $false
    }
  }
  return $true
}

function Get-EchoformOutlookApp {
  $outlook = $null
  $connectErr = ''
  try {
    $outlook = [System.Runtime.InteropServices.Marshal]::GetActiveObject('Outlook.Application')
  } catch {
    $connectErr = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
    $outlook = $null
  }
  if ($null -eq $outlook) {
    try {
      $outlook = New-Object -ComObject Outlook.Application
    } catch {
      $newErr = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
      throw ("Classic Outlook Desktop COM is unavailable (GetActiveObject: " + $connectErr + "; New-Object: " + $newErr + "). Make sure Classic Microsoft Outlook (not New Outlook) is installed and running under the same user session.")
    }
  }
  $ns = $outlook.GetNamespace('MAPI')
  if ($null -eq $ns) {
    throw 'Classic Outlook Desktop MAPI namespace could not be opened.'
  }
  try {
    [void]$ns.GetDefaultFolder(6)
  } catch {
    try {
      [void]$ns.Logon('', '', $false, $false)
      [void]$ns.GetDefaultFolder(6)
    } catch {
      $mapiErr = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
      throw ("Classic Outlook MAPI mailbox is not accessible (" + $mapiErr + "). Open Classic Outlook and sign in to your mail profile first.")
    }
  }
  return @{ outlook = $outlook; ns = $ns }
}

function Search-EchoformOutlookFolderTree {
  param(
    $ParentFolder,
    [string]$TargetNorm,
    [bool]$SubstringMode,
    [int]$Depth,
    [int]$MaxDepth,
    [string]$SkipEntryId
  )
  if ($null -eq $ParentFolder -or $Depth -gt $MaxDepth) { return $null }
  $subFolders = $null
  try { $subFolders = $ParentFolder.Folders } catch { return $null }
  if ($null -eq $subFolders) { return $null }
  $count = 0
  try { $count = [int]$subFolders.Count } catch { return $null }
  for ($i = 1; $i -le $count; $i++) {
    $child = $null
    try { $child = $subFolders.Item($i) } catch { continue }
    if ($null -eq $child) { continue }
    $childId = ''
    try { $childId = [string]$child.EntryID } catch {}
    if ($SkipEntryId -and $childId -eq $SkipEntryId) { continue }

    $childName = ''
    try { $childName = [string]$child.Name } catch {}
    $childNorm = Normalize-EchoformSearchText $childName
    if ($childNorm) {
      if (-not $SubstringMode -and $childNorm -eq $TargetNorm) {
        return $child
      }
      if ($SubstringMode -and $childNorm.IndexOf($TargetNorm, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        return $child
      }
    }

    if ($Depth -lt $MaxDepth) {
      $nested = Search-EchoformOutlookFolderTree -ParentFolder $child -TargetNorm $TargetNorm -SubstringMode $SubstringMode -Depth ($Depth + 1) -MaxDepth $MaxDepth -SkipEntryId $SkipEntryId
      if ($null -ne $nested) { return $nested }
    }
  }
  return $null
}

function Find-EchoformOutlookFolder {
  param(
    $Ns,
    [string]$FolderName,
    [bool]$CreateIfMissing = $false
  )
  $inbox = $Ns.GetDefaultFolder(6)
  $rawName = if ($null -ne $FolderName) { $FolderName.Trim() } else { '' }
  if (-not $rawName) {
    return $inbox
  }

  $normName = Normalize-EchoformSearchText $rawName
  $arabicInboxNorm = Normalize-EchoformSearchText 'البريد الوارد'
  $inboxActualNorm = Normalize-EchoformSearchText ([string]$inbox.Name)
  if ($normName -eq 'inbox' -or $normName -eq $arabicInboxNorm -or ($inboxActualNorm -and $normName -eq $inboxActualNorm)) {
    return $inbox
  }

  $cleanTarget = $rawName
  if ($cleanTarget -match '[/\\\\]') {
    $segments = @($cleanTarget -split '[/\\\\]' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($segments.Count -gt 0) {
      $firstNorm = Normalize-EchoformSearchText $segments[0]
      if ($firstNorm -eq 'inbox' -or $firstNorm -eq $arabicInboxNorm -or ($inboxActualNorm -and $firstNorm -eq $inboxActualNorm)) {
        if ($segments.Count -eq 1) { return $inbox }
        $cleanTarget = $segments[$segments.Count - 1]
      } else {
        $cleanTarget = $segments[$segments.Count - 1]
      }
    }
  }
  $targetNorm = Normalize-EchoformSearchText $cleanTarget
  if (-not $targetNorm) { return $inbox }

  $root = $null
  try { $root = $inbox.Parent } catch { $root = $null }
  $inboxId = ''
  try { $inboxId = [string]$inbox.EntryID } catch {}

  # Pass 1: exact case-insensitive (and Arabic-normalized) match across Inbox.Folders and Inbox.Parent.Folders (depth up to 3)
  $found = Search-EchoformOutlookFolderTree -ParentFolder $inbox -TargetNorm $targetNorm -SubstringMode $false -Depth 1 -MaxDepth 3 -SkipEntryId ''
  if ($null -ne $found) { return $found }
  if ($null -ne $root) {
    $found = Search-EchoformOutlookFolderTree -ParentFolder $root -TargetNorm $targetNorm -SubstringMode $false -Depth 1 -MaxDepth 3 -SkipEntryId $inboxId
    if ($null -ne $found) { return $found }
  }

  # Pass 2: substring match across Inbox.Folders and Inbox.Parent.Folders (depth up to 3)
  $found = Search-EchoformOutlookFolderTree -ParentFolder $inbox -TargetNorm $targetNorm -SubstringMode $true -Depth 1 -MaxDepth 3 -SkipEntryId ''
  if ($null -ne $found) { return $found }
  if ($null -ne $root) {
    $found = Search-EchoformOutlookFolderTree -ParentFolder $root -TargetNorm $targetNorm -SubstringMode $true -Depth 1 -MaxDepth 3 -SkipEntryId $inboxId
    if ($null -ne $found) { return $found }
  }

  if ($CreateIfMissing) {
    try {
      return $inbox.Folders.Add($cleanTarget)
    } catch {
      if ($null -ne $root) {
        try {
          return $root.Folders.Add($cleanTarget)
        } catch {
          $retry = Search-EchoformOutlookFolderTree -ParentFolder $inbox -TargetNorm $targetNorm -SubstringMode $false -Depth 1 -MaxDepth 3 -SkipEntryId ''
          if ($null -ne $retry) { return $retry }
          $retryRoot = Search-EchoformOutlookFolderTree -ParentFolder $root -TargetNorm $targetNorm -SubstringMode $false -Depth 1 -MaxDepth 3 -SkipEntryId ''
          if ($null -ne $retryRoot) { return $retryRoot }
          throw
        }
      }
      throw
    }
  }

  return $null
}

function Find-EchoformOutlookEmails {
  param(
    $Folder,
    [string]$SenderQuery = '',
    [string]$SubjectQuery = '',
    [int]$MaxScan = 200
  )
  $foundEmails = New-Object System.Collections.ArrayList
  if ($null -eq $Folder) { return $foundEmails.ToArray() }

  $items = $Folder.Items
  if ($null -eq $items) { return $foundEmails.ToArray() }
  try {
    [void]$items.Sort('[ReceivedTime]', $true)
  } catch {
    # Continue scanning even if a virtual/special folder refuses Sort
  }

  $total = 0
  try { $total = [int]$items.Count } catch { $total = 0 }
  if ($total -le 0) { return $foundEmails.ToArray() }

  $scanLimit = [Math]::Min($total, $MaxScan)
  $hasSenderQ = -not [string]::IsNullOrWhiteSpace($SenderQuery)
  $hasSubjectQ = -not [string]::IsNullOrWhiteSpace($SubjectQuery)

  for ($i = 1; $i -le $scanLimit; $i++) {
    $item = $null
    try { $item = $items.Item($i) } catch { continue }
    if ($null -eq $item) { continue }

    $itemClass = 0
    try { $itemClass = [int]$item.Class } catch { continue }
    if ($itemClass -ne 43) { continue }

    $senderName = ''
    $senderEmail = ''
    $subject = ''
    try { $senderName = [string]$item.SenderName } catch {}
    try { $senderEmail = [string]$item.SenderEmailAddress } catch {}
    try { $subject = [string]$item.Subject } catch {}

    if ($hasSenderQ) {
      $senderHaystack = ($senderName + ' ' + $senderEmail + ' ' + $subject)
      if (-not (Test-EchoformQueryMatch -Haystack $senderHaystack -Query $SenderQuery)) {
        continue
      }
    }

    if ($hasSubjectQ) {
      if (-not (Test-EchoformQueryMatch -Haystack $subject -Query $SubjectQuery)) {
        continue
      }
    }

    [void]$foundEmails.Add($item)
  }

  return $foundEmails.ToArray()
}

function Focus-EchoformOutlookWindow {
  param($Outlook, $Item = $null)
  if ($null -ne $Item) {
    try {
      $insp = $Item.GetInspector
      if ($null -ne $insp) { [void]$insp.Activate() }
    } catch {}
  } elseif ($null -ne $Outlook) {
    try {
      $exp = $Outlook.ActiveExplorer()
      if ($null -ne $exp) { [void]$exp.Activate() }
    } catch {}
  }
  try {
    $proc = Get-Process -Name 'OUTLOOK' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($null -ne $proc) {
      [void][EchoformWin32]::TryFocusWindow($proc.MainWindowHandle)
    }
  } catch {}
}

function Invoke-EchoformOp {
  param(
    [string]$Op,
    $Params
  )

  if ($Op -eq 'ping') {
    return @{ pong = $true }
  }

  if ($Op -eq 'get_active_window') {
    $hwnd = [EchoformWin32]::GetForegroundWindow()
    $sb = New-Object System.Text.StringBuilder 512
    [void][EchoformWin32]::GetWindowText($hwnd, $sb, $sb.Capacity)
    [uint32]$pidOut = 0
    [void][EchoformWin32]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
    $proc = if ($pidOut -gt 0) { Get-Process -Id $pidOut -ErrorAction SilentlyContinue } else { $null }
    $procName = if ($proc -and $proc.ProcessName) { [string]$proc.ProcessName } else { '' }
    $uiControl = ''
    try {
      $el = [System.Windows.Automation.AutomationElement]::FocusedElement
      if ($null -ne $el -and $el.Current.Name) {
        $uiControl = [string]$el.Current.Name
      }
    } catch {
      $uiControl = ''
    }
    return @{
      processName = $procName
      windowTitle = $sb.ToString()
      uiControl = $uiControl
    }
  }

  if ($Op -eq 'locate_window') {
    $targetApp = if ($null -ne $Params -and $null -ne $Params.targetApp) { [string]$Params.targetApp } else { '' }
    $targetProc = if ($null -ne $Params -and $null -ne $Params.targetProc) { [string]$Params.targetProc } else { '' }
    $targetWin = if ($null -ne $Params -and $null -ne $Params.targetWin) { [string]$Params.targetWin } else { '' }
    $targetEl = if ($null -ne $Params -and $null -ne $Params.targetEl) { [string]$Params.targetEl } else { '' }

    $procToken = ($targetProc -replace '\\.exe$', '').Trim()
    $winFull = $targetWin.Trim()
    $appFull = $targetApp.Trim()

    $escProc = if ($procToken) { [System.Management.Automation.WildcardPattern]::Escape($procToken) } else { '' }
    $escWin = if ($winFull) { [System.Management.Automation.WildcardPattern]::Escape($winFull) } else { '' }
    $escApp = if ($appFull) { [System.Management.Automation.WildcardPattern]::Escape($appFull) } else { '' }

    $candidates = @(Get-Process | Where-Object {
      $_.MainWindowHandle -ne 0 -and
      $_.MainWindowTitle -notlike 'Echoform Capture*' -and
      $_.MainWindowTitle -notlike 'Echoform Workforce*'
    })

    $matches = @()
    if ($procToken) {
      $matches = @($candidates | Where-Object { $_.ProcessName -ieq $procToken })
      if ($matches.Count -eq 0) {
        $matches = @($candidates | Where-Object { $_.ProcessName -like "*$escProc*" })
      }
      if ($matches.Count -gt 1 -and $winFull) {
        $narrowed = @($matches | Where-Object { $_.MainWindowTitle -like "*$escWin*" })
        if ($narrowed.Count -gt 0) { $matches = $narrowed }
      }
    }
    if ($matches.Count -eq 0 -and $winFull) {
      $matches = @($candidates | Where-Object { $_.MainWindowTitle -like "*$escWin*" })
    }
    if ($matches.Count -eq 0 -and $appFull -and $appFull -ine 'Desktop Application') {
      $matches = @($candidates | Where-Object { $_.ProcessName -ieq $appFull })
      if ($matches.Count -eq 0) {
        $matches = @($candidates | Where-Object { $_.MainWindowTitle -like "*$escApp*" -or $_.ProcessName -like "*$escApp*" })
      }
    }

    if ($matches.Count -eq 0) {
      return @{ found = $false; reason = ('No running window matched ' + $targetApp) }
    }

    $distinctProcs = @($matches | Select-Object -ExpandProperty ProcessName -Unique)
    if ($distinctProcs.Count -gt 1) {
      return @{
        found = $false
        ambiguous = $true
        reason = ("Ambiguous target '{0}' matched multiple applications: {1}" -f $targetApp, ($distinctProcs -join ', '))
      }
    }

    $match = $matches[0]
    $hwnd = $match.MainWindowHandle
    $rect = New-Object EchoformWin32+RECT
    [void][EchoformWin32]::GetWindowRect($hwnd, [ref]$rect)
    $boxLeft = $rect.Left
    $boxTop = $rect.Top
    $boxWidth = [Math]::Max(80, $rect.Right - $rect.Left)
    $boxHeight = [Math]::Max(40, $rect.Bottom - $rect.Top)
    $tx = [int](($rect.Left + $rect.Right) / 2)
    $ty = [int](($rect.Top + $rect.Bottom) / 2)
    $uiaMatched = $false
    $hasUiaRect = $false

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
            if (-not [double]::IsInfinity($b.Width) -and -not [double]::IsNaN($b.Width) -and $b.Width -gt 0 -and $b.Height -gt 0) {
              $hasUiaRect = $true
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
        $hasUiaRect = $false
      }
    }

    return @{
      found = $true
      hwnd = [int64]$hwnd
      processName = [string]$match.ProcessName
      windowTitle = [string]$match.MainWindowTitle
      uiaMatched = $uiaMatched
      hasUiaRect = $hasUiaRect
      tx = $tx
      ty = $ty
      boxLeft = $boxLeft
      boxTop = $boxTop
      boxWidth = $boxWidth
      boxHeight = $boxHeight
    }
  }

  if ($Op -eq 'execute_action') {
    $hwndNum = if ($null -ne $Params -and $null -ne $Params.hwnd) { [int64]$Params.hwnd } else { [int64]0 }
    $hwnd = [IntPtr]$hwndNum
    $tx = if ($null -ne $Params -and $null -ne $Params.tx) { [int]$Params.tx } else { 0 }
    $ty = if ($null -ne $Params -and $null -ne $Params.ty) { [int]$Params.ty } else { 0 }
    $targetEl = if ($null -ne $Params -and $null -ne $Params.targetEl) { [string]$Params.targetEl } else { '' }
    $hotkey = if ($null -ne $Params -and $null -ne $Params.hotkey) { [string]$Params.hotkey } else { '' }
    $sendKeysRaw = if ($null -ne $Params -and $null -ne $Params.sendKeysRaw) { [string]$Params.sendKeysRaw } else { '' }
    $lookupVal = if ($null -ne $Params -and $null -ne $Params.lookupVal) { [string]$Params.lookupVal } else { '' }
    $hasUiaRect = if ($null -ne $Params -and $null -ne $Params.hasUiaRect) { [bool]$Params.hasUiaRect } else { $false }

    $invokedVia = 'none'
    $physicalMouseMoved = $false
    $windowFocused = $false
    $keysSent = ''
    $uiaDone = $false
    $failed = $false
    $failReason = ''

    if ($hwnd -eq [IntPtr]::Zero) {
      return @{
        mode = 'twin_cursor_uia'
        failed = $true
        reason = 'Invalid target window handle (0); OS input aborted.'
        windowFocused = $false
        physicalMouseMoved = $false
        invokedVia = 'none'
        keysSent = ''
      }
    }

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
    if (-not $uiaDone -or $sendKeysRaw) {
      if (-not $uiaDone -and -not $hasUiaRect -and -not $sendKeysRaw) {
        $failed = $true
        $failReason = "UIA control '$targetEl' has no clickable bounding rectangle; aborted instead of blind center click."
      } else {
        $p1 = New-Object EchoformWin32+POINT
        $p2 = New-Object EchoformWin32+POINT
        $waited = 0
        while ($waited -lt 1200) {
          [void][EchoformWin32]::GetCursorPos([ref]$p1)
          Start-Sleep -Milliseconds 120
          [void][EchoformWin32]::GetCursorPos([ref]$p2)
          if ($p1.X -eq $p2.X -and $p1.Y -eq $p2.Y) { break }
          $waited += 120
        }

        $origCursor = New-Object EchoformWin32+POINT
        [void][EchoformWin32]::GetCursorPos([ref]$origCursor)
        $origFg = [EchoformWin32]::GetForegroundWindow()

        try {
          $windowFocused = [EchoformWin32]::TryFocusWindow($hwnd)
          if (-not $windowFocused) {
            $failed = $true
            $failReason = 'Failed to bring target window to foreground (Windows foreground lock or elevated UIPI target); OS input aborted.'
          } else {
            if (-not $uiaDone -and $hasUiaRect) {
              [void][EchoformWin32]::SetCursorPos($tx, $ty)
              [EchoformWin32]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
              Start-Sleep -Milliseconds 15
              [EchoformWin32]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
              $invokedVia = 'twin_cursor_micro_slice_restore'
              $physicalMouseMoved = $true
            }

            if ($sendKeysRaw) {
              $codes = $sendKeysRaw.Split([string[]]@('|||'), [System.StringSplitOptions]::RemoveEmptyEntries)
              $sentAny = $false
              foreach ($code in $codes) {
                if (-not [EchoformWin32]::IsWindowActiveOrOwned($hwnd)) {
                  $failed = $true
                  $failReason = 'Target window lost foreground focus before SendKeys completed; remaining keys aborted.'
                  break
                }
                [System.Windows.Forms.SendKeys]::SendWait($code)
                $sentAny = $true
                Start-Sleep -Milliseconds 40
              }
              if ($sentAny) {
                $keysSent = $hotkey.Trim()
                if ($invokedVia -eq 'none') {
                  $invokedVia = 'sendkeys_hotkey'
                }
              }
            }

            if (-not $failed -and -not $uiaDone -and $hasUiaRect -and $lookupVal) {
              if (-not [EchoformWin32]::IsWindowActiveOrOwned($hwnd)) {
                $failed = $true
                $failReason = 'Target window lost foreground focus before typing value; input aborted.'
              } else {
                $escaped = ($lookupVal -replace '([+^%~(){}\\[\\]])', '{$1}')
                [System.Windows.Forms.SendKeys]::SendWait($escaped)
                $keysSent = if ($keysSent) { "$keysSent + value" } else { 'typed_value' }
              }
            }
          }
        } finally {
          # Always restore the human's real pointer and active foreground window, even on error
          if ($physicalMouseMoved) {
            [void][EchoformWin32]::SetCursorPos($origCursor.X, $origCursor.Y)
          }
          if ($windowFocused -and $origFg -ne [IntPtr]::Zero -and $origFg -ne $hwnd) {
            [void][EchoformWin32]::SetForegroundWindow($origFg)
          }
        }
      }
    }

    return @{
      mode = 'twin_cursor_uia'
      failed = $failed
      reason = $failReason
      windowFocused = $windowFocused
      physicalMouseMoved = $physicalMouseMoved
      invokedVia = $invokedVia
      keysSent = $keysSent
    }
  }

  if ($Op -eq 'outlook_action') {
    $action = if ($null -ne $Params -and $null -ne $Params.outlookAction) { ([string]$Params.outlookAction).Trim().ToLowerInvariant() } else { '' }
    $senderQuery = if ($null -ne $Params -and $null -ne $Params.senderQuery) { ([string]$Params.senderQuery).Trim() } else { '' }
    $subjectQuery = if ($null -ne $Params -and $null -ne $Params.subjectQuery) { ([string]$Params.subjectQuery).Trim() } else { '' }
    $sourceFolder = if ($null -ne $Params -and $null -ne $Params.sourceFolder -and ([string]$Params.sourceFolder).Trim()) { ([string]$Params.sourceFolder).Trim() } else { 'Inbox' }
    $targetFolder = if ($null -ne $Params -and $null -ne $Params.targetFolder) { ([string]$Params.targetFolder).Trim() } else { '' }
    $createFolderIfMissing = if ($null -ne $Params -and $null -ne $Params.createFolderIfMissing) { [bool]$Params.createFolderIfMissing } else { $true }
    $openAfterMove = if ($null -ne $Params -and $null -ne $Params.openAfterMove) { [bool]$Params.openAfterMove } else { $false }
    $moveAll = if ($null -ne $Params -and $null -ne $Params.moveAll) { [bool]$Params.moveAll } else { $false }
    $replyBody = if ($null -ne $Params -and $null -ne $Params.replyBody) { [string]$Params.replyBody } else { '' }
    $recipient = if ($null -ne $Params -and $null -ne $Params.recipient) { ([string]$Params.recipient).Trim() } else { '' }
    $autoSend = if ($null -ne $Params -and $null -ne $Params.autoSend) { [bool]$Params.autoSend } else { $false }

    if (-not $action) {
      return @{
        ok = $false
        failed = $true
        method = 'outlook_com'
        action = ''
        error = 'outlookAction is required (expected: move_email, open_email, read_email, reply_email, send_email, list_folders).'
      }
    }

    try {
      $conn = Get-EchoformOutlookApp
      $outlook = $conn.outlook
      $ns = $conn.ns

      if ($action -eq 'list_folders') {
        $inbox = $ns.GetDefaultFolder(6)
        $topFolders = New-Object System.Collections.ArrayList
        $inboxSubfolders = New-Object System.Collections.ArrayList
        try {
          $rootFolders = $inbox.Parent.Folders
          for ($i = 1; $i -le $rootFolders.Count; $i++) {
            try { [void]$topFolders.Add([string]$rootFolders.Item($i).Name) } catch {}
          }
        } catch {}
        try {
          $inFolders = $inbox.Folders
          for ($i = 1; $i -le $inFolders.Count; $i++) {
            try { [void]$inboxSubfolders.Add([string]$inFolders.Item($i).Name) } catch {}
          }
        } catch {}
        return @{
          ok = $true
          failed = $false
          method = 'outlook_com'
          action = 'list_folders'
          inboxName = [string]$inbox.Name
          topLevelFolders = @($topFolders.ToArray())
          inboxSubfolders = @($inboxSubfolders.ToArray())
        }
      }

      if ($action -eq 'send_email') {
        if ($autoSend -and -not $recipient) {
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = 'send_email'
            error = 'recipient is required when autoSend is true.'
          }
        }
        if (-not $recipient -and -not $subjectQuery -and -not $replyBody) {
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = 'send_email'
            error = 'send_email requires at least one of recipient, subjectQuery, or replyBody.'
          }
        }
        $mail = $outlook.CreateItem(0)
        if ($recipient) { $mail.To = $recipient }
        if ($subjectQuery) { $mail.Subject = $subjectQuery }
        if ($replyBody) { $mail.Body = $replyBody }
        $mailTo = try { [string]$mail.To } catch { $recipient }
        $mailSubject = try { [string]$mail.Subject } catch { $subjectQuery }
        $sent = $false
        if ($autoSend) {
          [void]$mail.Send()
          $sent = $true
        } else {
          [void]$mail.Display()
          Focus-EchoformOutlookWindow -Outlook $outlook -Item $mail
        }
        return @{
          ok = $true
          failed = $false
          method = 'outlook_com'
          action = 'send_email'
          to = $mailTo
          subject = $mailSubject
          sent = $sent
          draftOpened = (-not $sent)
        }
      }

      if ($action -eq 'move_email' -or $action -eq 'open_email' -or $action -eq 'read_email' -or $action -eq 'reply_email') {
        if ($action -eq 'move_email' -and -not $targetFolder) {
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = 'move_email'
            error = 'targetFolder is required for move_email.'
          }
        }
        if ($action -eq 'move_email' -and -not $senderQuery -and -not $subjectQuery) {
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = 'move_email'
            error = 'move_email requires senderQuery or subjectQuery so Echoform never moves an arbitrary email.'
          }
        }

        $srcFolder = Find-EchoformOutlookFolder -Ns $ns -FolderName $sourceFolder -CreateIfMissing $false
        if ($null -eq $srcFolder) {
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = $action
            error = ("Source Outlook folder '" + $sourceFolder + "' was not found.")
          }
        }

        $matched = @(Find-EchoformOutlookEmails -Folder $srcFolder -SenderQuery $senderQuery -SubjectQuery $subjectQuery -MaxScan 200)
        if ($matched.Count -eq 0) {
          $queryParts = @()
          if ($senderQuery) { $queryParts += ("sender='" + $senderQuery + "'") }
          if ($subjectQuery) { $queryParts += ("subject='" + $subjectQuery + "'") }
          $queryDesc = if ($queryParts.Count -gt 0) { $queryParts -join ', ' } else { 'any email' }
          return @{
            ok = $false
            failed = $true
            method = 'outlook_com'
            action = $action
            sourceFolder = [string]$srcFolder.Name
            error = ("No matching email found in '" + [string]$srcFolder.Name + "' for " + $queryDesc + " (scanned up to 200 most recent emails).")
          }
        }

        if ($action -eq 'move_email') {
          $destFolder = Find-EchoformOutlookFolder -Ns $ns -FolderName $targetFolder -CreateIfMissing $createFolderIfMissing
          if ($null -eq $destFolder) {
            return @{
              ok = $false
              failed = $true
              method = 'outlook_com'
              action = 'move_email'
              error = ("Target Outlook folder '" + $targetFolder + "' was not found and createFolderIfMissing is false.")
            }
          }

          $toMove = if ($moveAll) { $matched } else { @($matched[0]) }
          $sameFolder = $false
          try { $sameFolder = ([string]$srcFolder.EntryID -eq [string]$destFolder.EntryID) } catch {}

          $hasFirst = $false
          $firstSubject = ''
          $firstSender = ''
          $firstReceived = ''
          $firstMovedItem = $null
          $movedCount = 0

          foreach ($item in $toMove) {
            $subj = try { [string]$item.Subject } catch { '' }
            $sndr = try { [string]$item.SenderName } catch { '' }
            $rcvd = try { ([datetime]$item.ReceivedTime).ToString('o') } catch { try { [string]$item.ReceivedTime } catch { '' } }
            if (-not $hasFirst) {
              $hasFirst = $true
              $firstSubject = $subj
              $firstSender = $sndr
              $firstReceived = $rcvd
            }
            if ($sameFolder) {
              if ($null -eq $firstMovedItem) { $firstMovedItem = $item }
            } else {
              $movedRef = $item.Move($destFolder)
              if ($null -eq $firstMovedItem) { $firstMovedItem = $movedRef }
              $movedCount += 1
            }
          }

          try {
            $exp = $outlook.ActiveExplorer()
            if ($null -ne $exp) {
              $exp.CurrentFolder = $destFolder
            }
          } catch {}

          if ($openAfterMove -and $null -ne $firstMovedItem) {
            try {
              [void]$firstMovedItem.Display()
              Focus-EchoformOutlookWindow -Outlook $outlook -Item $firstMovedItem
            } catch {}
          }

          return @{
            ok = $true
            failed = $false
            method = 'outlook_com'
            action = 'move_email'
            movedCount = $movedCount
            matchedCount = $matched.Count
            matchedSubject = $firstSubject
            matchedSender = $firstSender
            receivedTime = $firstReceived
            sourceFolder = [string]$srcFolder.Name
            targetFolder = [string]$destFolder.Name
            alreadyInTargetFolder = $sameFolder
          }
        }

        if ($action -eq 'open_email') {
          $item = $matched[0]
          $subj = try { [string]$item.Subject } catch { '' }
          $sndr = try { [string]$item.SenderName } catch { '' }
          $rcvd = try { ([datetime]$item.ReceivedTime).ToString('o') } catch { try { [string]$item.ReceivedTime } catch { '' } }
          [void]$item.Display()
          Focus-EchoformOutlookWindow -Outlook $outlook -Item $item
          return @{
            ok = $true
            failed = $false
            method = 'outlook_com'
            action = 'open_email'
            matchedCount = $matched.Count
            matchedSubject = $subj
            matchedSender = $sndr
            receivedTime = $rcvd
            sourceFolder = [string]$srcFolder.Name
          }
        }

        if ($action -eq 'read_email') {
          $item = $matched[0]
          $subj = try { [string]$item.Subject } catch { '' }
          $sndr = try { [string]$item.SenderName } catch { '' }
          $sndrEmail = try { [string]$item.SenderEmailAddress } catch { '' }
          $rcvd = try { ([datetime]$item.ReceivedTime).ToString('o') } catch { try { [string]$item.ReceivedTime } catch { '' } }
          $rawBody = try { if ($null -ne $item.Body) { [string]$item.Body } else { '' } } catch { '' }
          $bodyPreview = if ($rawBody.Length -gt 0) { $rawBody.Substring(0, [Math]::Min(500, $rawBody.Length)) } else { '' }
          return @{
            ok = $true
            failed = $false
            method = 'outlook_com'
            action = 'read_email'
            matchedCount = $matched.Count
            matchedSubject = $subj
            matchedSender = $sndr
            senderEmail = $sndrEmail
            receivedTime = $rcvd
            sourceFolder = [string]$srcFolder.Name
            bodyPreview = $bodyPreview
          }
        }

        if ($action -eq 'reply_email') {
          $item = $matched[0]
          $subj = try { [string]$item.Subject } catch { '' }
          $sndr = try { [string]$item.SenderName } catch { '' }
          $reply = $item.Reply()
          if ($recipient) { $reply.To = $recipient }
          if ($replyBody) {
            $existingBody = try { [string]$reply.Body } catch { '' }
            $reply.Body = $replyBody + [Environment]::NewLine + [Environment]::NewLine + $existingBody
          }
          $replySubj = try { [string]$reply.Subject } catch { '' }
          $replyTo = try { [string]$reply.To } catch { $recipient }
          $sent = $false
          if ($autoSend) {
            [void]$reply.Send()
            $sent = $true
          } else {
            [void]$reply.Display()
            Focus-EchoformOutlookWindow -Outlook $outlook -Item $reply
          }
          return @{
            ok = $true
            failed = $false
            method = 'outlook_com'
            action = 'reply_email'
            matchedSubject = $subj
            matchedSender = $sndr
            replySubject = $replySubj
            to = $replyTo
            sent = $sent
            draftOpened = (-not $sent)
          }
        }
      }

      return @{
        ok = $false
        failed = $true
        method = 'outlook_com'
        action = $action
        error = ("Unsupported outlookAction '" + $action + "'. Expected one of: move_email, open_email, read_email, reply_email, send_email, list_folders.")
      }
    } catch {
      $errMsg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
      return @{
        ok = $false
        failed = $true
        method = 'outlook_com'
        action = $action
        error = $errMsg
      }
    }
  }

  throw ("Unknown PowerShell host operation: " + $Op)
}
`;

const PS_HOST_PERSISTENT_SCRIPT = `
try {
${PS_HOST_CORE_SCRIPT}
} catch {
  $bootErr = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
  $bootErr = ($bootErr -replace '[\\r\\n]+', ' ').Trim()
  [Console]::Out.WriteLine('${PS_BOOT_ERROR_PREFIX}' + $bootErr)
  [Console]::Out.Flush()
  exit 1
}

[Console]::Out.WriteLine('${PS_READY_SENTINEL}')
[Console]::Out.Flush()

while ($true) {
  $rawLine = [Console]::In.ReadLine()
  if ($null -eq $rawLine) { break }
  $trimmed = $rawLine.Trim()
  if (-not $trimmed) { continue }
  $reqId = 'unknown'
  try {
    $req = $trimmed | ConvertFrom-Json
    if ($null -ne $req.id) { $reqId = [string]$req.id }
    $op = if ($null -ne $req.op) { [string]$req.op } else { '' }
    $data = Invoke-EchoformOp -Op $op -Params $req.params
    $envelope = @{ ok = $true; id = $reqId; data = $data }
  } catch {
    $errMsg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
    $envelope = @{ ok = $false; id = $reqId; error = $errMsg }
  }
  $jsonOut = ConvertTo-EchoformAsciiJson ($envelope | ConvertTo-Json -Compress -Depth 6)
  [Console]::Out.WriteLine(('${PS_RES_PREFIX}' + $reqId + '__') + $jsonOut)
  [Console]::Out.WriteLine(('${PS_DONE_PREFIX}' + $reqId + '__'))
  [Console]::Out.Flush()
}
`;

const PS_HOST_ONESHOT_SCRIPT = `
${PS_HOST_CORE_SCRIPT}
$reqId = 'oneshot'
try {
  $req = [string]($env:ECHOFORM_PS_REQ_JSON) | ConvertFrom-Json
  if ($null -ne $req.id) { $reqId = [string]$req.id }
  $op = if ($null -ne $req.op) { [string]$req.op } else { '' }
  $data = Invoke-EchoformOp -Op $op -Params $req.params
  $envelope = @{ ok = $true; id = $reqId; data = $data }
} catch {
  $errMsg = if ($_.Exception -and $_.Exception.Message) { [string]$_.Exception.Message } else { [string]$_ }
  $envelope = @{ ok = $false; id = $reqId; error = $errMsg }
}
$jsonOut = ConvertTo-EchoformAsciiJson ($envelope | ConvertTo-Json -Compress -Depth 6)
[Console]::Out.WriteLine(('${PS_RES_PREFIX}' + $reqId + '__') + $jsonOut)
[Console]::Out.WriteLine(('${PS_DONE_PREFIX}' + $reqId + '__'))
[Console]::Out.Flush()
`;

function killChildProcessSafely(child) {
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.destroy();
    }
  } catch {
    // Ignore stream teardown errors
  }
  try {
    if (!child.killed) {
      child.kill(process.platform === 'win32' ? undefined : 'SIGKILL');
    }
  } catch {
    // Best-effort process termination
  }
}

/**
 * One-shot JSON-framed PowerShell fallback (used only if persistent host startup fails for a
 * non-ENOENT reason). Shares PS_HOST_CORE_SCRIPT with zero string interpolation and tracks
 * the child in `activePsChildren` so emergency stop / shutdown kills it immediately.
 */
function execPowerShellOneShot(op, params = {}, timeoutMs = PS_ACTION_TIMEOUT_MS, isAction = true) {
  return new Promise((resolve, reject) => {
    if (isAction && emergencyStopActive) {
      reject(makeEmergencyStopError());
      return;
    }

    const reqId = `fallback_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const reqJson = serializeJsonAsciiSafe({ id: reqId, op, params });

    let child;
    try {
      child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '-'],
        {
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ECHOFORM_PS_REQ_JSON: reqJson },
        }
      );
    } catch (err) {
      reject(
        new Error(
          `PowerShell executable (powershell.exe) could not be spawned: ${err instanceof Error ? err.message : String(err)}`
        )
      );
      return;
    }

    activePsChildren.add(child);
    let settled = false;
    let stdout = '';
    let stderr = '';

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activePsChildren.delete(child);
      if (err) reject(err);
      else resolve(val);
    };

    const timer = setTimeout(() => {
      killChildProcessSafely(child);
      finish(new Error(`PowerShell fallback operation "${op}" timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk;
    });

    child.on('error', (err) => {
      const spawnErr = new Error(
        `PowerShell executable (powershell.exe) could not be spawned (${err?.code || 'ERR'}): ${err?.message || String(err)}`
      );
      spawnErr.code = err?.code || 'PS_SPAWN_ERROR';
      finish(spawnErr);
    });

    child.on('exit', (code) => {
      if (isAction && emergencyStopActive) {
        finish(makeEmergencyStopError());
        return;
      }
      const doneSentinel = `${PS_DONE_PREFIX}${reqId}__`;
      const lines = stdout.split(/\r?\n/);
      const doneIdx = lines.findIndex((l) => l.replace(/^\uFEFF/, '').trim() === doneSentinel);
      if (doneIdx !== -1) {
        try {
          const envelope = parseFramedPsResponse(lines.slice(0, doneIdx), reqId);
          if (envelope && envelope.ok === false) {
            finish(new Error(envelope.error || `PowerShell fallback operation "${op}" failed`));
            return;
          }
          finish(null, envelope && envelope.ok === true && 'data' in envelope ? envelope.data : envelope);
          return;
        } catch (parseErr) {
          finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
          return;
        }
      }
      const errDetail = stderr.trim() || `PowerShell fallback exited with code ${code ?? 'null'}`;
      finish(new Error(errDetail));
    });

    try {
      child.stdin.end(buildPsHostBootstrapCommand(PS_HOST_ONESHOT_SCRIPT));
    } catch (writeErr) {
      killChildProcessSafely(child);
      finish(writeErr instanceof Error ? writeErr : new Error(String(writeErr)));
    }
  });
}

/**
 * Persistent PowerShell host for Windows Win32/UIA automation and active-window telemetry.
 * Pre-loads .NET assemblies and compiles EchoformWin32 C# helpers ONCE at startup, then
 * serves sequential JSON requests over stdin/stdout delimited by unique per-request sentinels.
 */
class PsHostSession {
  constructor(options = {}) {
    this.command = options.command || 'powershell.exe';
    this.args = options.args || [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      '-',
    ];
    this.spawnFn = options.spawnFn || spawn;
    this.bootstrapScript =
      options.bootstrapScript !== undefined
        ? options.bootstrapScript
        : PS_HOST_PERSISTENT_SCRIPT;
    this.useRawBootstrap = Boolean(options.useRawBootstrap);
    this.bootTimeoutMs = options.bootTimeoutMs ?? PS_BOOT_TIMEOUT_MS;
    this.isEmergencyStoppedFn =
      options.isEmergencyStoppedFn || (() => emergencyStopActive);
    this.fallbackExecFn = options.fallbackExecFn || null;

    this.proc = null;
    this.ready = false;
    this.booting = false;
    this.bootTimer = null;
    this.disposed = false;
    this.stdoutBuf = '';
    this.recentStderr = '';
    this.reqSeq = 0;
    this.queue = [];
    this.inFlight = null;
    this.activeWindowCoalesced = null;
    this.spawnCount = 0;
    this.lastSpawnError = null;
  }

  warmup() {
    if (this.disposed || this.proc || this.booting) return;
    this._startProcess();
  }

  isRunning() {
    return Boolean(this.proc && !this.proc.killed);
  }

  _nextRequestId() {
    this.reqSeq += 1;
    return `${this.reqSeq}_${crypto.randomBytes(4).toString('hex')}`;
  }

  _clearBootTimer() {
    if (this.bootTimer !== null) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  _resolveItem(item, value) {
    if (!item || item.settled) return;
    item.settled = true;
    if (item.timer) {
      clearTimeout(item.timer);
      item.timer = null;
    }
    if (item.queueTimer) {
      clearTimeout(item.queueTimer);
      item.queueTimer = null;
    }
    item.resolve(value);
  }

  _rejectItem(item, err) {
    if (!item || item.settled) return;
    item.settled = true;
    if (item.timer) {
      clearTimeout(item.timer);
      item.timer = null;
    }
    if (item.queueTimer) {
      clearTimeout(item.queueTimer);
      item.queueTimer = null;
    }
    item.reject(err);
  }

  _killCurrentProc() {
    this._clearBootTimer();
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    this.booting = false;
    this.stdoutBuf = '';
    this.recentStderr = '';
    if (proc) {
      killChildProcessSafely(proc);
    }
  }

  _failAllQueued(err) {
    const queued = this.queue.splice(0, this.queue.length);
    for (const item of queued) {
      this._rejectItem(item, err);
    }
  }

  _startProcess() {
    if (this.disposed || this.proc || this.booting) return;
    this.booting = true;
    this.ready = false;
    this.stdoutBuf = '';
    this.recentStderr = '';
    this.lastSpawnError = null;
    this.spawnCount += 1;

    let child;
    try {
      child = this.spawnFn(this.command, this.args, {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      this.booting = false;
      this.lastSpawnError = err;
      const spawnErr = new Error(
        `PowerShell host could not spawn (${err?.code || 'ERR'}): ${err?.message || String(err)}`
      );
      spawnErr.code = err?.code || 'PS_SPAWN_ERROR';
      spawnErr.isSpawnError = true;
      this._failAllQueued(spawnErr);
      return;
    }

    this.proc = child;
    if (child.stdout && typeof child.stdout.setEncoding === 'function') {
      child.stdout.setEncoding('utf8');
    }
    if (child.stderr && typeof child.stderr.setEncoding === 'function') {
      child.stderr.setEncoding('utf8');
    }
    if (child.stdin) {
      child.stdin.on('error', () => {
        // Broken pipe is handled via process exit/error cleanup
      });
    }

    child.stdout.on('data', (chunk) => {
      this._onStdout(child, String(chunk));
    });
    child.stderr.on('data', (chunk) => {
      this._onStderr(child, String(chunk));
    });
    child.on('error', (err) => {
      this._onProcessError(child, err);
    });
    child.on('exit', (code, signal) => {
      this._onProcessExit(child, code, signal);
    });

    this.bootTimer = setTimeout(() => {
      if (this.proc !== child || this.ready) return;
      const bootErr = new Error(
        `PowerShell host did not become ready within ${this.bootTimeoutMs}ms`
      );
      bootErr.code = 'PS_BOOT_TIMEOUT';
      this._killCurrentProc();
      if (this.inFlight) {
        const cur = this.inFlight;
        this.inFlight = null;
        this._rejectItem(cur, bootErr);
      }
      this._failAllQueued(bootErr);
    }, this.bootTimeoutMs);
    if (typeof this.bootTimer.unref === 'function') {
      this.bootTimer.unref();
    }

    if (this.bootstrapScript) {
      const bootstrapLine = this.useRawBootstrap
        ? this.bootstrapScript
        : buildPsHostBootstrapCommand(this.bootstrapScript);
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(bootstrapLine);
        }
      } catch (err) {
        this._onProcessError(child, err);
      }
    }
  }

  _onStderr(child, chunk) {
    if (child !== this.proc) return;
    this.recentStderr = (this.recentStderr + chunk).slice(-2048);
  }

  _onStdout(child, chunk) {
    if (child !== this.proc) return;
    this.stdoutBuf += chunk;
    let nlIdx;
    while ((nlIdx = this.stdoutBuf.indexOf('\n')) !== -1) {
      const rawLine = this.stdoutBuf.slice(0, nlIdx).replace(/\r$/, '');
      this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
      this._handleStdoutLine(child, rawLine);
      if (this.proc !== child) break;
    }
  }

  _handleStdoutLine(child, rawLine) {
    if (child !== this.proc) return;
    const clean = rawLine.replace(/^\uFEFF/, '');
    const trimmed = clean.trim();

    if (!this.ready) {
      if (trimmed === PS_READY_SENTINEL) {
        this.ready = true;
        this.booting = false;
        this._clearBootTimer();
        this._pump();
        return;
      }
      if (trimmed.startsWith(PS_BOOT_ERROR_PREFIX)) {
        const msg =
          trimmed.slice(PS_BOOT_ERROR_PREFIX.length).trim() ||
          'PowerShell host bootstrap failed';
        const bootErr = new Error(msg);
        bootErr.code = 'PS_BOOT_ERROR';
        this._killCurrentProc();
        this._failAllQueued(bootErr);
      }
      return;
    }

    if (!this.inFlight) return;
    const doneSentinel = `${PS_DONE_PREFIX}${this.inFlight.id}__`;
    if (trimmed === doneSentinel) {
      const item = this.inFlight;
      this.inFlight = null;
      try {
        const envelope = parseFramedPsResponse(item.lines, item.id);
        if (envelope && envelope.ok === false) {
          this._rejectItem(
            item,
            new Error(envelope.error || `PowerShell operation "${item.op}" failed`)
          );
        } else {
          const payload =
            envelope && envelope.ok === true && 'data' in envelope
              ? envelope.data
              : envelope;
          this._resolveItem(item, payload);
        }
      } catch (parseErr) {
        this._rejectItem(
          item,
          parseErr instanceof Error ? parseErr : new Error(String(parseErr))
        );
      }
      this._pump();
      return;
    }

    if (this.inFlight.lines.length < 5000) {
      this.inFlight.lines.push(clean);
    }
  }

  _onProcessError(child, err) {
    if (child !== this.proc) return;
    this.lastSpawnError = err;
    const spawnErr = new Error(
      `PowerShell host could not spawn (${err?.code || 'ERR'}): ${err?.message || String(err)}`
    );
    spawnErr.code = err?.code || 'PS_SPAWN_ERROR';
    spawnErr.isSpawnError = true;
    this._killCurrentProc();
    if (this.inFlight) {
      const cur = this.inFlight;
      this.inFlight = null;
      this._rejectItem(cur, spawnErr);
    }
    this._failAllQueued(spawnErr);
  }

  _onProcessExit(child, code, signal) {
    if (child !== this.proc) return;
    const wasReady = this.ready;
    const stderrSummary = this.recentStderr.trim();
    this._clearBootTimer();
    this.proc = null;
    this.ready = false;
    this.booting = false;
    this.stdoutBuf = '';
    this.recentStderr = '';

    const detail = stderrSummary ? `: ${stderrSummary.slice(-400)}` : '';
    const exitErr = new Error(
      `PowerShell host exited unexpectedly (code=${code ?? 'null'}, signal=${signal || 'none'})${detail}`
    );
    exitErr.code = wasReady ? 'PS_HOST_CRASH' : 'PS_BOOT_EXIT';

    if (this.inFlight) {
      const cur = this.inFlight;
      this.inFlight = null;
      this._rejectItem(cur, exitErr);
    }

    if (!wasReady) {
      this._failAllQueued(exitErr);
      return;
    }

    if (!this.disposed && this.queue.length > 0) {
      this._pump();
    }
  }

  _onInFlightTimeout(item) {
    if (this.inFlight !== item || item.settled) return;
    this.inFlight = null;
    const timeoutErr = new Error(
      `PowerShell operation "${item.op}" timed out after ${item.timeoutMs}ms`
    );
    timeoutErr.code = 'PS_TIMEOUT';
    this._killCurrentProc();
    this._rejectItem(item, timeoutErr);
    if (!this.disposed && this.queue.length > 0) {
      this._pump();
    }
  }

  _pump() {
    if (this.disposed || this.inFlight || this.queue.length === 0) return;

    if (!this.proc) {
      this._startProcess();
      return;
    }
    if (!this.ready) return;

    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item || item.settled) continue;
      if (item.queueTimer) {
        clearTimeout(item.queueTimer);
        item.queueTimer = null;
      }
      if (item.isAction && this.isEmergencyStoppedFn()) {
        this._rejectItem(item, makeEmergencyStopError());
        continue;
      }

      this.inFlight = item;
      item.lines = [];
      item.timer = setTimeout(() => {
        this._onInFlightTimeout(item);
      }, item.timeoutMs);
      if (typeof item.timer.unref === 'function') {
        item.timer.unref();
      }

      const payloadLine = serializeJsonAsciiSafe({
        id: item.id,
        op: item.op,
        params: item.params,
      });

      try {
        if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
          throw new Error('PowerShell host stdin is not writable');
        }
        this.proc.stdin.write(`${payloadLine}\r\n`);
      } catch (writeErr) {
        this.inFlight = null;
        this._rejectItem(
          item,
          writeErr instanceof Error ? writeErr : new Error(String(writeErr))
        );
        this._killCurrentProc();
        if (!this.disposed && this.queue.length > 0) {
          this._pump();
        }
      }
      return;
    }
  }

  _enqueueRequest(op, params, options) {
    const priority = options.priority || (op === 'get_active_window' ? 'normal' : 'high');
    const timeoutMs =
      options.timeoutMs ??
      (op === 'get_active_window'
        ? ACTIVE_WINDOW_TIMEOUT_MS
        : op === 'outlook_action'
          ? PS_OUTLOOK_TIMEOUT_MS
          : PS_ACTION_TIMEOUT_MS);
    const isAction =
      options.isAction !== undefined
        ? Boolean(options.isAction)
        : op === 'locate_window' || op === 'execute_action' || op === 'outlook_action';

    if (this.disposed) {
      const err = new Error('PowerShell host is shut down');
      err.code = 'PS_DISPOSED';
      return Promise.reject(err);
    }
    if (isAction && this.isEmergencyStoppedFn()) {
      return Promise.reject(makeEmergencyStopError());
    }

    return new Promise((resolve, reject) => {
      const item = {
        id: this._nextRequestId(),
        op,
        params: params || {},
        priority,
        timeoutMs,
        isAction,
        resolve,
        reject,
        settled: false,
        timer: null,
        queueTimer: null,
        lines: [],
      };

      // Queue-wait timeout protects callers (e.g. 5s active window probes) from waiting
      // indefinitely behind a slow action or cold boot without killing the host process.
      item.queueTimer = setTimeout(() => {
        if (item.settled || this.inFlight === item) return;
        const idx = this.queue.indexOf(item);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
        }
        const err = new Error(
          `PowerShell operation "${op}" timed out waiting in queue after ${timeoutMs}ms`
        );
        err.code = 'PS_QUEUE_TIMEOUT';
        this._rejectItem(item, err);
      }, timeoutMs);
      if (typeof item.queueTimer.unref === 'function') {
        item.queueTimer.unref();
      }

      if (priority === 'high') {
        let insertAt = 0;
        while (insertAt < this.queue.length && this.queue[insertAt].priority === 'high') {
          insertAt += 1;
        }
        this.queue.splice(insertAt, 0, item);
      } else {
        this.queue.push(item);
      }

      this._pump();
    });
  }

  async request(op, params = {}, options = {}) {
    const isActiveWindow = op === 'get_active_window';
    const isAction =
      options.isAction !== undefined
        ? Boolean(options.isAction)
        : op === 'locate_window' || op === 'execute_action' || op === 'outlook_action';
    const timeoutMs =
      options.timeoutMs ??
      (isActiveWindow
        ? ACTIVE_WINDOW_TIMEOUT_MS
        : op === 'outlook_action'
          ? PS_OUTLOOK_TIMEOUT_MS
          : PS_ACTION_TIMEOUT_MS);

    if (isActiveWindow && this.activeWindowCoalesced) {
      return this.activeWindowCoalesced;
    }

    const run = async () => {
      try {
        return await this._enqueueRequest(op, params, { ...options, isAction, timeoutMs });
      } catch (err) {
        const canFallback =
          typeof this.fallbackExecFn === 'function' &&
          !this.disposed &&
          !err?.isSpawnError &&
          err?.code !== 'EMERGENCY_STOP' &&
          (err?.code === 'PS_BOOT_EXIT' ||
            err?.code === 'PS_BOOT_ERROR' ||
            err?.code === 'PS_BOOT_TIMEOUT') &&
          !(isAction && this.isEmergencyStoppedFn());
        if (canFallback) {
          console.warn(
            `[Echoform Desktop] Persistent PowerShell host unavailable (${err.message}); falling back to one-shot execution for "${op}".`
          );
          return this.fallbackExecFn(op, params, timeoutMs, isAction);
        }
        throw err;
      }
    };

    const promise = run();
    if (isActiveWindow) {
      this.activeWindowCoalesced = promise.finally(() => {
        if (this.activeWindowCoalesced === promise) {
          this.activeWindowCoalesced = null;
        }
      });
      return this.activeWindowCoalesced;
    }
    return promise;
  }

  emergencyStop() {
    const stopErr = makeEmergencyStopError();
    this._killCurrentProc();
    if (this.inFlight) {
      const cur = this.inFlight;
      this.inFlight = null;
      this._rejectItem(cur, stopErr);
    }
    this._failAllQueued(stopErr);
    this.activeWindowCoalesced = null;
  }

  dispose() {
    this.disposed = true;
    const shutdownErr = new Error('PowerShell host shut down');
    shutdownErr.code = 'PS_DISPOSED';
    this._killCurrentProc();
    if (this.inFlight) {
      const cur = this.inFlight;
      this.inFlight = null;
      this._rejectItem(cur, shutdownErr);
    }
    this._failAllQueued(shutdownErr);
    this.activeWindowCoalesced = null;
  }
}

const psHost = new PsHostSession({
  fallbackExecFn: execPowerShellOneShot,
  isEmergencyStoppedFn: () => emergencyStopActive,
});

function execFileAsync(command, args, timeoutMs = ACTIVE_WINDOW_TIMEOUT_MS) {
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

let activeWindowProbe = null;

/**
 * Single-flight wrapper: the renderer poller, global hotkeys and the worker can
 * all ask at once; share one OS probe instead of piling up requests.
 */
function getActiveWindowInfo() {
  if (activeWindowProbe) return activeWindowProbe;
  activeWindowProbe = getActiveWindowInfoUncached().finally(() => {
    activeWindowProbe = null;
  });
  return activeWindowProbe;
}

/**
 * Lightweight cross-platform OS active window detector with Privacy Guard blocklist.
 * Enables Echoform Capture to detect context switches across native apps
 * (e.g. Outlook -> CoreBank terminal -> Excel) while flagging/pausing on sensitive windows.
 */
async function getActiveWindowInfoUncached() {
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
      const info = await psHost.request(
        'get_active_window',
        {},
        { priority: 'normal', timeoutMs: ACTIVE_WINDOW_TIMEOUT_MS, isAction: false }
      );
      const trimmedProc = String(info?.processName || '').trim();
      const trimmedTitle = String(info?.windowTitle || '').trim();
      const trimmedControl = String(info?.uiControl || '').trim();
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

async function syncBlocklistFromBackend(baseUrl) {
  try {
    const res = await httpJsonRequest(
      `${baseUrl}/api/admin/security`,
      'GET',
      null,
      1500
    );
    if (
      res.statusCode >= 200 &&
      res.statusCode < 300 &&
      Array.isArray(res.data?.sensitiveWindowBlocklist)
    ) {
      sensitiveWindowBlocklist = sanitizeBlocklist(
        res.data.sensitiveWindowBlocklist
      );
    }
  } catch {
    // Fail closed: retain current blocklist (always includes DEFAULT_SENSITIVE_BLOCKLIST)
  }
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
    console.log(
      `[Echoform Desktop] Reusing backend already listening on ${PROD_URL}. If it was started from an older build, stop it and relaunch.`
    );
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const serverEntry = resolveServerEntry();
  if (!serverEntry) {
    const msg =
      'Built server/dist/index.js not found. Run `npm install` and `npm run build` in the repo root, then relaunch.';
    console.warn(`[Echoform Desktop] ${msg}`);
    dialog.showErrorBox('Echoform backend not built', msg);
    return;
  }

  const repoRoot = app.isPackaged
    ? process.resourcesPath
    : path.resolve(__dirname, '..');
  const useSystemNode = !app.isPackaged;
  const nodeCommand = useSystemNode
    ? process.platform === 'win32'
      ? 'node.exe'
      : 'node'
    : process.execPath;
  const spawnEnv = {
    ...process.env,
    PORT: String(SERVER_PORT),
    // Local desktop backend: loopback only (no Windows Firewall prompt, no LAN
    // exposure of the job API that drives live SendKeys) + local demo auth.
    HOST: '127.0.0.1',
    ECHOFORM_AUTH_MODE: process.env.ECHOFORM_AUTH_MODE || 'demo_hybrid',
  };
  if (!useSystemNode) {
    spawnEnv.ELECTRON_RUN_AS_NODE = '1';
  }

  let spawnFailure = null;
  serverProcess = spawn(nodeCommand, [serverEntry], {
    cwd: repoRoot,
    env: spawnEnv,
    stdio: 'inherit',
    windowsHide: true,
  });

  serverProcess.on('error', (err) => {
    spawnFailure = `Could not start ${nodeCommand}: ${err && err.message ? err.message : String(err)}`;
    console.error(`[Echoform Desktop] ${spawnFailure}`);
    serverProcess = null;
  });

  serverProcess.on('exit', (code, signal) => {
    if (!spawnFailure && !isQuitting) {
      spawnFailure = `Backend process exited (code=${code}, signal=${signal || 'none'}). See the terminal output above.`;
      console.error(`[Echoform Desktop] ${spawnFailure}`);
    }
    serverProcess = null;
  });

  const start = Date.now();
  let healthy = false;
  while (Date.now() - start < 20000) {
    if (spawnFailure) break;
    if (await checkHealth(healthUrl)) {
      healthy = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 300));
  }

  if (healthy) {
    await syncBlocklistFromBackend(PROD_URL);
    return;
  }

  const reason =
    spawnFailure ||
    `Backend did not become healthy on ${healthUrl} within 20s. See the terminal output above.`;
  dialog.showErrorBox(
    'Echoform backend failed to start',
    `${reason}\n\nTry: npm install && npm run build (repo root), make sure port ${SERVER_PORT} is free, then relaunch.`
  );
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

  // Renderer crash & hang recovery
  mainWindow.webContents.on('render-process-gone', async (_event, details) => {
    console.error(
      `[Echoform Desktop] Renderer process gone (reason=${details?.reason || 'unknown'}, exitCode=${details?.exitCode ?? 'n/a'}).`
    );
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'error',
        title: 'Echoform window crashed',
        message: `The Echoform renderer stopped unexpectedly (${details?.reason || 'crashed'}).`,
        buttons: ['Reload', 'Close'],
        defaultId: 0,
        cancelId: 1,
      });
      if (response === 0 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(`${BASE_URL}${routePath}`);
      }
    } catch {
      // Window may already be closing
    }
  });

  mainWindow.on('unresponsive', async () => {
    console.warn('[Echoform Desktop] Main window became unresponsive.');
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const { response } = await dialog.showMessageBox(mainWindow, {
        type: 'warning',
        title: 'Echoform is not responding',
        message: 'The Echoform window stopped responding. Would you like to reload it?',
        buttons: ['Wait', 'Reload'],
        defaultId: 0,
        cancelId: 0,
      });
      if (response === 1 && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.reloadIgnoringCache();
      }
    } catch {
      // Ignore if closed while dialog pending
    }
  });

  mainWindow.webContents.on(
    'did-fail-load',
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame || errorCode === -3 /* ERR_ABORTED */) return;
      console.error(
        `[Echoform Desktop] Failed to load ${validatedURL}: (${errorCode}) ${errorDescription}`
      );
    }
  );

  mainWindow.loadURL(`${BASE_URL}${routePath}`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerDisplayAndMediaPermissions() {
  const allowedPermissions = [
    'media',
    'display-capture',
    'clipboard-read',
    'clipboard-sanitized-write',
  ];

  session.defaultSession.setPermissionRequestHandler(
    (webContents, permission, callback) => {
      const requestingUrl = webContents ? webContents.getURL() : '';
      if (!isAllowedEchoformUrl(requestingUrl)) {
        callback(false);
        return;
      }
      callback(allowedPermissions.includes(permission));
    }
  );

  if (typeof session.defaultSession.setPermissionCheckHandler === 'function') {
    session.defaultSession.setPermissionCheckHandler(
      (_webContents, permission, requestingOrigin) => {
        if (!isAllowedEchoformUrl(requestingOrigin)) {
          return false;
        }
        return allowedPermissions.includes(permission);
      }
    );
  }

  if (
    typeof session.defaultSession.setDisplayMediaRequestHandler === 'function'
  ) {
    session.defaultSession.setDisplayMediaRequestHandler(
      async (request, callback) => {
        try {
          const frameUrl = request?.frame?.url || '';
          if (frameUrl && !isAllowedEchoformUrl(frameUrl)) {
            callback({});
            return;
          }
          const sources = await desktopCapturer.getSources({
            types: ['screen', 'window'],
          });
          if (sources.length > 0) {
            // Note: on Windows useSystemPicker is macOS-only, so Electron falls back
            // to this handler (Capture UI normally passes an explicit source via getUserMedia).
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
    const workerToken = getWorkerBearerToken();
    if (
      workerToken &&
      isWorkerJobsPath(parsedUrl.pathname) &&
      isTrustedWorkerAuthHost(parsedUrl)
    ) {
      headers.Authorization = `Bearer ${workerToken}`;
    }

    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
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

const FORBIDDEN_MODIFIER_TOKENS = new Set([
  'win',
  'lwin',
  'rwin',
  'windows',
  'cmd',
  'command',
  'super',
  'meta',
  'os',
]);

function isBlockedSendKeysCode(code) {
  if (!code || typeof code !== 'string') return true;
  // Block destructive / focus-stealing / system-menu combos on the translated SendKeys form:
  // - Any Alt+F4 variant (incl. Ctrl+Alt+F4, Shift+Alt+F4, Menu+F4)
  // - Any Ctrl+F4 variant
  // - Ctrl+Alt+Del
  // - Shift+Del (permanent delete)
  // - Ctrl+Esc / Ctrl+Shift+Esc / Alt+Esc (Start menu / Task Manager / window switch)
  // - Alt+Tab (window switch)
  // - Alt+Space (window system menu, e.g. Alt+Space, C)
  // - Ctrl+W / Ctrl+Shift+W / Ctrl+Q (close tab/window / quit app)
  const blockedPatterns = [
    /%.*\{F4\}/i,
    /\^.*\{F4\}/i,
    /\^.*%.*\{DEL\}/i,
    /\+.*\{DEL\}/i,
    /[\^%].*\{ESC\}/i,
    /%.*\{TAB\}/i,
    /%.* /,
    /^\^\+?[wq]$/i,
  ];
  return blockedPatterns.some((re) => re.test(code));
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
    const tokens = combo
      .split('+')
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (tokens.length === 0) continue;

    // Reject if any OS/meta modifier or key appears anywhere in the combo
    if (tokens.some((t) => FORBIDDEN_MODIFIER_TOKENS.has(t))) {
      console.warn(`[Echoform Worker] Blocked OS-level hotkey sequence: "${rawHotkey}"`);
      return '';
    }

    let hasCtrl = false;
    let hasAlt = false;
    let hasShift = false;
    let unknownMod = false;
    const keyToken = tokens[tokens.length - 1];
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const mod = tokens[i];
      if (mod === 'ctrl' || mod === 'control') hasCtrl = true;
      else if (mod === 'alt' || mod === 'menu') hasAlt = true;
      else if (mod === 'shift') hasShift = true;
      else unknownMod = true;
    }
    if (unknownMod) {
      console.warn(`[Echoform Worker] Rejected unknown hotkey modifier in "${rawHotkey}"`);
      return '';
    }

    let keyCode = '';
    if (/^[a-z0-9]$/.test(keyToken)) {
      keyCode = keyToken;
    } else if (/^f([1-9]|1[0-2])$/.test(keyToken)) {
      keyCode = `{${keyToken.toUpperCase()}}`;
    } else if (namedKeyMap[keyToken]) {
      keyCode = namedKeyMap[keyToken];
    }

    if (!keyCode) continue;

    // Canonical modifier order (^, %, +) makes translated-code checks unambiguous
    const code = `${hasCtrl ? '^' : ''}${hasAlt ? '%' : ''}${hasShift ? '+' : ''}${keyCode}`;
    if (isBlockedSendKeysCode(code)) {
      console.warn(
        `[Echoform Worker] Blocked restricted hotkey "${combo}" (translated: "${code}") in sequence "${rawHotkey}"`
      );
      // Abort the entire multi-step sequence so follow-up keys (e.g. "c" after "alt+space") are never sent
      return '';
    }

    translated.push(code);
  }

  return translated.join('|||');
}

function killActivePowerShellChildren() {
  for (const child of Array.from(activePsChildren)) {
    killChildProcessSafely(child);
    activePsChildren.delete(child);
  }
}

const VALID_OUTLOOK_ACTIONS = new Set([
  'move_email',
  'open_email',
  'read_email',
  'reply_email',
  'send_email',
  'list_folders',
]);

function isOutlookComSpec(spec) {
  if (!spec || typeof spec !== 'object') return false;
  return (
    String(spec.automationStrategy || '').trim().toLowerCase() === 'outlook_com' ||
    Boolean(String(spec.outlookAction || '').trim())
  );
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
    if (!parsed || typeof parsed !== 'object') {
      return { executionMode: 'dry_run' };
    }
    const spec = { ...parsed };
    if (typeof parsed.automationStrategy === 'string' && parsed.automationStrategy.trim()) {
      spec.automationStrategy = parsed.automationStrategy.trim();
    }
    if (typeof parsed.outlookAction === 'string' && parsed.outlookAction.trim()) {
      spec.outlookAction = parsed.outlookAction.trim().toLowerCase();
    }
    if (isOutlookComSpec(spec)) {
      if (!spec.automationStrategy) {
        spec.automationStrategy = 'outlook_com';
      }
      if (typeof parsed.senderQuery === 'string') {
        spec.senderQuery = parsed.senderQuery.trim();
      }
      if (typeof parsed.subjectQuery === 'string') {
        spec.subjectQuery = parsed.subjectQuery.trim();
      }
      spec.sourceFolder =
        typeof parsed.sourceFolder === 'string' && parsed.sourceFolder.trim()
          ? parsed.sourceFolder.trim()
          : 'Inbox';
      if (typeof parsed.targetFolder === 'string') {
        spec.targetFolder = parsed.targetFolder.trim();
      }
      spec.createFolderIfMissing =
        typeof parsed.createFolderIfMissing === 'boolean'
          ? parsed.createFolderIfMissing
          : true;
      spec.openAfterMove =
        typeof parsed.openAfterMove === 'boolean' ? parsed.openAfterMove : false;
      spec.moveAll = typeof parsed.moveAll === 'boolean' ? parsed.moveAll : false;
      spec.autoSend = typeof parsed.autoSend === 'boolean' ? parsed.autoSend : false;
      if (typeof parsed.replyBody === 'string') {
        spec.replyBody = parsed.replyBody;
      } else if (typeof parsed.body === 'string') {
        spec.replyBody = parsed.body;
      }
      if (typeof parsed.recipient === 'string') {
        spec.recipient = parsed.recipient.trim();
      } else if (typeof parsed.to === 'string') {
        spec.recipient = parsed.to.trim();
      }
    }
    return spec;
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

function getOverlayUnionBounds() {
  const displays =
    typeof screen.getAllDisplays === 'function' ? screen.getAllDisplays() : [];
  if (!Array.isArray(displays) || displays.length === 0) {
    return screen.getPrimaryDisplay().bounds;
  }
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const d of displays) {
    const b = d && d.bounds;
    if (!b) continue;
    if (b.x < minX) minX = b.x;
    if (b.y < minY) minY = b.y;
    if (b.x + b.width > maxX) maxX = b.x + b.width;
    if (b.y + b.height > maxY) maxY = b.y + b.height;
  }
  if (!Number.isFinite(minX)) {
    return screen.getPrimaryDisplay().bounds;
  }
  return {
    x: Math.round(minX),
    y: Math.round(minY),
    width: Math.max(1, Math.round(maxX - minX)),
    height: Math.max(1, Math.round(maxY - minY)),
  };
}

function syncOverlayBounds() {
  const bounds = getOverlayUnionBounds();
  overlayOrigin = { x: bounds.x, y: bounds.y };
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    try {
      overlayWindow.setBounds(bounds);
    } catch {
      // Ignore transient display-change errors
    }
  }
  return bounds;
}

function physicalToDipCoords(physX, physY, physBox) {
  let dipX = Math.round(physX);
  let dipY = Math.round(physY);
  let dipBox = physBox
    ? {
        left: Math.round(physBox.left),
        top: Math.round(physBox.top),
        width: Math.max(1, Math.round(physBox.width)),
        height: Math.max(1, Math.round(physBox.height)),
      }
    : null;

  if (process.platform === 'win32') {
    try {
      if (typeof screen.screenToDipPoint === 'function') {
        const pt = screen.screenToDipPoint({ x: dipX, y: dipY });
        dipX = Math.round(pt.x);
        dipY = Math.round(pt.y);
      }
      if (dipBox && typeof screen.screenToDipRect === 'function') {
        const rect = screen.screenToDipRect(null, {
          x: dipBox.left,
          y: dipBox.top,
          width: dipBox.width,
          height: dipBox.height,
        });
        dipBox = {
          left: Math.round(rect.x),
          top: Math.round(rect.y),
          width: Math.max(1, Math.round(rect.width)),
          height: Math.max(1, Math.round(rect.height)),
        };
      }
    } catch {
      const sf = screen.getPrimaryDisplay().scaleFactor || 1;
      dipX = Math.round(physX / sf);
      dipY = Math.round(physY / sf);
      if (physBox) {
        dipBox = {
          left: Math.round(physBox.left / sf),
          top: Math.round(physBox.top / sf),
          width: Math.max(1, Math.round(physBox.width / sf)),
          height: Math.max(1, Math.round(physBox.height / sf)),
        };
      }
    }
  }

  return { x: dipX, y: dipY, box: dipBox };
}

function toOverlayLocalCoords(dipX, dipY, dipBox) {
  const ox = overlayOrigin.x || 0;
  const oy = overlayOrigin.y || 0;
  return {
    x: Math.round(dipX - ox),
    y: Math.round(dipY - oy),
    box: dipBox
      ? {
          left: Math.round(dipBox.left - ox),
          top: Math.round(dipBox.top - oy),
          width: Math.max(1, Math.round(dipBox.width)),
          height: Math.max(1, Math.round(dipBox.height)),
        }
      : undefined,
  };
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    return overlayWindow;
  }
  const bounds = syncOverlayBounds();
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
  overlayWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  overlayWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  overlayWindow.webContents.on('render-process-gone', (_event, details) => {
    console.warn(
      `[Echoform Desktop] Overlay renderer gone (reason=${details?.reason || 'unknown'}); recreating on next event.`
    );
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      overlayWindow.destroy();
    }
    overlayWindow = null;
    overlayReady = false;
  });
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
      win.webContents.send('echoform:overlay-event', {
        ...payload,
        stopHotkey: emergencyStopAccelerator || 'Ctrl+Shift+X',
      });
    }
  } catch {
    // Non-blocking overlay rendering failure
  }
}

async function runTwinCursorDesktopDemo() {
  ensureOverlayWindow();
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
      const screenX = Math.round(bounds.x + w * Math.min(0.86, Math.max(0.12, ag.offsetX + wp.dx)));
      const screenY = Math.round(bounds.y + h * Math.min(0.84, Math.max(0.14, ag.offsetY + wp.dy)));
      const local = toOverlayLocalCoords(screenX, screenY, {
        left: screenX - 68,
        top: screenY - 22,
        width: 136,
        height: 44,
      });
      await emitOverlayEvent({
        type: i === 4 ? 'click' : overlayMode === 'guide' ? 'guide' : 'move',
        cursorId: ag.cursorId,
        label: ag.label,
        color: ag.color,
        mode: overlayMode,
        speed: overlayActionSpeed,
        x: local.x,
        y: local.y,
        box: local.box,
        callout: overlayMode === 'guide' || i === 4 ? `${ag.label}: ${wp.note}` : undefined,
      });
    }
    await sleepMs(Math.max(420, speedDelayMs(overlayActionSpeed) + 260));
  }
  await sleepMs(900);
  await emitOverlayEvent({ type: 'clear' });
  return { ok: true, cursors: agents.length, physicalMouseMoved: false };
}

async function locateWindow(targetSpec, timeoutMs = PS_ACTION_TIMEOUT_MS) {
  return psHost.request(
    'locate_window',
    {
      targetApp: String(targetSpec?.targetApp || ''),
      targetProc: String(targetSpec?.targetProc || ''),
      targetWin: String(targetSpec?.targetWin || ''),
      targetEl: String(targetSpec?.targetEl || ''),
    },
    { priority: 'high', timeoutMs, isAction: true }
  );
}

function describeOutlookTarget(spec) {
  const sender = String(spec?.senderQuery || '').trim();
  const subject = String(spec?.subjectQuery || '').trim();
  if (sender && subject) return `"${sender}" (${subject})`;
  if (sender) return `${sender}'s`;
  if (subject) return `"${subject}"`;
  return 'matching';
}

function buildOutlookStartStatus(action, spec) {
  const target = describeOutlookTarget(spec);
  const dest = String(spec?.targetFolder || '').trim() || 'target folder';
  if (action === 'move_email') {
    return `Outlook COM: Moving ${target} email to ${dest}...`;
  }
  if (action === 'open_email') {
    return `Outlook COM: Opening ${target} email in Outlook...`;
  }
  if (action === 'read_email') {
    return `Outlook COM: Reading ${target} email in Outlook...`;
  }
  if (action === 'reply_email') {
    return `Outlook COM: Drafting reply to ${target} email...`;
  }
  if (action === 'send_email') {
    const to = String(spec?.recipient || '').trim() || 'recipient';
    return `Outlook COM: ${spec?.autoSend ? 'Sending' : 'Drafting'} email to ${to}...`;
  }
  if (action === 'list_folders') {
    return 'Outlook COM: Listing Outlook folders...';
  }
  return `Outlook COM: Running ${action}...`;
}

function buildOutlookCompleteStatus(action, res) {
  const subj = res?.matchedSubject
    ? ` ("${String(res.matchedSubject).slice(0, 48)}")`
    : '';
  if (action === 'move_email') {
    const count = Number(res?.movedCount || 0);
    const folder = String(res?.targetFolder || 'destination');
    if (res?.alreadyInTargetFolder) {
      return `Outlook COM: Email already in ${folder}${subj}`;
    }
    return `Outlook COM: Moved ${count} email${count === 1 ? '' : 's'} to ${folder}${subj}`;
  }
  if (action === 'open_email') {
    return `Outlook COM: Opened email${subj}`;
  }
  if (action === 'read_email') {
    return `Outlook COM: Read email${subj}`;
  }
  if (action === 'reply_email') {
    return `Outlook COM: ${res?.sent ? 'Sent' : 'Opened draft'} reply${subj}`;
  }
  if (action === 'send_email') {
    return `Outlook COM: ${res?.sent ? 'Sent' : 'Opened draft'} email`;
  }
  if (action === 'list_folders') {
    const topCount = Array.isArray(res?.topLevelFolders)
      ? res.topLevelFolders.length
      : 0;
    const subCount = Array.isArray(res?.inboxSubfolders)
      ? res.inboxSubfolders.length
      : 0;
    return `Outlook COM: Listed ${topCount + subCount} Outlook folders`;
  }
  return `Outlook COM: ${action} completed`;
}

function resolveOutlookAction(spec) {
  const explicit = String(spec?.outlookAction || '').trim().toLowerCase();
  if (explicit) return explicit;
  if (String(spec?.targetFolder || '').trim()) return 'move_email';
  const rawAction = String(spec?.action || '').trim().toLowerCase();
  if (rawAction.includes('move') || rawAction.includes('folder')) return 'move_email';
  if (rawAction.includes('reply')) return 'reply_email';
  if (rawAction.includes('send')) return 'send_email';
  if (rawAction.includes('read')) return 'read_email';
  if (rawAction.includes('list')) return 'list_folders';
  if (rawAction.includes('open')) return 'open_email';
  return '';
}

function getOutlookOverlayAnchor() {
  try {
    ensureOverlayWindow();
    const display =
      screen && typeof screen.getPrimaryDisplay === 'function'
        ? screen.getPrimaryDisplay()
        : null;
    const b =
      display && display.bounds
        ? display.bounds
        : { x: 0, y: 0, width: 1280, height: 720 };
    const dipX = Math.round(b.x + (b.width || 1280) * 0.5);
    const dipY = Math.round(b.y + 84);
    return toOverlayLocalCoords(dipX, dipY, null);
  } catch {
    return { x: 640, y: 84, box: undefined };
  }
}

async function executeOutlookComAction(job, rpaSpec) {
  if (emergencyStopActive) {
    return {
      ok: false,
      blocked: true,
      emergencyStop: true,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop active — Outlook COM automation aborted.',
    };
  }

  const targetApp = String(rpaSpec?.appName || job?.targetApp || 'Outlook Desktop');
  const targetWin = String(rpaSpec?.windowTitle || '');
  const privacyContext = [
    targetWin,
    String(rpaSpec?.subjectQuery || ''),
    String(rpaSpec?.targetFolder || ''),
  ]
    .filter(Boolean)
    .join(' ');
  const blockedSpec = matchSensitiveBlocklist(targetApp, privacyContext);
  if (blockedSpec) {
    return {
      ok: false,
      blocked: true,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      physicalMouseMoved: false,
      error: `Sensitive window blocklist matched "${blockedSpec}" — Outlook COM automation aborted.`,
      reason: `Sensitive window blocklist matched "${blockedSpec}" — Outlook COM automation aborted.`,
    };
  }

  const activeNow = await getActiveWindowInfo();
  if (activeNow && activeNow.isSensitiveWindow) {
    const rule = activeNow.matchedBlocklistRule || activeNow.appName;
    return {
      ok: false,
      blocked: true,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      physicalMouseMoved: false,
      error: `Active window matched sensitive blocklist "${rule}" — Outlook COM automation aborted.`,
      reason: `Active window matched sensitive blocklist "${rule}" — Outlook COM automation aborted.`,
    };
  }

  const outlookAction = resolveOutlookAction(rpaSpec);
  if (!outlookAction || !VALID_OUTLOOK_ACTIONS.has(outlookAction)) {
    const errMsg = outlookAction
      ? `Unsupported outlookAction "${outlookAction}". Expected one of: ${Array.from(VALID_OUTLOOK_ACTIONS).join(', ')}.`
      : 'outlookAction is required for Outlook COM automation.';
    return {
      ok: false,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: outlookAction,
      physicalMouseMoved: false,
      error: errMsg,
      reason: errMsg,
    };
  }

  const cursorId = (job && job.agentId) || 'echoform-outlook';
  const cursorLabel = '[AI] Outlook COM';
  const anchor = getOutlookOverlayAnchor();
  const startStatus = buildOutlookStartStatus(outlookAction, rpaSpec);

  await emitOverlayEvent({
    type: 'move',
    cursorId,
    label: cursorLabel,
    color: '#2C4A6E',
    mode: 'act',
    speed: overlayActionSpeed,
    x: anchor.x,
    y: anchor.y,
    callout: startStatus,
    hudStatus: startStatus,
  });

  if (emergencyStopActive) {
    return {
      ok: false,
      blocked: true,
      emergencyStop: true,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: outlookAction,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered before Outlook COM execution.',
    };
  }

  const params = {
    outlookAction,
    senderQuery: String(rpaSpec?.senderQuery || ''),
    subjectQuery: String(rpaSpec?.subjectQuery || ''),
    sourceFolder: String(rpaSpec?.sourceFolder || 'Inbox'),
    targetFolder: String(rpaSpec?.targetFolder || ''),
    createFolderIfMissing: rpaSpec?.createFolderIfMissing !== false,
    openAfterMove: Boolean(rpaSpec?.openAfterMove),
    moveAll: Boolean(rpaSpec?.moveAll),
    replyBody: String(rpaSpec?.replyBody || ''),
    recipient: String(rpaSpec?.recipient || ''),
    autoSend: Boolean(rpaSpec?.autoSend),
  };

  let res;
  try {
    res = await psHost.request('outlook_action', params, {
      priority: 'high',
      timeoutMs: PS_OUTLOOK_TIMEOUT_MS,
      isAction: true,
    });
  } catch (err) {
    if (emergencyStopActive || err?.code === 'EMERGENCY_STOP') {
      return {
        ok: false,
        blocked: true,
        emergencyStop: true,
        failed: true,
        method: 'outlook_com',
        mode: 'outlook_com',
        action: outlookAction,
        physicalMouseMoved: false,
        error: 'emergency_stop',
        reason: 'Emergency stop terminated active Outlook COM action.',
      };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    await emitOverlayEvent({
      type: 'move',
      cursorId,
      label: cursorLabel,
      color: '#D9381E',
      mode: 'act',
      speed: overlayActionSpeed,
      x: anchor.x,
      y: anchor.y,
      callout: `Outlook COM failed: ${errMsg.slice(0, 140)}`,
      hudStatus: `Outlook COM failed: ${errMsg.slice(0, 90)}`,
    });
    return {
      ok: false,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: outlookAction,
      physicalMouseMoved: false,
      error: errMsg,
      reason: errMsg,
    };
  }

  if (emergencyStopActive) {
    return {
      ok: false,
      blocked: true,
      emergencyStop: true,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: outlookAction,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered during Outlook COM execution.',
    };
  }

  if (!res || typeof res !== 'object') {
    const errMsg = 'Unexpected non-object response from Outlook COM PowerShell host.';
    return {
      ok: false,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: outlookAction,
      physicalMouseMoved: false,
      error: errMsg,
      reason: errMsg,
    };
  }

  if (res.ok === false || res.failed === true || res.error) {
    const errMsg = String(res.error || res.reason || 'Outlook COM automation failed.');
    await emitOverlayEvent({
      type: 'move',
      cursorId,
      label: cursorLabel,
      color: '#D9381E',
      mode: 'act',
      speed: overlayActionSpeed,
      x: anchor.x,
      y: anchor.y,
      callout: `Outlook COM failed: ${errMsg.slice(0, 140)}`,
      hudStatus: `Outlook COM failed: ${errMsg.slice(0, 90)}`,
    });
    return {
      ...res,
      ok: false,
      failed: true,
      method: 'outlook_com',
      mode: 'outlook_com',
      action: res.action || outlookAction,
      physicalMouseMoved: false,
      error: errMsg,
      reason: errMsg,
    };
  }

  const doneStatus = buildOutlookCompleteStatus(outlookAction, res);
  await emitOverlayEvent({
    type: 'click',
    cursorId,
    label: cursorLabel,
    color: '#1D6F52',
    mode: 'act',
    speed: overlayActionSpeed,
    x: anchor.x,
    y: anchor.y,
    callout: doneStatus,
    hudStatus: doneStatus,
  });

  return {
    ...res,
    ok: true,
    failed: false,
    method: 'outlook_com',
    mode: 'outlook_com',
    action: res.action || outlookAction,
    physicalMouseMoved: false,
    invokedVia: 'outlook_com',
  };
}

async function executeWin32DesktopAction(job, rpaSpec) {
  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: isOutlookComSpec(rpaSpec) ? 'outlook_com' : 'twin_cursor_uia',
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop active — OS input aborted.',
    };
  }

  if (isOutlookComSpec(rpaSpec)) {
    return executeOutlookComAction(job, rpaSpec);
  }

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

  const rawHotkey = String(rpaSpec.hotkey || '').trim();
  const translatedSendKeys = translateHotkeyToSendKeys(rawHotkey);
  if (rawHotkey && !translatedSendKeys) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      physicalMouseMoved: false,
      reason: `Hotkey "${rawHotkey}" is blocked by Echoform desktop safety policy — OS input aborted.`,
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

  const shouldType =
    rpaSpec.shouldType === true ||
    rpaSpec.action === 'type' ||
    rpaSpec.action === 'copy_paste';
  const rawValueToType = shouldType
    ? String(rpaSpec.inputValue ?? rpaSpec.lookupValue ?? '')
        .replace(/[\r\n]+/g, ' ')
        .replace(/[\x00-\x1F\x7F]/g, '')
    : '';

  // Phase A: Locate target HWND & UIA control BoundingRectangle via persistent PowerShell host
  // WITHOUT moving the user's real mouse.
  let located;
  try {
    located = await locateWindow(
      {
        targetApp,
        targetProc: String(rpaSpec.processName || ''),
        targetWin,
        targetEl: String(rpaSpec.targetElement || ''),
      },
      PS_ACTION_TIMEOUT_MS
    );
  } catch (err) {
    if (emergencyStopActive || err?.code === 'EMERGENCY_STOP') {
      return {
        blocked: true,
        emergencyStop: true,
        mode: 'twin_cursor_uia',
        windowFocused: false,
        physicalMouseMoved: false,
        error: 'emergency_stop',
        reason: 'Emergency stop triggered while locating target window.',
      };
    }
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered before actuation.',
    };
  }

  if (!located || !located.found) {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      invokedVia: 'none',
      reason: (located && located.reason) || `No running window matched ${targetApp}`,
    };
  }

  // Re-check the Privacy Guard sensitive blocklist against the ACTUAL matched window
  const blockedLocated = matchSensitiveBlocklist(
    located.processName,
    located.windowTitle
  );
  if (blockedLocated) {
    return {
      blocked: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      reason: `Matched window "${located.processName} — ${located.windowTitle || ''}" matched sensitive blocklist "${blockedLocated}" — OS input aborted.`,
    };
  }

  // Convert DPI-aware physical pixel coords to Electron DIPs, then to overlay-local coords
  ensureOverlayWindow();
  const dipCoords = physicalToDipCoords(located.tx, located.ty, {
    left: located.boxLeft,
    top: located.boxTop,
    width: located.boxWidth,
    height: located.boxHeight,
  });
  const overlayCoords = toOverlayLocalCoords(
    dipCoords.x,
    dipCoords.y,
    dipCoords.box
  );

  const cursorId = job.agentId || 'echoform-ai';
  const cursorLabel = `[AI] ${targetApp}`;
  const cursorColor = overlayMode === 'guide' ? '#B4690E' : '#D9381E';
  const guideNote = rawHotkey
    ? `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp} · press ${rawHotkey}`
    : `Pointing: ${rpaSpec.targetElement || rpaSpec.action || targetApp}`;

  // Glide the independent Second AI Cursor on the click-through overlay (physical mouse untouched!)
  await emitOverlayEvent({
    type: overlayMode === 'guide' ? 'guide' : 'move',
    cursorId,
    label: cursorLabel,
    color: cursorColor,
    mode: overlayMode,
    speed: overlayActionSpeed,
    x: overlayCoords.x,
    y: overlayCoords.y,
    box: overlayCoords.box,
    callout: overlayMode === 'guide' ? guideNote : undefined,
  });
  await sleepMs(speedDelayMs(overlayActionSpeed));

  if (emergencyStopActive) {
    return {
      blocked: true,
      emergencyStop: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      error: 'emergency_stop',
      reason: 'Emergency stop triggered before actuation.',
    };
  }

  // Skydive Guide / Point mode: highlight and teach without clicking!
  if (overlayMode === 'guide') {
    await sleepMs(2200);
    return {
      mode: 'skydive_guide_overlay',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      uiaMatched: Boolean(located.uiaMatched),
      cursorTo: [dipCoords.x, dipCoords.y],
      invokedVia: 'guide_callout_only',
    };
  }

  // Never blind-click the window center when UIA failed to match the target element
  // and there is no safe hotkey to send.
  if (!located.uiaMatched && !translatedSendKeys) {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      windowFocused: false,
      physicalMouseMoved: false,
      processName: located.processName,
      uiaMatched: false,
      invokedVia: 'none',
      reason: `UIA control "${rpaSpec.targetElement || '(unspecified)'}" not found in ${located.processName}; aborted instead of blind window-center click.`,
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
    x: overlayCoords.x,
    y: overlayCoords.y,
    box: overlayCoords.box,
  });

  let actRes;
  try {
    actRes = await psHost.request(
      'execute_action',
      {
        hwnd: Number(located.hwnd),
        tx: Number(located.tx),
        ty: Number(located.ty),
        targetEl: String(rpaSpec.targetElement || ''),
        hotkey: rawHotkey,
        sendKeysRaw: translatedSendKeys,
        lookupVal: rawValueToType,
        hasUiaRect: Boolean(located.hasUiaRect),
      },
      { priority: 'high', timeoutMs: PS_ACTION_TIMEOUT_MS, isAction: true }
    );
  } catch (err) {
    if (emergencyStopActive || err?.code === 'EMERGENCY_STOP') {
      return {
        blocked: true,
        emergencyStop: true,
        mode: 'twin_cursor_uia',
        windowFocused: false,
        physicalMouseMoved: false,
        error: 'emergency_stop',
        reason: 'Emergency stop terminated active desktop action.',
      };
    }
    throw err;
  }

  if (!actRes || typeof actRes !== 'object') {
    return {
      failed: true,
      mode: 'twin_cursor_uia',
      reason: 'Unexpected non-object output from persistent Win32 PowerShell host.',
    };
  }

  return {
    ...actRes,
    processName: located.processName,
    uiaMatched: Boolean(located.uiaMatched),
    cursorTo: [dipCoords.x, dipCoords.y],
  };
}

function startJobHeartbeat(jobId, intervalMs = WORKER_HEARTBEAT_MS, baseUrl = PROD_URL) {
  let stopped = false;
  let inFlight = false;
  const url = `${baseUrl}/api/worker/jobs/${encodeURIComponent(jobId)}/heartbeat`;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (activeJobHeartbeat && activeJobHeartbeat.stop === stop) {
      activeJobHeartbeat = null;
    }
  };

  const sendBeat = async () => {
    if (stopped || inFlight || emergencyStopActive || isQuitting) return null;
    inFlight = true;
    try {
      const res = await httpJsonRequest(
        url,
        'POST',
        { workerId: WORKER_ID },
        4000
      );
      if (res.statusCode === 404 || res.statusCode === 409) {
        stop();
      } else if (res.statusCode < 200 || res.statusCode >= 300) {
        console.warn(
          `[Echoform Worker] Lease heartbeat for job ${jobId} returned status=${res.statusCode}.`
        );
      }
      return res;
    } catch (err) {
      console.warn(
        `[Echoform Worker] Lease heartbeat error for job ${jobId}:`,
        err instanceof Error ? err.message : String(err)
      );
      return null;
    } finally {
      inFlight = false;
    }
  };

  const timer = setInterval(() => {
    void sendBeat();
  }, intervalMs);
  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  const handle = { stop, sendBeat };
  activeJobHeartbeat = handle;
  return handle;
}

async function postWorkerJobResult(jobId, status, output) {
  const url = `${PROD_URL}/api/worker/jobs/${encodeURIComponent(jobId)}/result`;
  const payload = {
    status,
    workerId: WORKER_ID,
    output,
  };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await httpJsonRequest(url, 'POST', payload);
      if (res.statusCode >= 200 && res.statusCode < 300) {
        return true;
      }
      console.warn(
        `[Echoform Worker] Failed to post result for job ${jobId} (attempt ${attempt}, status=${res.statusCode}).`
      );
    } catch (err) {
      console.warn(
        `[Echoform Worker] Error posting result for job ${jobId} (attempt ${attempt}):`,
        err instanceof Error ? err.message : String(err)
      );
    }
    if (attempt < 2) {
      await sleepMs(500);
    }
  }
  return false;
}

async function pollDesktopWorkerJobsOnce() {
  if (workerPollInFlight || emergencyStopActive) return;
  workerPollInFlight = true;
  try {
    const listRes = await httpJsonRequest(
      `${PROD_URL}/api/worker/jobs?status=queued`,
      'GET'
    );
    if (listRes.statusCode === 401 || listRes.statusCode === 403) {
      if (!workerAuthWarned) {
        workerAuthWarned = true;
        const authHint = getWorkerBearerToken()
          ? 'Verify ECHOFORM_WORKER_TOKEN matches the backend worker token configuration.'
          : 'Sign in to the Echoform Workforce window (or set ECHOFORM_WORKER_TOKEN) so this desktop worker can claim jobs.';
        console.warn(
          `[Echoform Worker] Poll returned ${listRes.statusCode} (unauthenticated; auth=${describeWorkerAuthMode()}). ${authHint}`
        );
      }
      return;
    }
    if (listRes.statusCode < 200 || listRes.statusCode >= 300) {
      return;
    }
    workerAuthWarned = false;

    const jobs = Array.isArray(listRes.data) ? listRes.data : [];
    for (const job of jobs) {
      if (emergencyStopActive) break;
      if (!job || !job.id) continue;

      const rpaSpec = parseRpaSpec(job.actionScript);
      const executionMode = rpaSpec.executionMode === 'live' ? 'live' : 'dry_run';

      // Do not claim live desktop jobs when live execution is disabled (or on non-Windows),
      // so they stay queued for a live-enabled Windows worker instead of falsely completing.
      if (executionMode === 'live' && (!liveDesktopExecution || process.platform !== 'win32')) {
        if (!skippedLiveJobIds.has(job.id)) {
          skippedLiveJobIds.add(job.id);
          const why =
            process.platform !== 'win32'
              ? `platform=${process.platform} (requires win32)`
              : 'liveDesktopExecution=false (launch with --live-exec or enable Live Execution)';
          console.log(
            `[Echoform Worker] Leaving live job ${job.id} unclaimed (${why}).`
          );
        }
        continue;
      }

      const claimRes = await httpJsonRequest(
        `${PROD_URL}/api/worker/jobs/${encodeURIComponent(job.id)}/claim`,
        'POST',
        { workerId: WORKER_ID }
      );
      if (claimRes.statusCode === 401 || claimRes.statusCode === 403) {
        if (!workerAuthWarned) {
          workerAuthWarned = true;
          const authHint = getWorkerBearerToken()
            ? 'Verify ECHOFORM_WORKER_TOKEN matches the backend worker token configuration.'
            : 'Sign in to the Echoform Workforce window (or set ECHOFORM_WORKER_TOKEN).';
          console.warn(
            `[Echoform Worker] Claim returned ${claimRes.statusCode} (unauthenticated; auth=${describeWorkerAuthMode()}). ${authHint}`
          );
        }
        return;
      }
      if (claimRes.statusCode === 409) {
        console.log(
          `[Echoform Worker] Job ${job.id} already claimed by another worker (409); skipping.`
        );
        continue;
      }
      if (claimRes.statusCode < 200 || claimRes.statusCode >= 300) {
        continue;
      }

      const targetApp = job.targetApp || rpaSpec.appName || 'Desktop Application';
      const actionPreview = rpaSpec.outlookAction
        ? `outlook.${rpaSpec.outlookAction}`
        : rpaSpec.action
          ? String(rpaSpec.action).slice(0, 120)
          : job.actionScript
            ? String(job.actionScript).slice(0, 120)
            : 'uia.execute';
      console.log(
        `[Echoform Worker] Claimed job ${job.id} (${executionMode}, ${targetApp}: ${actionPreview})`
      );

      let finalStatus = 'completed';
      let resultOutput = JSON.stringify({
        workerId: WORKER_ID,
        simulated: true,
        mode: 'dry_run_simulated',
        executionMode,
        targetApp,
        action: actionPreview,
        timestamp: new Date().toISOString(),
        note: 'Simulated dry-run acknowledgment (no OS input performed).',
      });

      const heartbeat = startJobHeartbeat(job.id, WORKER_HEARTBEAT_MS, PROD_URL);
      try {
        if (process.platform === 'win32' && liveDesktopExecution && executionMode === 'live') {
          try {
            const execRes = await executeWin32DesktopAction(job, rpaSpec);
            if (
              emergencyStopActive ||
              (execRes &&
                (execRes.emergencyStop ||
                  execRes.blocked ||
                  execRes.failed ||
                  execRes.error))
            ) {
              finalStatus = 'failed';
            }
            resultOutput = JSON.stringify({
              workerId: WORKER_ID,
              simulated: false,
              targetApp,
              action: actionPreview,
              timestamp: new Date().toISOString(),
              ...execRes,
              ...(emergencyStopActive && !execRes?.error
                ? { error: 'emergency_stop' }
                : {}),
            });
          } catch (err) {
            finalStatus = 'failed';
            const isStop = emergencyStopActive || err?.code === 'EMERGENCY_STOP';
            const isOutlook = isOutlookComSpec(rpaSpec);
            resultOutput = JSON.stringify({
              workerId: WORKER_ID,
              simulated: false,
              mode: isOutlook ? 'outlook_com' : 'win32_live_uia',
              ...(isOutlook ? { ok: false, failed: true, method: 'outlook_com' } : {}),
              targetApp,
              action: actionPreview,
              timestamp: new Date().toISOString(),
              error: isStop
                ? 'emergency_stop'
                : err instanceof Error
                  ? err.message
                  : String(err),
            });
          }
        } else if (process.env.ECHOFORM_DESKTOP_WORKER_LIVE === '1') {
          const liveWindow = await getActiveWindowInfo();
          resultOutput = JSON.stringify({
            workerId: WORKER_ID,
            simulated: true,
            mode: 'live_telemetry',
            executionMode,
            targetApp,
            action: actionPreview,
            timestamp: new Date().toISOString(),
            activeWindow: liveWindow,
          });
        }
      } finally {
        heartbeat.stop();
      }

      await postWorkerJobResult(job.id, finalStatus, resultOutput);
    }
  } catch {
    // Non-blocking: backend may still be starting or offline
  } finally {
    workerPollInFlight = false;
  }
}

function startDesktopWorkerPoller(options = {}) {
  const force = Boolean(options && options.force);
  if (
    (!WORKER_MODE && !liveDesktopExecution && !force) ||
    workerPollTimer !== null ||
    emergencyStopActive
  ) {
    return false;
  }
  console.log(
    `[Echoform Worker] Starting background desktop worker poller (${WORKER_ID}) every ${WORKER_POLL_MS}ms (liveDesktopExecution=${liveDesktopExecution}, workerMode=${WORKER_MODE}, auth=${describeWorkerAuthMode()}, heartbeatMs=${WORKER_HEARTBEAT_MS})`
  );
  void pollDesktopWorkerJobsOnce();
  workerPollTimer = setInterval(() => {
    void pollDesktopWorkerJobsOnce();
  }, WORKER_POLL_MS);
  return true;
}

function stopDesktopWorkerPoller() {
  if (workerPollTimer !== null) {
    clearInterval(workerPollTimer);
    workerPollTimer = null;
  }
}

function getWorkerStatusSnapshot() {
  return {
    liveExecutionEnabled: Boolean(liveDesktopExecution),
    workerPollingActive: workerPollTimer !== null,
    platform: process.platform,
    outlookComSupported: process.platform === 'win32',
    emergencyStopActive: Boolean(emergencyStopActive),
  };
}

function setLiveExecutionEnabled(enabled) {
  const next = Boolean(enabled);
  liveDesktopExecution = next;
  if (next) {
    emergencyStopActive = false;
    skippedLiveJobIds.clear();
    ensureEmergencyStopShortcutRegistered({ warnOnFailure: false });
    if (process.platform === 'win32') {
      psHost.warmup();
    }
    startDesktopWorkerPoller({ force: true });
  } else if (!WORKER_MODE) {
    stopDesktopWorkerPoller();
  }
  console.log(
    `[Echoform Worker] Live desktop Win32/UIA & Outlook COM execution set to ${liveDesktopExecution} (workerPollingActive=${workerPollTimer !== null}, emergencyStopHotkey=${emergencyStopAccelerator || 'UNAVAILABLE'})`
  );
  return {
    ok: true,
    liveDesktopExecution,
    ...getWorkerStatusSnapshot(),
    emergencyStopHotkey: emergencyStopAccelerator || 'UNAVAILABLE',
  };
}

function triggerEmergencyStop() {
  emergencyStopActive = true;
  liveDesktopExecution = false;
  if (activeJobHeartbeat) {
    activeJobHeartbeat.stop();
    activeJobHeartbeat = null;
  }
  psHost.emergencyStop();
  killActivePowerShellChildren();
  stopDesktopWorkerPoller();
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.webContents.send('echoform:overlay-event', { type: 'clear' });
  }
  console.warn(
    `[Echoform Worker] EMERGENCY STOP triggered (${emergencyStopAccelerator || 'Ctrl+Shift+X'}) — liveDesktopExecution disabled, persistent PowerShell host & active actions terminated, and worker poller paused.`
  );
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('echoform:shortcut', {
      action: 'emergency-stop-worker',
    });
  }
}

function assertAllowedIpcSender(event) {
  const frameUrl = event?.senderFrame?.url || event?.sender?.getURL?.() || '';
  if (!isAllowedEchoformUrl(frameUrl)) {
    throw new Error(
      `Blocked IPC call from untrusted origin: ${frameUrl || '<empty>'}`
    );
  }
}

function registerIpcHandlers() {
  const getSourcesHandler = async (event) => {
    assertAllowedIpcSender(event);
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

  const getActiveWindowHandler = async (event) => {
    assertAllowedIpcSender(event);
    return getActiveWindowInfo();
  };

  const toggleMiniModeHandler = (event, enable) => {
    assertAllowedIpcSender(event);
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

  const setBlocklistHandler = (event, patterns) => {
    assertAllowedIpcSender(event);
    if (Array.isArray(patterns)) {
      sensitiveWindowBlocklist = sanitizeBlocklist(patterns);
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

  ipcMain.handle('echoform:get-worker-config', (event) => {
    assertAllowedIpcSender(event);
    return {
      workerMode: WORKER_MODE,
      workerId: WORKER_ID,
      workerAuthMode: getWorkerBearerToken() ? 'bearer_token' : 'session_cookie',
      liveDesktopExecution,
      workerPollingActive: workerPollTimer !== null,
      outlookComSupported: process.platform === 'win32',
      emergencyStopActive,
      overlayMode,
      overlayActionSpeed,
      platform: process.platform,
      emergencyStopHotkey: emergencyStopAccelerator || 'UNAVAILABLE',
    };
  });

  ipcMain.handle('echoform:get-worker-status', (event) => {
    assertAllowedIpcSender(event);
    return getWorkerStatusSnapshot();
  });

  ipcMain.handle('echoform:set-live-execution', (event, enabled) => {
    assertAllowedIpcSender(event);
    return setLiveExecutionEnabled(enabled);
  });

  ipcMain.handle('echoform:set-overlay-config', (event, cfg) => {
    assertAllowedIpcSender(event);
    if (cfg && typeof cfg === 'object') {
      if (cfg.overlayMode === 'act' || cfg.overlayMode === 'guide') {
        overlayMode = cfg.overlayMode;
      }
      if (
        cfg.overlayActionSpeed === 'deliberate' ||
        cfg.overlayActionSpeed === 'balanced' ||
        cfg.overlayActionSpeed === 'fast'
      ) {
        overlayActionSpeed = cfg.overlayActionSpeed;
      }
    }
    return { ok: true, overlayMode, overlayActionSpeed };
  });

  ipcMain.handle('echoform:run-twin-cursor-demo', async (event) => {
    assertAllowedIpcSender(event);
    return runTwinCursorDesktopDemo();
  });
}

function formatAcceleratorForDisplay(accel) {
  return accel.replace(
    /CommandOrControl/g,
    process.platform === 'darwin' ? 'Cmd' : 'Ctrl'
  );
}

function registerFirstAvailableShortcut(accelerators, handler, label) {
  for (const accel of accelerators) {
    try {
      const ok = globalShortcut.register(accel, handler);
      if (ok) {
        console.log(`[Echoform Desktop] Registered global shortcut ${accel} (${label}).`);
        return accel;
      }
      console.warn(
        `[Echoform Desktop] Global shortcut ${accel} (${label}) is already in use by another app.`
      );
    } catch (err) {
      console.warn(
        `[Echoform Desktop] Failed to register global shortcut ${accel} (${label}):`,
        err
      );
    }
  }
  console.error(
    `[Echoform Desktop] Could not register any global shortcut for ${label} (tried: ${accelerators.join(', ')}).`
  );
  return null;
}

function ensureEmergencyStopShortcutRegistered(options = {}) {
  const warnOnFailure = Boolean(options && options.warnOnFailure);
  if (emergencyStopAccelerator) {
    return emergencyStopAccelerator;
  }
  if (typeof app?.isReady === 'function' && !app.isReady()) {
    return null;
  }
  // Emergency kill-switch: immediately disables live OS execution, kills in-flight PowerShell, and clears AI cursors
  const registered = registerFirstAvailableShortcut(
    ['CommandOrControl+Shift+X', 'CommandOrControl+Alt+Shift+X'],
    triggerEmergencyStop,
    'emergency-stop-worker'
  );
  emergencyStopAccelerator = registered
    ? formatAcceleratorForDisplay(registered)
    : null;

  if (!emergencyStopAccelerator && warnOnFailure) {
    try {
      dialog.showErrorBox(
        'Echoform kill-switch hotkey unavailable',
        'Could not register global Ctrl+Shift+X (or Ctrl+Alt+Shift+X) for the live worker emergency stop because another application owns it. Close the conflicting app or disable Live Execution before running live desktop jobs.'
      );
    } catch {
      // Dialog may be unavailable in headless mode
    }
  }
  return emergencyStopAccelerator;
}

function registerGlobalShortcuts() {
  // Scope capture hotkeys to Capture mode and kill-switch to Worker/Live mode so
  // running desktop:capture and desktop:workforce:live together never collides.
  if (APP_MODE === 'capture') {
    registerFirstAvailableShortcut(
      ['CommandOrControl+Shift+R', 'CommandOrControl+Alt+Shift+R'],
      async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const activeWindow = await getActiveWindowInfo();
        const payload = {
          action: 'toggle-recording',
          activeWindow,
        };
        mainWindow.webContents.send('echoform:shortcut', payload);
      },
      'toggle-recording'
    );

    registerFirstAvailableShortcut(
      ['CommandOrControl+Shift+M', 'CommandOrControl+Alt+Shift+M'],
      async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        const activeWindow = await getActiveWindowInfo();
        const payload = {
          action: 'mark-step',
          activeWindow,
        };
        mainWindow.webContents.send('echoform:shortcut', payload);
      },
      'mark-step'
    );
  }

  if (WORKER_MODE || liveDesktopExecution) {
    ensureEmergencyStopShortcutRegistered({ warnOnFailure: liveDesktopExecution });
  }
}

app
  .whenReady()
  .then(async () => {
    console.log(
      `[Echoform Desktop] Startup (mode=${APP_MODE}, workerMode=${WORKER_MODE}, workerAuth=${describeWorkerAuthMode()}, platform=${process.platform})`
    );
    if (process.platform === 'win32') {
      psHost.warmup();
    }
    registerDisplayAndMediaPermissions();
    registerIpcHandlers();
    screen.on('display-metrics-changed', syncOverlayBounds);
    screen.on('display-added', syncOverlayBounds);
    screen.on('display-removed', syncOverlayBounds);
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
  })
  .catch((err) => {
    console.error('[Echoform Desktop] Fatal startup error:', err);
    try {
      dialog.showErrorBox(
        'Echoform Desktop startup error',
        err instanceof Error ? err.message : String(err)
      );
    } catch {
      // Dialog may be unavailable before ready
    }
    app.quit();
  });

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

app.on('before-quit', () => {
  isQuitting = true;
  if (activeJobHeartbeat) {
    activeJobHeartbeat.stop();
    activeJobHeartbeat = null;
  }
  psHost.dispose();
  killActivePowerShellChildren();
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

module.exports = {
  PsHostSession,
  PS_HOST_CORE_SCRIPT,
  PS_HOST_PERSISTENT_SCRIPT,
  PS_HOST_ONESHOT_SCRIPT,
  PS_READY_SENTINEL,
  PS_BOOT_ERROR_PREFIX,
  PS_RES_PREFIX,
  PS_DONE_PREFIX,
  ACTIVE_WINDOW_TIMEOUT_MS,
  PS_ACTION_TIMEOUT_MS,
  PS_OUTLOOK_TIMEOUT_MS,
  WORKER_HEARTBEAT_MS,
  VALID_OUTLOOK_ACTIONS,
  serializeJsonAsciiSafe,
  buildPsHostBootstrapCommand,
  parseFramedPsResponse,
  isWorkerJobsPath,
  isTrustedWorkerAuthHost,
  getWorkerBearerToken,
  describeWorkerAuthMode,
  httpJsonRequest,
  startJobHeartbeat,
  sanitizeBlocklist,
  matchSensitiveBlocklist,
  isBlockedSendKeysCode,
  translateHotkeyToSendKeys,
  isOutlookComSpec,
  parseRpaSpec,
  locateWindow,
  executeOutlookComAction,
  executeWin32DesktopAction,
  getActiveWindowInfo,
  startDesktopWorkerPoller,
  stopDesktopWorkerPoller,
  getWorkerStatusSnapshot,
  setLiveExecutionEnabled,
  ensureEmergencyStopShortcutRegistered,
  triggerEmergencyStop,
  psHost,
};
