"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("popupDrag", {
  start: () => ipcRenderer.send("popup-drag-start"),
  move: () => ipcRenderer.send("popup-drag-move"),
  end: () => ipcRenderer.send("popup-drag-end"),
});
