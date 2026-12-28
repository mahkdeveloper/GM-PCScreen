"use strict";

const path = require("path");
const { app, BrowserWindow, nativeImage, Menu, dialog } = require("electron");
const { startServer, stopServer } = require("./server");

let mainWindow = null;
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
    try {
      ({ port } = await startServer({ port: 0, host: "127.0.0.1", settingsPath }));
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
      backgroundColor: savedTheme === "light" ? "#c2cad6" : "#1c1f24",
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
