const { contextBridge, ipcRenderer } = require('electron');

function resolveAppMode() {
  const arg = process.argv.find((a) => a.startsWith('--echoform-app-mode='));
  if (arg) {
    const val = arg.split('=')[1];
    if (val === 'workforce' || val === 'capture') return val;
  }
  return process.env.ECHOFORM_APP === 'workforce' ? 'workforce' : 'capture';
}

const desktopBridge = {
  isDesktop: true,
  appMode: resolveAppMode(),
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    node: process.versions.node,
    chrome: process.versions.chrome,
  },

  /**
   * Lists available monitors and native desktop application windows
   * with live thumbnail previews via Electron desktopCapturer.
   */
  getDesktopSources: () => ipcRenderer.invoke('echoform:get-desktop-sources'),

  /**
   * Detects the currently focused native OS application and window title
   * (e.g. Microsoft Outlook, Excel, CoreBank Terminal) with Privacy Guard
   * sensitive-window blocklist annotation.
   */
  getActiveWindow: () => ipcRenderer.invoke('echoform:get-active-window'),

  /**
   * Toggles compact floating always-on-top Mini-HUD mode while
   * demonstrating workflows inside other native desktop apps.
   */
  toggleMiniMode: (enable) =>
    ipcRenderer.invoke('echoform:toggle-mini-mode', enable),

  /**
   * Syncs the enterprise sensitive-window blocklist from Security Governance
   * config down into the native desktop process.
   */
  setSensitiveBlocklist: (patterns) =>
    ipcRenderer.invoke('echoform:set-blocklist', patterns),

  /**
   * Returns current desktop worker status, live execution toggle state,
   * OS platform, and emergency stop hotkey (Ctrl+Shift+X).
   */
  getWorkerConfig: () => ipcRenderer.invoke('echoform:get-worker-config'),

  /**
   * Returns concise desktop worker runtime status including whether live execution
   * is enabled, whether the worker poller is active, platform, Classic Outlook COM
   * support, and emergency stop state.
   */
  getWorkerStatus: () => ipcRenderer.invoke('echoform:get-worker-status'),

  /**
   * Enables or disables opt-in live Windows Win32/UIA and Outlook COM execution.
   */
  setLiveExecution: (enable) =>
    ipcRenderer.invoke('echoform:set-live-execution', Boolean(enable)),

  /**
   * Updates Skydive/Twin-Cursor overlay mode ('act' | 'guide') and action speed.
   */
  setOverlayConfig: (cfg) =>
    ipcRenderer.invoke('echoform:set-overlay-config', cfg || {}),

  /**
   * Runs the full-screen transparent 3-agent Twin-Cursor overlay demo without moving the physical mouse.
   */
  runTwinCursorDemo: () => ipcRenderer.invoke('echoform:run-twin-cursor-demo'),

  /**
   * Subscribes to global OS shortcuts (Cmd/Ctrl+Shift+R, M, and X emergency stop).
   * Returns an unsubscribe function.
   */
  onShortcut: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      callback(payload);
    };
    ipcRenderer.on('echoform:shortcut', listener);
    return () => {
      ipcRenderer.removeListener('echoform:shortcut', listener);
    };
  },
};

// Expose both window.echoformDesktop and legacy alias window.clonerDesktop
contextBridge.exposeInMainWorld('echoformDesktop', desktopBridge);
contextBridge.exposeInMainWorld('clonerDesktop', desktopBridge);
