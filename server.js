/**
 * 轻快传站 / 快传台 v2.0 —— 局域网视频 / 图片 / 文字 / 文件常驻快传站
 * - 零额外依赖（仅 express + multer；HTTPS 证书使用纯 Node 内置 crypto 生成）
 * - 100% 兼容原版 v1.0.0「局域网轻快传站」data.json 与 uploads/ 历史数据
 * - 支持视频在线播放（HTTP 206 Range）、双列图片/视频画廊、强制下载、单条删除、分组 tag、
 *   以及自动将图片/视频/普通文件分流，避免覆盖旧图片。
 */
const express = require('express');
const multer = require('multer');
const https = require('https');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');
const { ensureHttpsCerts } = require('./cert-gen');

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.ogg', '.3gp']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.avif', '.heic', '.heif']);

const MAX_MEDIA_ITEMS = 100;
const MAX_FILE_ITEMS = 60;
const MAX_TEXT_ITEMS = 50;
const MAX_FILE_SIZE = 500 * 1024 * 1024; // 500 MB
const VALID_ID_RE = /^[a-zA-Z0-9_-]{3,64}$/;

function makeId(prefix = 'it') {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function sanitizeId(rawId, prefix = 'it') {
  const s = String(rawId || '');
  return VALID_ID_RE.test(s) ? s : makeId(prefix);
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function getNowTime() {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const map = {};
  for (const p of parts) map[p.type] = p.value;
  return `${map.month}-${map.day} ${map.hour === '24' ? '00' : map.hour}:${map.minute}`;
}

/**
 * 安全修复上传文件名编码：
 * Multer (busboy) 默认按 latin1 解析 filename，UTF-8 中文会被解成乱码字节；
 * 若原始字符串已是正常中文（含 >0xFF 码点），则绝不做二次转换。
 */
function fixOriginalFilename(rawName) {
  const s = String(rawName || 'file');
  let maxCode = 0;
  let hasHighLatin = false;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code > maxCode) maxCode = code;
    if (code >= 0x80 && code <= 0xFF) hasHighLatin = true;
  }
  let decoded = s;
  if (maxCode <= 0xFF && hasHighLatin) {
    try {
      const candidate = Buffer.from(s, 'latin1').toString('utf8');
      if (candidate && !candidate.includes('\uFFFD')) {
        decoded = candidate;
      }
    } catch (_) {
      decoded = s;
    }
  }
  // 去掉路径分隔符及危险控制字符
  decoded = path.basename(decoded).replace(/[\u0000-\u001F\u007F<>:"/\\|?*]+/g, '_').trim();
  return decoded || `file_${Date.now()}`;
}

function detectKind(filename, mimeType = '') {
  const ext = path.extname(String(filename || '')).toLowerCase();
  const mime = String(mimeType || '').toLowerCase();
  if (VIDEO_EXTS.has(ext) || mime.startsWith('video/')) return 'video';
  if (IMAGE_EXTS.has(ext) || mime.startsWith('image/')) return 'image';
  return 'file';
}

function stripUploadPrefix(storedFilename) {
  // 旧格式：<13位时间戳>-<随机数>-<原文件名>
  return String(storedFilename || '').replace(/^\d{10,15}-\d{1,12}-/, '');
}

function encodeUploadUrl(storedFilename) {
  return '/uploads/' + encodeURIComponent(storedFilename);
}

function encodeDownloadUrl(storedFilename) {
  return '/api/download/' + encodeURIComponent(storedFilename);
}

function safeUnlink(uploadDir, storedFilename) {
  if (!storedFilename) return;
  const safe = path.basename(String(storedFilename));
  if (!safe || safe.startsWith('.')) return; // 保护隐藏数据文件不被误删
  try {
    const target = path.join(uploadDir, safe);
    if (fs.existsSync(target)) fs.unlinkSync(target);
  } catch (e) {
    console.warn('删除文件失败:', safe, e.message);
  }
}

function parseUrlToStoredName(u) {
  if (!u) return '';
  const base = path.basename(String(u).split('#')[0].split('?')[0]);
  try {
    return decodeURIComponent(base);
  } catch (_) {
    return base;
  }
}

function fileSizeSafe(uploadDir, storedFilename) {
  try {
    return fs.statSync(path.join(uploadDir, path.basename(storedFilename))).size;
  } catch (_) {
    return 0;
  }
}

function sanitizeTag(rawTag) {
  return String(rawTag || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60);
}

function encodeRfc5987(str) {
  return encodeURIComponent(str)
    .replace(/['()]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/\*/g, '%2A');
}

function createApp(options = {}) {
  const defaultHttpsPort = process.env.HTTPS_PORT !== undefined
    ? parseInt(process.env.HTTPS_PORT, 10)
    : 3345;

  const {
    publicDir = path.join(__dirname, 'public'),
    dataDir = path.join(__dirname, 'data'),
    uploadDir: customUploadDir,
    dataFile: customDataFile,
    certsDir = process.env.CERTS_DIR || path.join(dataDir, 'certs'),
    port = 3344,
    httpsPort = Number.isNaN(defaultHttpsPort) ? 0 : defaultHttpsPort,
    autoCert = true,
    extraIps = process.env.LAN_IP || '',
    host = '0.0.0.0',
    password = '',
  } = options;

  const uploadDir = customUploadDir || path.join(dataDir, 'uploads');
  const dataFile = customDataFile || path.join(dataDir, 'data.json');
  fs.mkdirSync(uploadDir, { recursive: true });

  // 自动生成或复用每台机器独立的本地 CA 与 HTTPS 叶子证书
  const keyPath = path.join(certsDir, 'server.key');
  const certPath = path.join(certsDir, 'server.crt');
  const caPath = path.join(certsDir, 'ca.crt');

  if (httpsPort > 0 && autoCert) {
    try {
      const certInfo = ensureHttpsCerts(certsDir, { extraIps });
      if (certInfo.caRegenerated || certInfo.leafRegenerated) {
        console.log(`已自动生成本地 HTTPS 证书（SAN IP: ${certInfo.lanIps.join(', ')}）`);
      }
    } catch (e) {
      console.warn('自动生成 HTTPS 证书失败，将仅启用 HTTP:', e.message);
    }
  }

  const hasHttpsCerts = httpsPort > 0 && fs.existsSync(keyPath) && fs.existsSync(certPath);
  const hasCaCert = fs.existsSync(caPath);

  let store = {
    version: 2,
    texts: [],
    mediaItems: [],
    fileItems: [],
  };

  function migrateAndClean(parsed) {
    const next = {
      version: 2,
      texts: [],
      mediaItems: [],
      fileItems: [],
    };

    // 1. 迁移 texts
    if (Array.isArray(parsed.texts)) {
      next.texts = parsed.texts.map((t, idx) => {
        if (typeof t === 'string') {
          return { id: makeId(`tx${idx}`), content: t, time: '', tag: '', createdAt: Date.now() - idx * 1000 };
        }
        return {
          id: sanitizeId(t && t.id, `tx${idx}`),
          content: String((t && t.content) || ''),
          time: String((t && t.time) || ''),
          tag: sanitizeTag(t && t.tag),
          createdAt: Number(t && t.createdAt) || (Date.now() - idx * 1000),
        };
      }).filter(t => t.content.length > 0).slice(0, MAX_TEXT_ITEMS);
    }

    const seenStored = new Set();

    // 2. 载入新版 mediaItems
    if (Array.isArray(parsed.mediaItems)) {
      for (const it of parsed.mediaItems) {
        if (!it) continue;
        const stored = path.basename(it.filename || parseUrlToStoredName(it.url));
        if (!stored || stored.startsWith('.') || !fs.existsSync(path.join(uploadDir, stored))) continue;
        if (seenStored.has(stored)) continue;
        seenStored.add(stored);
        const bytes = Number(it.sizeBytes) || fileSizeSafe(uploadDir, stored);
        const name = it.name || stripUploadPrefix(stored);
        const kind = (it.type === 'video' || it.type === 'image') ? it.type : detectKind(name, it.mime);
        next.mediaItems.push({
          id: sanitizeId(it.id, 'md'),
          type: kind,
          name,
          filename: stored,
          url: encodeUploadUrl(stored),
          downloadUrl: encodeDownloadUrl(stored),
          sizeBytes: bytes,
          size: formatSize(bytes),
          mime: it.mime || '',
          tag: sanitizeTag(it.tag),
          time: it.time || '',
          createdAt: Number(it.createdAt) || Date.now(),
        });
      }
    }

    // 3. 兼容迁移旧版 imageUrls
    if (Array.isArray(parsed.imageUrls)) {
      for (const u of parsed.imageUrls) {
        const stored = parseUrlToStoredName(u);
        if (!stored || stored.startsWith('.') || seenStored.has(stored)) continue;
        if (!fs.existsSync(path.join(uploadDir, stored))) continue;
        seenStored.add(stored);
        const bytes = fileSizeSafe(uploadDir, stored);
        const name = stripUploadPrefix(stored);
        const kind = detectKind(name) === 'video' ? 'video' : 'image';
        next.mediaItems.push({
          id: makeId('md'),
          type: kind,
          name,
          filename: stored,
          url: encodeUploadUrl(stored),
          downloadUrl: encodeDownloadUrl(stored),
          sizeBytes: bytes,
          size: formatSize(bytes),
          mime: '',
          tag: '',
          time: '历史图片',
          createdAt: Date.now() - 1000,
        });
      }
    }

    // 4. 载入新版 fileItems
    if (Array.isArray(parsed.fileItems)) {
      for (const it of parsed.fileItems) {
        if (!it) continue;
        const stored = path.basename(it.filename || parseUrlToStoredName(it.url));
        if (!stored || stored.startsWith('.') || !fs.existsSync(path.join(uploadDir, stored))) continue;
        if (seenStored.has(stored)) continue;
        seenStored.add(stored);
        const bytes = Number(it.sizeBytes) || fileSizeSafe(uploadDir, stored);
        next.fileItems.push({
          id: sanitizeId(it.id, 'fl'),
          type: 'file',
          name: it.name || stripUploadPrefix(stored),
          filename: stored,
          url: encodeUploadUrl(stored),
          downloadUrl: encodeDownloadUrl(stored),
          sizeBytes: bytes,
          size: formatSize(bytes),
          mime: it.mime || '',
          tag: sanitizeTag(it.tag),
          time: it.time || '',
          createdAt: Number(it.createdAt) || Date.now(),
        });
      }
    }

    // 5. 兼容迁移旧版 fileUrls（若其中含有视频或图片则自动升格进 mediaItems）
    if (Array.isArray(parsed.fileUrls)) {
      for (const f of parsed.fileUrls) {
        if (!f || !f.url) continue;
        const stored = parseUrlToStoredName(f.url);
        if (!stored || stored.startsWith('.') || seenStored.has(stored)) continue;
        if (!fs.existsSync(path.join(uploadDir, stored))) continue;
        seenStored.add(stored);
        const bytes = fileSizeSafe(uploadDir, stored);
        const name = f.name || stripUploadPrefix(stored);
        const kind = detectKind(name);
        const entry = {
          id: makeId(kind === 'file' ? 'fl' : 'md'),
          type: kind,
          name,
          filename: stored,
          url: encodeUploadUrl(stored),
          downloadUrl: encodeDownloadUrl(stored),
          sizeBytes: bytes,
          size: formatSize(bytes),
          mime: '',
          tag: '',
          time: '历史文件',
          createdAt: Date.now() - 1000,
        };
        if (kind === 'video' || kind === 'image') {
          next.mediaItems.push(entry);
        } else {
          next.fileItems.push(entry);
        }
      }
    }

    next.mediaItems = next.mediaItems.slice(0, MAX_MEDIA_ITEMS);
    next.fileItems = next.fileItems.slice(0, MAX_FILE_ITEMS);
    return next;
  }

  function buildResponsePayload() {
    const tagSet = [];
    for (const it of store.mediaItems) {
      if (it.tag && !tagSet.includes(it.tag)) tagSet.push(it.tag);
    }
    return {
      version: 2,
      texts: store.texts,
      mediaItems: store.mediaItems,
      fileItems: store.fileItems,
      tags: tagSet,
      // 保留旧版字段供兼容老客户端
      imageUrls: store.mediaItems.filter(m => m.type === 'image').map(m => m.url),
      fileUrls: store.fileItems.map(f => ({ name: f.name, url: f.url, size: f.size })),
    };
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      const payload = buildResponsePayload();
      const tmp = dataFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, dataFile);
    } catch (e) {
      console.warn('数据保存失败:', e.message);
    }
  }

  function resetStore() {
    store.mediaItems.forEach(m => safeUnlink(uploadDir, m.filename));
    store.fileItems.forEach(f => safeUnlink(uploadDir, f.filename));
    // 清理 uploads 目录下可能残留的非隐藏文件，保留 certs/ 与隐藏数据文件
    try {
      for (const name of fs.readdirSync(uploadDir)) {
        if (!name.startsWith('.')) {
          const full = path.join(uploadDir, name);
          if (fs.statSync(full).isFile()) safeUnlink(uploadDir, name);
        }
      }
    } catch (_) {}
    fs.mkdirSync(uploadDir, { recursive: true });
    store = { version: 2, texts: [], mediaItems: [], fileItems: [] };
    save();
  }

  // 启动时读取并迁移旧数据
  try {
    if (fs.existsSync(dataFile)) {
      const parsed = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
      store = migrateAndClean(parsed);
      save();
      console.log(
        `已加载数据：媒体 ${store.mediaItems.length} 项，文件 ${store.fileItems.length} 项，文字 ${store.texts.length} 条`
      );
    }
  } catch (e) {
    console.warn('数据文件读取失败，使用空数据:', e.message);
  }

  const app = express();

  // ---- 可选访问密码保护 ----
  if (password) {
    app.use((req, res, next) => {
      const publicPaths = ['/', '/index.html', '/api/login', '/api/ping', '/ca.crt'];
      if (publicPaths.includes(req.path) || req.path.startsWith('/assets/')) return next();
      const token = req.get('x-access-password') || (req.query && req.query.pwd);
      if (token === password) return next();
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ success: false, message: '需要访问密码' });
      }
      return next();
    });
  }

  app.use(express.static(publicDir, {
    etag: true,
    maxAge: 0,
  }));

  // 静态媒体目录：禁止外部下载隐藏数据文件，并确保视频 Accept-Ranges 与 iOS Safari 播放兼容
  app.use('/uploads', express.static(uploadDir, {
    dotfiles: 'deny',
    acceptRanges: true,
    etag: true,
    maxAge: '1h',
    setHeaders: (res, filePath) => {
      res.setHeader('Accept-Ranges', 'bytes');
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.mp4' || ext === '.m4v') res.setHeader('Content-Type', 'video/mp4');
      else if (ext === '.mov') res.setHeader('Content-Type', 'video/quicktime');
      else if (ext === '.webm') res.setHeader('Content-Type', 'video/webm');
    },
  }));

  app.use(express.json({ limit: '5mb' }));

  let actualPort = port;
  let actualHttpsPort = hasHttpsCerts ? httpsPort : null;

  app.get('/ca.crt', (req, res) => {
    if (!hasCaCert) return res.status(404).send('CA certificate not configured');
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="kuaichuantai-ca.crt"');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(caPath);
  });

  app.get('/api/ping', (req, res) => {
    res.json({
      ok: true,
      name: '快传台',
      version: '2.0.0',
      protected: !!password,
      httpsEnabled: !!actualHttpsPort,
      httpsPort: actualHttpsPort,
      hasCaCert,
    });
  });

  app.get('/api/info', (req, res) => {
    const ifaces = os.networkInterfaces();
    const addresses = [];
    const httpsAddresses = [];
    for (const name of Object.keys(ifaces)) {
      for (const it of ifaces[name] || []) {
        if (it.family === 'IPv4' && !it.internal) {
          addresses.push(`http://${it.address}:${actualPort}`);
          if (actualHttpsPort) {
            httpsAddresses.push(`https://${it.address}:${actualHttpsPort}`);
          }
        }
      }
    }
    res.json({
      name: '快传台',
      version: '2.0.0',
      addresses,
      httpsAddresses,
      port: actualPort,
      httpsEnabled: !!actualHttpsPort,
      httpsPort: actualHttpsPort,
      hasCaCert,
      protected: !!password,
    });
  });

  app.post('/api/login', (req, res) => {
    if (!password) return res.json({ success: true });
    if (req.body && req.body.password === password) return res.json({ success: true });
    res.status(401).json({ success: false, message: '密码错误' });
  });

  app.get('/api/data', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(buildResponsePayload());
  });

  // ---- 文字 ----
  app.post('/api/text', (req, res) => {
    const raw = req.body && req.body.text;
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (!text) return res.status(400).json({ success: false, message: '文字不能为空' });
    const entry = {
      id: makeId('tx'),
      content: text,
      time: getNowTime(),
      tag: sanitizeTag(req.body && req.body.tag),
      createdAt: Date.now(),
    };
    store.texts.unshift(entry);
    if (store.texts.length > MAX_TEXT_ITEMS) store.texts = store.texts.slice(0, MAX_TEXT_ITEMS);
    save();
    res.json({ success: true, item: entry });
  });

  app.delete('/api/text/:id', (req, res) => {
    const id = req.params.id;
    const before = store.texts.length;
    store.texts = store.texts.filter(t => t.id !== id);
    if (store.texts.length === before) return res.status(404).json({ success: false, message: '未找到该条文字' });
    save();
    res.json({ success: true });
  });

  app.post('/api/clear-texts', (req, res) => {
    store.texts = [];
    save();
    res.json({ success: true });
  });

  // ---- 上传存储 ----
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const cleanName = fixOriginalFilename(file.originalname);
      file.cleanOriginalName = cleanName;
      const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
      cb(null, `${unique}-${cleanName}`);
    },
  });
  const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE, files: 50 },
  });

  function ingestUploadedFiles(files, tag = '', forceImage = false) {
    const addedMedia = [];
    const addedFiles = [];
    const nowLabel = getNowTime();
    const nowTs = Date.now();
    const cleanTag = sanitizeTag(tag);

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const displayName = f.cleanOriginalName || fixOriginalFilename(f.originalname);
      const kind = forceImage && detectKind(displayName, f.mimetype) !== 'video'
        ? 'image'
        : detectKind(displayName, f.mimetype);
      const item = {
        id: makeId(kind === 'file' ? 'fl' : 'md'),
        type: kind,
        name: displayName,
        filename: f.filename,
        url: encodeUploadUrl(f.filename),
        downloadUrl: encodeDownloadUrl(f.filename),
        sizeBytes: f.size,
        size: formatSize(f.size),
        mime: f.mimetype || '',
        tag: cleanTag,
        time: nowLabel,
        createdAt: nowTs - i,
      };
      if (kind === 'video' || kind === 'image') addedMedia.push(item);
      else addedFiles.push(item);
    }

    if (addedMedia.length) {
      store.mediaItems = [...addedMedia, ...store.mediaItems];
      if (store.mediaItems.length > MAX_MEDIA_ITEMS) {
        const overflow = store.mediaItems.slice(MAX_MEDIA_ITEMS);
        overflow.forEach(m => safeUnlink(uploadDir, m.filename));
        store.mediaItems = store.mediaItems.slice(0, MAX_MEDIA_ITEMS);
      }
    }
    if (addedFiles.length) {
      store.fileItems = [...addedFiles, ...store.fileItems];
      if (store.fileItems.length > MAX_FILE_ITEMS) {
        const overflow = store.fileItems.slice(MAX_FILE_ITEMS);
        overflow.forEach(f => safeUnlink(uploadDir, f.filename));
        store.fileItems = store.fileItems.slice(0, MAX_FILE_ITEMS);
      }
    }

    save();
    return { addedMedia, addedFiles };
  }

  // 新版统一上传接口（支持图片/视频/任意文件混合上传 + 分组 tag）
  app.post('/api/upload-media', upload.array('files', 50), (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ success: false, message: '未收到任何文件' });
    }
    const tag = (req.body && req.body.tag) || '';
    const { addedMedia, addedFiles } = ingestUploadedFiles(req.files, tag, false);
    res.json({
      success: true,
      count: addedMedia.length + addedFiles.length,
      addedMedia,
      addedFiles,
      mediaItems: store.mediaItems,
      fileItems: store.fileItems,
    });
  });

  // 兼容旧版：图片上传（追加置顶）
  app.post('/api/upload', upload.array('images', 50), (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ success: false, message: '上传失败' });
    }
    const tag = (req.body && req.body.tag) || '';
    const { addedMedia } = ingestUploadedFiles(req.files, tag, true);
    res.json({
      success: true,
      addedMedia,
      imageUrls: store.mediaItems.filter(m => m.type === 'image').map(m => m.url),
    });
  });

  // 兼容旧版：文件上传（自动分流视频和图片到媒体画廊）
  app.post('/api/upload-file', upload.array('files', 50), (req, res) => {
    if (!req.files || !req.files.length) {
      return res.status(400).json({ success: false, message: '上传失败' });
    }
    const tag = (req.body && req.body.tag) || '';
    const { addedMedia, addedFiles } = ingestUploadedFiles(req.files, tag, false);
    res.json({
      success: true,
      addedMedia,
      addedFiles,
      fileUrls: store.fileItems.map(f => ({ name: f.name, url: f.url, size: f.size })),
    });
  });

  // ---- 强制下载接口 ----
  app.get('/api/download/:filename', (req, res) => {
    let rawParam = req.params.filename;
    try { rawParam = decodeURIComponent(rawParam); } catch (_) {}
    const safeName = path.basename(rawParam);
    if (!safeName || safeName.startsWith('.')) {
      return res.status(404).send('File not found');
    }
    const fullPath = path.join(uploadDir, safeName);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).send('File not found');
    }
    const meta = store.mediaItems.find(m => m.filename === safeName)
      || store.fileItems.find(f => f.filename === safeName);
    const downloadName = (meta && meta.name) ? meta.name : stripUploadPrefix(safeName);
    const encodedName = encodeRfc5987(downloadName);
    const asciiFallback = downloadName.replace(/[^\x20-\x7E]/g, '_') || 'download';
    res.setHeader('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.sendFile(fullPath);
  });

  // ---- 删除与清理 ----
  app.delete('/api/media/:id', (req, res) => {
    const id = req.params.id;
    const idx = store.mediaItems.findIndex(m => m.id === id);
    if (idx === -1) return res.status(404).json({ success: false, message: '未找到该媒体项' });
    const [removed] = store.mediaItems.splice(idx, 1);
    safeUnlink(uploadDir, removed.filename);
    save();
    res.json({ success: true });
  });

  app.delete('/api/file/:id', (req, res) => {
    const id = req.params.id;
    const idx = store.fileItems.findIndex(f => f.id === id);
    if (idx === -1) return res.status(404).json({ success: false, message: '未找到该文件' });
    const [removed] = store.fileItems.splice(idx, 1);
    safeUnlink(uploadDir, removed.filename);
    save();
    res.json({ success: true });
  });

  app.post('/api/clear-media', (req, res) => {
    store.mediaItems.forEach(m => safeUnlink(uploadDir, m.filename));
    store.mediaItems = [];
    save();
    res.json({ success: true });
  });

  app.post('/api/clear-files', (req, res) => {
    store.fileItems.forEach(f => safeUnlink(uploadDir, f.filename));
    store.fileItems = [];
    save();
    res.json({ success: true });
  });

  app.post('/api/reset', (req, res) => {
    resetStore();
    res.json({ success: true });
  });

  // 全局上传错误处理
  app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
      return res.status(400).json({ success: false, message: `上传错误: ${err.message}` });
    }
    console.error('服务器错误:', err);
    res.status(500).json({ success: false, message: err.message || '服务器内部错误' });
  });

  function start(listenHost = host, listenPort = port) {
    return new Promise((resolve, reject) => {
      const server = app.listen(listenPort, listenHost, () => {
        actualPort = server.address().port;
        console.log(`快传台 v2.0 (HTTP) 已启动: http://${listenHost}:${actualPort}`);

        const makeHandle = (httpsServer) => ({
          server,
          httpsServer: httpsServer || null,
          port: actualPort,
          httpsPort: actualHttpsPort,
          close(cb) {
            let pending = 1 + (httpsServer ? 1 : 0);
            const done = () => {
              pending -= 1;
              if (pending === 0 && typeof cb === 'function') cb();
            };
            try { server.close(done); } catch (_) { done(); }
            if (httpsServer) {
              try { httpsServer.close(done); } catch (_) { done(); }
            }
          },
        });

        if (hasHttpsCerts && httpsPort > 0) {
          try {
            const tlsOpts = {
              key: fs.readFileSync(keyPath),
              cert: fs.readFileSync(certPath),
            };
            if (hasCaCert) tlsOpts.ca = fs.readFileSync(caPath);
            const httpsServer = https.createServer(tlsOpts, app);
            httpsServer.on('error', err => {
              console.error('HTTPS 启动失败:', err.message);
              actualHttpsPort = null;
              resolve(makeHandle(null));
            });
            httpsServer.listen(httpsPort, listenHost, () => {
              actualHttpsPort = httpsServer.address().port;
              console.log(`快传台 v2.0 (HTTPS 满血版) 已启动: https://${listenHost}:${actualHttpsPort}`);
              resolve(makeHandle(httpsServer));
            });
            return;
          } catch (err) {
            console.error('读取 HTTPS 证书失败:', err.message);
            actualHttpsPort = null;
          }
        }
        resolve(makeHandle(null));
      });
      server.on('error', reject);
    });
  }

  return { app, start, resetStore, getUploadDir: () => uploadDir, getDataDir: () => dataDir };
}

module.exports = { createApp, fixOriginalFilename, detectKind };

if (require.main === module) {
  const legacyUploads = path.join(__dirname, 'uploads');
  const hasExplicitDataDir = Boolean(process.env.DATA_DIR);
  const useLegacyLayout = !hasExplicitDataDir && fs.existsSync(legacyUploads);
  const dataDir = process.env.DATA_DIR || path.join(__dirname, 'data');
  const listenPort = parseInt(process.env.PORT || '3344', 10);
  const rawHttpsPort = process.env.HTTPS_PORT !== undefined
    ? parseInt(process.env.HTTPS_PORT, 10)
    : 3345;
  const appOpts = {
    dataDir,
    port: listenPort,
    httpsPort: Number.isNaN(rawHttpsPort) ? 0 : rawHttpsPort,
    password: process.env.ACCESS_PASSWORD || '',
  };
  if (useLegacyLayout) {
    appOpts.uploadDir = legacyUploads;
    appOpts.dataFile = path.join(legacyUploads, '.kuaichuantai_data.json');
  }
  const { start } = createApp(appOpts);
  start('0.0.0.0', listenPort);
}
