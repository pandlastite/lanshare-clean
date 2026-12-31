/**
 * 轻快传站 / 快传台 v2.1 —— 局域网视频 / 图片 / 文字 / 文件常驻快传站（支持 AI Agent 自动投递）
 * - 零额外依赖（仅 express + multer；HTTPS 证书使用纯 Node 内置 crypto 生成）
 * - 100% 兼容原版 v1.0.0 / v2.0.0 data.json 与 uploads/ 历史数据
 * - 支持 AI Agent HTTP 接口（POST /api/agent/push, GET /api/agent/latest, GET /api/agent/skill）
 *   以及本地 inbox/ 自动投递箱（子目录自动转为分组标签，msg_*.txt 自动转为文字卡片）
 */
const express = require('express');
const multer = require('multer');
const https = require('https');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const os = require('os');

let ensureHttpsCerts = null;
try {
  ({ ensureHttpsCerts } = require('./cert-gen'));
} catch (_) {
  ensureHttpsCerts = null;
}

const APP_VERSION = '2.1.0';
const TEMP_SUFFIX_RE = /\.(tmp|part|crdownload|downloading|partial)$/i;
const TEXT_DROP_RE = /^(msg|text|note)_.*\.txt$|\.msg\.txt$/i;
const MAX_TEXT_DROP_BYTES = 65536;
const INBOX_POLL_MS = 1500;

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

function extractAgentToken(req) {
  const auth = req.get('authorization') || '';
  if (/^bearer\s+/i.test(auth)) return auth.replace(/^bearer\s+/i, '').trim();
  return (
    req.get('x-agent-key') ||
    req.get('x-agent-token') ||
    (req.query && req.query.token) ||
    ''
  ).toString().trim();
}

function getLocalIpv4List() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it.family === 'IPv4' && !it.internal) out.push(it.address);
    }
  }
  return out;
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
    agentToken = process.env.AGENT_TOKEN || '',
    inboxEnabled = process.env.INBOX_ENABLED !== '0',
    inboxDir: rawInboxDir,
  } = options;

  const uploadDir = customUploadDir || path.join(dataDir, 'uploads');
  const dataFile = customDataFile || path.join(dataDir, 'data.json');
  const inboxDir = rawInboxDir !== undefined
    ? rawInboxDir
    : (process.env.INBOX_DIR || (!customUploadDir ? path.join(dataDir, 'inbox') : ''));
  fs.mkdirSync(uploadDir, { recursive: true });

  // 自动生成或复用每台机器独立的本地 CA 与 HTTPS 叶子证书
  // 若外部挂载了只读证书（如 server.key + server.crt 已存在且无 meta.json），绝不覆盖写入
  const keyPath = path.join(certsDir, 'server.key');
  const certPath = path.join(certsDir, 'server.crt');
  const caPath = path.join(certsDir, 'ca.crt');
  const metaPath = path.join(certsDir, 'meta.json');
  const hasExternalCerts = fs.existsSync(keyPath) && fs.existsSync(certPath) && !fs.existsSync(metaPath);

  if (httpsPort > 0 && autoCert && ensureHttpsCerts && !hasExternalCerts) {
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
      const publicPaths = ['/', '/index.html', '/api/login', '/api/ping', '/ca.crt', '/api/agent/status'];
      if (publicPaths.includes(req.path) || req.path.startsWith('/assets/')) return next();
      if (req.path.startsWith('/api/agent/') && agentToken && extractAgentToken(req) === agentToken) {
        return next();
      }
      const token = req.get('x-access-password') || (req.query && req.query.pwd);
      if (token === password) return next();
      if (req.path.startsWith('/api/')) {
        return res.status(401).json({ success: false, message: '需要访问密码' });
      }
      return next();
    });
  }

  function requireAgentAuth(req, res, next) {
    if (!agentToken) return next();
    if (extractAgentToken(req) === agentToken) return next();
    return res.status(401).json({ ok: false, success: false, message: 'Agent Token 无效或缺失' });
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

  app.use(express.json({ limit: '30mb' }));

  let actualPort = port;
  let actualHttpsPort = hasHttpsCerts ? httpsPort : null;
  let inboxActive = false;
  let inboxTimer = null;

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
      version: APP_VERSION,
      protected: !!password,
      httpsEnabled: !!actualHttpsPort,
      httpsPort: actualHttpsPort,
      hasCaCert,
      agentEnabled: true,
      agentAuthRequired: !!agentToken,
      inboxEnabled: inboxActive,
      inboxDir: inboxActive ? inboxDir : '',
    });
  });

  app.get('/api/info', (req, res) => {
    const ips = getLocalIpv4List();
    const addresses = ips.map(ip => `http://${ip}:${actualPort}`);
    const httpsAddresses = actualHttpsPort ? ips.map(ip => `https://${ip}:${actualHttpsPort}`) : [];
    res.json({
      name: '快传台',
      version: APP_VERSION,
      addresses,
      httpsAddresses,
      port: actualPort,
      httpsEnabled: !!actualHttpsPort,
      httpsPort: actualHttpsPort,
      hasCaCert,
      protected: !!password,
      agentEnabled: true,
      agentAuthRequired: !!agentToken,
      inboxEnabled: inboxActive,
      inboxDir: inboxActive ? inboxDir : '',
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

  // ---- AI Agent 自动化投递接口 ----
  const agentUpload = upload.any();

  function addTextItem(rawText, tag = '') {
    const text = typeof rawText === 'string' ? rawText.trim() : '';
    if (!text) return null;
    const entry = {
      id: makeId('tx'),
      content: text,
      time: getNowTime(),
      tag: sanitizeTag(tag),
      createdAt: Date.now(),
    };
    store.texts.unshift(entry);
    if (store.texts.length > MAX_TEXT_ITEMS) store.texts = store.texts.slice(0, MAX_TEXT_ITEMS);
    save();
    return entry;
  }

  function handleAgentPushBody(req, res) {
    const body = req.body || {};
    const tag = body.tag || '';
    const uploadedFiles = Array.isArray(req.files) ? req.files : [];
    const generatedFiles = [];

    // 支持 JSON 模式传 base64 文件：{ file: { filename, base64, mime } } 或 { files: [...] }
    const rawJsonFiles = [];
    if (body.file && typeof body.file === 'object') rawJsonFiles.push(body.file);
    if (Array.isArray(body.files)) {
      for (const f of body.files) {
        if (f && typeof f === 'object') rawJsonFiles.push(f);
      }
    }
    for (const jf of rawJsonFiles.slice(0, 50)) {
      const b64Raw = jf.base64 || jf.content_base64 || '';
      if (!b64Raw || typeof b64Raw !== 'string') continue;
      const cleanedB64 = b64Raw.includes(',') && b64Raw.startsWith('data:')
        ? b64Raw.split(',', 2)[1]
        : b64Raw;
      const buf = Buffer.from(cleanedB64, 'base64');
      if (!buf.length) continue;
      if (buf.length > MAX_FILE_SIZE) {
        return res.status(400).json({ ok: false, success: false, message: '单个文件超出 500 MB 限制' });
      }
      const cleanName = fixOriginalFilename(jf.filename || jf.name || `agent_file_${Date.now()}`);
      const storedName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${cleanName}`;
      fs.writeFileSync(path.join(uploadDir, storedName), buf);
      generatedFiles.push({
        originalname: cleanName,
        cleanOriginalName: cleanName,
        filename: storedName,
        size: buf.length,
        mimetype: jf.mime || jf.mimetype || '',
      });
    }

    const allFiles = [...uploadedFiles, ...generatedFiles];
    const addedText = addTextItem(body.text, tag);
    let addedMedia = [];
    let addedFiles = [];
    if (allFiles.length) {
      ({ addedMedia, addedFiles } = ingestUploadedFiles(allFiles, tag, false));
    }

    if (!addedText && !allFiles.length) {
      return res.status(400).json({
        ok: false,
        success: false,
        message: '请提供 text 或至少一个文件（multipart files/file 或 JSON base64）',
      });
    }

    return res.json({
      ok: true,
      success: true,
      addedText,
      addedMedia,
      addedFiles,
      totalCount: (addedText ? 1 : 0) + addedMedia.length + addedFiles.length,
      message: '已自动投递到快传台',
    });
  }

  app.post('/api/agent/push', requireAgentAuth, (req, res, next) => {
    if (req.is('multipart/form-data')) {
      return agentUpload(req, res, err => {
        if (err) return next(err);
        handleAgentPushBody(req, res);
      });
    }
    return handleAgentPushBody(req, res);
  });

  app.get('/api/agent/latest', requireAgentAuth, (req, res) => {
    const rawLimit = parseInt(req.query.limit || '10', 10);
    const limit = Math.max(1, Math.min(50, Number.isNaN(rawLimit) ? 10 : rawLimit));
    const type = String(req.query.type || 'all').toLowerCase();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      version: APP_VERSION,
      texts: (type === 'all' || type === 'text') ? store.texts.slice(0, limit) : [],
      mediaItems: (type === 'all' || type === 'media') ? store.mediaItems.slice(0, limit) : [],
      fileItems: (type === 'all' || type === 'file') ? store.fileItems.slice(0, limit) : [],
    });
  });

  app.get('/api/agent/status', (req, res) => {
    const ips = getLocalIpv4List();
    const addresses = ips.map(ip => `http://${ip}:${actualPort}`);
    const httpsAddresses = actualHttpsPort ? ips.map(ip => `https://${ip}:${actualHttpsPort}`) : [];
    res.json({
      ok: true,
      name: '快传台',
      version: APP_VERSION,
      authRequired: !!agentToken,
      endpoints: {
        push: '/api/agent/push',
        latest: '/api/agent/latest',
        skill: '/api/agent/skill',
      },
      inbox: {
        enabled: inboxActive,
        dir: inboxActive ? inboxDir : '',
      },
      addresses,
      httpsAddresses,
      httpsEnabled: !!actualHttpsPort,
      httpsPort: actualHttpsPort,
    });
  });

  app.get('/api/agent/skill', (req, res) => {
    const hostHeader = req.get('host') || `127.0.0.1:${actualPort}`;
    const proto = req.protocol === 'https' ? 'https' : 'http';
    const base = `${proto}://${hostHeader}`;
    const authHeaderLine = agentToken ? '\n  -H "Authorization: Bearer <你的AGENT_TOKEN>" \\' : '';
    const authNote = agentToken
      ? '\n> 当前实例已开启 `AGENT_TOKEN` 鉴权，请在请求头加上 `Authorization: Bearer <你的AGENT_TOKEN>` 或 `X-Agent-Key: <你的AGENT_TOKEN>`。\n'
      : '';
    const inboxSection = inboxActive
      ? `\n## 方式二：本地投递箱文件夹（免发 HTTP）\n- 目录：\`${inboxDir}\`\n- 把视频、图片或任意文件直接放入该目录，1.5 秒内自动出现在手机网页端。\n- 放入子目录（如 \`${path.join(inboxDir, '产品图')}\`）会自动将子目录名设为分组标签。\n- 放入 \`msg_*.txt\` / \`text_*.txt\` / \`note_*.txt\`（UTF-8）会自动作为文字卡片发送并清理源文件。\n`
      : '';

    const md = `# 快传台（轻快传站 v${APP_VERSION}）AI Agent 自动投递说明

你可以通过以下接口把生成的**文字、视频、图片、文件**直接推送到用户的手机浏览器（无需配对、无需安装 App）：
${authNote}
## 方式一：HTTP 投递接口

### 1. 发送文字
\`\`\`bash
curl -X POST "${base}/api/agent/push" \\${authHeaderLine}
  -H "Content-Type: application/json" \\
  -d '{"text":"你好，这是 Agent 自动发送的消息"}'
\`\`\`

### 2. 发送视频 / 图片 / 文件（支持多选与分组标签 tag）
\`\`\`bash
curl -X POST "${base}/api/agent/push" \\${authHeaderLine}
  -F "tag=生成成片" \\
  -F "text=附言（可选）" \\
  -F "files=@/path/to/video.mp4" \\
  -F "files=@/path/to/cover.jpg"
\`\`\`

### 3. 发送 JSON Base64 文件
\`\`\`bash
curl -X POST "${base}/api/agent/push" \\${authHeaderLine}
  -H "Content-Type: application/json" \\
  -d '{"tag":"截图","text":"示例","file":{"filename":"demo.png","base64":"<BASE64>","mime":"image/png"}}'
\`\`\`

### 4. 读取手机最新发过来的内容
\`\`\`bash
curl "${base}/api/agent/latest?limit=5"${agentToken ? ' -H "Authorization: Bearer <你的AGENT_TOKEN>"' : ''}
\`\`\`
${inboxSection}`;

    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(md);
  });

  // ---- 本地 inbox 自动投递箱监听 ----
  function moveFileSync(src, dst) {
    try {
      fs.renameSync(src, dst);
    } catch (err) {
      if (err && err.code === 'EXDEV') {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
      } else {
        throw err;
      }
    }
  }

  function startInboxWatcher() {
    if (!inboxEnabled || !inboxDir) return;
    try {
      fs.mkdirSync(inboxDir, { recursive: true });
      fs.accessSync(inboxDir, fs.constants.W_OK);
      inboxActive = true;
    } catch (e) {
      console.warn('投递箱目录不可用，已禁用:', inboxDir, e.message);
      inboxActive = false;
      return;
    }

    const seen = new Map(); // fullPath -> { size, mtimeMs }
    let scanning = false;

    const scanEntry = (fullPath, filename, tag) => {
      if (filename.startsWith('.') || filename.toLowerCase() === 'readme.txt' || TEMP_SUFFIX_RE.test(filename)) {
        return null;
      }
      let lst;
      try {
        lst = fs.lstatSync(fullPath);
      } catch (_) {
        return null;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      if (lst.size <= 0 || lst.size > MAX_FILE_SIZE) return null;

      const prev = seen.get(fullPath);
      if (!prev || prev.size !== lst.size || prev.mtimeMs !== lst.mtimeMs) {
        seen.set(fullPath, { size: lst.size, mtimeMs: lst.mtimeMs });
        return fullPath;
      }

      // 文件大小与修改时间连续两次稳定，开始入库
      seen.delete(fullPath);
      try {
        if (TEXT_DROP_RE.test(filename) && lst.size <= MAX_TEXT_DROP_BYTES) {
          const content = fs.readFileSync(fullPath, 'utf8').trim();
          fs.unlinkSync(fullPath);
          if (content) {
            addTextItem(content, tag);
            console.log(`投递箱已发送文字: ${filename}`);
          }
          return null;
        }
        const cleanName = fixOriginalFilename(filename);
        const storedName = `${Date.now()}-${Math.round(Math.random() * 1e9)}-${cleanName}`;
        const dst = path.join(uploadDir, storedName);
        moveFileSync(fullPath, dst);
        ingestUploadedFiles([{
          originalname: cleanName,
          cleanOriginalName: cleanName,
          filename: storedName,
          size: lst.size,
          mimetype: '',
        }], tag, false);
        console.log(`投递箱已入库文件: ${cleanName}${tag ? ` [#${tag}]` : ''}`);
      } catch (e) {
        console.warn('投递箱处理失败:', fullPath, e.message);
      }
      return null;
    };

    inboxTimer = setInterval(() => {
      if (scanning) return;
      scanning = true;
      const alive = new Set();
      try {
        const entries = fs.readdirSync(inboxDir, { withFileTypes: true });
        for (const ent of entries) {
          if (ent.name.startsWith('.')) continue;
          const p = path.join(inboxDir, ent.name);
          if (ent.isFile()) {
            const keep = scanEntry(p, ent.name, '');
            if (keep) alive.add(keep);
          } else if (ent.isDirectory()) {
            const tag = sanitizeTag(ent.name);
            let subEntries = [];
            try { subEntries = fs.readdirSync(p, { withFileTypes: true }); } catch (_) {}
            for (const sub of subEntries) {
              if (!sub.isFile() || sub.name.startsWith('.')) continue;
              const sp = path.join(p, sub.name);
              const keep = scanEntry(sp, sub.name, tag);
              if (keep) alive.add(keep);
            }
          }
        }
        for (const key of seen.keys()) {
          if (!alive.has(key)) seen.delete(key);
        }
      } catch (_) {
      } finally {
        scanning = false;
      }
    }, INBOX_POLL_MS);
    if (typeof inboxTimer.unref === 'function') inboxTimer.unref();
    console.log(`AI Agent 投递箱已启用: ${inboxDir}`);
  }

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
    startInboxWatcher();
    return new Promise((resolve, reject) => {
      const server = app.listen(listenPort, listenHost, () => {
        actualPort = server.address().port;
        console.log(`快传台 v${APP_VERSION} (HTTP) 已启动: http://${listenHost}:${actualPort}`);

        const makeHandle = (httpsServer) => ({
          server,
          httpsServer: httpsServer || null,
          port: actualPort,
          httpsPort: actualHttpsPort,
          close(cb) {
            if (inboxTimer) {
              clearInterval(inboxTimer);
              inboxTimer = null;
            }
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
              console.log(`快传台 v${APP_VERSION} (HTTPS 满血版) 已启动: https://${listenHost}:${actualHttpsPort}`);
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

  return {
    app,
    start,
    resetStore,
    getUploadDir: () => uploadDir,
    getDataDir: () => dataDir,
    getInboxDir: () => (inboxActive ? inboxDir : ''),
  };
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
    agentToken: process.env.AGENT_TOKEN || '',
  };
  if (useLegacyLayout) {
    appOpts.uploadDir = legacyUploads;
    appOpts.dataFile = path.join(legacyUploads, '.kuaichuantai_data.json');
    if (!process.env.INBOX_DIR) appOpts.inboxDir = '';
  }
  const { start } = createApp(appOpts);
  start('0.0.0.0', listenPort);
}
