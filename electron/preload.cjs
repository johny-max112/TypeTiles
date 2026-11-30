const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("typeTilesDesktop", Object.freeze({
  isDesktop: true,
  openHostAdmin: () => ipcRenderer.invoke("typetiles:open-host-admin"),
}));
