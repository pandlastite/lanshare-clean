/**
 * 从单一源码目录生成干净的 Docker 部署压缩包 dist/lanshare-docker-<version>.zip
 * 使用 Python zipfile 写入 POSIX 路径与 UTF-8 文件名标记，保证 Linux / NAS 解压零乱码
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const rootDir = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version || '2.0.0';
const distDir = path.join(rootDir, 'dist');
const stageName = `lanshare-docker-${version}`;
const stageDir = path.join(distDir, `_stage_${stageName}`);
const outZip = path.join(distDir, `${stageName}.zip`);

fs.mkdirSync(distDir, { recursive: true });
fs.rmSync(stageDir, { recursive: true, force: true });
fs.mkdirSync(path.join(stageDir, 'public'), { recursive: true });

// Docker 版仅保留服务端依赖，移除 Electron 构建配置与 devDependencies
const dockerPkg = {
  name: 'lanshare-clean',
  version,
  description: pkg.description,
  main: 'server.js',
  author: pkg.author || 'lanshare',
  license: pkg.license || 'MIT',
  scripts: {
    start: 'node server.js',
  },
  dependencies: pkg.dependencies,
};

fs.writeFileSync(
  path.join(stageDir, 'package.json'),
  JSON.stringify(dockerPkg, null, 2) + '\n',
  'utf8'
);

const copyList = [
  'server.js',
  'cert-gen.js',
  'Dockerfile',
  'docker-compose.yml',
  'README.md',
  '使用说明.md',
  'LICENSE',
  'public/index.html',
];

for (const rel of copyList) {
  const src = path.join(rootDir, rel);
  const dst = path.join(stageDir, rel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing required file: ${rel}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

if (fs.existsSync(outZip)) fs.unlinkSync(outZip);

const pyCode = `
import os, sys, zipfile
stage_dir, out_zip, prefix = sys.argv[1], sys.argv[2], sys.argv[3]
with zipfile.ZipFile(out_zip, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
    for root, _, files in os.walk(stage_dir):
        for fname in sorted(files):
            full = os.path.join(root, fname)
            rel = os.path.relpath(full, stage_dir).replace(os.sep, '/')
            arcname = f"{prefix}/{rel}"
            zf.write(full, arcname)
print("Created:", out_zip, "size:", os.path.getsize(out_zip))
`;

execFileSync('python', ['-c', pyCode, stageDir, outZip, stageName], { stdio: 'inherit' });
fs.rmSync(stageDir, { recursive: true, force: true });
