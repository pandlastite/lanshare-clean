/**
 * Electron 主进程
 * 启动内嵌服务 -> 打开本地窗口
 * 数据全部存在用户目录，与飞牛服务器完全隔离
 */
const { app, BrowserWindow, Menu, Tray, shell, dialog, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const { createApp } = require('../server.js');

let mainWindow = null;
let tray = null;
let serverRef = null;
let appUrl = '';

// 用户数据目录：所有文本/图片/文件都存这里，出厂为空
const userDataDir = app.getPath('userData');
const dataDir = path.join(userDataDir, 'lanshare-data');
fs.mkdirSync(dataDir, { recursive: true });

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

async function bootstrap() {
  const port = await getFreePort();
  const { start } = createApp({
    publicDir: path.join(__dirname, '..', 'public'),
    dataDir,
    host: '0.0.0.0',
    port,
    password: '', // 桌面版局域网使用，无需密码
  });
  serverRef = await start('0.0.0.0', port);
  appUrl = `http://127.0.0.1:${port}`;
  createWindow();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 860,
    height: 760,
    minWidth: 420,
    minHeight: 520,
    title: '局域网轻快传站',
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
    if (url.startsWith('http')) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.on('close', e => {
    // 关窗口时最小化到托盘，不退出
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
    }
  });
}

function buildTray() {
  try {
    const iconPath = path.join(__dirname, '..', 'build', 'icon.ico');
    tray = new Tray(fs.existsSync(iconPath) ? iconPath : undefined);
    tray.setToolTip('局域网轻快传站');
    tray.on('click', () => {
      if (mainWindow) {
        mainWindow.show();
        mainWindow.focus();
      }
    });
    const menu = Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { label: '打开数据目录', click: () => shell.openPath(dataDir) },
      { type: 'separator' },
      {
        label: '恢复出厂（清空所有数据）',
        click: async () => {
          const { response } = await dialog.showMessageBox({
            type: 'warning',
            buttons: ['取消', '确认清空'],
            defaultId: 0,
            message: '确定清空全部文本、图片和文件吗？此操作不可撤销。',
          });
          if (response === 1) {
            try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
            fs.mkdirSync(dataDir, { recursive: true });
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

// 开机自启（Windows / macOS 通用）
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

// 恢复出厂：清空所有本地数据（供网页端调用）
ipcMain.handle('reset-data', async () => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.mkdirSync(dataDir, { recursive: true });
    if (mainWindow) mainWindow.reload();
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
  if (serverRef) serverRef.close();
});
