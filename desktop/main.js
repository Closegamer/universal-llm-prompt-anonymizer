// writtenBy('Closegamer', 2026)
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, Menu, Tray, ipcMain, nativeImage, shell } from "electron";
import { MESSAGES, normalizeLanguage, translate } from "./i18n.js";

const PRODUCT = "Universal LLM Prompt Anonymizer";
const SERVICE = "universal-llm-prompt-anonymizer";
const APP_ID = "com.closegamer.universalllmpromptanonymizer";
const OPENCODE_PLUGIN = "universal-llm-prompt-anonymizer";
const DIR = path.dirname(fileURLToPath(import.meta.url));
const PRELOAD = path.join(DIR, "preload.cjs");
const RENDERER = path.join(DIR, "renderer", "index.html");
const ASSET_ROOT = app.isPackaged ? path.join(process.resourcesPath, "assets") : path.join(DIR, "assets");
const ICON = path.join(ASSET_ROOT, "icon.png");
const TRAY_ICON = path.join(ASSET_ROOT, "tray.png");
const FINDINGS_MARKER = "@@prompt-anonymizer-findings@@";

const DETECTOR_KEYS = [
  "names",
  "nickname",
  "date",
  "username",
  "email",
  "phone",
  "address",
  "card",
  "iban",
  "ssn",
  "id",
  "number",
  "ip",
];

const DEFAULT_SETTINGS = {
  port: 8787,
  language: "en",
  startAtLogin: false,
  preload: false,
  log: false,
  allowUnscanned: false,
  detectors: Object.fromEntries(DETECTOR_KEYS.map((key) => [key, true])),
};

let settings = structuredClone(DEFAULT_SETTINGS);
let settingsPath = "";
let proxyConfigPath = "";
let logPath = "";
let child = null;
let status = "stopped";
let lastError = null;
let stopping = false;
let quitting = false;
let win = null;
let tray = null;
let findings = [];
let proxyOutput = "";
let startHidden = process.argv.includes("--hidden");

app.setName(PRODUCT);
app.setAppUserModelId(APP_ID);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function loadSettings() {
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...parsed,
        detectors: { ...DEFAULT_SETTINGS.detectors, ...(parsed.detectors ?? {}) },
      };
    } catch {
      settings = structuredClone(DEFAULT_SETTINGS);
    }
  }
  if (!Number.isInteger(settings.port) || settings.port < 1024 || settings.port > 65535) {
    settings.port = 8787;
  }
  settings.language = normalizeLanguage(settings.language);
  saveSettings();
}

function saveSettings() {
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
}

function writeProxyConfig() {
  const config = {
    host: "127.0.0.1",
    port: settings.port,
    detectors: settings.detectors,
    ner: { enabled: settings.detectors.names !== false },
    allowUnscanned: settings.allowUnscanned,
    log: settings.log,
    reportFindings: true,
  };
  fs.mkdirSync(path.dirname(proxyConfigPath), { recursive: true });
  fs.writeFileSync(proxyConfigPath, `${JSON.stringify(config, null, 2)}\n`);
}

function appendLog(text) {
  if (!logPath) return;
  try {
    const line = `[${new Date().toISOString()}] ${text}`;
    fs.appendFileSync(logPath, line.endsWith("\n") ? line : `${line}\n`);
    if (fs.statSync(logPath).size > 1_000_000) {
      const tail = fs.readFileSync(logPath, "utf8").slice(-500_000);
      fs.writeFileSync(logPath, tail);
    }
  } catch {
    // Logging must never break the app.
  }
}

function consumeProxyOutput(data) {
  proxyOutput += data.toString();
  let index;
  while ((index = proxyOutput.indexOf("\n")) >= 0) {
    const line = proxyOutput.slice(0, index).replace(/\r$/, "");
    proxyOutput = proxyOutput.slice(index + 1);
    if (line.startsWith(FINDINGS_MARKER)) {
      try {
        findings.push(...JSON.parse(line.slice(FINDINGS_MARKER.length)));
        if (findings.length > 300) findings = findings.slice(-300);
        pushFindings();
      } catch {
        // Malformed marker line, ignore.
      }
    } else if (line) {
      appendLog(line);
    }
  }
}

function pushFindings() {
  if (win && !win.isDestroyed()) win.webContents.send("findings", findings);
}

function proxyRuntimeDir() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "proxy", "proxy-runtime")
    : path.join(DIR, "build", "proxy-runtime");
}

function nodeBinary() {
  if (app.isPackaged) {
    return path.join(
      process.resourcesPath,
      "proxy",
      "node",
      process.platform === "win32" ? "node.exe" : "node",
    );
  }
  return process.env.PROMPT_ANONYMIZER_NODE ?? "node";
}

function opencodeConfigDir() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode");
}

function writeIfChanged(file, content) {
  const next = Buffer.isBuffer(content) ? content : Buffer.from(content);
  try {
    if (fs.readFileSync(file).equals(next)) return;
  } catch {
    // Missing file, write it below.
  }
  fs.writeFileSync(file, next);
}

function ensureOpenCodePlugin() {
  const configDir = opencodeConfigDir();
  if (!fs.existsSync(configDir)) return;

  const source = path.join(proxyRuntimeDir(), "index.js");
  if (!fs.existsSync(source)) return;

  const pluginDir = path.join(configDir, "plugins", OPENCODE_PLUGIN);
  fs.mkdirSync(pluginDir, { recursive: true });
  writeIfChanged(
    path.join(pluginDir, "package.json"),
    `${JSON.stringify(
      {
        name: OPENCODE_PLUGIN,
        version: app.getVersion(),
        private: true,
        type: "module",
        exports: "./index.js",
      },
      null,
      2,
    )}\n`,
  );
  writeIfChanged(path.join(pluginDir, "index.js"), fs.readFileSync(source));
}

async function health() {
  try {
    const response = await fetch(`http://127.0.0.1:${settings.port}/health`, {
      signal: AbortSignal.timeout(800),
    });
    const body = await response.json();
    return body?.service === SERVICE;
  } catch {
    return false;
  }
}

async function startProxy() {
  if (child) return;
  if (await health()) {
    status = "error";
    lastError = { key: "error.portBusy", values: { port: settings.port } };
    broadcast();
    return;
  }

  const runtime = proxyRuntimeDir();
  const cli = path.join(runtime, "src", "cli.js");
  if (!fs.existsSync(cli)) {
    status = "error";
    lastError = { key: "error.runtimeMissing" };
    broadcast();
    return;
  }

  writeProxyConfig();
  findings = [];
  proxyOutput = "";
  status = "starting";
  lastError = null;
  broadcast();

  const args = [];
  if (process.platform === "win32") args.push("--use-system-ca");
  args.push(cli, "--config", proxyConfigPath);
  if (!settings.log) args.push("--no-log");
  if (settings.preload && settings.detectors.names !== false) args.push("--preload");

  appendLog(`starting: ${nodeBinary()} ${args.join(" ")}`);
  try {
    child = spawn(nodeBinary(), args, {
      cwd: runtime,
      windowsHide: true,
      env: {
        ...process.env,
        ...(process.platform === "win32" ? { PROMPT_ANONYMIZER_NO_SYSTEM_CA: "1" } : {}),
      },
    });
  } catch (error) {
    status = "error";
    lastError = { key: "error.startFailed", values: { message: error.message } };
    broadcast();
    return;
  }

  child.stdout.on("data", consumeProxyOutput);
  child.stderr.on("data", (data) => appendLog(data.toString()));
  child.on("error", (error) => {
    appendLog(`spawn error: ${error.message}`);
    lastError = { key: "error.startFailed", values: { message: error.message } };
  });
  child.on("exit", (code, signal) => {
    child = null;
    if (stopping) {
      stopping = false;
      if (status !== "error") {
        status = "stopped";
        lastError = null;
      }
    } else {
      status = "error";
      lastError = { key: "error.stoppedUnexpectedly", values: { reason: signal ?? code } };
      appendLog(`proxy exited: ${signal ?? code}`);
    }
    broadcast();
  });

  for (let attempt = 0; attempt < 80; attempt++) {
    if (!child) break;
    if (await health()) {
      status = "running";
      lastError = null;
      broadcast();
      return;
    }
    await sleep(250);
  }

  if (status === "starting") {
    status = "error";
    lastError = { key: "error.didNotStart", values: { port: settings.port } };
    stopping = true;
    if (child) child.kill();
    broadcast();
  }
}

async function stopProxy() {
  if (!child) {
    status = "stopped";
    lastError = null;
    broadcast();
    return;
  }

  const current = child;
  status = "stopping";
  broadcast();
  stopping = true;

  const exited = new Promise((resolve) => current.once("exit", resolve));
  try {
    current.kill();
  } catch {
    // The process may already be gone.
  }
  await Promise.race([exited, sleep(3000)]);

  if (child === current) child = null;
  if (status !== "error") {
    status = "stopped";
    lastError = null;
  }
  stopping = false;
  clearPidFor(current.pid);
  broadcast();
}

function clearPidFor(pid) {
  try {
    const pidPath = path.join(os.homedir(), ".cache", "prompt-anonymizer", "proxy.json");
    const info = JSON.parse(fs.readFileSync(pidPath, "utf8"));
    if (info.pid === pid) fs.rmSync(pidPath, { force: true });
  } catch {
    // Nothing to clear.
  }
}

function state() {
  return {
    settings,
    messages: MESSAGES[settings.language],
    status,
    error: lastError ? translate(settings.language, lastError.key, lastError.values) : "",
    proxyUrl: `http://127.0.0.1:${settings.port}`,
    version: app.getVersion(),
    logPath,
    findings,
  };
}

function broadcast() {
  if (win && !win.isDestroyed()) win.webContents.send("state", state());
  updateTray();
}

function createWindow() {
  win = new BrowserWindow({
    width: 780,
    height: 840,
    minWidth: 640,
    minHeight: 640,
    show: false,
    backgroundColor: "#070b16",
    icon: ICON,
    title: PRODUCT,
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.loadFile(RENDERER);
  win.once("ready-to-show", () => {
    if (!startHidden) win.show();
  });
  win.on("close", (event) => {
    if (!quitting) {
      event.preventDefault();
      win.hide();
    }
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
}

function applyLogin(enabled) {
  if (process.platform === "linux") {
    const dir = path.join(os.homedir(), ".config", "autostart");
    const file = path.join(dir, "universal-llm-prompt-anonymizer.desktop");
    if (enabled) {
      fs.mkdirSync(dir, { recursive: true });
      const executable = process.env.APPIMAGE ?? process.execPath;
      fs.writeFileSync(
        file,
        `[Desktop Entry]\nType=Application\nName=${PRODUCT}\nComment=${translate(settings.language, "app.tagline")}\nExec="${executable}" --hidden\nX-GNOME-Autostart-enabled=true\n`,
      );
    } else {
      fs.rmSync(file, { force: true });
    }
    return;
  }

  app.setLoginItemSettings({
    openAtLogin: enabled,
    openAsHidden: true,
    args: ["--hidden"],
  });
}

function updateTray() {
  if (!tray) return;
  const t = (key) => translate(settings.language, key);
  const running = status === "running";
  const busy = status === "starting" || status === "stopping";
  const shortStatus = t(`tray.${status}`);
  const menu = Menu.buildFromTemplate([
    { label: PRODUCT, enabled: false },
    { label: `${t("tray.status")}: ${shortStatus}`, enabled: false },
    { type: "separator" },
    { label: t("tray.openSettings"), click: showWindow },
    {
      label: running ? t("actions.stop") : t("actions.start"),
      enabled: !busy,
      click: () => {
        if (running) void stopProxy();
        else void startProxy();
      },
    },
    { type: "separator" },
    {
      label: t("tray.startAtLogin"),
      type: "checkbox",
      checked: settings.startAtLogin,
      click: (item) => {
        settings.startAtLogin = item.checked;
        saveSettings();
        applyLogin(item.checked);
        broadcast();
      },
    },
    { label: t("tray.openLog"), click: () => shell.openPath(logPath) },
    { type: "separator" },
    { label: t("tray.quit"), click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`${PRODUCT}: ${shortStatus}`);
}

function createTray() {
  const image = nativeImage.createFromPath(TRAY_ICON);
  tray = new Tray(image);
  tray.setToolTip(`${PRODUCT}: ${translate(settings.language, `tray.${status}`)}`);
  tray.on("click", showWindow);
  updateTray();
}

function registerIpc() {
  ipcMain.handle("get-state", () => state());

  ipcMain.handle("set-language", (_event, language) => {
    settings.language = normalizeLanguage(language);
    saveSettings();
    broadcast();
    return state();
  });

  ipcMain.handle("save-settings", async (_event, incoming) => {
    const port = Number(incoming?.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error(translate(settings.language, "error.port"));
    }

    settings = {
      ...settings,
      port,
      startAtLogin: Boolean(incoming.startAtLogin),
      preload: Boolean(incoming.preload),
      log: Boolean(incoming.log),
      allowUnscanned: Boolean(incoming.allowUnscanned),
      detectors: Object.fromEntries(
        DETECTOR_KEYS.map((key) => [key, incoming?.detectors?.[key] !== false]),
      ),
    };
    saveSettings();
    applyLogin(settings.startAtLogin);

    const wasRunning = status === "running" || status === "starting";
    if (wasRunning) {
      await stopProxy();
      await startProxy();
    } else {
      broadcast();
    }
    return state();
  });

  ipcMain.handle("start-proxy", async () => {
    await startProxy();
    return state();
  });

  ipcMain.handle("stop-proxy", async () => {
    await stopProxy();
    return state();
  });

  ipcMain.handle("open-log", () => shell.openPath(logPath));

  ipcMain.handle("clear-findings", () => {
    findings = [];
    return state();
  });
}

async function init() {
  settingsPath = path.join(app.getPath("userData"), "settings.json");
  proxyConfigPath = path.join(app.getPath("userData"), "proxy.config.json");
  logPath = path.join(app.getPath("userData"), "proxy.log");

  if (process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAsHidden) {
    startHidden = true;
  }

  loadSettings();
  registerIpc();
  createTray();
  createWindow();
  applyLogin(settings.startAtLogin);
  await startProxy();
  if (status === "running") {
    try {
      ensureOpenCodePlugin();
    } catch (error) {
      appendLog(`opencode plugin: ${error.message}`);
    }
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("window-all-closed", () => {
    // Stay in the tray.
  });
  app.on("before-quit", () => {
    quitting = true;
    if (child) {
      clearPidFor(child.pid);
      try {
        child.kill();
      } catch {
        // Already gone.
      }
    }
  });
  app.on("activate", showWindow);

  app.whenReady().then(init).catch((error) => {
    console.error(error);
    app.quit();
  });
}
