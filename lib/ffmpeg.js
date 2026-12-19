'use strict';

/**
 * ffmpeg / ffprobe 封装。
 * - 检测可执行文件是否可用
 * - 使用 ffprobe 提取视频元数据
 * - 使用 ffmpeg 在指定时间点截取缩略帧
 *
 * 所有外部命令调用均通过 spawn（数组参数），避免 shell 注入与路径转义问题。
 */

const { spawnSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// 查找顺序：环境变量 FFMPEG_PATH/FFPROBE_PATH > 项目内置 runtime/ > 系统 PATH
const RUNTIME_DIR = path.resolve(__dirname, '..', 'runtime');
function resolveBinary(envKey, baseName) {
  if (process.env[envKey]) return process.env[envKey];
  const exe = process.platform === 'win32' ? baseName + '.exe' : baseName;
  const bundled = path.join(RUNTIME_DIR, exe);
  if (fs.existsSync(bundled)) return bundled;
  return baseName;
}
const FFMPEG = resolveBinary('FFMPEG_PATH', 'ffmpeg');
const FFPROBE = resolveBinary('FFPROBE_PATH', 'ffprobe');

/**
 * 检测 ffmpeg / ffprobe 是否可用。
 * @returns {{ffmpeg:boolean, ffprobe:boolean}}
 */
function checkTools() {
  const result = { ffmpeg: false, ffprobe: false };
  try {
    const r = spawnSync(FFMPEG, ['-version'], { encoding: 'utf8' });
    result.ffmpeg = r.status === 0;
  } catch (_) { /* not found */ }
  try {
    const r = spawnSync(FFPROBE, ['-version'], { encoding: 'utf8' });
    result.ffprobe = r.status === 0;
  } catch (_) { /* not found */ }
  return result;
}

/**
 * 运行命令并返回 Promise，收集 stdout/stderr。
 */
function run(cmd, args, timeoutMs = 120000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true });
    } catch (e) {
      resolve({ code: -1, stdout, stderr: String(e && e.message) });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: String(e && e.message) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * 使用 ffprobe 提取元数据。
 * @param {string} filePath
 * @returns {Promise<object>} 规范化后的元数据
 */
async function probe(filePath) {
  const args = [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ];
  const { code, stdout, stderr } = await run(FFPROBE, args, 60000);
  if (code !== 0) {
    throw new Error(`ffprobe 失败(${code}): ${stderr.trim().slice(0, 300) || '无输出'}`);
  }
  let data;
  try {
    data = JSON.parse(stdout);
  } catch (e) {
    throw new Error(`ffprobe 输出解析失败: ${e.message}`);
  }
  return normalizeMeta(data);
}

/**
 * 将 ffprobe 原始 JSON 规范化为项目需要的字段。
 */
function normalizeMeta(data) {
  const format = data.format || {};
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((s) => s.codec_type === 'video');
  const audio = streams.find((s) => s.codec_type === 'audio');

  const durationSec = toNumber(format.duration) || toNumber(video && video.duration) || null;

  let frameRate = null;
  if (video && video.avg_frame_rate && video.avg_frame_rate !== '0/0') {
    frameRate = parseFrameRate(video.avg_frame_rate);
  } else if (video && video.r_frame_rate && video.r_frame_rate !== '0/0') {
    frameRate = parseFrameRate(video.r_frame_rate);
  }

  // 容器格式：取 format_name 的第一个（如 "matroska,webm" → "matroska"）
  let container = null;
  if (format.format_name) container = String(format.format_name).split(',')[0];

  // 旋转角：优先 tags.rotate / tags.ROTATE，其次 side_data_list（如 Display Matrix）
  let rotation = 0;
  if (video) {
    let raw = null;
    if (video.tags) raw = video.tags.rotate ?? video.tags.ROTATE;
    if (raw == null && Array.isArray(video.side_data_list)) {
      const sd = video.side_data_list.find((s) => s && s.rotation != null);
      if (sd) raw = sd.rotation;
    }
    const n = Number(raw);
    rotation = Number.isFinite(n) ? n : 0;
  }

  let width = video ? toNumber(video.width) : null;
  let height = video ? toNumber(video.height) : null;
  // 竖拍视频（旋转 ±90/±270）：宽高互换，保证输出为竖屏宽高
  if (Number.isFinite(rotation) && Math.abs(rotation) % 180 === 90 && width != null && height != null) {
    const t = width;
    width = height;
    height = t;
  }

  return {
    container,
    videoCodec: video ? video.codec_name || null : null,
    audioCodec: audio ? audio.codec_name || null : null,
    width,
    height,
    rotation,
    durationSec: durationSec != null ? Math.round(durationSec) : null,
    frameRate,
    bitrate: toNumber(format.bit_rate) || null,
  };
}

function toNumber(v) {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseFrameRate(str) {
  const parts = String(str).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (den) return (num / den).toFixed(3).replace(/\.?0+$/, '');
  }
  const n = Number(str);
  return Number.isFinite(n) ? String(n) : null;
}

/**
 * 计算 N 帧的截取时间点（秒）。
 * 在 [5%, 95%] 时长范围内均匀取点，避开片头黑屏与片尾。
 * @param {number|null} durationSec
 * @param {number} frames
 * @returns {number[]}
 */
function computeTimestamps(durationSec, frames) {
  if (!durationSec || durationSec <= 0) {
    // 未知时长：退化为固定秒数，多帧则等间隔递增
    const base = [];
    for (let i = 0; i < frames; i++) base.push(1 + i * 2);
    return base;
  }
  const start = durationSec * 0.05;
  const end = durationSec * 0.95;
  if (frames === 1) return [durationSec * 0.1];
  const span = end - start;
  const ts = [];
  for (let i = 0; i < frames; i++) {
    ts.push(start + (span * i) / (frames - 1));
  }
  return ts;
}

/**
 * 在指定时间点截取单帧为 jpg。
 * @param {string} filePath 源视频
 * @param {number} timeSec 时间点
 * @param {string} outPath 输出 jpg 路径
 * @param {object} cfg { thumbWidth, thumbQuality }
 * @returns {Promise<boolean>} 是否成功
 */
async function extractFrame(filePath, timeSec, outPath, cfg) {
  const width = cfg.thumbWidth || 480;
  const quality = cfg.thumbQuality || 4;
  // -ss 放在 -i 前为快速定位；scale 保持宽高比，高度自适应为偶数
  const args = [
    '-y',
    '-ss', String(Math.max(0, timeSec)),
    '-i', filePath,
    '-frames:v', '1',
    '-vf', `scale=${width}:-2`,
    '-q:v', String(quality),
    '-f', 'image2',
    outPath,
  ];
  const { code } = await run(FFMPEG, args, 60000);
  if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
    return true;
  }
  return false;
}

/**
 * 为视频生成多帧缩略图。
 * 输出文件命名：<stem>_0.jpg .. <stem>_(n-1).jpg（stem 为净化后的视频文件名，
 * 由调用方处理同名冲突），首帧即为封面，不再单独复制封面文件。
 * @param {string} filePath
 * @param {string} stem 缩略图文件名主干（已净化、已去重）
 * @param {object} meta 已探测的元数据（用于时长）
 * @param {object} cfg
 * @param {import('./logger').Logger} logger
 * @returns {Promise<{status:string, frames:string[], cover:string}>}
 */
async function generateThumbnails(filePath, stem, meta, cfg, logger) {
  const frames = Math.max(1, cfg.thumbFrames || 1);
  const timestamps = computeTimestamps(meta.durationSec, frames);
  const produced = [];

  for (let i = 0; i < timestamps.length; i++) {
    const outName = `${stem}_${i}.jpg`;
    const outPath = path.join(cfg.thumbDir, outName);
    let ok = false;
    try {
      ok = await extractFrame(filePath, timestamps[i], outPath, cfg);
    } catch (e) {
      logger.debug(`帧 ${i} 生成异常 ${filePath}: ${e.message}`);
    }
    if (ok) {
      produced.push(`thumbnails/${outName}`);
    }
  }

  if (produced.length === 0) {
    return { status: 'failed', frames: [], cover: null };
  }

  const status = produced.length === frames ? 'ok' : 'partial';
  return { status, frames: produced, cover: produced[0] };
}

module.exports = {
  checkTools,
  probe,
  normalizeMeta,
  generateThumbnails,
  computeTimestamps,
  FFMPEG,
  FFPROBE,
};
