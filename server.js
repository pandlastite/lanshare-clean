/**
 * 局域网轻快传站 —— 干净内核
 * 同一份代码同时供 Electron 桌面版与 Docker 版使用
 * 出厂状态：无任何历史数据
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

function createApp(options = {}) {
  const {
    publicDir = path.join(__dirname, 'public'),
    dataDir = path.join(__dirname, 'data'),
    port = 3344,
    host = '0.0.0.0',
    password = '',           // 可选访问密码，为空则不启用
  } = options;

  const uploadDir = path.join(dataDir, 'uploads');
  const dataFile = path.join(dataDir, 'data.json');
  fs.mkdirSync(uploadDir, { recursive: true });

  // ---- 持久化数据 ----
  let sharedData = { texts: [], imageUrls: [], fileUrls: [] };
  try {
    if (fs.existsSync(dataFile)) {
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      sharedData = {
        texts: Array.isArray(parsed.texts) ? parsed.texts : [],
        imageUrls: Array.isArray(parsed.imageUrls) ? parsed.imageUrls : [],
        fileUrls: Array.isArray(parsed.fileUrls) ? parsed.fileUrls : [],
      };
      // 只保留实际存在的上传文件记录
      sharedData.imageUrls = sharedData.imageUrls.filter(
        u => fs.existsSync(path.join(uploadDir, path.basename(u)))
      );
      sharedData.fileUrls = sharedData.fileUrls.filter(
        f => f && f.url && fs.existsSync(path.join(uploadDir, path.basename(f.url)))
      );
    }
  } catch (e) {
    console.warn('数据文件读取失败，使用空数据:', e.message);
  }

  function save() {
    try {
      fs.writeFileSync(dataFile, JSON.stringify(sharedData, null, 2), 'utf8');
    } catch (e) {
      console.warn('数据保存失败:', e.message);
    }
  }

  const app = express();

  // ---- 可选密码保护 ----
  if (password) {
    app.use((req, res, next) => {
      // 放行静态页与登录接口，其余 API 需校验
      const publicPaths = ['/', '/index.html', '/api/login', '/api/ping'];
      if (publicPaths.includes(req.path) || req.path.startsWith('/assets/')) return next();
      const token = req.get('x-access-password') || (req.query && req.query.pwd);
      if (token === password) return next();
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ success: false, message: '需要访问密码' });
      }
      return next();
    });
  }

  app.use(express.static(publicDir));
  app.use('/uploads', express.static(uploadDir));
  app.use(express.json({ limit: '5mb' }));

  function getNowTime() {
    const now = new Date();
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    const hh = String(now.getHours()).padStart(2, '0');
    const min = String(now.getMinutes()).padStart(2, '0');
    return `${mm}-${dd} ${hh}:${min}`;
  }

  // ---- 接口（保持与原版完全一致）----
  app.get('/api/ping', (req, res) => res.json({ ok: true, protected: !!password }));

  // 返回本机局域网访问地址（供页首展示）
  let actualPort = port;
  app.get('/api/info', (req, res) => {
    const os = require('os');
    const ifaces = os.networkInterfaces();
    const addresses = [];
    for (const name of Object.keys(ifaces)) {
      for (const it of ifaces[name] || []) {
        if (it.family === 'IPv4' && !it.internal) {
          addresses.push(`http://${it.address}:${actualPort}`);
        }
      }
    }
    res.json({ addresses, port: actualPort, protected: !!password });
  });

  app.post('/api/login', (req, res) => {
    if (!password) return res.json({ success: true });
    if (req.body.password === password) return res.json({ success: true });
    res.status(401).json({ success: false, message: '密码错误' });
  });

  app.get('/api/data', (req, res) => res.json(sharedData));

  app.post('/api/text', (req, res) => {
    if (req.body.text) {
      sharedData.texts.unshift({ content: req.body.text, time: getNowTime() });
      if (sharedData.texts.length > 10) sharedData.texts.pop();
      save();
    }
    res.json({ success: true });
  });

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      file.originalname = Buffer.from(file.originalname, 'latin1').toString('utf8');
      const unique = Date.now() + '-' + Math.round(Math.random() * 1E9);
      cb(null, unique + '-' + file.originalname);
    },
  });
  const upload = multer({ storage, limits: { fileSize: 200 * 1024 * 1024 } });

  app.post('/api/upload', upload.array('images', 50), (req, res) => {
    if (req.files && req.files.length) {
      sharedData.imageUrls = req.files.map(f => '/uploads/' + f.filename);
      save();
      res.json({ success: true, imageUrls: sharedData.imageUrls });
    } else res.status(400).json({ success: false, message: '上传失败' });
  });

  app.post('/api/upload-file', upload.array('files', 20), (req, res) => {
    if (req.files && req.files.length) {
      const newFiles = req.files.map(f => ({
        name: f.originalname,
        url: '/uploads/' + f.filename,
        size: (f.size / 1024 / 1024).toFixed(2) + ' MB',
      }));
      sharedData.fileUrls = [...newFiles, ...sharedData.fileUrls].slice(0, 15);
      save();
      res.json({ success: true, fileUrls: sharedData.fileUrls });
    } else res.status(400).json({ success: false, message: '上传失败' });
  });

  // 清空数据（供桌面版「恢复出厂」用）
  app.post('/api/reset', (req, res) => {
    for (const u of sharedData.imageUrls) {
      try { fs.unlinkSync(path.join(uploadDir, path.basename(u))); } catch (e) {}
    }
    for (const f of sharedData.fileUrls) {
      if (f && f.url) { try { fs.unlinkSync(path.join(uploadDir, path.basename(f.url))); } catch (e) {} }
    }
    sharedData = { texts: [], imageUrls: [], fileUrls: [] };
    save();
    res.json({ success: true });
  });

  function start(listenHost = host, listenPort = port) {
    return new Promise(resolve => {
      const server = app.listen(listenPort, listenHost, () => {
        actualPort = server.address().port;
        console.log(`轻快传站已启动: http://${listenHost}:${actualPort}`);
        resolve(server);
      });
    });
  }

  return { app, start, getUploadDir: () => uploadDir, getDataDir: () => dataDir };
}

module.exports = { createApp };

// 直接运行（Docker / 命令行）
if (require.main === module) {
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const { start } = createApp({
    dataDir,
    port: parseInt(process.env.PORT || '3344', 10),
    password: process.env.ACCESS_PASSWORD || '',
  });
  start('0.0.0.0', parseInt(process.env.PORT || '3344', 10));
}
