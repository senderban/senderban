// Sandboxed preload of the notice window (ADR 0021): one call and one listener, nothing else of Electron or Node.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("notice", {
  /** Every message goes on the one channel; main checks it against NoticeMessageSchema. */
  send: (message) => ipcRenderer.invoke("notice", message),
  /** Main sends the cards to draw. */
  onView: (callback) => {
    ipcRenderer.on("notice:view", (_event, view) => {
      callback(view);
    });
  },
});
