/**
 * Electron 主进程
 * 启动内嵌 HTTP + HTTPS 服务 + AI Agent 自动投递箱 -> 打开本地桌面窗口
 * 数据与自动生成的本地证书全部保存在用户目录，完全离线运行
 */
const { app, BrowserWindow, Menu, Tray, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const os = require('os');
const { createApp } = require('../server.js');

let mainWindow = null;
let tray = null;
let appApi = null;
let serverRef = null;
let appUrl = '';

// 用户数据目录：所有文本、图片、视频、文件、投递箱与本地证书均存于此，出厂为空
const userDataDir = app.getPath('userData');
const dataDir = path.join(userDataDir, 'lanshare-data');
const certsDir = path.join(dataDir, 'certs');
const inboxDir = path.join(dataDir, 'inbox');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(inboxDir, { recursive: true });

function canBindPort(port) {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '0.0.0.0', () => {
      srv.close(() => resolve(true));
    });
  });
}

function getFreePort(excludePort = 0) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      const p = srv.address().port;
      srv.close(() => {
        if (excludePort && p === excludePort) {
          getFreePort(excludePort).then(resolve, reject);
        } else {
          resolve(p);
        }
      });
    });
  });
}

async function getPreferredOrFreePort(preferred, excludePort = 0) {
  if (preferred > 0 && preferred !== excludePort) {
    const ok = await canBindPort(preferred);
    if (ok) return preferred;
  }
  return getFreePort(excludePort);
}

function getLanIps() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it.family === 'IPv4' && !it.internal) out.push(it.address);
    }
  }
  return out;
}

function writeEndpointDiscovery(httpPort, httpsPort) {
  const ips = getLanIps();
  const payload = {
    name: '快传台',
    version: '2.1.0',
    localUrl: `http://127.0.0.1:${httpPort}`,
    httpsLocalUrl: httpsPort ? `https://127.0.0.1:${httpsPort}` : '',
    lanUrls: ips.map(ip => `http://${ip}:${httpPort}`),
    httpsLanUrls: httpsPort ? ips.map(ip => `https://${ip}:${httpsPort}`) : [],
    pushEndpoint: `http://127.0.0.1:${httpPort}/api/agent/push`,
    latestEndpoint: `http://127.0.0.1:${httpPort}/api/agent/latest`,
    skillEndpoint: `http://127.0.0.1:${httpPort}/api/agent/skill`,
    inboxDir,
    updatedAt: new Date().toISOString(),
  };
  const targets = [
    path.join(dataDir, 'agent-endpoint.json'),
    path.join(os.homedir(), '.kuaichuantai', 'endpoint.json'),
  ];
  for (const t of targets) {
    try {
      fs.mkdirSync(path.dirname(t), { recursive: true });
      fs.writeFileSync(t, JSON.stringify(payload, null, 2), 'utf8');
    } catch (_) {}
  }
}

async function bootstrap() {
  const port = await getPreferredOrFreePort(3344);
  const httpsPort = await getPreferredOrFreePort(3345, port);
  appApi = createApp({
    publicDir: path.join(__dirname, '..', 'public'),
    dataDir,
    certsDir,
    inboxDir,
    inboxEnabled: true,
    autoCert: true,
    host: '0.0.0.0',
    port,
    httpsPort,
    password: '',
  });
  serverRef = await appApi.start('0.0.0.0', port);
  writeEndpointDiscovery(serverRef.port || port, serverRef.httpsPort || 0);
  appUrl = `http://127.0.0.1:${serverRef.port || port}`;
  createWindow();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 780,
    minWidth: 420,
    minHeight: 540,
    title: '轻快传站 · 快传台',
    icon: path.join(__dirname, '..', 'build', 'icon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      spellcheck: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadURL(appUrl);

  // 外链走系统浏览器
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.on('close', e => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function performReset() {
  if (appApi && typeof appApi.resetStore === 'function') {
    appApi.resetStore();
  } else {
    fs.rmSync(path.join(dataDir, 'uploads'), { recursive: true, force: true });
    fs.mkdirSync(path.join(dataDir, 'uploads'), { recursive: true });
    try { fs.unlinkSync(path.join(dataDir, 'data.json')); } catch (_) {}
  }
}

function buildTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'build', 'icon.ico');
    tray = new Tray(fs.existsSync(iconPath) ? iconPath : undefined);
    tray.setToolTip('轻快传站 · 快传台');
    tray.on('click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    const menu = Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: '打开 Agent 投递箱 (inbox)', click: () => shell.openPath(inboxDir) },
      { label: '打开数据目录', click: () => shell.openPath(dataDir) },
      { type: 'separator' },
      {
        label: '恢复出厂（清空所有数据）',
        click: async () => {
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            buttons: ['取消', '确认清空'],
            defaultId: 0,
            message: '确定清空全部文字、图片、视频和文件吗？此操作不可撤销。',
          });
          if (response === 1) {
            performReset();
            if (mainWindow) mainWindow.reload();
          }
        },
      },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
  } catch (e) {
    console.warn('托盘创建失败:', e.message);
  }
}

ipcMain.handle('get-data-dir', () => dataDir);
ipcMain.handle('open-data-dir', () => shell.openPath(dataDir));
ipcMain.handle('open-inbox-dir', () => shell.openPath(inboxDir));

ipcMain.handle('get-auto-launch', () => {
  try {
    const s = app.getLoginItemSettings();
    return { enabled: !!s.openAtLogin };
  } catch (e) {
    return { enabled: false, error: e.message };
  }
});

ipcMain.handle('set-auto-launch', (evt, enabled) => {
  try {
    app.setLoginItemSettings({ openAtLogin: !!enabled });
    return { success: true, enabled: !!enabled };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('reset-data', async () => {
  try {
    performReset();
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

app.whenReady().then(async () => {
  await bootstrap();
  buildTray();
  Menu.setApplicationMenu(null);
});

app.on('activate', () => {
  if (mainWindow) mainWindow.show();
});

app.on('before-quit', () => {
  app.isQuitting = true;
  if (serverRef && typeof serverRef.close === 'function') {
    serverRef.close();
  }
});
