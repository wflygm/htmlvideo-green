#!/usr/bin/env node
'use strict';

/**
 * 本地视频管理工具 —— 构建脚本 (build.js)
 *
 * 职责：
 *   1. 扫描指定目录中的视频文件
 *   2. 计算文件哈希，与已有索引进行增量比对
 *   3. 对新增/变化文件调用 ffprobe 取元数据、ffmpeg 生成多帧缩略图
 *   4. 对未变化文件复用缓存
 *   5. 清理已删除文件的孤立缩略图与用户数据
 *   6. 写入/更新 video_cache/index.json
 *
 * 详见 README.md 与 需求文档.md。
 */

const fs = require('fs');
const path = require('path');

const { resolveConfig, HELP_TEXT } = require('./lib/config');
const { Logger, paint } = require('./lib/logger');
const { scanAll, checkRoots } = require('./lib/scan');
const { computeHash } = require('./lib/hash');
const ffmpeg = require('./lib/ffmpeg');
const store = require('./lib/index-store');

const TOOL_DIR = __dirname;

/**
 * 并发执行任务队列。
 * @param {Array} items
 * @param {number} limit
 * @param {(item:any, idx:number)=>Promise<any>} worker
 */
async function runPool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const size = Math.max(1, Math.min(limit, items.length || 1));
  const runners = [];
  for (let i = 0; i < size; i++) {
    runners.push((async () => {
      while (true) {
        const idx = next++;
        if (idx >= items.length) break;
        results[idx] = await worker(items[idx], idx);
      }
    })());
  }
  await Promise.all(runners);
  return results;
}

function toIso(ms) {
  try {
    return new Date(ms).toISOString();
  } catch (_) {
    return null;
  }
}

/**
 * 净化视频文件名，作为缩略图文件名主干。
 * 去除扩展名、替换路径/通配等非法字符，限长避免路径过长。
 */
function sanitizeStem(fileName) {
  let s = String(fileName).replace(/\.[^./\\]+$/, '');
  s = s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');
  s = s.replace(/[\s.]+$/, '');
  if (!s) s = 'video';
  if (s.length > 120) s = s.slice(0, 120);
  return s;
}

/**
 * 在已占用的 stem 表中为 (base, hash) 分配唯一 stem。
 * 同名文件（不同目录/不同内容）冲突时追加哈希前 8 位区分。
 */
function uniqueStem(base, hash, usedStems) {
  let stem = base;
  let n = 0;
  while (usedStems.has(stem) && usedStems.get(stem) !== hash) {
    n++;
    stem = n === 1 ? `${base}_${hash.slice(0, 8)}` : `${base}_${hash.slice(0, 8)}_${n}`;
  }
  usedStems.set(stem, hash);
  return stem;
}

/**
 * 从已有条目的缩略图路径反推 stem（兼容旧版哈希命名）。
 */
function stemOfEntry(entry) {
  if (!entry || !entry.thumbnail) return null;
  const base = path.basename(entry.thumbnail).replace(/\.[^.]+$/, '');
  return base.replace(/_\d+$/, '');
}

/**
 * 构建单个视频的索引条目（含元数据与缩略图）。
 */
async function processVideo(file, hash, stem, cfg, logger) {
  const entry = {
    hash,
    fileName: file.fileName,
    dirPath: file.dirPath.replace(/\\/g, '/'),
    fullPath: file.fullPath.replace(/\\/g, '/'),
    container: null,
    videoCodec: null,
    audioCodec: null,
    sizeBytes: file.sizeBytes,
    createdAt: toIso(file.birthtimeMs),
    modifiedAt: toIso(file.mtimeMs),
    width: null,
    height: null,
    rotation: 0,
    durationSec: null,
    frameRate: null,
    bitrate: null,
    thumbnail: null,
    thumbnails: [],
    thumbnailStatus: 'pending',
  };

  // 元数据
  let meta = {};
  try {
    meta = await ffmpeg.probe(file.fullPath);
    entry.container = meta.container || file.ext;
    entry.videoCodec = meta.videoCodec;
    entry.audioCodec = meta.audioCodec;
    entry.width = meta.width;
    entry.height = meta.height;
    entry.rotation = meta.rotation || 0;
    entry.durationSec = meta.durationSec;
    entry.frameRate = meta.frameRate;
    entry.bitrate = meta.bitrate;
  } catch (e) {
    logger.fileError(file.fullPath, 'probe', e);
    entry.container = file.ext;
  }

  // 缩略图
  try {
    const thumb = await ffmpeg.generateThumbnails(file.fullPath, stem, meta, cfg, logger);
    entry.thumbnailStatus = thumb.status;
    entry.thumbnails = thumb.frames || [];
    entry.thumbnail = thumb.cover || (thumb.frames && thumb.frames[0]) || null;
    if (thumb.status === 'failed') {
      logger.fileError(file.fullPath, 'thumbnail', new Error('全部帧生成失败'));
    }
  } catch (e) {
    logger.fileError(file.fullPath, 'thumbnail', e);
    entry.thumbnailStatus = 'failed';
  }

  return entry;
}

/**
 * 判断已缓存条目是否仍有可用缩略图（缓存目录可能被清空）。
 */
function cacheThumbsExist(entry, cfg) {
  if (!entry) return false;
  const cover = entry.thumbnail;
  if (cover) {
    const p = path.join(cfg.cacheDir, cover);
    if (fs.existsSync(p)) return true;
  }
  if (Array.isArray(entry.thumbnails) && entry.thumbnails.length) {
    const p = path.join(cfg.cacheDir, entry.thumbnails[0]);
    return fs.existsSync(p);
  }
  return entry.thumbnailStatus === 'ok' ? false : true; // 无缩略图记录时不强制重建（失败项）
}

async function main() {
  let cfg;
  try {
    cfg = resolveConfig(process.argv);
  } catch (e) {
    console.error(paint('red', '✗ ') + e.message);
    process.exit(2);
    return;
  }

  if (cfg.help) {
    console.log(HELP_TEXT);
    return;
  }

  const logger = new Logger({ verbose: cfg.verbose });

  // 确保缓存目录存在
  fs.mkdirSync(cfg.thumbDir, { recursive: true });

  // --clean：仅按现有索引清理孤立缓存
  if (cfg.clean) {
    logger.step('清理孤立缓存...');
    const { index } = store.loadIndex(cfg);
    const validPaths = store.collectThumbPaths(index && index.videos);
    const removed = store.cleanOrphanThumbnails(cfg, validPaths, logger);
    logger.success(`清理完成，删除孤立缩略图 ${removed} 个。`);
    return;
  }

  // --remove-dir：从索引中移除指定目录（含子目录）的条目与孤立缩略图后退出
  if (cfg.removeDir) {
    logger.step(`从索引移除目录: ${cfg.removeDir}`);
    const result = store.removeRootFromIndex(cfg, cfg.removeDir, logger, { pruneUserdata: cfg.pruneUserdata });
    logger.success(`移除完成：删除索引条目 ${result.removedCount} 个，清理孤立缩略图 ${result.removedThumbs} 个，剩余条目 ${result.remainingCount} 个。`);
    if (!cfg.pruneUserdata) logger.info('  用户数据（标签/收藏等）默认软保留；如需清理请加 --prune-userdata。');
    return;
  }

  if (!cfg.roots.length) {
    logger.error('未指定扫描目录。请使用 --dir <目录> 或在 config.json 中配置 roots。');
    console.log('\n运行 node build.js --help 查看用法。');
    process.exit(2);
    return;
  }

  // 检测 ffmpeg / ffprobe
  const tools = ffmpeg.checkTools();
  if (!tools.ffmpeg || !tools.ffprobe) {
    logger.error('未检测到 ffmpeg/ffprobe，无法提取元数据或生成缩略图。');
    logger.info('');
    logger.info('请安装 ffmpeg（含 ffprobe）并确保在命令行可调用：');
    logger.info('  - Windows: 从 https://www.gyan.dev/ffmpeg/builds/ 下载，解压后将 bin 加入 PATH');
    logger.info('             或用 winget install Gyan.FFmpeg / choco install ffmpeg');
    logger.info('  - macOS  : brew install ffmpeg');
    logger.info('  - Linux  : sudo apt install ffmpeg  （或对应发行版包管理器）');
    logger.info('  也可通过环境变量 FFMPEG_PATH / FFPROBE_PATH 指定可执行文件路径。');
    process.exit(3);
    return;
  }

  const startTime = Date.now();
  logger.step(`扫描目录: ${cfg.roots.join(', ')}`);
  logger.debug(`哈希模式=${cfg.hashMode}, 缩略帧=${cfg.thumbFrames}, 并发=${cfg.concurrency}, force=${cfg.force}`);

  // 扫描前检查根目录可用性：缺失/不可访问的根目录记录下来，其旧索引条目需软保留
  const missingRoots = checkRoots(cfg.roots, logger);

  const files = scanAll(cfg, logger, missingRoots);
  logger.success(`扫描到 ${files.length} 个视频文件。`);

  // 载入已有索引用于增量
  const { index: oldIndex, byHash: oldByHash } = store.loadIndex(cfg);

  // 可选提速：按归一化 fullPath 建立旧索引查找表，大小与 mtime 均未变时直接复用旧哈希，
  // 免去采样读盘（仅当哈希模式一致且非 force 时启用）。
  const oldByPath = new Map();
  if (!cfg.force && oldIndex && oldIndex.hashMode === cfg.hashMode && Array.isArray(oldIndex.videos)) {
    for (const v of oldIndex.videos) {
      if (v && v.hash && v.fullPath) oldByPath.set(v.fullPath, v);
    }
  }

  // 计算哈希（哈希可能较快，串行足够；full 模式并发读取）
  logger.step('计算文件哈希并进行增量比对...');
  const hashed = await runPool(files, cfg.concurrency, async (file) => {
    try {
      const fp = file.fullPath.replace(/\\/g, '/');
      const prev = oldByPath.get(fp);
      let hash;
      if (prev && prev.sizeBytes === file.sizeBytes && prev.modifiedAt === toIso(file.mtimeMs)) {
        hash = prev.hash; // 大小与修改时间均未变，复用旧哈希
      } else {
        hash = await computeHash(file.fullPath, file.stat, cfg);
      }
      return { file, hash };
    } catch (e) {
      logger.fileError(file.fullPath, 'hash', e);
      return null;
    }
  });

  const seenHashes = new Set();
  const duplicatesByHash = new Map(); // hash -> Set<归一化路径>（同哈希重复文件，不含主条目）
  const toProcess = []; // 新增/变化
  const reused = [];     // 复用
  const finalEntries = [];
  const usedStems = new Map(); // 缩略图文件名主干 -> hash（避免同名冲突）

  for (const item of hashed) {
    if (!item) continue;
    const { file, hash } = item;
    // 处理哈希冲突（不同文件得到相同哈希）：首个作为主条目，其余记录到 duplicates 并跳过处理
    if (seenHashes.has(hash)) {
      const fp = file.fullPath.replace(/\\/g, '/');
      if (!duplicatesByHash.has(hash)) duplicatesByHash.set(hash, new Set());
      duplicatesByHash.get(hash).add(fp);
      logger.warn(`哈希重复（可能内容相同或快速哈希碰撞），记录为重复文件并跳过处理: ${file.fullPath}`);
      continue;
    }
    seenHashes.add(hash);

    const cached = oldByHash.get(hash);
    const canReuse = !cfg.force && cached && cacheThumbsExist(cached, cfg);

    if (canReuse) {
      // 复用元数据与缩略图，但更新可能变化的路径/文件名/时间信息
      const merged = {
        ...cached,
        fileName: file.fileName,
        dirPath: file.dirPath.replace(/\\/g, '/'),
        fullPath: file.fullPath.replace(/\\/g, '/'),
        sizeBytes: file.sizeBytes,
        createdAt: toIso(file.birthtimeMs),
        modifiedAt: toIso(file.mtimeMs),
      };
      finalEntries.push(merged);
      reused.push(merged);
      // 登记已占用的缩略图文件名主干，供新文件避碰
      const stem = stemOfEntry(merged);
      if (stem) usedStems.set(stem, hash);
    } else {
      toProcess.push({ file, hash });
    }
  }

  // 累加模式：默认保留本次扫描范围之外的旧索引条目，支持多次 --dir 逐步累加多个目录；
  // 缺失根目录（盘符未挂载等）下的旧条目同样保留，不得误删。
  // 若传入 --sync-roots（媒体库全量同步模式），则仅保留缺失根目录下的旧条目，
  // 不在当前 cfg.roots 中的历史目录条目将被清理。
  const ci = process.platform === 'win32';
  const pathKey = (p) => (ci ? String(p || '').toLowerCase() : String(p || ''));
  const underAny = (dp, rootsSet) => {
    const k = pathKey(dp);
    for (const r of rootsSet) {
      const rk = pathKey(r);
      if (k === rk || k.startsWith(rk + '/')) return true;
    }
    return false;
  };
  const healthyRoots = cfg.roots
    .map((r) => r.replace(/\\/g, '/').replace(/\/+$/, ''))
    .filter((rn) => !missingRoots.has(rn));
  const kept = [];
  for (const [hash, entry] of oldByHash) {
    if (seenHashes.has(hash)) continue; // 本次已处理过该哈希
    const dp = (entry.dirPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const inHealthyScope = underAny(dp, healthyRoots);
    if (inHealthyScope) continue;
    if (cfg.syncRoots && !underAny(dp, missingRoots)) continue;
    kept.push(entry);
    const stem = stemOfEntry(entry);
    if (stem) usedStems.set(stem, hash);
  }
  finalEntries.push(...kept);

  // 稳定顺序：按路径排序后依次分配缩略图文件名，保证多次运行结果一致
  toProcess.sort((a, b) => a.file.fullPath.localeCompare(b.file.fullPath));
  for (const item of toProcess) {
    item.stem = uniqueStem(sanitizeStem(item.file.fileName), item.hash, usedStems);
  }

  logger.info(`  复用 ${reused.length} 项，保留范围外 ${kept.length} 项，需处理 ${toProcess.length} 项。`);

  // 处理新增/变化文件
  if (toProcess.length) {
    logger.step('提取元数据并生成缩略图...');
    let done = 0;
    const processed = await runPool(toProcess, cfg.concurrency, async ({ file, hash, stem }) => {
      const entry = await processVideo(file, hash, stem, cfg, logger);
      done++;
      // 及时刷新进度（首个/每 2 个/最后一个），便于 serve.js 实时解析 stdout
      if (done === 1 || done % 2 === 0 || done === toProcess.length) {
        process.stdout.write(`\r  进度: ${done}/${toProcess.length}   `);
      }
      return entry;
    });
    process.stdout.write('\n');
    for (const e of processed) if (e) finalEntries.push(e);
  }

  // 同步 duplicates：本次扫描到的主条目，按本次扫描结果重建重复列表（重复文件已删则归零）；
  // 范围外保留的旧条目沿用已有 duplicates（缺省补 []）。
  for (const e of finalEntries) {
    if (seenHashes.has(e.hash)) {
      const dset = duplicatesByHash.get(e.hash);
      const dups = dset ? Array.from(dset).filter((p) => p !== e.fullPath) : [];
      e.duplicates = Array.from(new Set(dups)).sort();
    } else if (!Array.isArray(e.duplicates)) {
      e.duplicates = [];
    }
  }

  // 按文件名排序，稳定输出
  finalEntries.sort((a, b) => a.fileName.localeCompare(b.fileName, 'zh-Hans-CN'));

  // 清理孤立缓存与用户数据
  logger.step('清理孤立缓存...');
  const validHashes = new Set(finalEntries.map((e) => e.hash));
  const validThumbPaths = store.collectThumbPaths(finalEntries);
  const removed = store.cleanOrphanThumbnails(cfg, validThumbPaths, logger);

  const userdata = store.loadUserData(cfg);
  // 用户数据软保留：默认不清理失效哈希；仅 --prune-userdata 时先备份再清理
  let pruned = 0;
  if (cfg.pruneUserdata) {
    if (fs.existsSync(cfg.userdataPath)) {
      const original = store.readJsonSafe(cfg.userdataPath, null);
      if (original) {
        store.writeJson(path.join(cfg.cacheDir, 'userdata.bak.json'), original);
        logger.info('  已备份用户数据到 userdata.bak.json');
      }
    }
    pruned = store.pruneUserData(userdata, validHashes);
  }

  // --tags：为本次新增/变化（哈希不在旧索引中）的视频附加固定标签，已有视频不受影响
  let tagged = 0;
  if (cfg.tags && cfg.tags.length) {
    const newHashes = new Set(toProcess.map((t) => t.hash));
    for (const e of finalEntries) {
      if (!newHashes.has(e.hash)) continue;
      let u = userdata.byHash[e.hash];
      if (!u) {
        u = { favorite: false, tags: [], groups: [] };
        userdata.byHash[e.hash] = u;
      }
      if (!Array.isArray(u.tags)) u.tags = [];
      for (const t of cfg.tags) {
        if (!u.tags.includes(t)) u.tags.push(t);
      }
      tagged++;
    }
  }
  store.saveUserData(cfg, userdata);

  // 写入索引
  const index = store.saveIndex(cfg, finalEntries);

  // 写日志
  const logFile = logger.flushToFile(cfg.logPath);

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  logger.info('');
  logger.success('构建完成。');
  logger.info(`  索引条目: ${index.count}`);
  logger.info(`  新增/更新: ${toProcess.length}，复用: ${reused.length}，范围外保留: ${kept.length}`);
  if (tagged) logger.info(`  已为新视频附加标签: ${cfg.tags.join(', ')}（${tagged} 个）`);
  logger.info(`  清理孤立缩略图: ${removed}，清理失效用户数据: ${pruned}${cfg.pruneUserdata ? '' : '（默认软保留，--prune-userdata 可启用清理）'}`);
  logger.info(`  索引文件: ${cfg.indexPath}`);
  if (logger.hasErrors()) {
    logger.warn(`处理过程中有 ${logger.errors.length} 个错误，详见日志: ${logFile}`);
  }
  logger.info(`  用时: ${elapsed}s`);
  logger.info('');
  logger.info('下一步: 用浏览器打开 index.html 浏览；如需播放/写入标签，请阅读 README。');
}

if (require.main === module) {
  main().catch((e) => {
    console.error(paint('red', '✗ 未捕获错误: ') + (e && e.stack ? e.stack : e));
    process.exit(1);
  });
}

module.exports = { main, processVideo, runPool };
