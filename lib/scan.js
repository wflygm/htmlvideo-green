'use strict';

/**
 * 递归扫描视频文件。
 * - 支持多个根目录
 * - 后缀白名单过滤
 * - 忽略隐藏文件、指定目录、小于阈值的文件
 * - 单个目录/文件无权限时跳过并记录，不中断整体
 */

const fs = require('fs');
const path = require('path');

/**
 * 判断是否为隐藏文件/目录。
 * 约定：以 '.' 开头视为隐藏（跨平台通用）。
 */
function isHidden(name) {
  return name.startsWith('.');
}

/**
 * 递归扫描单个根目录。
 * @param {string} root 绝对路径
 * @param {object} cfg 配置
 * @param {import('./logger').Logger} logger
 * @param {Array} out 结果累加数组
 */
function scanRoot(root, cfg, logger, out) {
  const extSet = new Set(cfg.extensions.map((e) => e.toLowerCase()));
  const ignoreDirSet = new Set(cfg.ignoreDirs.map((d) => d.toLowerCase()));

  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      logger.fileError(dir, 'scan', e);
      continue;
    }

    for (const entry of entries) {
      const name = entry.name;
      const fullPath = path.join(dir, name);

      if (cfg.ignoreHidden && isHidden(name)) continue;

      let dirent = entry;
      // 处理符号链接：解析其真实类型，避免环路，这里简单跳过链接目录
      if (entry.isSymbolicLink()) {
        try {
          const st = fs.statSync(fullPath);
          if (st.isDirectory()) continue; // 跳过链接目录，规避环路
          dirent = { isDirectory: () => false, isFile: () => st.isFile() };
        } catch (e) {
          logger.fileError(fullPath, 'scan', e);
          continue;
        }
      }

      if (dirent.isDirectory()) {
        if (ignoreDirSet.has(name.toLowerCase())) continue;
        stack.push(fullPath);
        continue;
      }

      if (!dirent.isFile()) continue;

      const ext = path.extname(name).slice(1).toLowerCase();
      if (!extSet.has(ext)) continue;

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch (e) {
        logger.fileError(fullPath, 'scan', e);
        continue;
      }

      if (cfg.minSizeBytes > 0 && stat.size < cfg.minSizeBytes) continue;

      out.push({
        fullPath,
        dirPath: dir,
        fileName: name,
        ext,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
        birthtimeMs: stat.birthtimeMs || stat.ctimeMs,
        stat,
      });
    }
  }
}

/**
 * 扫描前检查根目录可用性：存在、为目录且可读。
 * 对缺失/不可访问的根目录输出警告，并返回其归一化路径集合（供旧索引软保留判断）。
 * @param {string[]} roots 绝对路径列表
 * @param {import('./logger').Logger} logger
 * @returns {Set<string>} missingRoots（路径已统一为 '/' 分隔）
 */
function checkRoots(roots, logger) {
  const missingRoots = new Set();
  for (const root of roots || []) {
    const rn = String(root).replace(/\\/g, '/');
    let ok = false;
    try {
      const st = fs.statSync(root);
      if (st.isDirectory()) {
        fs.accessSync(root, fs.constants.R_OK);
        ok = true;
      }
    } catch (_) { /* 不存在/无权限 */ }
    if (!ok) {
      missingRoots.add(rn);
      logger.warn(`扫描根目录缺失或无法访问，本次跳过扫描并保留其旧索引条目: ${root}`);
    }
  }
  return missingRoots;
}

/**
 * 扫描所有根目录，返回视频文件列表。
 * @param {object} cfg
 * @param {import('./logger').Logger} logger
 * @param {Set<string>} [missingRoots] 已由 checkRoots 告警过的缺失根目录（跳过且不重复告警）
 * @returns {Array<{fullPath,dirPath,fileName,ext,sizeBytes,mtimeMs,birthtimeMs,stat}>}
 */
function scanAll(cfg, logger, missingRoots) {
  const out = [];
  for (const root of cfg.roots) {
    const rn = String(root).replace(/\\/g, '/');
    if (missingRoots && missingRoots.has(rn)) continue; // checkRoots 已告警
    if (!fs.existsSync(root)) {
      logger.warn(`扫描根目录不存在，已跳过: ${root}`);
      continue;
    }
    let st;
    try {
      st = fs.statSync(root);
    } catch (e) {
      logger.fileError(root, 'scan', e);
      continue;
    }
    if (!st.isDirectory()) {
      logger.warn(`扫描根路径不是目录，已跳过: ${root}`);
      continue;
    }
    logger.debug(`扫描根目录: ${root}`);
    scanRoot(root, cfg, logger, out);
  }
  return out;
}

module.exports = { scanAll, checkRoots };
