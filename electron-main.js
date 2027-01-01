"use strict";

const path = require("path");
const { app, BrowserWindow, nativeImage, Menu, dialog, ipcMain, screen } = require("electron");
const { startServer, stopServer } = require("./server");

app.commandLine.appendSwitch("autoplay-policy", "no-user-gesture-required");

let mainWindow = null;
let popupWindow = null;
let popupAlwaysOnTop = true;
let isQuitting = false;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);

    const fs = require("fs");
    let appVersion = "";
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "package.json"), "utf8"));
      if (pkg && typeof pkg.version === "string") appVersion = pkg.version.trim();
    } catch (_) {}
    const buildIconPath = path.join(__dirname, "build", "icon.png");
    const iconPath = fs.existsSync(buildIconPath) ? buildIconPath : path.join(__dirname, "logo.png");
    const appIcon = nativeImage.createFromPath(iconPath);
    if (process.platform === "darwin" && !appIcon.isEmpty()) {
      app.dock?.setIcon(appIcon);
    }

    let port;
    const settingsPath = path.join(app.getPath("userData"), "settings.json");
    let savedTheme = "dark";
    try {
      if (fs.existsSync(settingsPath)) {
        const s = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        if (s && (s.theme === "light" || s.theme === "dark")) savedTheme = s.theme;
      }
    } catch (_) {}

    let dragState = null;
    ipcMain.on("popup-drag-start", (event) => {
      if (!popupWindow || popupWindow.isDestroyed() || event.sender !== popupWindow.webContents) return;
      const pt = screen.getCursorScreenPoint();
      const bounds = popupWindow.getBounds();
      dragState = { startX: pt.x, startY: pt.y, bounds };
    });
    ipcMain.on("popup-drag-move", (event) => {
      if (!dragState || !popupWindow || popupWindow.isDestroyed() || event.sender !== popupWindow.webContents) return;
      const pt = screen.getCursorScreenPoint();
      popupWindow.setBounds({
        x: Math.round(dragState.bounds.x + (pt.x - dragState.startX)),
        y: Math.round(dragState.bounds.y + (pt.y - dragState.startY)),
        width: dragState.bounds.width,
        height: dragState.bounds.height,
      });
    });
    ipcMain.on("popup-drag-end", () => {
      dragState = null;
    });

    const popupController = {
      isSupported: true,
      open({ url, title, theme, focus = false } = {}) {
        if (popupWindow && !popupWindow.isDestroyed()) {
          if (title) popupWindow.setTitle(title);
          if (popupWindow.isMinimized()) popupWindow.restore();
          if (focus) {
            popupWindow.show();
            popupWindow.focus();
          } else if (!popupWindow.isVisible()) {
            popupWindow.showInactive();
          }
          return { open: true, alwaysOnTop: popupAlwaysOnTop };
        }
        popupWindow = new BrowserWindow({
          width: 512,
          height: 288,
          minWidth: 300,
          minHeight: 170,
          frame: false,
          resizable: true,
          alwaysOnTop: popupAlwaysOnTop,
          title: title || "GM-PCScreen Popup",
          backgroundColor: theme === "light" ? "#d4dbe5" : "#101216",
          autoHideMenuBar: true,
          show: false,
          icon: appIcon.isEmpty() ? undefined : appIcon,
          webPreferences: {
            preload: path.join(__dirname, "popup-preload.js"),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            backgroundThrottling: false,
          },
        });
        popupWindow.setAlwaysOnTop(popupAlwaysOnTop, "floating");
        popupWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        popupWindow.once("ready-to-show", () => {
          popupWindow?.show();
        });
        popupWindow.on("closed", () => {
          popupWindow = null;
          if (typeof popupController.onClosed === "function") {
            popupController.onClosed();
          }
        });
        if (url) popupWindow.loadURL(url);
        return { open: true, alwaysOnTop: popupAlwaysOnTop };
      },
      close() {
        if (popupWindow && !popupWindow.isDestroyed()) {
          popupWindow.close();
        }
        return { open: false, alwaysOnTop: popupAlwaysOnTop };
      },
      setAlwaysOnTop(flag) {
        popupAlwaysOnTop = typeof flag === "boolean" ? flag : !popupAlwaysOnTop;
        if (popupWindow && !popupWindow.isDestroyed()) {
          popupWindow.setAlwaysOnTop(popupAlwaysOnTop, "floating");
        }
        return { open: Boolean(popupWindow && !popupWindow.isDestroyed()), alwaysOnTop: popupAlwaysOnTop };
      },
      getState() {
        return { open: Boolean(popupWindow && !popupWindow.isDestroyed()), alwaysOnTop: popupAlwaysOnTop };
      },
    };

    try {
      ({ port } = await startServer({ port: 0, host: "127.0.0.1", settingsPath, popupController }));
    } catch (err) {
      dialog.showErrorBox("GM-PCScreen Startup Error", err.message);
      app.quit();
      return;
    }

    mainWindow = new BrowserWindow({
      width: 1360,
      height: 840,
      minWidth: 920,
      minHeight: 620,
      title: appVersion ? `GM-PCScreen v${appVersion}` : "GM-PCScreen",
      backgroundColor: savedTheme === "light" ? "#d4dbe5" : "#1c1f24",
      autoHideMenuBar: true,
      show: false,
      icon: appIcon.isEmpty() ? undefined : appIcon,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });

    mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    mainWindow.once("ready-to-show", () => {
      mainWindow?.show();
    });
    mainWindow.on("closed", () => {
      mainWindow = null;
      if (popupWindow && !popupWindow.isDestroyed()) {
        popupWindow.close();
      }
    });

    await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
  });

  app.on("before-quit", async (event) => {
    if (isQuitting) return;
    event.preventDefault();
    isQuitting = true;
    try { await stopServer(); } catch (_) { }
    app.quit();
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}
