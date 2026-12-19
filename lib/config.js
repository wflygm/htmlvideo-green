'use strict';

/**
 * 配置与命令行参数解析。
 *
 * 优先级：命令行参数 > 配置文件(config.json) > 默认值。
 *
 * 支持的命令行参数：
 *   --dir <path>           扫描根目录，可重复；也支持逗号分隔
 *   --config <file>        指定配置文件（默认工具目录下 config.json，存在才读取）
 *   --out <dir>            输出目录（index.html 与 video_cache 所在目录，默认工具目录）
 *   --hash <fast|full>     哈希模式，默认 fast
 *   --thumb-frames <n>     每个视频生成的缩略帧数，默认 9
 *   --thumb-width <px>     缩略图宽度，默认 480
 *   --thumb-quality <2-31> ffmpeg jpg 质量(qscale)，越小越好，默认 4
 *   --min-size <bytes>     忽略小于该大小的文件，默认 0
 *   --ext <list>           追加后缀白名单（逗号分隔，如 mp4,mkv）
 *   --concurrency <n>      并发处理数，默认 = CPU 核心数
 *   --tags <list>          为本次所有新视频附加固定标签（逗号分隔）
 *   --force                全量重建（忽略已有缓存）
 *   --prune-userdata       清理 userdata.json 中失效哈希（默认软保留，清理前自动备份）
 *   --clean                仅清理孤立缓存后退出
 *   --remove-dir <path>    从索引中移除指定目录（含子目录）的条目与孤立缩略图后退出
 *   --verbose              输出调试信息
 *   --help                 显示帮助
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULT_EXTENSIONS = [
  'mp4', 'avi', 'mkv', 'mov', 'wmv', 'flv',
  'webm', 'm4v', 'mpg', 'mpeg', 'ts',
];

const DEFAULTS = {
  roots: [],
  out: process.cwd(),
  hashMode: 'fast', // 'fast' | 'full'
  fullHashAlgo: 'sha256', // 当 hashMode=full 时使用
  thumbFrames: 9,
  thumbWidth: 480,
  thumbQuality: 4,
  minSizeBytes: 0,
  extensions: DEFAULT_EXTENSIONS.slice(),
  ignoreHidden: true,
  ignoreDirs: ['video_cache', 'node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information'],
  concurrency: Math.max(1, os.cpus() ? os.cpus().length : 2),
  tags: [],
  force: false,
  pruneUserdata: false,
  syncRoots: false,
  clean: false,
  verbose: false,
  help: false,
};

function parseArgs(argv) {
  const args = {
    roots: [],
    extensionsAdd: [],
  };
  const raw = argv.slice(2);
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    const next = () => raw[++i];
    switch (a) {
      case '--dir':
      case '-d': {
        const v = next();
        if (v) v.split(',').forEach((p) => args.roots.push(p.trim()));
        break;
      }
      case '--config':
        args.config = next();
        break;
      case '--out':
      case '-o':
        args.out = next();
        break;
      case '--hash':
        args.hashMode = next();
        break;
      case '--thumb-frames':
        args.thumbFrames = parseInt(next(), 10);
        break;
      case '--thumb-width':
        args.thumbWidth = parseInt(next(), 10);
        break;
      case '--thumb-quality':
        args.thumbQuality = parseInt(next(), 10);
        break;
      case '--min-size':
        args.minSizeBytes = parseHumanSize(next());
        break;
      case '--ext': {
        const v = next();
        if (v) v.split(',').forEach((e) => args.extensionsAdd.push(e.trim().replace(/^\./, '').toLowerCase()));
        break;
      }
      case '--concurrency':
        args.concurrency = parseInt(next(), 10);
        break;
      case '--tags': {
        const v = next();
        if (v) args.tags = v.split(',').map((s) => s.trim()).filter(Boolean);
        break;
      }
      case '--force':
        args.force = true;
        break;
      case '--prune-userdata':
        args.pruneUserdata = true;
        break;
      case '--sync-roots':
        args.syncRoots = true;
        break;
      case '--clean':
        args.clean = true;
        break;
      case '--remove-dir':
        args.removeDir = next();
        break;
      case '--verbose':
      case '-v':
        args.verbose = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (a.startsWith('-')) {
          throw new Error(`未知参数: ${a}`);
        } else {
          // 无前缀的裸参数视为扫描目录
          args.roots.push(a);
        }
    }
  }
  return args;
}

function parseHumanSize(input) {
  if (input == null) return 0;
  const s = String(input).trim().toUpperCase();
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)?$/);
  if (!m) return parseInt(s, 10) || 0;
  const num = parseFloat(m[1]);
  const unit = m[2] || 'B';
  const mult = { B: 1, KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
  return Math.round(num * mult[unit]);
}

function loadConfigFile(configPath) {
  try {
    if (!fs.existsSync(configPath)) return {};
    const text = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`读取配置文件失败 ${configPath}: ${e.message}`);
  }
}

/**
 * 组合默认值、配置文件与命令行，产出最终配置对象。
 * @param {string[]} argv process.argv
 */
function resolveConfig(argv) {
  const args = parseArgs(argv);
  if (args.help) return { help: true };

  const toolDir = __dirname ? path.resolve(__dirname, '..') : process.cwd();
  const configPath = args.config
    ? path.resolve(args.config)
    : path.join(toolDir, 'config.json');
  const fileCfg = loadConfigFile(configPath);

  const cfg = { ...DEFAULTS };

  // 配置文件覆盖
  if (Array.isArray(fileCfg.roots)) cfg.roots = fileCfg.roots.slice();
  if (typeof fileCfg.out === 'string') cfg.out = fileCfg.out;
  if (fileCfg.hashMode) cfg.hashMode = fileCfg.hashMode;
  if (fileCfg.fullHashAlgo) cfg.fullHashAlgo = fileCfg.fullHashAlgo;
  if (Number.isFinite(fileCfg.thumbFrames)) cfg.thumbFrames = fileCfg.thumbFrames;
  if (Number.isFinite(fileCfg.thumbWidth)) cfg.thumbWidth = fileCfg.thumbWidth;
  if (Number.isFinite(fileCfg.thumbQuality)) cfg.thumbQuality = fileCfg.thumbQuality;
  if (fileCfg.minSizeBytes != null) cfg.minSizeBytes = parseHumanSize(fileCfg.minSizeBytes);
  if (Array.isArray(fileCfg.extensions)) {
    cfg.extensions = fileCfg.extensions.map((e) => String(e).replace(/^\./, '').toLowerCase());
  }
  if (Array.isArray(fileCfg.extensionsAdd)) {
    for (const e of fileCfg.extensionsAdd) cfg.extensions.push(String(e).replace(/^\./, '').toLowerCase());
  }
  if (typeof fileCfg.ignoreHidden === 'boolean') cfg.ignoreHidden = fileCfg.ignoreHidden;
  if (Array.isArray(fileCfg.ignoreDirs)) cfg.ignoreDirs = fileCfg.ignoreDirs.slice();
  if (Array.isArray(fileCfg.tags)) cfg.tags = fileCfg.tags.map((t) => String(t).trim()).filter(Boolean);
  if (Number.isFinite(fileCfg.concurrency)) cfg.concurrency = fileCfg.concurrency;
  if (typeof fileCfg.pruneUserdata === 'boolean') cfg.pruneUserdata = fileCfg.pruneUserdata;

  // 命令行覆盖
  if (args.roots.length) cfg.roots = args.roots;
  if (args.out) cfg.out = args.out;
  if (args.hashMode) cfg.hashMode = args.hashMode;
  if (Number.isFinite(args.thumbFrames)) cfg.thumbFrames = args.thumbFrames;
  if (Number.isFinite(args.thumbWidth)) cfg.thumbWidth = args.thumbWidth;
  if (Number.isFinite(args.thumbQuality)) cfg.thumbQuality = args.thumbQuality;
  if (Number.isFinite(args.minSizeBytes)) cfg.minSizeBytes = args.minSizeBytes;
  if (args.extensionsAdd && args.extensionsAdd.length) {
    for (const e of args.extensionsAdd) cfg.extensions.push(e);
  }
  if (Number.isFinite(args.concurrency)) cfg.concurrency = args.concurrency;
  if (Array.isArray(args.tags)) cfg.tags = args.tags;
  cfg.force = !!args.force;
  if (args.pruneUserdata) cfg.pruneUserdata = true;
  if (args.syncRoots) cfg.syncRoots = true;
  cfg.clean = !!args.clean;
  cfg.verbose = !!args.verbose;
  if (args.removeDir) {
    const rd = String(args.removeDir).trim();
    cfg.removeDir = path.resolve(/^[A-Za-z]:$/.test(rd) ? rd + '/' : rd);
  }

  // 规范化
  cfg.out = path.resolve(cfg.out);
  cfg.roots = (cfg.roots || []).map((p) => {
    const s = String(p).trim();
    return path.resolve(/^[A-Za-z]:$/.test(s) ? s + '/' : s);
  });
  cfg.extensions = Array.from(new Set(cfg.extensions.map((e) => e.toLowerCase())));
  if (cfg.hashMode !== 'fast' && cfg.hashMode !== 'full') {
    throw new Error(`无效的哈希模式: ${cfg.hashMode}（应为 fast 或 full）`);
  }
  if (!Number.isFinite(cfg.thumbFrames) || cfg.thumbFrames < 1) cfg.thumbFrames = 1;
  cfg.configPath = configPath;
  cfg.cacheDir = path.join(cfg.out, 'video_cache');
  cfg.thumbDir = path.join(cfg.cacheDir, 'thumbnails');
  cfg.indexPath = path.join(cfg.cacheDir, 'index.json');
  cfg.userdataPath = path.join(cfg.cacheDir, 'userdata.json');
  cfg.logPath = path.join(cfg.cacheDir, 'build.log');

  return cfg;
}

const HELP_TEXT = `本地视频管理工具 - 扫描构建引擎 (build.js)

说明:
  日常扫描参数（哈希模式、缩略帧数/尺寸/质量、最小体积、后缀白名单、并发等）与目录管理
  已全部内置于网页「⚙ 设置」（通过 start.cmd / start.vbs 启动），可直接可视化配置。
  以下命令供高级用户或脚本批处理调用（CLI 参数 > config.json > 默认值）：

用法:
  node build.js --dir <目录> [--dir <目录2> ...] [选项]

选项:
  -d, --dir <path>        扫描根目录（可重复或逗号分隔）
      --config <file>     配置文件路径（默认工具目录 config.json）
  -o, --out <dir>         输出目录（index.html 与 video_cache 所在，默认当前工具目录）
      --hash <fast|full>  哈希模式，默认 fast（快速）；full 为 SHA-256 精确哈希
      --thumb-frames <n>  每视频缩略帧数，默认 9
      --thumb-width <px>  缩略图宽度，默认 480
      --thumb-quality <n> JPG 质量(2-31，越小越好)，默认 4
      --min-size <size>   忽略小于该大小的文件，如 10MB
      --ext <list>        追加后缀白名单，如 mp4,mkv
      --concurrency <n>   并发数，默认 CPU 核心数
      --tags <list>       为本次扫描到的所有新视频附加固定标签（逗号分隔）
      --force             全量重建
      --prune-userdata    清理 userdata.json 中失效哈希（清理前备份 userdata.bak.json）
      --sync-roots        严格同步 roots，清理不在列表内的历史条目
      --clean             仅清理孤立缩略图缓存后退出
      --remove-dir <path> 从索引移除指定目录（含子目录）并清理孤立缩略图后退出
  -v, --verbose           输出调试信息
  -h, --help              显示本帮助
`;

module.exports = {
  resolveConfig,
  parseHumanSize,
  DEFAULT_EXTENSIONS,
  DEFAULTS,
  HELP_TEXT,
};
