'use strict';

/**
 * 文件哈希计算。
 *
 * 快速哈希 (fast)：基于 文件大小 + 首/中/尾采样字节 计算 sha1（不含 mtime）。
 *   - 速度快，不读取整个大文件；
 *   - 修改时间戳、跨盘复制不影响哈希，内容哈希稳定；
 *   - 极端情况下（大小相同但内容不同且采样区未变）可能漏判，
 *     可通过 --hash full 切换为精确模式规避（见文档 L3）。
 *
 * 精确哈希 (full)：读取整个文件内容计算 md5/sha256。
 *
 * 说明：哈希用作缩略图文件名与缓存主键，需保证同一内容尽量稳定、不同内容尽量区分。
 *       快速哈希仅依赖大小与采样内容，文件改名/改时间戳/复制后仍复用缓存。
 */

const fs = require('fs');
const crypto = require('crypto');

// 采样区块大小（字节）。首、中、尾各取一块。
const SAMPLE_BLOCK = 64 * 1024;

/**
 * 计算快速哈希。
 * @param {string} filePath 绝对路径
 * @param {fs.Stats} stat   已获取的 stat（避免重复 IO）
 * @returns {string} 十六进制哈希字符串
 */
function fastHash(filePath, stat) {
  const size = stat.size;
  const h = crypto.createHash('sha1');
  h.update(String(size));
  h.update('|');

  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(SAMPLE_BLOCK);

    // 首块
    const n1 = fs.readSync(fd, buf, 0, SAMPLE_BLOCK, 0);
    h.update(buf.subarray(0, n1));

    // 中块
    if (size > SAMPLE_BLOCK * 2) {
      const mid = Math.floor(size / 2);
      const n2 = fs.readSync(fd, buf, 0, SAMPLE_BLOCK, mid);
      h.update(buf.subarray(0, n2));
    }

    // 尾块
    if (size > SAMPLE_BLOCK) {
      const tailPos = Math.max(0, size - SAMPLE_BLOCK);
      const n3 = fs.readSync(fd, buf, 0, SAMPLE_BLOCK, tailPos);
      h.update(buf.subarray(0, n3));
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return h.digest('hex');
}

/**
 * 计算精确哈希（读取整个文件）。
 * @param {string} filePath
 * @param {string} algo 'md5' | 'sha256'
 * @returns {Promise<string>}
 */
function fullHash(filePath, algo = 'sha256') {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on('error', reject);
    stream.on('data', (chunk) => h.update(chunk));
    stream.on('end', () => resolve(h.digest('hex')));
  });
}

/**
 * 按配置计算文件哈希。
 * @param {string} filePath
 * @param {fs.Stats} stat
 * @param {{hashMode:string, fullHashAlgo:string}} cfg
 * @returns {Promise<string>}
 */
async function computeHash(filePath, stat, cfg) {
  if (cfg.hashMode === 'full') {
    return fullHash(filePath, cfg.fullHashAlgo || 'sha256');
  }
  return fastHash(filePath, stat);
}

module.exports = { computeHash, fastHash, fullHash };
