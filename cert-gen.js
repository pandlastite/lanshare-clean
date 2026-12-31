/**
 * 零依赖纯 Node.js X.509 v3 局域网 HTTPS 证书生成器
 * - 仅使用 Node 内置模块（crypto / fs / os / path）
 * - 在 Alpine Docker 与无 OpenSSL 的 Windows 桌面版均可零配置开箱即用
 * - 双层架构：10 年本地根 CA（ca.crt）+ 365 天服务器叶子证书（server.crt，符合 Apple iOS <= 398 天规范）
 * - 复用已有根 CA，避免局域网 IP 变化后用户需要重新安装根证书
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CA_COMMON_NAME = 'Kuaichuantai Local Root CA';
const SERVER_COMMON_NAME = 'Kuaichuantai Local Server';
const LEAF_MAX_AGE_MS = 300 * 24 * 3600 * 1000; // 超过 300 天自动续签叶子证书

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, body) {
  const b = Buffer.isBuffer(body) ? body : Buffer.concat(body);
  return Buffer.concat([Buffer.from([tag]), derLen(b.length), b]);
}

function derSeq(items) {
  return derTlv(0x30, items);
}

function derSet(items) {
  return derTlv(0x31, items);
}

function derBool(val) {
  return derTlv(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derInt(bufOrNum) {
  let b;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) return derTlv(0x02, Buffer.from([0x00]));
    const bytes = [];
    let n = bufOrNum;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n = Math.floor(n / 256);
    }
    b = Buffer.from(bytes);
  } else {
    b = Buffer.from(bufOrNum);
  }
  let start = 0;
  while (start < b.length - 1 && b[start] === 0x00) start++;
  b = b.subarray(start);
  if (b.length === 0) b = Buffer.from([0x00]);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0x00]), b]);
  return derTlv(0x02, b);
}

function derBitString(buf, unusedBits = 0) {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
}

function derOctetString(buf) {
  return derTlv(0x04, buf);
}

function derNull() {
  return Buffer.from([0x05, 0x00]);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val === 0) {
      out.push(0);
      continue;
    }
    const enc = [];
    while (val > 0) {
      enc.unshift(val & 0x7f);
      val = Math.floor(val / 128);
    }
    for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
    out.push(...enc);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtf8(str) {
  return derTlv(0x0c, Buffer.from(String(str), 'utf8'));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function derTime(date) {
  const y = date.getUTCFullYear();
  const tail =
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    'Z';
  if (y >= 1950 && y < 2050) {
    return derTlv(0x17, Buffer.from(pad2(y % 100) + tail, 'ascii'));
  }
  return derTlv(0x18, Buffer.from(String(y).padStart(4, '0') + tail, 'ascii'));
}

function derCnName(commonName) {
  return derSeq([
    derSet([
      derSeq([derOid('2.5.4.3'), derUtf8(commonName)]),
    ]),
  ]);
}

function derSha256RsaAlgId() {
  return derSeq([derOid('1.2.840.113549.1.1.11'), derNull()]);
}

function derExt(oid, critical, valueDer) {
  const parts = [derOid(oid)];
  if (critical) parts.push(derBool(true));
  parts.push(derOctetString(valueDer));
  return derSeq(parts);
}

function readDerTlvLen(buf, offset) {
  let len = buf[offset + 1];
  let headerLen = 2;
  if (len & 0x80) {
    const numBytes = len & 0x7f;
    len = 0;
    for (let i = 0; i < numBytes; i++) {
      len = (len << 8) | buf[offset + 2 + i];
    }
    headerLen = 2 + numBytes;
  }
  return { headerLen, contentLen: len, totalLen: headerLen + len };
}

function extractPublicKeyBits(spkiDer) {
  const outer = readDerTlvLen(spkiDer, 0);
  const algOffset = outer.headerLen;
  const alg = readDerTlvLen(spkiDer, algOffset);
  const bitStrOffset = algOffset + alg.totalLen;
  const bitStr = readDerTlvLen(spkiDer, bitStrOffset);
  // 跳过 BIT STRING 的 unusedBits 字节
  return spkiDer.subarray(bitStrOffset + bitStr.headerLen + 1, bitStrOffset + bitStr.totalLen);
}

function computeSki(spkiDer) {
  return crypto.createHash('sha1').update(extractPublicKeyBits(spkiDer)).digest();
}

function randomSerial() {
  const s = crypto.randomBytes(16);
  s[0] &= 0x7f; // 确保正数
  if (s[0] === 0) s[0] = 0x01;
  return s;
}

function pemEncode(label, derBuf) {
  const b64 = derBuf.toString('base64');
  const lines = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

function pemToDer(pemStr) {
  const b64 = String(pemStr)
    .replace(/-----BEGIN [^-]+-----/g, '')
    .replace(/-----END [^-]+-----/g, '')
    .replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

function isValidIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
}

function ipv4ToBytes(ip) {
  return Buffer.from(ip.split('.').map(Number));
}

function collectLanIps(extraIps = []) {
  const set = new Set(['127.0.0.1']);
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const it of ifaces[name] || []) {
      if (it && it.family === 'IPv4' && !it.internal && isValidIpv4(it.address)) {
        set.add(it.address);
      }
    }
  }
  const list = Array.isArray(extraIps)
    ? extraIps
    : String(extraIps || '').split(/[\s,;]+/);
  for (const raw of list) {
    const ip = String(raw || '').trim();
    if (isValidIpv4(ip)) set.add(ip);
  }
  return Array.from(set).sort();
}

function signCertificate(tbsDer, issuerPrivateKey) {
  const sig = crypto.sign('sha256', tbsDer, issuerPrivateKey);
  return derSeq([
    tbsDer,
    derSha256RsaAlgId(),
    derBitString(sig, 0),
  ]);
}

function generateKeyPair() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function buildRootCaCert(keyPair) {
  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + 3650 * 24 * 3600 * 1000);
  const ski = computeSki(keyPair.publicKey);
  const name = derCnName(CA_COMMON_NAME);

  const extensions = derSeq([
    derExt('2.5.29.19', true, derSeq([derBool(true)])), // basicConstraints: CA:TRUE
    derExt('2.5.29.15', true, derBitString(Buffer.from([0x06]), 1)), // keyUsage: keyCertSign, cRLSign
    derExt('2.5.29.14', false, derOctetString(ski)), // subjectKeyIdentifier
  ]);

  const tbs = derSeq([
    derTlv(0xa0, derInt(2)), // v3
    derInt(randomSerial()),
    derSha256RsaAlgId(),
    name,
    derSeq([derTime(notBefore), derTime(notAfter)]),
    name,
    keyPair.publicKey,
    derTlv(0xa3, extensions),
  ]);

  return {
    certDer: signCertificate(tbs, keyPair.privateKey),
    ski,
  };
}

function buildServerCert(serverKeyPair, caPrivateKeyPem, caSki, lanIps) {
  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  const notAfter = new Date(now + 365 * 24 * 3600 * 1000);
  const serverSki = computeSki(serverKeyPair.publicKey);

  const sanEntries = [
    derTlv(0x82, Buffer.from('localhost', 'ascii')), // dNSName: localhost
  ];
  for (const ip of lanIps) {
    sanEntries.push(derTlv(0x87, ipv4ToBytes(ip))); // iPAddress
  }

  const extensions = derSeq([
    derExt('2.5.29.19', true, derSeq([])), // basicConstraints: CA:FALSE
    derExt('2.5.29.15', true, derBitString(Buffer.from([0xa0]), 5)), // digitalSignature, keyEncipherment
    derExt('2.5.29.37', false, derSeq([derOid('1.3.6.1.5.5.7.3.1')])), // EKU: serverAuth
    derExt('2.5.29.14', false, derOctetString(serverSki)), // SKI
    derExt('2.5.29.35', false, derSeq([derTlv(0x80, caSki)])), // AKI
    derExt('2.5.29.17', false, derSeq(sanEntries)), // SAN
  ]);

  const tbs = derSeq([
    derTlv(0xa0, derInt(2)), // v3
    derInt(randomSerial()),
    derSha256RsaAlgId(),
    derCnName(CA_COMMON_NAME),
    derSeq([derTime(notBefore), derTime(notAfter)]),
    derCnName(SERVER_COMMON_NAME),
    serverKeyPair.publicKey,
    derTlv(0xa3, extensions),
  ]);

  return signCertificate(tbs, caPrivateKeyPem);
}

function getCaSkiFromCertPem(caCertPem) {
  const spkiDer = crypto.createPublicKey(caCertPem).export({ type: 'spki', format: 'der' });
  return computeSki(spkiDer);
}

function ensureHttpsCerts(certsDir, options = {}) {
  fs.mkdirSync(certsDir, { recursive: true });
  const caKeyPath = path.join(certsDir, 'ca.key');
  const caCertPath = path.join(certsDir, 'ca.crt');
  const serverKeyPath = path.join(certsDir, 'server.key');
  const serverCertPath = path.join(certsDir, 'server.crt');
  const metaPath = path.join(certsDir, 'meta.json');

  const lanIps = collectLanIps(options.extraIps);

  let caKeyPem = '';
  let caCertPem = '';
  let caSki = null;
  let caRegenerated = false;

  if (fs.existsSync(caKeyPath) && fs.existsSync(caCertPath)) {
    try {
      caKeyPem = fs.readFileSync(caKeyPath, 'utf8');
      caCertPem = fs.readFileSync(caCertPath, 'utf8');
      // 校验密钥与证书可用
      crypto.createPrivateKey(caKeyPem);
      caSki = getCaSkiFromCertPem(caCertPem);
    } catch (_) {
      caKeyPem = '';
      caCertPem = '';
      caSki = null;
    }
  }

  if (!caKeyPem || !caCertPem || !caSki) {
    const caPair = generateKeyPair();
    const { certDer, ski } = buildRootCaCert(caPair);
    caKeyPem = caPair.privateKey;
    caCertPem = pemEncode('CERTIFICATE', certDer);
    caSki = ski;
    fs.writeFileSync(caKeyPath, caKeyPem, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(caCertPath, caCertPem, 'utf8');
    caRegenerated = true;
  }

  let reuseLeaf = false;
  if (!caRegenerated && fs.existsSync(serverKeyPath) && fs.existsSync(serverCertPath) && fs.existsSync(metaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      const sameIps = Array.isArray(meta.lanIps)
        && meta.lanIps.length === lanIps.length
        && meta.lanIps.every((ip, idx) => ip === lanIps[idx]);
      const fresh = typeof meta.createdAt === 'number' && (Date.now() - meta.createdAt) < LEAF_MAX_AGE_MS;
      if (sameIps && fresh) {
        // 确认文件可正常读取
        const sk = fs.readFileSync(serverKeyPath, 'utf8');
        const sc = fs.readFileSync(serverCertPath, 'utf8');
        if (sk.includes('PRIVATE KEY') && sc.includes('CERTIFICATE')) {
          reuseLeaf = true;
        }
      }
    } catch (_) {
      reuseLeaf = false;
    }
  }

  if (!reuseLeaf) {
    const serverPair = generateKeyPair();
    const serverCertDer = buildServerCert(serverPair, caKeyPem, caSki, lanIps);
    fs.writeFileSync(serverKeyPath, serverPair.privateKey, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(serverCertPath, pemEncode('CERTIFICATE', serverCertDer), 'utf8');
    fs.writeFileSync(metaPath, JSON.stringify({
      lanIps,
      createdAt: Date.now(),
    }, null, 2), 'utf8');
  }

  return {
    caKeyPath,
    caCertPath,
    serverKeyPath,
    serverCertPath,
    lanIps,
    caRegenerated,
    leafRegenerated: !reuseLeaf,
  };
}

module.exports = { ensureHttpsCerts, collectLanIps, pemToDer };
