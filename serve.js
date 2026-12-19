#!/usr/bin/env node
'use strict';

/**
 * 可选的本地服务 (serve.js)
 *
 * 用途：
 *   浏览界面通过 file:// 打开时无法把“标签/收藏/分组”写回磁盘。
 *   运行本服务后，用浏览器访问 http://localhost:<port>/ 打开界面，
 *   即可将用户数据实时持久化到 video_cache/userdata.json。
 *
 * 特性：
 *   - 纯 Node 内置 http/fs，无第三方依赖；
 *   - 提供静态文件服务（index.html / app.js / style.css / video_cache/*）；
 *   - 提供极简 API：
 *       GET   /api/userdata       读取用户数据
 *       POST  /api/userdata       覆盖写入用户数据（请求体为 JSON）
 *       PATCH /api/userdata       局部合并（byHashPatch / quickTags），避免多标签页互相覆盖
 *   - 媒体库配置与扫描管理 API（NAS 影视库风格）：
 *       GET    /api/libraries         列出媒体库文件夹（状态/数量/体积）与扫描任务摘要
 *       POST   /api/libraries         添加媒体库文件夹（可选 scanNow 立即扫描）
 *       DELETE /api/libraries         移除文件夹（可选 removeFromIndex 清理索引与孤立缩略图）
 *       POST   /api/libraries/scan    重新扫描单个目录或全部目录（子进程 build.js，实时进度/日志）
 *       GET    /api/libraries/status  扫描任务状态（state/进度/最近 200 行日志）
 *       POST   /api/libraries/pick    调起系统原生文件夹选择器（win32/darwin/linux）
 *   - 本地能力 API（替代浏览器侧 openvideo:// 协议与内置目录浏览）：
 *       POST   /api/open          播放/定位视频、打开目录（LVM_OPEN_DRY_RUN=1 时仅校验不弹窗）
 *       GET    /api/stream        按索引 hash 的安全视频流（支持 HTTP Range）
 *       GET    /api/fs/list       网页内置目录浏览器后端（盘符/子目录列表）
 *       GET    /api/settings      读取自定义播放器配置
 *       POST   /api/settings      设置自定义播放器路径（空串恢复系统默认，原子写盘）
 *   - 仅监听 127.0.0.1，避免暴露到局域网。
 *   - 所有外部进程均通过 spawn(cmd, argsArray) 启动，绝不使用 shell 字符串拼接。
 *
 * 用法：
 *   node serve.js [--port 8787] [--out <目录>]
 *   （--out 与 build.js 的输出目录一致，默认当前工具目录）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const store = require('./lib/index-store');
const { Logger } = require('./lib/logger');
const { DEFAULT_EXTENSIONS, DEFAULTS, parseHumanSize } = require('./lib/config');

function parseArgs(argv) {
  const args = { port: 8787, host: '127.0.0.1', out: process.cwd() };
  const raw = argv.slice(2);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (a === '--port' || a === '-p') {
      const p = parseInt(raw[++i], 10);
      args.port = Number.isNaN(p) ? 8787 : p; // 允许 --port 0（随机端口）
    }
    else if (a === '--host' || a === '-H') args.host = raw[++i] || '127.0.0.1';
    else if (a === '--lan') args.host = '0.0.0.0';
    else if (a === '--out' || a === '-o') args.out = raw[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const args = parseArgs(process.argv);
if (args.help) {
  console.log('用法: node serve.js [--port 8787] [--lan | --host 127.0.0.1] [--out <目录>]');
  process.exit(0);
}

const LISTEN_HOST = String(args.host || '127.0.0.1').trim() || '127.0.0.1';
const LAN_ENABLED = LISTEN_HOST === '0.0.0.0' || LISTEN_HOST === '::';

/** 判断客户端 IP 是否来自本机回环地址。 */
function isLoopbackIp(addr) {
  const ip = String(addr || '').trim();
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

/** 获取本机可用局域网 IPv4 地址（用于局域网/手机访问提示）。 */
function getLanUrls(port) {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of (ifaces[name] || [])) {
      if (info && info.family === 'IPv4' && !info.internal) {
        out.push(`http://${info.address}:${port}/`);
      }
    }
  }
  return Array.from(new Set(out));
}

const ROOT = path.resolve(args.out);
const USERDATA_PATH = path.join(ROOT, 'video_cache', 'userdata.json');
// 媒体库配置文件严格位于 --out 目录内（与项目根目录真实 config.json 隔离）
const CONFIG_PATH = path.join(ROOT, 'config.json');
const CACHE_DIR = path.join(ROOT, 'video_cache');
const INDEX_PATH = path.join(CACHE_DIR, 'index.json');
const THUMB_DIR = path.join(CACHE_DIR, 'thumbnails');
const BUILD_JS = path.join(__dirname, 'build.js');
const IS_WIN = process.platform === 'win32';

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readUserData() {
  try {
    if (fs.existsSync(USERDATA_PATH)) {
      const ud = JSON.parse(fs.readFileSync(USERDATA_PATH, 'utf8'));
      if (ud && typeof ud === 'object') {
        if (!Array.isArray(ud.quickTags)) ud.quickTags = [];
        return ud;
      }
    }
  } catch (_) { /* ignore */ }
  return { version: 1, byHash: {}, groups: [], quickTags: [] };
}

function writeUserData(data) {
  fs.mkdirSync(path.dirname(USERDATA_PATH), { recursive: true });
  const tmp = USERDATA_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, USERDATA_PATH);
}

/**
 * 安全解析请求路径，防止目录穿越。
 * @returns {string|null} 磁盘绝对路径，非法返回 null
 */
function resolveStatic(urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const abs = path.join(ROOT, rel);
  const normalizedRoot = path.resolve(ROOT) + path.sep;
  if (abs !== path.resolve(ROOT) && !abs.startsWith(normalizedRoot)) {
    return null; // 越权
  }
  return abs;
}

function serveStatic(req, res) {
  const abs = resolveStatic(req.url);
  if (!abs) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(abs, (err, stat) => {
    if (err || !stat.isFile()) {
      res.writeHead(404); res.end('Not Found'); return;
    }
    const ext = path.extname(abs).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(abs).pipe(res);
  });
}

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 读取请求体（10MB 上限）。超限时丢弃剩余数据并回 413；否则交给 handler(body)。
 */
function readBody(req, res, handler) {
  const LIMIT = 10 * 1024 * 1024;
  let body = '';
  let tooLarge = false;
  req.on('data', (chunk) => {
    if (tooLarge) return; // 丢弃剩余数据，保证客户端能完整收到 413 响应
    body += chunk;
    if (body.length > LIMIT) {
      tooLarge = true;
      body = '';
    }
  });
  req.on('end', () => {
    if (tooLarge) {
      sendJson(res, 413, { ok: false, error: 'payload too large' });
      return;
    }
    handler(body);
  });
  req.on('error', () => { /* 客户端中断等，忽略 */ });
}

/**
 * PATCH /api/userdata：局部合并，避免多标签页全量覆盖。
 * 请求体：{ byHashPatch?: { <hash>: object|null }, quickTags?: string[] }
 */
function handlePatch(res, body) {
  let patch;
  try {
    patch = JSON.parse(body || '');
  } catch (e) {
    sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
    return;
  }
  if (!isPlainObject(patch)) {
    sendJson(res, 400, { ok: false, error: '请求体必须为普通对象' });
    return;
  }
  const hasByHashPatch = Object.prototype.hasOwnProperty.call(patch, 'byHashPatch');
  const hasQuickTags = Object.prototype.hasOwnProperty.call(patch, 'quickTags');
  if (!hasByHashPatch && !hasQuickTags) {
    sendJson(res, 400, { ok: false, error: '需至少包含 byHashPatch 或 quickTags' });
    return;
  }
  if (hasByHashPatch) {
    if (!isPlainObject(patch.byHashPatch)) {
      sendJson(res, 400, { ok: false, error: 'byHashPatch 必须为普通对象' });
      return;
    }
    for (const v of Object.values(patch.byHashPatch)) {
      if (v !== null && !isPlainObject(v)) {
        sendJson(res, 400, { ok: false, error: 'byHashPatch 的值必须为对象或 null' });
        return;
      }
    }
  }
  if (hasQuickTags) {
    if (!Array.isArray(patch.quickTags) || patch.quickTags.some((t) => typeof t !== 'string')) {
      sendJson(res, 400, { ok: false, error: 'quickTags 必须为字符串数组' });
      return;
    }
  }

  // 以磁盘最新数据为基准合并，避免覆盖其他标签页的写入
  const current = readUserData();
  if (!isPlainObject(current.byHash)) current.byHash = {};
  if (hasQuickTags) {
    current.quickTags = patch.quickTags.slice();
  }
  if (hasByHashPatch) {
    for (const [h, entry] of Object.entries(patch.byHashPatch)) {
      if (entry === null) {
        delete current.byHash[h];
      } else {
        current.byHash[h] = { ...(current.byHash[h] || {}), ...entry };
      }
    }
  }
  current.version = 1;
  current.updatedAt = new Date().toISOString();
  writeUserData(current);
  sendJson(res, 200, { ok: true, updatedAt: current.updatedAt });
}

// ============================================================================
// 媒体库配置与扫描管理（/api/libraries*）
// ============================================================================

/** 解析目录路径（修正 Windows 盘符 'D:' 无斜杠时被 path.resolve 解析成当前工作目录的陷阱）。 */
function resolveDirPath(p) {
  const s = String(p == null ? '' : p).trim();
  return path.resolve(/^[A-Za-z]:$/.test(s) ? s + '/' : s);
}

/** 归一化目录路径：绝对路径 + 正斜杠 + 去尾部斜杠（盘符根统一为 'D:' 形式）。 */
function normDirPath(p) {
  return resolveDirPath(p).replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 路径比较键：统一分隔符/尾斜杠；Windows 下大小写不敏感。 */
function dirKey(p) {
  const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '');
  return IS_WIN ? s.toLowerCase() : s;
}

function sameDir(a, b) { return dirKey(a) === dirKey(b); }

/** dp 是否位于根目录 rn 之下（含 rn 本身）。 */
function isUnderDir(dp, rn) {
  const k = dirKey(dp);
  const r = dirKey(rn);
  return k === r || k.startsWith(r + '/');
}

/**
 * 读取媒体库根目录列表。
 * 优先 config.json 的 roots；config 缺失（或无 roots 数组）时回退 index.json.roots，
 * 此时 configExists 标记为 false。
 */
function getLibraryRoots() {
  const cfg = store.readJsonSafe(CONFIG_PATH, null);
  const idx = store.readJsonSafe(INDEX_PATH, null);
  const configExists = !!(cfg && Array.isArray(cfg.roots));
  let roots = [];
  if (configExists) roots = cfg.roots;
  else if (idx && Array.isArray(idx.roots)) roots = idx.roots;
  return { cfg, idx, configExists, roots };
}

/** 单个媒体库目录的状态检查与索引统计。 */
function libraryStats(rootPath, videos) {
  const norm = String(rootPath).replace(/\\/g, '/').replace(/\/+$/, '');
  const fsPath = resolveDirPath(rootPath);
  let exists = false;
  let isDirectory = false;
  let accessible = false;
  try {
    exists = fs.existsSync(fsPath);
    if (exists) {
      isDirectory = fs.statSync(fsPath).isDirectory();
      if (isDirectory) {
        fs.accessSync(fsPath, fs.constants.R_OK);
        accessible = true;
      }
    }
  } catch (_) { /* 无权限等按不可访问处理 */ }
  let videoCount = 0;
  let totalSizeBytes = 0;
  for (const v of videos || []) {
    if (isUnderDir((v && v.dirPath) || '', norm)) {
      videoCount++;
      totalSizeBytes += Number(v && v.sizeBytes) || 0;
    }
  }
  return { path: norm, exists, isDirectory, accessible, videoCount, totalSizeBytes };
}

// ---------------- 扫描任务（单例） ----------------
const scanJob = {
  state: 'idle', // idle | running | done | error
  mode: null,    // single | all
  targetLabel: '',
  dirs: [],
  force: false,
  tags: [],
  startedAt: null,
  finishedAt: null,
  totalFiles: 0,
  reused: 0,
  totalToProcess: 0,
  processed: 0,
  exitCode: null,
  error: null,
  logs: [],
};
let scanChild = null;

function scanSummary() {
  return {
    state: scanJob.state,
    mode: scanJob.mode,
    targetLabel: scanJob.targetLabel,
    dirs: scanJob.dirs.slice(),
    force: scanJob.force,
    tags: scanJob.tags.slice(),
    startedAt: scanJob.startedAt,
    finishedAt: scanJob.finishedAt,
    totalFiles: scanJob.totalFiles,
    reused: scanJob.reused,
    totalToProcess: scanJob.totalToProcess,
    processed: scanJob.processed,
    exitCode: scanJob.exitCode,
    error: scanJob.error,
    logs: scanJob.logs.slice(),
  };
}

/** 追加日志行（保留最近 200 行）。 */
function pushScanLog(line) {
  const text = String(line).replace(/\s+$/, '');
  if (!text.trim()) return;
  scanJob.logs.push(text);
  if (scanJob.logs.length > 200) scanJob.logs.splice(0, scanJob.logs.length - 200);
}

/** 从构建输出行实时解析进度指标。 */
function parseScanLine(line) {
  let m = line.match(/扫描到 (\d+) 个视频文件/);
  if (m) scanJob.totalFiles = parseInt(m[1], 10);
  m = line.match(/复用 (\d+) 项.*需处理 (\d+) 项/);
  if (m) {
    scanJob.reused = parseInt(m[1], 10);
    scanJob.totalToProcess = parseInt(m[2], 10);
  }
  m = line.match(/进度:\s*(\d+)\/(\d+)/);
  if (m) {
    scanJob.processed = parseInt(m[1], 10);
    scanJob.totalToProcess = parseInt(m[2], 10);
  }
}

/**
 * 启动扫描子进程（build.js）。绝不使用 shell；用户输入只作为独立 argv 传递。
 * @returns {boolean} 是否成功启动（已有任务运行时返回 false）
 */
function startScan(dirs, opts) {
  if (scanJob.state === 'running') return false;
  const o = opts || {};
  scanJob.state = 'running';
  scanJob.mode = o.mode || (dirs.length === 1 ? 'single' : 'all');
  scanJob.targetLabel = o.targetLabel || dirs.join(', ');
  scanJob.dirs = dirs.slice();
  scanJob.force = !!o.force;
  scanJob.tags = Array.isArray(o.tags) ? o.tags.slice() : [];
  scanJob.startedAt = new Date().toISOString();
  scanJob.finishedAt = null;
  scanJob.totalFiles = 0;
  scanJob.reused = 0;
  scanJob.totalToProcess = 0;
  scanJob.processed = 0;
  scanJob.exitCode = null;
  scanJob.error = null;
  scanJob.logs = [];

  const argv = [BUILD_JS, '--config', CONFIG_PATH, '--out', ROOT];
  for (const d of dirs) argv.push('--dir', d);
  if (scanJob.mode === 'all') argv.push('--sync-roots');
  if (scanJob.force) argv.push('--force');
  if (scanJob.tags.length) argv.push('--tags', scanJob.tags.join(','));

  pushScanLog(`启动扫描: ${scanJob.targetLabel}${scanJob.force ? '（强制全量重建）' : ''}`);
  const child = spawn(process.execPath, argv, { cwd: __dirname, windowsHide: true });
  scanChild = child;

  // 按 [\r\n]+ 分行（build.js 进度用 \r 刷新）；保留未完成的尾段等待下一 chunk
  let outBuf = '';
  let errBuf = '';
  let spawnFailed = false;
  const feed = (isOut) => (chunk) => {
    const text = chunk.toString('utf8');
    if (isOut) outBuf += text; else errBuf += text;
    const parts = (isOut ? outBuf : errBuf).split(/[\r\n]+/);
    const tail = parts.pop();
    if (isOut) outBuf = tail; else errBuf = tail;
    for (const line of parts) {
      pushScanLog(line);
      parseScanLine(line);
    }
  };
  child.stdout.on('data', feed(true));
  child.stderr.on('data', feed(false));
  child.on('error', (e) => {
    spawnFailed = true;
    scanChild = null;
    scanJob.state = 'error';
    scanJob.error = '启动构建进程失败: ' + e.message;
    scanJob.finishedAt = new Date().toISOString();
    pushScanLog(scanJob.error);
  });
  child.on('close', (code) => {
    scanChild = null;
    for (const tail of [outBuf, errBuf]) {
      if (tail && tail.trim()) { pushScanLog(tail); parseScanLine(tail); }
    }
    if (spawnFailed) return;
    scanJob.exitCode = code;
    scanJob.state = code === 0 ? 'done' : 'error';
    if (code !== 0) scanJob.error = `构建进程退出码 ${code}`;
    scanJob.finishedAt = new Date().toISOString();
    pushScanLog(code === 0 ? '扫描完成。' : `扫描失败（退出码 ${code}）。`);
  });
  return true;
}

/** 解析 JSON 请求体（必须为普通对象）。 */
function parseJsonBody(body) {
  const data = JSON.parse(body || '{}');
  if (!isPlainObject(data)) throw new Error('请求体必须为 JSON 对象');
  return data;
}

function normTags(tags) {
  return Array.isArray(tags)
    ? tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : [];
}

/** 计算索引中不属于已配置媒体库根目录的历史/未纳管目录。 */
function computeOrphanDirs(roots, idx) {
  const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
  if (!videos.length) return [];
  const normRoots = roots.map((r) => normDirPath(r));
  const orphanVideos = videos.filter((v) => !normRoots.some((r) => isUnderDir((v && v.dirPath) || '', r)));
  if (!orphanVideos.length) return [];

  // 优先按 idx.roots 中既不在配置内、又不是任何已配置目录祖先的路径分组
  const candidateRoots = [];
  if (idx && Array.isArray(idx.roots)) {
    for (const ir of idx.roots) {
      const n = String(ir || '').replace(/\\/g, '/').replace(/\/+$/, '');
      if (!n) continue;
      const touchesConfigured = normRoots.some((r) => isUnderDir(r, n) || isUnderDir(n, r));
      if (!touchesConfigured && !candidateRoots.some((c) => sameDir(c, n))) candidateRoots.push(n);
    }
  }

  const buckets = new Map(); // dirKey -> { path, videoCount, totalSizeBytes }
  const addBucket = (bucketPath, v) => {
    const k = dirKey(bucketPath);
    let b = buckets.get(k);
    if (!b) {
      b = { path: bucketPath, videoCount: 0, totalSizeBytes: 0 };
      buckets.set(k, b);
    }
    b.videoCount++;
    b.totalSizeBytes += Number(v && v.sizeBytes) || 0;
  };

  for (const v of orphanVideos) {
    const dp = String((v && v.dirPath) || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const matchedRoot = candidateRoots.find((cr) => isUnderDir(dp, cr));
    addBucket(matchedRoot || dp || '（未知目录）', v);
  }
  return Array.from(buckets.values()).sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
}

/** GET /api/libraries */
function handleLibrariesGet(res) {
  const { cfg, idx, configExists, roots } = getLibraryRoots();
  const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
  const libraries = roots.map((r) => libraryStats(r, videos));
  const orphanDirs = computeOrphanDirs(roots, idx);
  const st = readSettings();
  sendJson(res, 200, {
    ok: true,
    configExists,
    configPath: CONFIG_PATH,
    playerPath: st.playerPath,
    scanSettings: st.scanSettings,
    defaultScanSettings: defaultScanSettings(),
    libraries,
    orphanDirs,
    scan: scanSummary(),
  });
}

/** POST /api/libraries/clean-orphans —— 清理未在 config.json 中的历史目录索引与孤立缩略图。 */
function handleCleanOrphans(req, res) {
  readBody(req, res, (body) => {
    let data = {};
    if (body && body.trim()) {
      try { data = parseJsonBody(body); } catch (e) {
        sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
        return;
      }
    }
    const { cfg, idx, configExists, roots } = getLibraryRoots();
    const activeRoots = (configExists ? roots : (cfg && Array.isArray(cfg.roots) ? cfg.roots : [])).map((r) => normDirPath(r));
    const storeCfg = {
      roots: activeRoots,
      hashMode: (idx && idx.hashMode) || 'fast',
      thumbFrames: (idx && idx.thumbFrames) || 9,
      cacheDir: CACHE_DIR,
      thumbDir: THUMB_DIR,
      indexPath: INDEX_PATH,
      indexJsPath: path.join(CACHE_DIR, 'index.js'),
      userdataPath: USERDATA_PATH,
    };

    if (typeof data.path === 'string' && data.path.trim()) {
      const target = String(data.path).replace(/\\/g, '/').replace(/\/+$/, '');
      if (activeRoots.some((r) => isUnderDir(r, target) || isUnderDir(target, r))) {
        sendJson(res, 400, { ok: false, error: '该目录属于已配置媒体库，请从媒体库列表中移除' });
        return;
      }
      try {
        const result = store.removeRootFromIndex(storeCfg, target, new Logger({}), { pruneUserdata: false });
        sendJson(res, 200, { ok: true, ...result });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '清理历史目录失败: ' + e.message });
      }
      return;
    }

    // 清理全部不在 activeRoots 中的历史条目
    const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
    const kept = videos.filter((v) => activeRoots.some((r) => isUnderDir((v && v.dirPath) || '', r)));
    const removedCount = videos.length - kept.length;
    store.saveIndex(storeCfg, kept);
    const removedThumbs = store.cleanOrphanThumbnails(storeCfg, store.collectThumbPaths(kept), new Logger({}));
    sendJson(res, 200, { ok: true, removedCount, removedThumbs, remainingCount: kept.length });
  });
}

/** POST /api/userdata/prune —— 备份 userdata.json 后清理索引中已不存在的失效哈希。 */
function handleUserdataPrune(res) {
  const idx = store.readJsonSafe(INDEX_PATH, null);
  const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
  const validHashes = new Set(videos.map((v) => v && v.hash).filter(Boolean));
  const original = store.readJsonSafe(USERDATA_PATH, null);
  if (original) {
    store.writeJson(path.join(CACHE_DIR, 'userdata.bak.json'), original);
  }
  const ud = readUserData();
  const pruned = store.pruneUserData(ud, validHashes);
  ud.version = 1;
  ud.updatedAt = new Date().toISOString();
  writeUserData(ud);
  sendJson(res, 200, { ok: true, pruned, backedUp: !!original });
}

/** POST /api/cache/clean —— 清理 thumbnails/ 中不再被索引引用的孤立缩略图。 */
function handleCacheClean(res) {
  if (scanJob.state === 'running') {
    sendJson(res, 409, { ok: false, error: '当前有扫描任务正在运行，请等待完成后再清理' });
    return;
  }
  const storeCfg = {
    cacheDir: CACHE_DIR,
    thumbDir: THUMB_DIR,
    indexPath: INDEX_PATH,
    indexJsPath: path.join(CACHE_DIR, 'index.js'),
    userdataPath: USERDATA_PATH,
  };
  const { index } = store.loadIndex(storeCfg);
  const validPaths = store.collectThumbPaths(index && index.videos);
  const removedThumbs = store.cleanOrphanThumbnails(storeCfg, validPaths, new Logger({}));
  sendJson(res, 200, { ok: true, removedThumbs });
}

/** POST /api/libraries —— 添加媒体库文件夹（可选立即扫描）。 */
function handleLibrariesAdd(req, res) {
  readBody(req, res, (body) => {
    let data;
    try { data = parseJsonBody(body); } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
      return;
    }
    if (typeof data.path !== 'string' || !data.path.trim()) {
      sendJson(res, 400, { ok: false, error: 'path 必须为非空字符串（目录路径）' });
      return;
    }
    const abs = resolveDirPath(data.path);
    let st;
    try { st = fs.statSync(abs); } catch (_) {
      sendJson(res, 400, { ok: false, error: `目录不存在: ${abs}` });
      return;
    }
    if (!st.isDirectory()) {
      sendJson(res, 400, { ok: false, error: `路径不是目录: ${abs}` });
      return;
    }
    try { fs.accessSync(abs, fs.constants.R_OK); } catch (_) {
      sendJson(res, 400, { ok: false, error: `目录不可读（无访问权限）: ${abs}` });
      return;
    }
    const tags = normTags(data.tags);
    const { cfg: existing, idx } = getLibraryRoots();
    const cfg = isPlainObject(existing) ? existing : {};
    if (!Array.isArray(cfg.roots)) {
      // config 无 roots 时以 index.json.roots 为基底，避免已有库从列表消失
      cfg.roots = (idx && Array.isArray(idx.roots)) ? idx.roots.slice() : [];
    }
    const norm = normDirPath(abs);
    if (cfg.roots.some((r) => sameDir(r, norm))) {
      sendJson(res, 409, { ok: false, error: '该文件夹已在媒体库列表中' });
      return;
    }
    cfg.roots.push(norm);
    try { store.writeJson(CONFIG_PATH, cfg); } catch (e) {
      sendJson(res, 500, { ok: false, error: '写入 config.json 失败: ' + e.message });
      return;
    }
    const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
    const library = libraryStats(norm, videos);
    if (data.scanNow === true) {
      if (scanJob.state === 'running') {
        sendJson(res, 200, { ok: true, library, scanStarted: false, scanBusy: true, scan: scanSummary() });
        return;
      }
      startScan([abs], { mode: 'single', targetLabel: norm, tags });
      sendJson(res, 200, { ok: true, library, scanStarted: true, scan: scanSummary() });
      return;
    }
    sendJson(res, 200, { ok: true, library, scanStarted: false, scan: scanSummary() });
  });
}

/** POST /api/libraries/scan —— 重新扫描单个目录或全部目录。 */
function handleLibrariesScan(req, res) {
  readBody(req, res, (body) => {
    let data;
    try { data = parseJsonBody(body); } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
      return;
    }
    if (scanJob.state === 'running') {
      sendJson(res, 409, { ok: false, error: '已有扫描任务正在运行，请等待完成' });
      return;
    }
    let dirs;
    let mode;
    let targetLabel;
    if (data.path != null) {
      if (typeof data.path !== 'string' || !data.path.trim()) {
        sendJson(res, 400, { ok: false, error: 'path 必须为非空字符串（目录路径）' });
        return;
      }
      const abs = resolveDirPath(data.path);
      let st;
      try { st = fs.statSync(abs); } catch (_) {
        sendJson(res, 400, { ok: false, error: `目录不存在: ${abs}` });
        return;
      }
      if (!st.isDirectory()) {
        sendJson(res, 400, { ok: false, error: `路径不是目录: ${abs}` });
        return;
      }
      dirs = [abs];
      mode = 'single';
      targetLabel = normDirPath(abs);
    } else {
      const { roots } = getLibraryRoots();
      if (!roots.length) {
        sendJson(res, 400, { ok: false, error: '尚未配置任何媒体库文件夹' });
        return;
      }
      dirs = roots.map((r) => resolveDirPath(r));
      mode = 'all';
      targetLabel = `全部 ${dirs.length} 个媒体库目录`;
    }
    startScan(dirs, { mode, targetLabel, force: data.force === true, tags: normTags(data.tags) });
    sendJson(res, 202, { ok: true, scan: scanSummary() });
  });
}

/** DELETE /api/libraries —— 移除媒体库文件夹（可选清理索引与孤立缩略图）。 */
function handleLibrariesDelete(req, res) {
  readBody(req, res, (body) => {
    let data;
    try { data = parseJsonBody(body); } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
      return;
    }
    if (typeof data.path !== 'string' || !data.path.trim()) {
      sendJson(res, 400, { ok: false, error: 'path 必须为非空字符串（目录路径）' });
      return;
    }
    const norm = normDirPath(data.path);
    const { cfg: existing, idx, roots } = getLibraryRoots();
    const cfg = isPlainObject(existing) ? existing : {};
    // 即使 config.json 原本不存在，也按 index.json.roots 为基底创建 config.json，
    // 防止删除后界面又从 index.json 的旧 roots 中“冒出来”。
    const baseRoots = Array.isArray(cfg.roots) ? cfg.roots : roots;
    const remaining = baseRoots.filter((r) => !sameDir(r, norm));
    if (remaining.length === baseRoots.length) {
      sendJson(res, 404, { ok: false, error: '该文件夹不在媒体库列表中' });
      return;
    }
    cfg.roots = remaining.map((r) => normDirPath(r));
    try { store.writeJson(CONFIG_PATH, cfg); } catch (e) {
      sendJson(res, 500, { ok: false, error: '写入 config.json 失败: ' + e.message });
      return;
    }
    if (data.removeFromIndex === true) {
      const storeCfg = {
        roots: cfg.roots,
        hashMode: (idx && idx.hashMode) || 'fast',
        thumbFrames: (idx && idx.thumbFrames) || 9,
        cacheDir: CACHE_DIR,
        thumbDir: THUMB_DIR,
        indexPath: INDEX_PATH,
        indexJsPath: path.join(CACHE_DIR, 'index.js'),
        userdataPath: USERDATA_PATH,
      };
      try {
        const result = store.removeRootFromIndex(storeCfg, norm, new Logger({}), {
          pruneUserdata: data.pruneUserdata === true,
        });
        sendJson(res, 200, {
          ok: true,
          removedCount: result.removedCount,
          removedThumbs: result.removedThumbs,
          remainingCount: result.remainingCount,
        });
      } catch (e) {
        sendJson(res, 500, { ok: false, error: '清理索引失败: ' + e.message });
      }
      return;
    }
    const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
    sendJson(res, 200, { ok: true, removedCount: 0, removedThumbs: 0, remainingCount: videos.length });
  });
}

/**
 * POST /api/libraries/pick —— 系统原生文件夹选择器。
 * win32: PowerShell FolderBrowserDialog；darwin: osascript choose folder；
 * linux: zenity（缺失时返回 unsupported）。全部 spawn 数组参数，无 shell 拼接。
 */
function handleLibrariesPick(req, res) {
  if (!isLoopbackIp(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: '局域网访问禁止调用服务端原生目录选择器' });
    return;
  }
  const platform = process.platform;
  const unsupported = () => sendJson(res, 200, {
    ok: false, unsupported: true, error: '当前环境不支持图形选框，请直接粘贴目录路径',
  });
  let cmd;
  let argv;
  let opts;
  if (platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms | Out-Null',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$d.Description = '选择媒体库文件夹'",
      '$d.ShowNewFolderButton = $true',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join('\n');
    cmd = 'powershell.exe';
    argv = ['-NoProfile', '-NonInteractive', '-STA', '-Command', script];
    opts = { windowsHide: false };
  } else if (platform === 'darwin') {
    cmd = 'osascript';
    argv = ['-e', 'set f to choose folder with prompt "选择媒体库文件夹"', '-e', 'POSIX path of f'];
    opts = { windowsHide: true };
  } else if (platform === 'linux') {
    cmd = 'zenity';
    argv = ['--file-selection', '--directory', '--title=选择媒体库文件夹'];
    opts = { windowsHide: true };
  } else {
    unsupported();
    return;
  }
  let child;
  try { child = spawn(cmd, argv, opts); } catch (_) { unsupported(); return; }
  let stdout = '';
  let settled = false;
  // 安全兜底：选择框最长等待 5 分钟，超时按取消处理
  const timer = setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } }, 5 * 60 * 1000);
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', () => { /* 取消/报错信息无需透出 */ });
  child.on('error', (e) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (e && e.code === 'ENOENT') unsupported();
    else sendJson(res, 200, { ok: false, error: '打开文件夹选择器失败: ' + e.message });
  });
  child.on('close', () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const picked = stdout.trim();
    if (picked) sendJson(res, 200, { ok: true, path: picked });
    else sendJson(res, 200, { ok: true, cancelled: true });
  });
}

// ============================================================================
// 本地能力 API：/api/open、/api/stream、/api/fs/list、/api/settings
// ============================================================================

/** 视频后缀 → MIME 映射（/api/stream 用）。 */
const VIDEO_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.ts': 'video/mp2t',
  '.wmv': 'video/x-ms-wmv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
};

/** 视频后缀白名单：DEFAULT_EXTENSIONS 合并 CONFIG_PATH 中的 extensions（统一小写）。 */
function getVideoExtSet() {
  const set = new Set(DEFAULT_EXTENSIONS.map((e) => String(e).replace(/^\./, '').toLowerCase()));
  const cfg = store.readJsonSafe(CONFIG_PATH, null);
  if (cfg && Array.isArray(cfg.extensions)) {
    for (const e of cfg.extensions) set.add(String(e).replace(/^\./, '').toLowerCase());
  }
  return set;
}

/** 以独立后台进程启动外部命令（spawn 数组参数，绝不使用 shell）。 */
function spawnDetached(cmd, argv, options) {
  const o = options || {};
  const child = spawn(cmd, argv, {
    detached: true,
    stdio: 'ignore',
    windowsHide: !!o.hideWindow,
    windowsVerbatimArguments: !!o.verbatim,
    env: o.extraEnv ? { ...process.env, ...o.extraEnv } : process.env,
  });
  child.on('error', () => { /* 外部程序缺失等异步错误，忽略避免进程崩溃 */ });
  child.unref();
}

/**
 * POST /api/open —— 播放/定位视频、打开目录（替代 openvideo:// 协议）。
 * 请求体：{ action: 'play'|'reveal'|'opendir', path: string }
 * LVM_OPEN_DRY_RUN=1 时仅校验并回显目标，不启动真实外部程序（供自动化测试）。
 */
function handleOpen(req, res) {
  if (!isLoopbackIp(req.socket && req.socket.remoteAddress)) {
    sendJson(res, 403, { ok: false, error: '局域网/手机访问禁止调用服务端本地播放器或打开目录' });
    return;
  }
  readBody(req, res, (body) => {
    let data;
    try { data = parseJsonBody(body); } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
      return;
    }
    const action = data.action;
    if (action !== 'play' && action !== 'reveal' && action !== 'opendir') {
      sendJson(res, 400, { ok: false, error: 'action 只能为 play、reveal 或 opendir' });
      return;
    }
    if (typeof data.path !== 'string' || !data.path.trim()) {
      sendJson(res, 400, { ok: false, error: 'path 必须为非空字符串' });
      return;
    }
    let target;
    if (action === 'opendir') {
      target = resolveDirPath(data.path);
      let st;
      try { st = fs.statSync(target); } catch (_) {
        sendJson(res, 400, { ok: false, error: `目录不存在: ${target}` });
        return;
      }
      if (!st.isDirectory()) {
        sendJson(res, 400, { ok: false, error: `路径不是目录: ${target}` });
        return;
      }
    } else {
      target = path.resolve(data.path);
      let st;
      try { st = fs.statSync(target); } catch (_) {
        sendJson(res, 400, { ok: false, error: `文件不存在: ${target}` });
        return;
      }
      if (!st.isFile()) {
        sendJson(res, 400, { ok: false, error: `路径不是普通文件: ${target}` });
        return;
      }
      const ext = path.extname(target).slice(1).toLowerCase();
      if (!getVideoExtSet().has(ext)) {
        sendJson(res, 400, { ok: false, error: `不允许的文件类型: .${ext}（仅限视频后缀白名单）` });
        return;
      }
    }

    // 自动化测试干跑模式：不弹出真实系统窗口
    if (process.env.LVM_OPEN_DRY_RUN === '1') {
      sendJson(res, 200, { ok: true, dryRun: true, action, target });
      return;
    }

    try {
      if (action === 'play') {
        const cfg = store.readJsonSafe(CONFIG_PATH, null);
        const playerPath = (cfg && typeof cfg.playerPath === 'string') ? cfg.playerPath.trim() : '';
        if (playerPath && fs.existsSync(playerPath) && fs.statSync(playerPath).isFile()) {
          spawnDetached(playerPath, [target], { hideWindow: false });
        } else if (IS_WIN) {
          // 直接交由 explorer.exe 按系统关联打开，与资源管理器双击行为完全一致且无特殊字符转义问题
          spawnDetached('explorer.exe', [target], { hideWindow: false });
        } else if (process.platform === 'darwin') {
          spawnDetached('open', [target]);
        } else {
          spawnDetached('xdg-open', [target]);
        }
      } else if (action === 'reveal') {
        if (IS_WIN) spawnDetached('explorer.exe', [`/select,"${target}"`], { hideWindow: false, verbatim: true });
        else if (process.platform === 'darwin') spawnDetached('open', ['-R', target]);
        else spawnDetached('xdg-open', [path.dirname(target)]);
      } else { // opendir
        if (IS_WIN) spawnDetached('explorer.exe', [target], { hideWindow: false });
        else if (process.platform === 'darwin') spawnDetached('open', [target]);
        else spawnDetached('xdg-open', [target]);
      }
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '启动外部程序失败: ' + e.message });
      return;
    }
    sendJson(res, 200, { ok: true });
  });
}

/**
 * 解析 Range 请求头。
 * @returns {null|false|{start:number,end:number}} null=无 Range；false=非法/越界；对象=合法区间
 */
function parseRange(header, total) {
  if (header == null || header === '') return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (!m[1] && !m[2])) return false;
  let start;
  let end;
  if (!m[1]) {
    // bytes=-suffix：最后 suffix 个字节
    const suffix = parseInt(m[2], 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return false;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = parseInt(m[1], 10);
    end = m[2] ? parseInt(m[2], 10) : total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
  if (start >= total || start > end) return false;
  // 按 RFC 9110：只要 start < total，超出文件末尾的 end 应钳制到 total - 1，不能回 416
  if (end >= total) end = total - 1;
  return { start, end };
}

/** 流式传输文件并绑定关闭清理，防止客户端断开泄漏 fd。 */
function streamFile(req, res, filePath, range) {
  const stream = fs.createReadStream(filePath, range ? { start: range.start, end: range.end } : undefined);
  const cleanup = () => { try { stream.destroy(); } catch (_) { /* ignore */ } };
  res.on('close', cleanup);
  res.on('error', cleanup);
  req.on('aborted', cleanup);
  stream.on('error', () => {
    cleanup();
    try { res.destroy(); } catch (_) { /* ignore */ }
  });
  stream.pipe(res);
}

/**
 * GET/HEAD /api/stream?hash=<videoHash> —— 按索引 hash 的安全视频流（支持 Range）。
 * 严禁直接接收磁盘路径参数。
 */
function handleStream(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const hash = u.searchParams.get('hash');
  if (!hash) {
    sendJson(res, 400, { ok: false, error: '缺少 hash 参数' });
    return;
  }
  const idx = store.readJsonSafe(INDEX_PATH, null);
  const videos = (idx && Array.isArray(idx.videos)) ? idx.videos : [];
  const v = videos.find((x) => x && x.hash === hash);
  if (!v) {
    sendJson(res, 404, { ok: false, error: '未找到对应视频索引' });
    return;
  }
  const filePath = v.fullPath;
  let st;
  try {
    if (typeof filePath !== 'string' || !filePath) throw new Error('bad path');
    st = fs.statSync(filePath);
  } catch (_) {
    sendJson(res, 404, { ok: false, error: '视频文件不存在或不可访问' });
    return;
  }
  if (!st.isFile()) {
    sendJson(res, 404, { ok: false, error: '视频路径不是普通文件' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (!getVideoExtSet().has(ext.slice(1))) {
    sendJson(res, 403, { ok: false, error: '不允许的视频类型（不在后缀白名单内）' });
    return;
  }
  const total = st.size;
  const chunkMode = u.searchParams.get('chunk') === '1';
  const MAX_STREAM_CHUNK = 2 * 1024 * 1024; // 九格同播时单次 206 上限 2MB，快速释放 HTTP/1.1 连接池
  const headers = {
    'Accept-Ranges': 'bytes',
    'Content-Type': VIDEO_MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'private, max-age=3600',
    ETag: `"${total}-${Math.floor(st.mtimeMs)}"`,
    'Last-Modified': st.mtime.toUTCString(),
  };
  const range = parseRange(req.headers.range, total);
  if (range === false) {
    headers['Content-Range'] = `bytes */${total}`;
    res.writeHead(416, headers);
    res.end();
    return;
  }
  if (range) {
    const capped = (chunkMode && (range.end - range.start + 1) > MAX_STREAM_CHUNK)
      ? { start: range.start, end: range.start + MAX_STREAM_CHUNK - 1 }
      : range;
    headers['Content-Range'] = `bytes ${capped.start}-${capped.end}/${total}`;
    headers['Content-Length'] = capped.end - capped.start + 1;
    res.writeHead(206, headers);
    if (req.method === 'HEAD') { res.end(); return; }
    streamFile(req, res, filePath, capped);
    return;
  }
  headers['Content-Length'] = total;
  res.writeHead(200, headers);
  if (req.method === 'HEAD') { res.end(); return; }
  streamFile(req, res, filePath);
}

/** 目录浏览器中默认跳过的系统/隐藏目录名。 */
function isHiddenDirName(name) {
  const lower = name.toLowerCase();
  return name.startsWith('.') || lower === '$recycle.bin' || lower === 'system volume information';
}

/** GET /api/fs/list?path=<dir>&showHidden=1 —— 网页内置目录浏览器后端。 */
function handleFsList(req, res) {
  const u = new URL(req.url, 'http://127.0.0.1');
  const rawPath = u.searchParams.get('path') || '';
  const showHidden = u.searchParams.get('showHidden') === '1';
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh');

  if (!rawPath.trim()) {
    if (IS_WIN) {
      // 盘符列表：静默忽略不存在/未就绪盘符
      const entries = [];
      for (let c = 65; c <= 90; c++) {
        const drive = String.fromCharCode(c);
        try {
          fs.statSync(drive + ':/');
          entries.push({ name: drive + ':\\', path: drive + ':/', type: 'drive' });
        } catch (_) { /* 不存在/未就绪 */ }
      }
      sendJson(res, 200, { ok: true, current: '', parent: null, entries });
    } else {
      let entries = [];
      try {
        entries = fs.readdirSync('/', { withFileTypes: true })
          .filter((d) => d.isDirectory() && (showHidden || !isHiddenDirName(d.name)))
          .map((d) => ({ name: d.name, path: normDirPath(path.join('/', d.name)) || '/', type: 'dir' }))
          .sort(byName);
      } catch (_) { /* 不可读时返回空列表 */ }
      sendJson(res, 200, { ok: true, current: '/', parent: null, entries });
    }
    return;
  }

  const abs = resolveDirPath(rawPath);
  let st;
  try { st = fs.statSync(abs); } catch (_) {
    sendJson(res, 400, { ok: false, error: `目录不存在: ${abs}` });
    return;
  }
  if (!st.isDirectory()) {
    sendJson(res, 400, { ok: false, error: `路径不是目录: ${abs}` });
    return;
  }
  let dirents;
  try { dirents = fs.readdirSync(abs, { withFileTypes: true }); } catch (_) {
    sendJson(res, 400, { ok: false, error: `目录不可读（无访问权限）: ${abs}` });
    return;
  }
  const entries = [];
  for (const d of dirents) {
    if (!showHidden && isHiddenDirName(d.name)) continue;
    const childPath = path.join(abs, d.name);
    let isDir = false;
    try {
      if (d.isDirectory()) isDir = true;
      else if (d.isSymbolicLink()) isDir = fs.statSync(childPath).isDirectory();
    } catch (_) { continue; /* 无法 stat 的项直接跳过 */ }
    if (!isDir) continue;
    entries.push({ name: d.name, path: normDirPath(childPath), type: 'dir' });
  }
  entries.sort(byName);
  const current = normDirPath(abs) || '/';
  let parent;
  if (IS_WIN && /^[A-Za-z]:$/.test(current)) {
    parent = ''; // 盘符根：点上级回到盘符列表
  } else if (!IS_WIN && current === '/') {
    parent = null;
  } else {
    parent = normDirPath(path.dirname(abs)) || '/';
  }
  sendJson(res, 200, { ok: true, current, parent, entries });
}

/** 默认扫描与缩略图设置。 */
function defaultScanSettings() {
  return {
    hashMode: DEFAULTS.hashMode,
    thumbFrames: DEFAULTS.thumbFrames,
    thumbWidth: DEFAULTS.thumbWidth,
    thumbQuality: DEFAULTS.thumbQuality,
    minSizeMB: 0,
    extensions: DEFAULT_EXTENSIONS.slice(),
    concurrency: DEFAULTS.concurrency,
    ignoreHidden: DEFAULTS.ignoreHidden,
  };
}

function normalizeExtensionsInput(val) {
  const arr = Array.isArray(val) ? val : String(val || '').split(/[,，\s]+/);
  return Array.from(new Set(
    arr.map((e) => String(e).trim().replace(/^\./, '').toLowerCase()).filter(Boolean)
  ));
}

/** 读取自定义播放器与扫描设置。 */
function readSettings() {
  const cfg = store.readJsonSafe(CONFIG_PATH, null);
  const def = defaultScanSettings();
  if (!cfg || typeof cfg !== 'object') return { playerPath: '', scanSettings: def };
  const minBytes = cfg.minSizeBytes != null ? parseHumanSize(cfg.minSizeBytes) : 0;
  const minSizeMB = minBytes > 0 ? Math.round((minBytes / (1024 * 1024)) * 100) / 100 : 0;
  const exts = Array.isArray(cfg.extensions) && cfg.extensions.length
    ? normalizeExtensionsInput(cfg.extensions)
    : def.extensions;
  return {
    playerPath: typeof cfg.playerPath === 'string' ? cfg.playerPath : '',
    scanSettings: {
      hashMode: cfg.hashMode === 'full' ? 'full' : 'fast',
      thumbFrames: Number.isFinite(cfg.thumbFrames) && cfg.thumbFrames >= 1 ? Math.min(24, Math.floor(cfg.thumbFrames)) : def.thumbFrames,
      thumbWidth: Number.isFinite(cfg.thumbWidth) && cfg.thumbWidth >= 120 ? Math.min(1920, Math.floor(cfg.thumbWidth)) : def.thumbWidth,
      thumbQuality: Number.isFinite(cfg.thumbQuality) && cfg.thumbQuality >= 2 && cfg.thumbQuality <= 31 ? Math.floor(cfg.thumbQuality) : def.thumbQuality,
      minSizeMB,
      extensions: exts,
      concurrency: Number.isFinite(cfg.concurrency) && cfg.concurrency >= 1 ? Math.min(32, Math.floor(cfg.concurrency)) : def.concurrency,
      ignoreHidden: typeof cfg.ignoreHidden === 'boolean' ? cfg.ignoreHidden : def.ignoreHidden,
    },
  };
}

/** 读取自定义播放器路径（未配置返回空串）。 */
function readPlayerPath() {
  return readSettings().playerPath;
}

/** 校验并合并 scanSettings 到 config 对象；非法时返回中文报错字符串。 */
function applyScanSettings(cfg, ss) {
  if (!isPlainObject(ss)) return 'scanSettings 必须为对象';
  if (ss.hashMode !== undefined) {
    if (ss.hashMode !== 'fast' && ss.hashMode !== 'full') return 'hashMode 必须为 fast 或 full';
    cfg.hashMode = ss.hashMode;
  }
  if (ss.thumbFrames !== undefined) {
    const n = Number(ss.thumbFrames);
    if (!Number.isInteger(n) || n < 1 || n > 24) return '缩略帧数必须为 1–24 的整数';
    cfg.thumbFrames = n;
  }
  if (ss.thumbWidth !== undefined) {
    const n = Number(ss.thumbWidth);
    if (!Number.isInteger(n) || n < 120 || n > 1920) return '缩略图宽度必须为 120–1920 的整数';
    cfg.thumbWidth = n;
  }
  if (ss.thumbQuality !== undefined) {
    const n = Number(ss.thumbQuality);
    if (!Number.isInteger(n) || n < 2 || n > 31) return 'JPG 质量 qscale 必须为 2–31 的整数';
    cfg.thumbQuality = n;
  }
  if (ss.minSizeMB !== undefined) {
    const n = Number(ss.minSizeMB);
    if (!Number.isFinite(n) || n < 0) return '最小文件体积必须为 ≥ 0 的数字（MB）';
    cfg.minSizeBytes = Math.round(n * 1024 * 1024);
  }
  if (ss.concurrency !== undefined) {
    const n = Number(ss.concurrency);
    if (!Number.isInteger(n) || n < 1 || n > 32) return '并发数必须为 1–32 的整数';
    cfg.concurrency = n;
  }
  if (ss.extensions !== undefined) {
    const exts = normalizeExtensionsInput(ss.extensions);
    if (!exts.length) return '视频扩展名白名单不能为空';
    cfg.extensions = exts;
  }
  if (ss.ignoreHidden !== undefined) {
    cfg.ignoreHidden = Boolean(ss.ignoreHidden);
  }
  return null;
}

/** GET /api/settings */
function handleSettingsGet(res) {
  const st = readSettings();
  sendJson(res, 200, {
    ok: true,
    playerPath: st.playerPath,
    scanSettings: st.scanSettings,
    defaultScanSettings: defaultScanSettings(),
  });
}

/** POST /api/settings —— 支持更新 playerPath 与/或 scanSettings（或 resetScanSettings），原子写回 config.json。 */
function handleSettingsPost(req, res) {
  readBody(req, res, (body) => {
    let data;
    try { data = parseJsonBody(body); } catch (e) {
      sendJson(res, 400, { ok: false, error: 'JSON 解析失败: ' + e.message });
      return;
    }
    const hasPlayer = Object.prototype.hasOwnProperty.call(data, 'playerPath');
    const hasScan = Object.prototype.hasOwnProperty.call(data, 'scanSettings');
    const hasReset = data.resetScanSettings === true;
    if (!hasPlayer && !hasScan && !hasReset) {
      sendJson(res, 400, { ok: false, error: '请提供 playerPath 或 scanSettings 参数' });
      return;
    }
    const existing = store.readJsonSafe(CONFIG_PATH, null);
    const cfg = isPlainObject(existing) ? { ...existing } : {};

    if (hasPlayer) {
      if (typeof data.playerPath !== 'string') {
        sendJson(res, 400, { ok: false, error: 'playerPath 必须为字符串（空串表示恢复系统默认）' });
        return;
      }
      const p = data.playerPath;
      if (p.trim()) {
        let valid = false;
        try { valid = fs.existsSync(p) && fs.statSync(p).isFile(); } catch (_) { /* ignore */ }
        if (!valid) {
          sendJson(res, 400, { ok: false, error: '播放器路径不存在或不是可执行文件' });
          return;
        }
      }
      cfg.playerPath = p;
    }

    if (hasReset) {
      const def = defaultScanSettings();
      cfg.hashMode = def.hashMode;
      cfg.thumbFrames = def.thumbFrames;
      cfg.thumbWidth = def.thumbWidth;
      cfg.thumbQuality = def.thumbQuality;
      cfg.minSizeBytes = 0;
      cfg.extensions = def.extensions;
      cfg.concurrency = def.concurrency;
      cfg.ignoreHidden = def.ignoreHidden;
    } else if (hasScan) {
      const err = applyScanSettings(cfg, data.scanSettings);
      if (err) {
        sendJson(res, 400, { ok: false, error: err });
        return;
      }
    }

    try { store.writeJson(CONFIG_PATH, cfg); } catch (e) {
      sendJson(res, 500, { ok: false, error: '写入 config.json 失败: ' + e.message });
      return;
    }
    const st = readSettings();
    sendJson(res, 200, {
      ok: true,
      playerPath: st.playerPath,
      scanSettings: st.scanSettings,
      defaultScanSettings: defaultScanSettings(),
    });
  });
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  const pathname = url.split('?')[0];

  // API: 媒体库配置与扫描管理
  if (pathname === '/api/libraries' || pathname.startsWith('/api/libraries/')) {
    if (pathname === '/api/libraries') {
      if (req.method === 'GET') { handleLibrariesGet(res); return; }
      if (req.method === 'POST') { handleLibrariesAdd(req, res); return; }
      if (req.method === 'DELETE') { handleLibrariesDelete(req, res); return; }
    } else if (pathname === '/api/libraries/scan' && req.method === 'POST') {
      handleLibrariesScan(req, res);
      return;
    } else if (pathname === '/api/libraries/status' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, scan: scanSummary() });
      return;
    } else if (pathname === '/api/libraries/pick' && req.method === 'POST') {
      handleLibrariesPick(req, res);
      return;
    } else if (pathname === '/api/libraries/clean-orphans' && req.method === 'POST') {
      handleCleanOrphans(req, res);
      return;
    }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }

  if (pathname === '/api/userdata/prune') {
    if (req.method === 'POST') { handleUserdataPrune(res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/api/cache/clean') {
    if (req.method === 'POST') { handleCacheClean(res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }

  // API: 本地能力（打开/视频流/目录浏览/播放器设置）
  if (pathname === '/api/open') {
    if (req.method === 'POST') { handleOpen(req, res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/api/stream') {
    if (req.method === 'GET' || req.method === 'HEAD') { handleStream(req, res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/api/fs/list') {
    if (req.method === 'GET') { handleFsList(req, res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/api/settings') {
    if (req.method === 'GET') { handleSettingsGet(res); return; }
    if (req.method === 'POST') { handleSettingsPost(req, res); return; }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }
  if (pathname === '/api/network') {
    if (req.method === 'GET') {
      const addr = server.address();
      const actualPort = (addr && typeof addr === 'object') ? addr.port : args.port;
      sendJson(res, 200, {
        ok: true,
        host: LISTEN_HOST,
        port: actualPort,
        lanEnabled: LAN_ENABLED,
        clientIsLoopback: isLoopbackIp(req.socket && req.socket.remoteAddress),
        lanUrls: getLanUrls(actualPort),
      });
      return;
    }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }

  // API: 用户数据
  if (url.startsWith('/api/userdata')) {
    if (req.method === 'GET') {
      sendJson(res, 200, readUserData());
      return;
    }
    if (req.method === 'POST') {
      readBody(req, res, (body) => {
        try {
          const data = JSON.parse(body || '{}');
          if (!data || typeof data !== 'object' || typeof data.byHash !== 'object') {
            throw new Error('数据结构非法：需包含 byHash 对象');
          }
          if (!Array.isArray(data.quickTags)) data.quickTags = [];
          data.version = 1;
          data.updatedAt = new Date().toISOString();
          writeUserData(data);
          sendJson(res, 200, { ok: true });
        } catch (e) {
          sendJson(res, 400, { ok: false, error: e.message });
        }
      });
      return;
    }
    if (req.method === 'PATCH') {
      readBody(req, res, (body) => handlePatch(res, body));
      return;
    }
    res.writeHead(405); res.end('Method Not Allowed');
    return;
  }

  // 静态文件
  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res);
    return;
  }
  res.writeHead(405); res.end('Method Not Allowed');
});

server.listen(args.port, LISTEN_HOST, () => {
  const actualPort = server.address().port;
  const url = `http://localhost:${actualPort}/`;
  console.log('本地视频管理 - 服务已启动');
  console.log(`  目录: ${ROOT}`);
  console.log(`  地址: ${url}`);
  if (LAN_ENABLED) {
    const lanUrls = getLanUrls(actualPort);
    if (lanUrls.length) {
      for (const u of lanUrls) {
        console.log(`  局域网: ${u}?mode=lan`);
        console.log(`  手机端: ${u}?mode=mobile`);
      }
    } else {
      console.log(`  局域网监听: ${LISTEN_HOST}:${actualPort}（未检测到可用 IPv4 网卡）`);
    }
    console.log('  提示: 如其他设备无法访问，请在 Windows 防火墙放行 TCP 端口 ' + actualPort);
  }
  console.log('  在此模式下，标签/收藏/分组会自动保存到 video_cache/userdata.json');
  console.log('  按 Ctrl+C 停止。');
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${args.port} 被占用，请用 --port 指定其他端口。`);
  } else {
    console.error('服务启动失败:', e.message);
  }
  process.exit(1);
});

// 退出时终止仍在运行的扫描子进程，避免遗留孤儿进程
function shutdown() {
  if (scanChild) { try { scanChild.kill(); } catch (_) { /* ignore */ } }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
