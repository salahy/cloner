const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('echoformOverlay', {
  onEvent: (callback) => {
    if (typeof callback !== 'function') {
      return () => {};
    }
    const listener = (_event, payload) => {
      callback(payload);
    };
    ipcRenderer.on('echoform:overlay-event', listener);
    return () => {
      ipcRenderer.removeListener('echoform:overlay-event', listener);
    };
  },
});
