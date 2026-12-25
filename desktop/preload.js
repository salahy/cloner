const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clonerDesktop', {
  isDesktop: true,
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
  getDesktopSources: () => ipcRenderer.invoke('cloner:get-desktop-sources'),

  /**
   * Detects the currently focused native OS application and window title
   * (e.g. Microsoft Outlook, Excel, Core Banking Terminal).
   */
  getActiveWindow: () => ipcRenderer.invoke('cloner:get-active-window'),

  /**
   * Toggles compact floating always-on-top recording pill mode while
   * demonstrating workflows inside other native desktop apps.
   */
  toggleMiniMode: (enable) =>
    ipcRenderer.invoke('cloner:toggle-mini-mode', enable),

  /**
   * Subscribes to global OS shortcuts (Cmd/Ctrl+Shift+R and Cmd/Ctrl+Shift+M).
   * Returns an unsubscribe function.
   */
  onShortcut: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      callback(payload);
    };
    ipcRenderer.on('cloner:shortcut', listener);
    return () => {
      ipcRenderer.removeListener('cloner:shortcut', listener);
    };
  },
});
