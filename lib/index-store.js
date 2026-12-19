'use strict';

/**
 * 索引与用户数据的读写、增量比对、孤立缓存清理。
 *
 * index.json  : 视频索引数据库（由 build.js 生成/维护）
 * userdata.json: 用户数据（标签/收藏/分组），跨重建保留，可由浏览界面(serve.js)写入
 */

const fs = require('fs');
const path = require('path');

const INDEX_VERSION = 1;
const USERDATA_VERSION = 1;

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (e) {
    return fallback;
  }
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = filePath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, filePath); // 原子替换，避免写入中断损坏索引
}

/**
 * 加载已有索引，返回 { index, byHash }。
 */
function loadIndex(cfg) {
  const index = readJsonSafe(cfg.indexPath, null);
  const byHash = new Map();
  if (index && Array.isArray(index.videos)) {
    for (const v of index.videos) {
      if (v && v.hash) byHash.set(v.hash, v);
    }
  }
  return { index, byHash };
}

/**
 * 加载用户数据（标签/收藏/分组）。
 * 结构：{ version, byHash: { <hash>: { favorite:bool, tags:[], groups:[] } }, groups:[定义] }
 */
function loadUserData(cfg) {
  const ud = readJsonSafe(cfg.userdataPath, null);
  if (ud && ud.byHash) {
    if (!Array.isArray(ud.quickTags)) ud.quickTags = [];
    return ud;
  }
  return { version: USERDATA_VERSION, byHash: {}, groups: [], quickTags: [] };
}

/**
 * 写入索引。
 * @param {object} cfg
 * @param {Array} videos 视频条目数组
 */
function saveIndex(cfg, videos) {
  const index = {
    version: INDEX_VERSION,
    generatedAt: new Date().toISOString(),
    roots: cfg.roots.map((r) => r.replace(/\\/g, '/')),
    hashMode: cfg.hashMode,
    thumbFrames: cfg.thumbFrames,
    count: videos.length,
    videos,
  };
  writeJson(cfg.indexPath, index);

  // 同步生成 index.js（供 file:// 直接打开时以 <script> 方式加载索引）
  const indexJsPath = cfg.indexJsPath || path.join(path.dirname(cfg.indexPath), 'index.js');
  const safeJson = JSON.stringify(index)
    .replace(/</g, '\\u003c')      // 防 </script> 注入
    .replace(/\u2028/g, '\\u2028') // JS 行分隔符
    .replace(/\u2029/g, '\\u2029');
  const jsTmp = indexJsPath + '.tmp';
  fs.mkdirSync(path.dirname(indexJsPath), { recursive: true });
  fs.writeFileSync(jsTmp, `window.__LVM_INDEX__ = ${safeJson};\n`, 'utf8');
  fs.renameSync(jsTmp, indexJsPath); // 原子替换

  return index;
}

/**
 * 清理孤立缩略图：删除 thumbnails/ 下不属于任何有效条目的 jpg 文件。
 * @param {object} cfg
 * @param {Set<string>} validPaths 当前有效的缩略图相对路径集合（如 thumbnails/xxx.jpg）
 * @param {import('./logger').Logger} logger
 * @returns {number} 删除的文件数
 */
function cleanOrphanThumbnails(cfg, validPaths, logger) {
  if (!fs.existsSync(cfg.thumbDir)) return 0;
  let removed = 0;
  let files;
  try {
    files = fs.readdirSync(cfg.thumbDir);
  } catch (e) {
    logger.fileError(cfg.thumbDir, 'clean', e);
    return 0;
  }
  for (const f of files) {
    if (!f.toLowerCase().endsWith('.jpg')) continue;
    const rel = 'thumbnails/' + f;
    if (!validPaths.has(rel)) {
      try {
        fs.unlinkSync(path.join(cfg.thumbDir, f));
        removed++;
        logger.debug(`删除孤立缩略图: ${f}`);
      } catch (e) {
        logger.fileError(f, 'clean', e);
      }
    }
  }
  return removed;
}

/**
 * 从索引条目集合构造有效缩略图路径集合。
 * @param {Array} videos
 * @returns {Set<string>}
 */
function collectThumbPaths(videos) {
  const set = new Set();
  for (const v of videos || []) {
    if (v && v.thumbnail) set.add(v.thumbnail);
    if (v && Array.isArray(v.thumbnails)) {
      for (const t of v.thumbnails) if (t) set.add(t);
    }
  }
  return set;
}

/**
 * 从 userdata 中移除已不存在的哈希对应的用户数据（保持一致性）。
 * @returns {number} 清理条数
 */
function pruneUserData(userdata, validHashes) {
  let pruned = 0;
  if (!userdata || !userdata.byHash) return 0;
  for (const hash of Object.keys(userdata.byHash)) {
    if (!validHashes.has(hash)) {
      delete userdata.byHash[hash];
      pruned++;
    }
  }
  return pruned;
}

function saveUserData(cfg, userdata) {
  userdata.version = USERDATA_VERSION;
  userdata.updatedAt = new Date().toISOString();
  writeJson(cfg.userdataPath, userdata);
}

/**
 * 从索引中移除某个媒体库根目录（含其子目录）的全部视频条目，
 * 原子更新 index.json / index.js，并清理不再被引用的孤立缩略图。
 *
 * 用户数据软保留：默认不动 userdata.json；仅当 options.pruneUserdata === true
 * 时才先备份 userdata.bak.json 再清理失效哈希。
 *
 * @param {object} cfg 需含 indexPath（可选 indexJsPath/thumbDir/userdataPath/roots/hashMode/thumbFrames）
 * @param {string} targetRoot 要移除的目录（任意分隔符写法，内部归一化）
 * @param {import('./logger').Logger} logger
 * @param {{pruneUserdata?: boolean}} [options]
 * @returns {{removedCount:number, removedThumbs:number, remainingCount:number}}
 */
function removeRootFromIndex(cfg, targetRoot, logger, options) {
  const opts = options || {};
  const log = logger || { debug() {}, info() {}, fileError() {} };
  const rawRoot = String(targetRoot == null ? '' : targetRoot).trim();
  const rn = path.resolve(/^[A-Za-z]:$/.test(rawRoot) ? rawRoot + '/' : rawRoot).replace(/\\/g, '/').replace(/\/+$/, '');

  const { index } = loadIndex(cfg);
  if (!index || !Array.isArray(index.videos)) {
    return { removedCount: 0, removedThumbs: 0, remainingCount: 0 };
  }

  // Windows 下路径大小写不敏感；统一正斜杠并去掉尾部斜杠后比较
  const ci = process.platform === 'win32';
  const key = (p) => {
    const s = String(p == null ? '' : p).replace(/\\/g, '/').replace(/\/+$/, '');
    return ci ? s.toLowerCase() : s;
  };
  const rnKey = key(rn);
  const isUnder = (dp) => {
    const k = key(dp);
    return k === rnKey || k.startsWith(rnKey + '/');
  };

  const kept = index.videos.filter((v) => {
    const dp = ((v && v.dirPath) || '').replace(/\\/g, '/');
    return !isUnder(dp);
  });
  const removedCount = index.videos.length - kept.length;

  // 默认软保留 userdata；显式 pruneUserdata 时先备份再清理
  if (opts.pruneUserdata) {
    const original = readJsonSafe(cfg.userdataPath, null);
    if (original) {
      writeJson(path.join(path.dirname(cfg.userdataPath), 'userdata.bak.json'), original);
      log.info('  已备份用户数据到 userdata.bak.json');
    }
    const userdata = loadUserData(cfg);
    const validHashes = new Set(kept.map((v) => v && v.hash).filter(Boolean));
    const pruned = pruneUserData(userdata, validHashes);
    saveUserData(cfg, userdata);
    log.info(`  清理失效用户数据: ${pruned} 条`);
  }

  // 同步剔除 roots 中的该目录，避免 index.json.roots 残留已移除目录
  const saveCfg = { ...cfg, roots: (cfg.roots || []).filter((r) => !isUnder(r)) };
  saveIndex(saveCfg, kept);
  const removedThumbs = cleanOrphanThumbnails(cfg, collectThumbPaths(kept), log);

  return { removedCount, removedThumbs, remainingCount: kept.length };
}

module.exports = {
  INDEX_VERSION,
  USERDATA_VERSION,
  loadIndex,
  loadUserData,
  saveIndex,
  saveUserData,
  cleanOrphanThumbnails,
  collectThumbPaths,
  pruneUserData,
  removeRootFromIndex,
  readJsonSafe,
  writeJson,
};
