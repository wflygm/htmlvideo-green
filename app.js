'use strict';

/**
 * 本地视频管理 - 浏览界面逻辑 (app.js)  —— Stage 3
 *
 * 结构：
 *   1. LVMCore：全部纯计算逻辑（目录树 / 筛选 / 排序 / 搜索 / 用户数据规范化 /
 *      清晰度 / 方向 / 时长区间 / 刮擦与四格采样），不依赖任何 DOM / 浏览器全局，
 *      可在 Node 中直接 require 进行零依赖测试。
 *   2. 浏览器应用层：仅在 typeof document !== 'undefined' 时注册 DOMContentLoaded。
 *      Stage 3：批量选择（Shift 连选）+ 底部批量操作栏 + PATCH 增量持久化、
 *      自定义封面 / 重复文件面板、弹窗键盘速刷（j/k/1-9/f/e/Enter）与快捷标签配置。
 *
 * 数据来源：
 *   - video_cache/index.json  （由 build.js 生成，只读；HTTP 模式 fetch）
 *   - video_cache/index.js    （build.js 同步生成 window.__LVM_INDEX__，file:// 直开用）
 *   - 用户数据（标签/收藏/分组/别名/备注/封面/评分/播放次数）：
 *       · http (serve.js) → 读写 /api/userdata（持久化到 video_cache/userdata.json）
 *       · file://         → localStorage + 手动导入/导出
 *
 * 播放/打开文件夹/打开目录：
 *   · 服务模式（serve.js）→ POST /api/open 后端直连启动（无需注册协议）；
 *   · file:// 离线模式 → openvideo:// 自定义协议兜底（需先运行 launcher 注册脚本）。
 * 网页内嵌播放：GET /api/stream?hash=...（HTTP Range，支持进度拖拽）。
 */

// ============================================================================
// LVMCore —— 纯计算核心（无 DOM / 无浏览器全局依赖）
// ============================================================================
const LVMCore = (function () {
  const MB = 1024 * 1024;
  const GB = 1024 * 1024 * 1024;
  const RES_TIERS = ['4K', '2K', '1080P', '720P', '标清', '未知'];

  // ---------------- 格式化 ----------------
  function formatSize(bytes) {
    if (bytes == null || !isFinite(bytes)) return '未知';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let n = bytes;
    let i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
  }

  function formatDuration(sec) {
    if (sec == null || !isFinite(sec)) return '未知';
    const s = Math.floor(sec % 60);
    const m = Math.floor((sec / 60) % 60);
    const h = Math.floor(sec / 3600);
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatDate(iso) {
    if (!iso) return '未知';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '未知';
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  // ---------------- 用户数据契约 ----------------
  function defaultEntry() {
    return {
      favorite: false,
      tags: [],
      groups: [],
      title: '',
      note: '',
      coverIndex: null,
      rating: 0,
      playCount: 0,
      lastPlayedAt: null,
    };
  }

  function normCoverIndex(x) {
    // 只有 null / undefined / 非有限数字才转 null；coverIndex === 0 必须原样保留
    return (typeof x === 'number' && isFinite(x)) ? x : null;
  }

  function normNumber(x) {
    return (typeof x === 'number' && isFinite(x)) ? x : 0;
  }

  function normStringArray(x) {
    return Array.isArray(x) ? x.filter((t) => typeof t === 'string') : [];
  }

  /**
   * 规范化用户数据（向后兼容 v1：仅 favorite/tags/groups 的旧数据无损加载）。
   * 补齐 title/note/coverIndex/rating/playCount/lastPlayedAt 与顶层 quickTags。
   */
  function normalizeUD(data) {
    data = (data && typeof data === 'object') ? data : {};
    const out = {
      version: 1,
      byHash: {},
      groups: normStringArray(data.groups),
      quickTags: normStringArray(data.quickTags),
    };
    if (data.updatedAt) out.updatedAt = data.updatedAt;
    const src = (data.byHash && typeof data.byHash === 'object') ? data.byHash : {};
    for (const [h, raw] of Object.entries(src)) {
      const u = (raw && typeof raw === 'object') ? raw : {};
      out.byHash[h] = {
        favorite: !!u.favorite,
        tags: normStringArray(u.tags),
        groups: normStringArray(u.groups),
        title: typeof u.title === 'string' ? u.title : '',
        note: typeof u.note === 'string' ? u.note : '',
        coverIndex: normCoverIndex(u.coverIndex),
        rating: normNumber(u.rating),
        playCount: normNumber(u.playCount),
        lastPlayedAt: (typeof u.lastPlayedAt === 'string' && u.lastPlayedAt) ? u.lastPlayedAt : null,
      };
    }
    return out;
  }

  /**
   * 判断单条用户数据是否"全空"（与 compactUD 同一判据，供增量 PATCH 复用）。
   * 注意：coverIndex: 0 是合法封面选择，不算空。
   */
  function isEmptyEntry(u) {
    if (!u || typeof u !== 'object') return true;
    const tags = Array.isArray(u.tags) ? u.tags : [];
    const groups = Array.isArray(u.groups) ? u.groups : [];
    return !u.favorite &&
      tags.length === 0 &&
      groups.length === 0 &&
      !u.title &&
      !u.note &&
      (u.coverIndex === null || u.coverIndex === undefined) &&
      !u.rating &&
      !u.playCount;
  }

  /**
   * 清理全空条目（就地修改并返回 userdata）。
   * 仅当以下条件全部成立才删除：
   *   !favorite && tags 空 && groups 空 && !title && !note &&
   *   coverIndex == null && !rating && !playCount
   * 注意：coverIndex: 0 是合法封面选择，绝不可误删。
   */
  function compactUD(userdata) {
    if (!userdata || !userdata.byHash) return userdata;
    for (const [h, u] of Object.entries(userdata.byHash)) {
      if (isEmptyEntry(u)) delete userdata.byHash[h];
    }
    return userdata;
  }

  // ---------------- 目录树 ----------------
  function normPath(p) {
    return String(p == null ? '' : p).replace(/\\/g, '/');
  }

  /**
   * 根据 videos[].dirPath 构建真实层级目录树。
   * Windows: 'D:/Movies/2024' → 'D:' → 'D:/Movies' → 'D:/Movies/2024'
   * POSIX:   '/data/movies'   → '/data' → '/data/movies'
   * 节点: { path, name, directCount, directSize, count, totalSize, children }
   * 不变量: count === directCount + Σ child.count；totalSize 同理。
   * 返回 { roots, nodes(path→node), totalCount, totalSize }。
   */
  function buildDirTree(videos) {
    const nodes = Object.create(null);
    const roots = [];
    let totalCount = 0;
    let totalSize = 0;

    const ensure = (path, name, parent) => {
      let n = nodes[path];
      if (!n) {
        n = nodes[path] = {
          path, name,
          directCount: 0, directSize: 0,
          count: 0, totalSize: 0,
          children: [],
        };
        if (parent) parent.children.push(n);
        else roots.push(n);
      }
      return n;
    };

    for (const v of (videos || [])) {
      const size = Number(v.sizeBytes) || 0;
      totalCount++;
      totalSize += size;
      const raw = normPath(v.dirPath);
      if (!raw) {
        const n = ensure('', '（未知目录）', null);
        n.directCount++;
        n.directSize += size;
        continue;
      }
      const unc = raw.startsWith('//');
      const posix = !unc && raw.startsWith('/');
      const segs = raw.split('/').filter(Boolean);
      if (!segs.length) {
        const n = ensure('/', '/', null);
        n.directCount++;
        n.directSize += size;
        continue;
      }
      let parent = null;
      let cur = '';
      for (let i = 0; i < segs.length; i++) {
        if (unc) cur = i === 0 ? '//' + segs[0] : cur + '/' + segs[i];
        else if (posix) cur = cur + '/' + segs[i];
        else cur = i === 0 ? segs[0] : cur + '/' + segs[i];
        parent = ensure(cur, segs[i], parent);
      }
      parent.directCount++;
      parent.directSize += size;
    }

    const byName = (a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN');
    const finalize = (n) => {
      let c = n.directCount;
      let s = n.directSize;
      n.children.sort(byName);
      for (const ch of n.children) {
        finalize(ch);
        c += ch.count;
        s += ch.totalSize;
      }
      n.count = c;
      n.totalSize = s;
    };
    roots.sort(byName);
    roots.forEach(finalize);
    return { roots, nodes, totalCount, totalSize };
  }

  /** 目录作用域面包屑：[{path:'',name:'全部目录'}, {path:'D:',name:'D:'}, ...] */
  function getBreadcrumbs(dirPath) {
    const crumbs = [{ path: '', name: '全部目录' }];
    const raw = normPath(dirPath);
    if (!raw) return crumbs;
    const unc = raw.startsWith('//');
    const posix = !unc && raw.startsWith('/');
    const segs = raw.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < segs.length; i++) {
      if (unc) cur = i === 0 ? '//' + segs[0] : cur + '/' + segs[i];
      else if (posix) cur = cur + '/' + segs[i];
      else cur = i === 0 ? segs[0] : cur + '/' + segs[i];
      crumbs.push({ path: cur, name: segs[i] });
    }
    return crumbs;
  }

  /** 目录作用域内的视频：includeSubdirs=false 仅直属；true（默认）含整棵子树。 */
  function videosInDir(videos, dir, includeSubdirs) {
    const d = normPath(dir);
    if (!d) return (videos || []).slice();
    const inc = includeSubdirs !== false;
    return (videos || []).filter((v) => {
      const dp = normPath(v.dirPath);
      return inc ? (dp === d || dp.startsWith(d + '/')) : dp === d;
    });
  }

  // ---------------- 清晰度 / 方向 / 时长 ----------------
  function validWH(width, height) {
    return typeof width === 'number' && isFinite(width) && width > 0 &&
      typeof height === 'number' && isFinite(height) && height > 0;
  }

  /** 短边判定清晰度：>=2160 4K / >=1440 2K / >=1080 1080P / >=720 720P / 其余标清 */
  function getResolutionTier(width, height) {
    if (!validWH(width, height)) return '未知';
    const shortSide = Math.min(width, height);
    if (shortSide >= 2160) return '4K';
    if (shortSide >= 1440) return '2K';
    if (shortSide >= 1080) return '1080P';
    if (shortSide >= 720) return '720P';
    return '标清';
  }

  function getOrientation(width, height) {
    if (!validWH(width, height)) return '未知';
    if (width > height) return '横屏';
    if (width < height) return '竖屏';
    return '方形';
  }

  /** 时长区间：all / lt1(<60) / 1to10(60..599) / 10to60(600..3599) / 10to30(600..1799) / 30to60(1800..3599) / gt60(>=3600) */
  function matchDurationBucket(durationSec, bucket) {
    if (!bucket || bucket === 'all') return true;
    if (durationSec == null || !isFinite(durationSec)) return false;
    switch (bucket) {
      case 'lt1': return durationSec < 60;
      case '1to10': return durationSec >= 60 && durationSec < 600;
      case '10to60': return durationSec >= 600 && durationSec < 3600;
      case '10to30': return durationSec >= 600 && durationSec < 1800;
      case '30to60': return durationSec >= 1800 && durationSec < 3600;
      case 'gt60': return durationSec >= 3600;
      default: return true;
    }
  }

  // ---------------- 整理状态 ----------------
  function matchStatus(v, ud, status) {
    const tags = (ud && Array.isArray(ud.tags)) ? ud.tags : [];
    const groups = (ud && Array.isArray(ud.groups)) ? ud.groups : [];
    switch (status) {
      case 'unorganized': return tags.length === 0 && groups.length === 0;
      case 'organized': return tags.length > 0 || groups.length > 0;
      case 'favOnly': return !!(ud && ud.favorite === true);
      case 'duplicates': return Array.isArray(v.duplicates) && v.duplicates.length > 0;
      case 'thumbError':
        return v.thumbnailStatus === 'failed' || v.thumbnailStatus === 'partial' ||
          (!v.thumbnail && (!Array.isArray(v.thumbnails) || v.thumbnails.length === 0));
      case 'all':
      default: return true;
    }
  }

  // ---------------- 高级搜索 ----------------
  /** 空格分词 AND；'-词'（长度>1）为排除词。返回 { include:[], exclude:[] }（小写）。 */
  function parseSearchQuery(q) {
    const include = [];
    const exclude = [];
    const tokens = String(q == null ? '' : q).trim().split(/\s+/).filter(Boolean);
    for (const t of tokens) {
      if (t.startsWith('-') && t.length > 1) exclude.push(t.slice(1).toLowerCase());
      else include.push(t.toLowerCase());
    }
    return { include, exclude };
  }

  /** 检索 title/note/fileName/fullPath/tags/groups，大小写不敏感；include 全中且 exclude 全不中。 */
  function matchesSearch(v, ud, parsed) {
    if (!parsed) return true;
    const inc = parsed.include || [];
    const exc = parsed.exclude || [];
    if (!inc.length && !exc.length) return true;
    const parts = [
      (ud && ud.title) || '',
      (ud && ud.note) || '',
      v.fileName || '',
      v.fullPath || '',
      ((ud && ud.tags) || []).join(' '),
      ((ud && ud.groups) || []).join(' '),
    ];
    const hay = parts.join(' ').toLowerCase();
    for (const t of inc) if (!hay.includes(t)) return false;
    for (const t of exc) if (hay.includes(t)) return false;
    return true;
  }

  // ---------------- 组合筛选 ----------------
  function toArray(x) {
    if (!x) return [];
    if (x instanceof Set) return Array.from(x);
    return Array.isArray(x) ? x : [];
  }

  /**
   * 目录作用域内叠加全部筛选。
   * filters: { dir, includeSubdirs, search(字符串或已解析), tiers(Set/数组),
   *   orientation, durationBucket, sizeMin(字节,开区间>), sizeMax(字节,开区间<),
   *   status, tagSel, activeTags(Set/数组) }
   */
  function filterVideos(videos, byHash, filters) {
    const f = filters || {};
    const udMap = byHash || {};
    let list = videosInDir(videos, f.dir || '', f.includeSubdirs !== false);
    const parsed = typeof f.search === 'string' ? parseSearchQuery(f.search) : (f.search || null);
    const tiers = toArray(f.tiers);
    const activeTags = toArray(f.activeTags);
    const orientation = (f.orientation && f.orientation !== 'all') ? f.orientation : '';
    const bucket = f.durationBucket || 'all';
    const status = f.status || 'all';
    const tagSel = f.tagSel || '';
    const groupSel = f.groupSel || '';
    const sizeMin = (typeof f.sizeMin === 'number' && isFinite(f.sizeMin)) ? f.sizeMin : null;
    const sizeMax = (typeof f.sizeMax === 'number' && isFinite(f.sizeMax)) ? f.sizeMax : null;
    const hasSearch = !!(parsed && (parsed.include.length || parsed.exclude.length));

    return list.filter((v) => {
      const ud = udMap[v.hash];
      if (tiers.length && !tiers.includes(getResolutionTier(v.width, v.height))) return false;
      if (orientation && getOrientation(v.width, v.height) !== orientation) return false;
      if (!matchDurationBucket(v.durationSec, bucket)) return false;
      const sz = Number(v.sizeBytes) || 0;
      if (sizeMin != null && !(sz > sizeMin)) return false;
      if (sizeMax != null && !(sz < sizeMax)) return false;
      if (!matchStatus(v, ud, status)) return false;
      if (tagSel && !(ud && Array.isArray(ud.tags) && ud.tags.includes(tagSel))) return false;
      if (groupSel === '__ungrouped__') {
        if (ud && Array.isArray(ud.groups) && ud.groups.length > 0) return false;
      } else if (groupSel && !(ud && Array.isArray(ud.groups) && ud.groups.includes(groupSel))) {
        return false;
      }
      if (activeTags.length) {
        const ts = new Set((ud && ud.tags) || []);
        for (const t of activeTags) if (!ts.has(t)) return false;
      }
      if (hasSearch && !matchesSearch(v, ud, parsed)) return false;
      return true;
    });
  }

  // ---------------- 排序 ----------------
  /**
   * 排序字段：name(优先别名) / size / duration / mtime / resolution(width*height) /
   *   bitrate / dir / rating / playCount。asc/desc；同值按文件名、哈希稳定兜底。
   */
  function sortVideos(list, byHash, sort, dir) {
    const udMap = byHash || {};
    const mul = dir === 'desc' ? -1 : 1;
    const mtime = (v) => {
      const t = Date.parse(v.modifiedAt || '');
      return isFinite(t) ? t : 0;
    };
    const arr = (list || []).slice();
    arr.sort((a, b) => {
      const ua = udMap[a.hash] || {};
      const ub = udMap[b.hash] || {};
      let r = 0;
      switch (sort) {
        case 'size': r = (a.sizeBytes || 0) - (b.sizeBytes || 0); break;
        case 'duration': r = (a.durationSec || 0) - (b.durationSec || 0); break;
        case 'mtime': r = mtime(a) - mtime(b); break;
        case 'resolution': r = ((a.width || 0) * (a.height || 0)) - ((b.width || 0) * (b.height || 0)); break;
        case 'bitrate': r = (a.bitrate || 0) - (b.bitrate || 0); break;
        case 'dir': r = String(a.dirPath || '').localeCompare(String(b.dirPath || ''), 'zh-Hans-CN'); break;
        case 'rating': r = (ua.rating || 0) - (ub.rating || 0); break;
        case 'playCount': r = (ua.playCount || 0) - (ub.playCount || 0); break;
        case 'name':
        default:
          r = String(ua.title || a.fileName || '').localeCompare(String(ub.title || b.fileName || ''), 'zh-Hans-CN');
      }
      if (r === 0) r = String(a.fileName || '').localeCompare(String(b.fileName || ''), 'zh-Hans-CN');
      if (r === 0) r = String(a.hash || '').localeCompare(String(b.hash || ''));
      return r * mul;
    });
    return arr;
  }

  // ---------------- 刮擦预览 / 四格采样 ----------------
  /** ratio∈[0,1] → [0, frameCount-1] 合法整数索引；NaN/越界/0帧/1帧均安全。 */
  function getScrubFrameIndex(ratio, frameCount) {
    const n = Math.floor(Number(frameCount));
    if (!isFinite(n) || n <= 0) return 0;
    let r = Number(ratio);
    if (!isFinite(r)) r = 0;
    r = Math.max(0, Math.min(1, r));
    return Math.min(n - 1, Math.floor(r * n));
  }

  /** 2×2 四格采样：n<=4 → 0..n-1；n>4 → floor(i*(n-1)/3), i=0..3。9帧→[0,2,5,8]。 */
  function getQuadFrameIndices(frameCount) {
    const n = Math.floor(Number(frameCount));
    if (!isFinite(n) || n <= 0) return [];
    if (n <= 4) return Array.from({ length: n }, (_, i) => i);
    return [0, 1, 2, 3].map((i) => Math.floor((i * (n - 1)) / 3));
  }

  /** 3×3 九格采样：n<=9 → 0..n-1；n>9 → floor(i*(n-1)/8), i=0..8。 */
  function getNineFrameIndices(frameCount) {
    const n = Math.floor(Number(frameCount));
    if (!isFinite(n) || n <= 0) return [];
    if (n <= 9) return Array.from({ length: n }, (_, i) => i);
    return Array.from({ length: 9 }, (_, i) => Math.floor((i * (n - 1)) / 8));
  }

  // ---------------- 分页计算 ----------------
  function paginate(totalItems, page, pageSize) {
    const total = Math.max(0, Math.floor(Number(totalItems) || 0));
    const size = Math.max(1, Math.floor(Number(pageSize) || 60));
    const totalPages = Math.max(1, Math.ceil(total / size));
    const rawPage = Math.floor(Number(page) || 1);
    const currentPage = Math.max(1, Math.min(totalPages, rawPage));
    const startIndex = total === 0 ? 0 : (currentPage - 1) * size;
    const endIndex = total === 0 ? 0 : Math.min(total, startIndex + size);
    return { totalItems: total, pageSize: size, totalPages, currentPage, startIndex, endIndex };
  }

  function getPageNumbers(currentPage, totalPages) {
    const total = Math.max(1, Math.floor(Number(totalPages) || 1));
    const cur = Math.max(1, Math.min(total, Math.floor(Number(currentPage) || 1)));
    if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);
    const set = new Set([1, total, cur - 2, cur - 1, cur, cur + 1, cur + 2]);
    const nums = Array.from(set).filter((p) => p >= 1 && p <= total).sort((a, b) => a - b);
    const out = [];
    for (let i = 0; i < nums.length; i++) {
      if (i > 0 && nums[i] - nums[i - 1] > 1) out.push('...');
      out.push(nums[i]);
    }
    return out;
  }

  // ---------------- 浏览模式判定（local / lan / mobile） ----------------
  function isMobileUA(ua) {
    return /Android|iPhone|iPod|Windows Phone|webOS|BlackBerry|Mobile/i.test(String(ua || ''));
  }

  function isLoopbackHost(hostname) {
    const h = String(hostname || '').toLowerCase();
    return h === '' || h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  }

  function resolveAppMode(opts) {
    const o = opts || {};
    const valid = (m) => m === 'local' || m === 'lan' || m === 'mobile';
    if (valid(o.urlMode)) return o.urlMode;
    if (valid(o.savedMode)) return o.savedMode;
    if (isMobileUA(o.ua) || o.coarseSmall) return 'mobile';
    if (!isLoopbackHost(o.hostname)) return 'lan';
    return 'local';
  }

  // ---------------- 统计 ----------------
  function statsOf(list) {
    let totalBytes = 0;
    for (const v of (list || [])) totalBytes += Number(v.sizeBytes) || 0;
    return { count: (list || []).length, totalBytes };
  }

  return {
    MB, GB, RES_TIERS,
    formatSize, formatDuration, formatDate,
    defaultEntry, normalizeUD, compactUD, isEmptyEntry,
    buildDirTree, getBreadcrumbs, videosInDir,
    getResolutionTier, getOrientation, matchDurationBucket,
    matchStatus, parseSearchQuery, matchesSearch,
    filterVideos, sortVideos,
    getScrubFrameIndex, getQuadFrameIndices, getNineFrameIndices,
    paginate, getPageNumbers,
    isMobileUA, isLoopbackHost, resolveAppMode, statsOf,
  };
})();

// ============================================================================
// 浏览器应用层（仅在存在 document 时注册生命周期钩子）
// ============================================================================
function init() {
  const PAGE_SIZE_LS_KEY = 'lvm_page_size_v1';
  const VALID_PAGE_SIZES = [24, 48, 60, 120, 240];
  const USERDATA_LS_KEY = 'lvm_userdata_v1';
  const VIEW_LS_KEY = 'lvm_view_mode_v1';
  const APP_MODE_LS_KEY = 'lvm_app_mode_v1';
  const isHttp = location.protocol === 'http:' || location.protocol === 'https:';

  // ---------------- 全局状态 ----------------
  const state = {
    videos: [],
    byHash: new Map(),
    userdata: { version: 1, byHash: {}, groups: [], quickTags: [] },
    persistMode: 'local', // 'server' | 'local'
    filters: {
      search: '',
      sort: 'name',
      sortDir: 'asc',
      groupBy: 'none',
      dir: '',
      includeSubdirs: true,
      tiers: new Set(),
      orientation: 'all',
      durationBucket: 'all',
      sizePreset: 'all',
      sizeMin: null,
      sizeMax: null,
      status: 'all',
      tagSel: '',
      groupSel: '',
      activeTags: new Set(),
    },
    dirTree: null,
    expandedDirs: new Set(),
    dirKeyword: '',
    viewMode: 'grid',
    appMode: 'local', // 'local' | 'lan' | 'mobile'
    page: 1,
    pageSize: 60,
    selectedHashes: new Set(), // Stage 3 批量选择
    lastSelectedHash: null,    // Shift 连选锚点（上次点击复选框的哈希）
    lastFiltered: [],          // 最近一次筛选+排序结果（全选 / 键盘速刷依据）
    currentHash: null,
  };

  // ---------------- DOM 引用（所有 id 必须存在于 index.html） ----------------
  const $ = (sel) => document.querySelector(sel);
  const el = {
    layout: $('#layout'),
    modeSwitch: $('#modeSwitch'),
    lanInfoBar: $('#lanInfoBar'),
    lanInfoText: $('#lanInfoText'),
    lanInfoActions: $('#lanInfoActions'),
    lanInfoCloseBtn: $('#lanInfoCloseBtn'),
    libPlayerSection: $('#libPlayerSection'),
    grid: $('#grid'),
    mainControls: $('#mainControls'),
    mainSortBar: $('#mainSortBar'),
    pageSizeSelect: $('#pageSizeSelect'),
    pageRangeInfo: $('#pageRangeInfo'),
    paginationBar: $('#paginationBar'),
    pageNav: $('#pageNav'),
    pageJumpInput: $('#pageJumpInput'),
    pageJumpBtn: $('#pageJumpBtn'),
    empty: $('#empty'),
    emptyMsg: $('#emptyMsg'),
    stats: $('#stats'),
    search: $('#search'),
    sort: $('#sort'),
    sortDir: $('#sortDir'),
    tagSelect: $('#tagSelect'),
    groupSelect: $('#groupSelect'),
    groupBy: $('#groupBy'),
    favOnly: $('#favOnly'),
    groupFilter: $('#groupFilter'),
    tagFilter: $('#tagFilter'),
    persistBadge: $('#persistBadge'),
    exportBtn: $('#exportBtn'),
    importBtn: $('#importBtn'),
    importFile: $('#importFile'),
    // 目录树侧边栏
    dirSidebar: $('#dirSidebar'),
    sidebarToggle: $('#sidebarToggle'),
    sidebarBackdrop: $('#sidebarBackdrop'),
    drawerToggle: $('#drawerToggle'),
    dirSearch: $('#dirSearch'),
    dirAllBtn: $('#dirAllBtn'),
    dirAllStats: $('#dirAllStats'),
    dirTreeRoot: $('#dirTreeRoot'),
    // 目录作用域条
    breadcrumb: $('#breadcrumb'),
    includeSubdirs: $('#includeSubdirs'),
    openDirBtn: $('#openDirBtn'),
    // 组合筛选
    resChips: $('#resChips'),
    orientation: $('#orientation'),
    durationChips: $('#durationChips'),
    sizePreset: $('#sizePreset'),
    sizeMinMB: $('#sizeMinMB'),
    sizeMaxMB: $('#sizeMaxMB'),
    statusFilter: $('#statusFilter'),
    clearFiltersBtn: $('#clearFiltersBtn'),
    viewSwitch: $('#viewSwitch'),
    // 弹窗
    modal: $('#modal'),
    mThumb: $('#mThumb'),
    mGrid: $('#mGrid'),
    mPrev: $('#mPrev'),
    mNext: $('#mNext'),
    mVideo: $('#mVideo'),
    mVideoError: $('#mVideoError'),
    mVideoFallbackBtn: $('#mVideoFallbackBtn'),
    webPlayBtn: $('#webPlayBtn'),
    gPrev: $('#gPrev'),
    gNext: $('#gNext'),
    mName: $('#mName'),
    metaList: $('#metaList'),
    playBtn: $('#playBtn'),
    revealBtn: $('#revealBtn'),
    fileLink: $('#fileLink'),
    favToggle: $('#favToggle'),
    titleInput: $('#titleInput'),
    noteInput: $('#noteInput'),
    ratingStars: $('#ratingStars'),
    tagEditor: $('#tagEditor'),
    tagInput: $('#tagInput'),
    groupEditor: $('#groupEditor'),
    groupInput: $('#groupInput'),
    quickTagBar: $('#quickTagBar'),
    quickTagSave: $('#quickTagSave'),
    quickTagConfigBtn: $('#quickTagConfigBtn'),
    quickTagEditor: $('#quickTagEditor'),
    quickTagInput: $('#quickTagInput'),
    quickTagApplyBtn: $('#quickTagApplyBtn'),
    quickTagCancelBtn: $('#quickTagCancelBtn'),
    // 批量选择与底部操作栏（T3.1）
    selectAllBtn: $('#selectAllBtn'),
    clearSelectBtn: $('#clearSelectBtn'),
    selectCount: $('#selectCount'),
    batchBar: $('#batchBar'),
    batchCount: $('#batchCount'),
    batchNinePlayBtn: $('#batchNinePlayBtn'),
    batchTagInput: $('#batchTagInput'),
    batchAddTagBtn: $('#batchAddTagBtn'),
    batchRemoveTagBtn: $('#batchRemoveTagBtn'),
    batchGroupInput: $('#batchGroupInput'),
    batchAddGroupBtn: $('#batchAddGroupBtn'),
    batchRemoveGroupBtn: $('#batchRemoveGroupBtn'),
    batchFavBtn: $('#batchFavBtn'),
    batchUnfavBtn: $('#batchUnfavBtn'),
    batchClearBtn: $('#batchClearBtn'),
    // 封面 / 重复文件面板（T3.2）
    setCoverBtn: $('#setCoverBtn'),
    duplicatesPanel: $('#duplicatesPanel'),
    duplicatesList: $('#duplicatesList'),
    toast: $('#toast'),
    // 媒体库管理（NAS 风格文件夹配置与扫描）
    libraryBtn: $('#libraryBtn'),
    libraryModal: $('#libraryModal'),
    libOfflineNotice: $('#libOfflineNotice'),
    libOfflineCmd: $('#libOfflineCmd'),
    libCopyCmdBtn: $('#libCopyCmdBtn'),
    libPathInput: $('#libPathInput'),
    libPickBtn: $('#libPickBtn'),
    libPlayerInput: $('#libPlayerInput'),
    libSavePlayerBtn: $('#libSavePlayerBtn'),
    libClearPlayerBtn: $('#libClearPlayerBtn'),
    libTagsInput: $('#libTagsInput'),
    libAddScanBtn: $('#libAddScanBtn'),
    libAddBtn: $('#libAddBtn'),
    libScanAllBtn: $('#libScanAllBtn'),
    libForceCheck: $('#libForceCheck'),
    libRefreshBtn: $('#libRefreshBtn'),
    libScanBox: $('#libScanBox'),
    libScanTitle: $('#libScanTitle'),
    libScanProgressWrap: $('#libScanProgressWrap'),
    libScanProgressBar: $('#libScanProgressBar'),
    libScanProgressText: $('#libScanProgressText'),
    libScanLog: $('#libScanLog'),
    libList: $('#libList'),
    libOrphanBox: $('#libOrphanBox'),
    libOrphanList: $('#libOrphanList'),
    libCleanAllOrphansBtn: $('#libCleanAllOrphansBtn'),
    // 统一设置中心 Tabs 与偏好/数据项
    settingsTabs: $('#settingsTabs'),
    tabLibraries: $('#tabLibraries'),
    tabScan: $('#tabScan'),
    tabPlayback: $('#tabPlayback'),
    tabData: $('#tabData'),
    setHashMode: $('#setHashMode'),
    setConcurrency: $('#setConcurrency'),
    setMinSizeMB: $('#setMinSizeMB'),
    setIgnoreHidden: $('#setIgnoreHidden'),
    setExtensions: $('#setExtensions'),
    setThumbFrames: $('#setThumbFrames'),
    setThumbWidth: $('#setThumbWidth'),
    setThumbQuality: $('#setThumbQuality'),
    saveScanSettingsBtn: $('#saveScanSettingsBtn'),
    resetScanSettingsBtn: $('#resetScanSettingsBtn'),
    settingsQuickTagInput: $('#settingsQuickTagInput'),
    settingsQuickTagSaveBtn: $('#settingsQuickTagSaveBtn'),
    settingsViewSelect: $('#settingsViewSelect'),
    settingsPersistInfo: $('#settingsPersistInfo'),
    settingsPruneBtn: $('#settingsPruneBtn'),
    settingsCleanThumbsBtn: $('#settingsCleanThumbsBtn'),
    // 网页内置目录选择器
    dirPickerModal: $('#dirPickerModal'),
    dirPickRootsBtn: $('#dirPickRootsBtn'),
    dirPickUpBtn: $('#dirPickUpBtn'),
    dirPickPathInput: $('#dirPickPathInput'),
    dirPickGoBtn: $('#dirPickGoBtn'),
    dirPickFilterInput: $('#dirPickFilterInput'),
    dirPickList: $('#dirPickList'),
    dirPickSelected: $('#dirPickSelected'),
    dirPickConfirmBtn: $('#dirPickConfirmBtn'),
    dirPickCancelBtn: $('#dirPickCancelBtn'),
    // 九格同播弹窗
    ninePlayModal: $('#ninePlayModal'),
    ninePlayTitle: $('#ninePlayTitle'),
    ninePlayAllBtn: $('#ninePlayAllBtn'),
    ninePauseAllBtn: $('#ninePauseAllBtn'),
    nineMuteAllBtn: $('#nineMuteAllBtn'),
    nineRestartAllBtn: $('#nineRestartAllBtn'),
    ninePlayGrid: $('#ninePlayGrid'),
  };

  const formatSize = LVMCore.formatSize;
  const formatDuration = LVMCore.formatDuration;
  const formatDate = LVMCore.formatDate;

  // ---------------- 通用 UI 工具 ----------------
  function showToast(msg, isError) {
    el.toast.textContent = msg;
    el.toast.classList.toggle('error', !!isError);
    el.toast.hidden = false;
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => { el.toast.hidden = true; }, 2600);
  }

  function launchProtocol(uri, msg) {
    const frame = document.createElement('iframe');
    frame.style.display = 'none';
    document.body.appendChild(frame);
    frame.src = uri;
    setTimeout(() => frame.remove(), 3000);
    showToast(`${msg}。离线模式受浏览器限制可能无法直连外部应用，建议使用 start.cmd 启动本地服务`);
  }

  /**
   * 统一的本地打开动作（方案 A）：
   *   · 服务模式 → POST /api/open { action, path } 后端直连，错误直接 toast data.error；
   *   · file:// 离线模式 → 保留 openvideo:// 隐藏 iframe 兜底。
   * action: 'play' | 'reveal' | 'opendir'
   */
  function isRemoteMode() {
    return state.appMode === 'lan' || state.appMode === 'mobile';
  }

  async function launchAction(action, targetPath) {
    if (isRemoteMode()) {
      showToast('局域网/手机模式下仅支持网页播放，不支持调用本地播放器或打开目录', true);
      return;
    }
    const msgs = {
      play: '已请求外部播放器打开',
      reveal: '已请求在文件管理器中定位',
      opendir: '已请求打开真实目录',
    };
    const msg = msgs[action] || '已请求打开';
    if (state.persistMode === 'server') {
      try {
        await libRequest('/api/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, path: targetPath }),
        });
        showToast(msg);
      } catch (e) {
        showToast(e.message || '打开失败', true);
      }
      return;
    }
    const uri = action === 'play' ? playUri(targetPath)
      : action === 'reveal' ? revealUri(targetPath)
        : openDirUri(targetPath);
    launchProtocol(uri, msg);
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (_) {}
    ta.remove();
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
    } else {
      fallbackCopy(text);
    }
  }

  function thumbUrl(rel) {
    if (!rel) return null;
    return 'video_cache/' + rel;
  }

  const PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180"><rect width="100%" height="100%" fill="#1a1d24"/><text x="50%" y="50%" fill="#5a6172" font-size="16" text-anchor="middle" dominant-baseline="middle">无缩略图</text></svg>'
  );

  function playUri(fullPath) { return 'openvideo://play?path=' + encodeURIComponent(fullPath); }
  function revealUri(fullPath) { return 'openvideo://reveal?path=' + encodeURIComponent(fullPath); }
  function openDirUri(dirPath) { return 'openvideo://opendir?path=' + encodeURIComponent(dirPath); }
  function fileUri(fullPath) {
    const p = fullPath.startsWith('/') ? fullPath : '/' + fullPath;
    return 'file://' + encodeURI(p);
  }

  function cssEscape(s) { return String(s).replace(/["\\]/g, '\\$&'); }

  function tierClass(tier) {
    return 'tier-' + ({ '4K': '4k', '2K': '2k', '1080P': '1080', '720P': '720', '标清': 'sd', '未知': 'unknown' }[tier] || 'unknown');
  }

  // ---------------- 用户数据存取 ----------------
  function getUD(hash) {
    let u = state.userdata.byHash[hash];
    if (!u) {
      u = LVMCore.defaultEntry();
      state.userdata.byHash[hash] = u;
    }
    return u;
  }

  let saveTimer = null;
  // 全量保存（POST）：仅用于导入等整体合并场景；日常编辑走增量 PATCH（schedulePatch）
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(persistUserData, 400);
  }

  async function persistUserData() {
    LVMCore.compactUD(state.userdata);
    if (state.persistMode === 'server') {
      try {
        const res = await fetch('/api/userdata', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(state.userdata),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
      } catch (e) {
        showToast('保存到服务失败，已回退到本地存储: ' + e.message, true);
        state.persistMode = 'local';
        updatePersistBadge();
        try { localStorage.setItem(USERDATA_LS_KEY, JSON.stringify(state.userdata)); } catch (_) {}
      }
    } else {
      try {
        localStorage.setItem(USERDATA_LS_KEY, JSON.stringify(state.userdata));
      } catch (e) {
        showToast('本地存储失败: ' + e.message, true);
      }
    }
  }

  // ---------------- 增量 PATCH 持久化（T3.1） ----------------
  /**
   * 仅提交受影响哈希的增量补丁：{ byHashPatch: { <hash>: 条目|null }, quickTags? }。
   * 被 compactUD 判据认定为空的条目：本地清理后以 null 提交，服务端同步删除。
   * server 模式 PATCH 失败时自动回退 localStorage（persistMode='local' + 徽标 + toast）。
   */
  async function patchUserData(hashes, extraPatch) {
    const byHashPatch = {};
    for (const h of hashes) {
      const u = state.userdata.byHash[h];
      if (!u || LVMCore.isEmptyEntry(u)) {
        delete state.userdata.byHash[h]; // 本地清理空条目
        byHashPatch[h] = null;           // 服务端同步删除
      } else {
        byHashPatch[h] = u;
      }
    }
    const payload = { byHashPatch };
    if (extraPatch && Object.prototype.hasOwnProperty.call(extraPatch, 'quickTags')) {
      payload.quickTags = extraPatch.quickTags;
    }
    if (state.persistMode === 'server') {
      try {
        const res = await fetch('/api/userdata', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return;
      } catch (e) {
        showToast('增量保存到服务失败，已回退到本地存储: ' + e.message, true);
        state.persistMode = 'local';
        updatePersistBadge();
      }
    }
    try {
      localStorage.setItem(USERDATA_LS_KEY, JSON.stringify(state.userdata));
    } catch (e) {
      showToast('本地存储失败: ' + e.message, true);
    }
  }

  // 400ms 防抖合并：同一窗口内多次编辑只发一次 PATCH
  let patchTimer = null;
  const pendingPatchHashes = new Set();
  let pendingQuickTags = false;
  function schedulePatch(hashes, withQuickTags) {
    for (const h of (Array.isArray(hashes) ? hashes : [hashes])) {
      if (h) pendingPatchHashes.add(h);
    }
    if (withQuickTags) pendingQuickTags = true;
    clearTimeout(patchTimer);
    patchTimer = setTimeout(() => {
      const hs = Array.from(pendingPatchHashes);
      pendingPatchHashes.clear();
      const qt = pendingQuickTags;
      pendingQuickTags = false;
      if (!hs.length && !qt) return;
      patchUserData(hs, qt ? { quickTags: state.userdata.quickTags.slice() } : undefined);
    }, 400);
  }

  async function loadUserData() {
    if (isHttp) {
      try {
        const res = await fetch('/api/userdata', { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          if (data && typeof data.byHash === 'object') {
            state.userdata = LVMCore.normalizeUD(data);
            state.persistMode = 'server';
            return;
          }
        }
      } catch (e) { /* 落到 local */ }
    }
    state.persistMode = 'local';
    try {
      const raw = localStorage.getItem(USERDATA_LS_KEY);
      if (raw) state.userdata = LVMCore.normalizeUD(JSON.parse(raw));
    } catch (e) { /* ignore */ }
  }

  function updatePersistBadge() {
    if (state.persistMode === 'server') {
      el.persistBadge.textContent = '● 已连接本地服务（自动保存到磁盘）';
      el.persistBadge.classList.add('live');
      if (el.settingsPersistInfo) {
        el.settingsPersistInfo.textContent = '当前模式：本地服务模式（改动实时增量写入 video_cache/userdata.json）';
      }
    } else {
      el.persistBadge.textContent = '○ 本地浏览器存储（file://）';
      el.persistBadge.classList.remove('live');
      if (el.settingsPersistInfo) {
        el.settingsPersistInfo.textContent = '当前模式：file:// 纯静态模式（数据暂存于浏览器 localStorage，建议定期导出 JSON 备份）';
      }
    }
  }

  /** 仅汇总当前索引库中真实存在视频的标签，避免已删除/历史失效数据的空标签占屏。 */
  function allTags() {
    const set = new Set();
    for (const [h, u] of Object.entries(state.userdata.byHash)) {
      if (!state.byHash.has(h)) continue;
      for (const t of (u.tags || [])) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  }

  /** 仅汇总当前索引库中真实存在视频的自定义分组及数量，避免历史失效数据残留。 */
  function allGroups() {
    const counts = new Map();
    for (const [h, u] of Object.entries(state.userdata.byHash)) {
      if (!state.byHash.has(h)) continue;
      for (const g of (u.groups || [])) {
        counts.set(g, (counts.get(g) || 0) + 1);
      }
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  }

  // ---------------- 索引加载（T2.1：file:// 离线直开） ----------------
  function adoptIndex(data) {
    const videos = Array.isArray(data && data.videos) ? data.videos : [];
    for (const v of videos) {
      v.dirPath = String(v.dirPath == null ? '' : v.dirPath).replace(/\\/g, '/');
      if (!v.dirPath) v.dirPath = '（未知目录）';
      if (!Array.isArray(v.duplicates)) v.duplicates = [];
    }
    state.videos = videos;
    state.byHash = new Map(videos.map((v) => [v.hash, v]));
  }

  async function loadIndex() {
    const embedded = (typeof window !== 'undefined' && window.__LVM_INDEX__) ? window.__LVM_INDEX__ : null;
    if (!isHttp && embedded) {
      adoptIndex(embedded);
      return;
    }
    try {
      const res = await fetch('video_cache/index.json', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      adoptIndex(await res.json());
    } catch (e) {
      if (embedded) { adoptIndex(embedded); return; }
      throw e;
    }
  }

  // ---------------- 筛选 / 排序 / 分组 ----------------
  function currentList() {
    const f = state.filters;
    const filtered = LVMCore.filterVideos(state.videos, state.userdata.byHash, {
      dir: f.dir,
      includeSubdirs: f.includeSubdirs,
      search: f.search,
      tiers: f.tiers,
      orientation: f.orientation,
      durationBucket: f.durationBucket,
      sizeMin: f.sizeMin,
      sizeMax: f.sizeMax,
      status: f.status,
      tagSel: f.tagSel,
      groupSel: f.groupSel,
      activeTags: f.activeTags,
    });
    return LVMCore.sortVideos(filtered, state.userdata.byHash, f.sort, f.sortDir);
  }

  function groupList(list) {
    const by = state.filters.groupBy;
    if (by === 'none') return [{ title: null, items: list }];
    const map = new Map();
    const addTo = (key, item) => {
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(item);
    };
    for (const v of list) {
      const ud = state.userdata.byHash[v.hash];
      if (by === 'dir') {
        addTo(v.dirPath || '未知目录', v);
      } else if (by === 'group') {
        const gs = (ud && ud.groups) || [];
        if (!gs.length) addTo('（未分组）', v);
        else gs.forEach((g) => addTo(g, v));
      } else if (by === 'tag') {
        const ts = (ud && ud.tags) || [];
        if (!ts.length) addTo('（无标签）', v);
        else ts.forEach((t) => addTo(t, v));
      }
    }
    const groups = Array.from(map.entries()).map(([title, items]) => ({ title, items }));
    groups.sort((a, b) => String(a.title).localeCompare(String(b.title), 'zh-Hans-CN'));
    return groups;
  }

  // ---------------- 目录树侧边栏（T2.2） ----------------
  function selectDir(path) {
    state.filters.dir = path || '';
    // 展开选中目录的所有祖先
    const crumbs = LVMCore.getBreadcrumbs(state.filters.dir);
    for (const c of crumbs) if (c.path) state.expandedDirs.add(c.path);
    renderDirTree();
    renderBreadcrumb();
    updateScopeBar();
    render();
    if (isMobile()) closeDrawer();
  }

  function renderBreadcrumb() {
    const crumbs = LVMCore.getBreadcrumbs(state.filters.dir);
    el.breadcrumb.innerHTML = '';
    crumbs.forEach((c, i) => {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'crumb-sep';
        sep.textContent = '›';
        el.breadcrumb.appendChild(sep);
      }
      const b = document.createElement('button');
      b.className = 'crumb' + (i === crumbs.length - 1 ? ' current' : '');
      b.textContent = c.name;
      b.title = c.path || '全部目录';
      b.addEventListener('click', () => selectDir(c.path));
      el.breadcrumb.appendChild(b);
    });
  }

  function updateScopeBar() {
    el.openDirBtn.disabled = !state.filters.dir;
    el.includeSubdirs.checked = state.filters.includeSubdirs;
    el.dirAllBtn.classList.toggle('active', !state.filters.dir);
  }

  function renderDirTree() {
    const tree = state.dirTree;
    if (!tree) return;
    el.dirAllStats.textContent = `${tree.totalCount}部 · ${formatSize(tree.totalSize)}`;
    el.dirTreeRoot.innerHTML = '';
    const kw = state.dirKeyword.trim().toLowerCase();

    const selfMatch = (n) => n.name.toLowerCase().includes(kw) || n.path.toLowerCase().includes(kw);
    const subtreeMatch = (n) => selfMatch(n) || n.children.some(subtreeMatch);

    const renderNode = (n, depth, container) => {
      if (kw && !subtreeMatch(n)) return;
      const node = document.createElement('div');
      node.className = 'tree-node';

      const row = document.createElement('div');
      row.className = 'tree-row' + (state.filters.dir === n.path ? ' active' : '');
      row.style.paddingLeft = (6 + depth * 14) + 'px';
      row.title = n.path;
      // 整行可点击：若当前行已选中且有子目录（未搜索过滤），再次点击切换展开/收起；否则选中并展开
      row.addEventListener('click', () => {
        if (state.filters.dir === n.path && n.children.length > 0 && !kw) {
          if (state.expandedDirs.has(n.path)) state.expandedDirs.delete(n.path);
          else state.expandedDirs.add(n.path);
          renderDirTree();
          return;
        }
        selectDir(n.path);
      });

      const hasChildren = n.children.length > 0;
      const expanded = kw ? true : state.expandedDirs.has(n.path);
      const caret = document.createElement('button');
      caret.className = 'tree-caret' + (hasChildren ? '' : ' leaf');
      caret.textContent = hasChildren ? (expanded ? '▾' : '▸') : '·';
      caret.title = expanded ? '折叠' : '展开';
      if (hasChildren) {
        caret.addEventListener('click', (e) => {
          e.stopPropagation();
          if (state.expandedDirs.has(n.path)) state.expandedDirs.delete(n.path);
          else state.expandedDirs.add(n.path);
          renderDirTree();
        });
      }
      row.appendChild(caret);

      const name = document.createElement('span');
      name.className = 'tree-name';
      name.textContent = n.name;
      row.appendChild(name);

      const stats = document.createElement('span');
      stats.className = 'tree-stats';
      stats.textContent = `${n.count}部 · ${formatSize(n.totalSize)}`;
      row.appendChild(stats);

      node.appendChild(row);

      if (hasChildren && expanded) {
        const kids = document.createElement('div');
        kids.className = 'tree-children';
        for (const ch of n.children) renderNode(ch, depth + 1, kids);
        node.appendChild(kids);
      }
      container.appendChild(node);
    };

    for (const r of tree.roots) renderNode(r, 0, el.dirTreeRoot);
    updateScopeBar();
  }

  function isMobile() {
    return state.appMode === 'mobile' || window.matchMedia('(max-width: 960px)').matches;
  }
  function openDrawer() {
    document.body.classList.add('drawer-open');
    el.sidebarBackdrop.hidden = false;
  }
  function closeDrawer() {
    document.body.classList.remove('drawer-open');
    el.sidebarBackdrop.hidden = true;
  }

  // ---------------- 懒加载 / 分页（T2.5） ----------------
  let io = null; // 图片懒加载
  function setupObserver() {
    if (io) io.disconnect();
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          const img = entry.target;
          if (img.dataset.src) {
            img.src = img.dataset.src;
            img.removeAttribute('data-src');
          }
          io.unobserve(img);
        }
      }
    }, { rootMargin: '300px' });
  }

  function syncSortUI() {
    el.sort.value = state.filters.sort;
    el.sortDir.dataset.dir = state.filters.sortDir;
    el.sortDir.textContent = state.filters.sortDir === 'asc' ? '↑' : '↓';
    const arrow = state.filters.sortDir === 'asc' ? '↑' : '↓';
    el.mainSortBar.querySelectorAll('.main-sort-btn').forEach((btn) => {
      const active = btn.dataset.sort === state.filters.sort;
      btn.classList.toggle('active', active);
      const sp = btn.querySelector('.sort-arrow');
      if (sp) sp.textContent = active ? arrow : '';
    });
  }

  function goToPage(page, scrollTop = true) {
    state.page = Math.max(1, Math.floor(Number(page) || 1));
    render({ resetPage: false });
    if (scrollTop && el.mainControls) {
      const hdr = document.querySelector('.app-header');
      const offset = (hdr ? hdr.offsetHeight : 0) + 8;
      const top = el.mainControls.getBoundingClientRect().top + window.scrollY - offset;
      window.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }
  }

  function renderPagination(pg) {
    el.pageNav.innerHTML = '';
    if (!pg.totalItems) {
      el.paginationBar.hidden = true;
      return;
    }
    el.paginationBar.hidden = false;

    const mkBtn = (label, target, disabled, active, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'page-btn' + (active ? ' active' : '');
      b.textContent = label;
      b.disabled = Boolean(disabled);
      if (title) b.title = title;
      if (!disabled && !active) b.addEventListener('click', () => goToPage(target));
      return b;
    };

    el.pageNav.appendChild(mkBtn('首页', 1, pg.currentPage <= 1, false, '第 1 页'));
    el.pageNav.appendChild(mkBtn('上一页', pg.currentPage - 1, pg.currentPage <= 1, false));

    for (const item of LVMCore.getPageNumbers(pg.currentPage, pg.totalPages)) {
      if (item === '...') {
        const span = document.createElement('span');
        span.className = 'page-ellipsis';
        span.textContent = '…';
        el.pageNav.appendChild(span);
      } else {
        el.pageNav.appendChild(mkBtn(String(item), item, false, item === pg.currentPage));
      }
    }

    el.pageNav.appendChild(mkBtn('下一页', pg.currentPage + 1, pg.currentPage >= pg.totalPages, false));
    el.pageNav.appendChild(mkBtn('末页', pg.totalPages, pg.currentPage >= pg.totalPages, false, `第 ${pg.totalPages} 页`));

    el.pageJumpInput.max = String(pg.totalPages);
    el.pageJumpInput.value = String(pg.currentPage);
  }

  // ---------------- 渲染 ----------------
  function render(opts) {
    const resetPage = !opts || opts.resetPage !== false;
    stopInlineVideo();
    if (resetPage) state.page = 1;

    const list = currentList();
    state.lastFiltered = list;
    renderGroupFilter();
    populateGroupOptions();
    renderTagFilter();
    populateTagOptions();
    renderDirTree();
    renderBreadcrumb();
    syncSortUI();
    updateClearFiltersBtn();

    const st = LVMCore.statsOf(list);
    el.stats.textContent = `当前 ${st.count} / 总 ${state.videos.length} 部 · 当前合计 ${(st.totalBytes / LVMCore.GB).toFixed(2)} GB`;

    const pg = LVMCore.paginate(list.length, state.page, state.pageSize);
    state.page = pg.currentPage;
    el.pageRangeInfo.textContent = list.length
      ? `第 ${pg.startIndex + 1}-${pg.endIndex} 部 · 共 ${pg.totalPages} 页`
      : '共 0 部';

    el.grid.innerHTML = '';

    if (!list.length) {
      el.empty.hidden = false;
      el.emptyMsg.textContent = state.videos.length ? '没有匹配的视频。' : '索引为空，请点击右上角「⚙ 设置 → 媒体库与扫描」添加视频文件夹。';
      el.paginationBar.hidden = true;
      updateSelectionUI();
      return;
    }
    el.empty.hidden = true;

    const pageSlice = list.slice(pg.startIndex, pg.endIndex);
    const groups = groupList(pageSlice);
    const frag = document.createDocumentFragment();
    for (const g of groups) {
      if (g.title != null) {
        const h = document.createElement('div');
        h.className = 'group-title';
        h.textContent = `${g.title}  ·  ${g.items.length}`;
        frag.appendChild(h);
      }
      const sub = document.createElement('div');
      sub.className = 'grid';
      for (const v of g.items) sub.appendChild(makeCard(v));
      frag.appendChild(sub);
    }
    el.grid.appendChild(frag);
    renderPagination(pg);
    updateSelectionUI();
  }

  // ---------------- 卡片内小窗直接播放 ----------------
  let inlinePlayback = null;

  function stopInlineVideo() {
    if (!inlinePlayback) return;
    const { card, video, closeBtn, errBox } = inlinePlayback;
    inlinePlayback = null;
    try { video.pause(); } catch (_) { /* ignore */ }
    video.removeAttribute('src');
    video.load();
    if (video.parentNode) video.parentNode.removeChild(video);
    if (closeBtn && closeBtn.parentNode) closeBtn.parentNode.removeChild(closeBtn);
    if (errBox && errBox.parentNode) errBox.parentNode.removeChild(errBox);
    if (card) card.classList.remove('is-playing');
  }

  function startInlinePlay(card, wrap, v) {
    if (state.persistMode !== 'server') {
      showToast('小窗直接播放需要本地服务模式，请通过 start.cmd 启动', true);
      return;
    }
    if (inlinePlayback && inlinePlayback.hash === v.hash && inlinePlayback.card === card) {
      stopInlineVideo();
      return;
    }
    stopInlineVideo();
    recordPlay(v, { skipRefreshCard: true });
    card.classList.add('is-playing');

    const video = document.createElement('video');
    video.className = 'card-inline-video';
    video.controls = true;
    video.autoplay = true;
    video.playsInline = true;
    video.preload = 'metadata';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'inline-close-btn';
    closeBtn.title = '关闭小窗播放';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      stopInlineVideo();
    });

    const errBox = document.createElement('div');
    errBox.className = 'inline-video-error';
    errBox.hidden = true;
    errBox.addEventListener('click', (e) => e.stopPropagation());
    const errText = document.createElement('span');
    errText.textContent = '不支持该视频编码';
    const fbBtn = document.createElement('button');
    fbBtn.type = 'button';
    fbBtn.className = 'inline-fallback-btn local-only';
    fbBtn.textContent = '🖥 外部播放器';
    fbBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      stopInlineVideo();
      doPlay(v);
    });
    errBox.appendChild(errText);
    errBox.appendChild(fbBtn);

    ['click', 'dblclick', 'mousedown'].forEach((ev) => {
      video.addEventListener(ev, (e) => e.stopPropagation());
    });
    video.addEventListener('error', () => {
      if (!video.getAttribute('src')) return;
      const err = video.error;
      if (err && err.code === 1) return;
      if (err && err.code === 2 && video.readyState >= 1) return;
      errBox.hidden = false;
    });

    inlinePlayback = { hash: v.hash, card, wrap, video, closeBtn, errBox };
    wrap.appendChild(video);
    wrap.appendChild(errBox);
    wrap.appendChild(closeBtn);
    video.src = '/api/stream?hash=' + encodeURIComponent(v.hash);
    video.play().catch(() => {});
  }

  // ---------------- 卡片（T2.4） ----------------
  function framesOf(v) {
    if (Array.isArray(v.thumbnails) && v.thumbnails.length) return v.thumbnails;
    return v.thumbnail ? [v.thumbnail] : [];
  }

  function coverIndexOf(ud, frames) {
    if (ud && typeof ud.coverIndex === 'number' && isFinite(ud.coverIndex) &&
      ud.coverIndex >= 0 && ud.coverIndex < frames.length) return ud.coverIndex;
    return 0;
  }

  /** 统一播放计数：playCount +1、lastPlayedAt 更新，即时刷新元数据与卡片（网页播放/外部播放共用）。 */
  function recordPlay(v, opts) {
    const ud = getUD(v.hash);
    ud.playCount = (ud.playCount || 0) + 1;
    ud.lastPlayedAt = new Date().toISOString();
    schedulePatch(v.hash);
    if (state.currentHash === v.hash && !el.modal.hidden) renderMetaList();
    if (!opts || !opts.skipRefreshCard) refreshCard(v.hash);
  }

  function doPlay(v) {
    if (isRemoteMode()) {
      if (v) { openModal(v.hash); startWebPlay(); }
      return;
    }
    stopInlineVideo();
    recordPlay(v);
    launchAction('play', v.fullPath);
  }

  function addBadges(wrap, v, ud) {
    const tier = LVMCore.getResolutionTier(v.width, v.height);
    const orient = LVMCore.getOrientation(v.width, v.height);
    const tl = document.createElement('span');
    tl.className = 'badge-tl ' + tierClass(tier);
    tl.textContent = tier + (orient === '竖屏' ? '·竖' : '');
    if (Array.isArray(v.duplicates) && v.duplicates.length > 0) {
      const dup = document.createElement('span');
      dup.className = 'dup-badge';
      dup.textContent = '×' + (v.duplicates.length + 1);
      dup.title = `存在 ${v.duplicates.length} 个重复文件`;
      tl.appendChild(dup);
    }
    wrap.appendChild(tl);

    const bl = document.createElement('span');
    bl.className = 'badge-bl';
    bl.textContent = `${formatSize(v.sizeBytes)} · ${(v.videoCodec || '?').toUpperCase()}`;
    wrap.appendChild(bl);

    const br = document.createElement('span');
    br.className = 'badge-br';
    br.textContent = formatDuration(v.durationSec);
    wrap.appendChild(br);

    if (ud && ud.favorite) {
      const fav = document.createElement('span');
      fav.className = 'fav-badge';
      fav.textContent = '★';
      wrap.appendChild(fav);
    }
  }

  function addActions(card, v, ud, wrap) {
    const bar = document.createElement('div');
    bar.className = 'card-actions';

    // 卡片小窗直接播放（不弹出大弹窗）
    const inlinePlay = document.createElement('button');
    inlinePlay.type = 'button';
    inlinePlay.className = 'act-btn act-inline-play';
    inlinePlay.title = '在此小窗直接播放';
    inlinePlay.textContent = '⏯';
    inlinePlay.addEventListener('click', (e) => {
      e.stopPropagation();
      startInlinePlay(card, wrap, v);
    });
    bar.appendChild(inlinePlay);

    // 网页新标签页弹出播放
    const webPopup = document.createElement('button');
    webPopup.type = 'button';
    webPopup.className = 'act-btn act-webplay';
    webPopup.title = '网页新页面播放';
    webPopup.textContent = '🌐';
    webPopup.addEventListener('click', (e) => {
      e.stopPropagation();
      if (state.persistMode !== 'server') {
        showToast('网页新页面播放需要本地服务模式，请通过 start.cmd 启动', true);
        return;
      }
      recordPlay(v);
      const modeParam = state.appMode !== 'local' ? '&mode=' + encodeURIComponent(state.appMode) : '';
      window.open('player.html?hash=' + encodeURIComponent(v.hash) + modeParam, '_blank');
    });
    bar.appendChild(webPopup);

    const play = document.createElement('button');
    play.className = 'act-btn local-only';
    play.title = '外部播放器打开';
    play.textContent = '▶';
    play.addEventListener('click', (e) => { e.stopPropagation(); doPlay(v); });
    bar.appendChild(play);

    const reveal = document.createElement('button');
    reveal.className = 'act-btn local-only';
    reveal.title = '定位文件';
    reveal.textContent = '📁';
    reveal.addEventListener('click', (e) => {
      e.stopPropagation();
      launchAction('reveal', v.fullPath);
    });
    bar.appendChild(reveal);

    const fav = document.createElement('button');
    fav.className = 'act-btn act-fav' + (ud && ud.favorite ? ' on' : '');
    fav.title = '收藏切换';
    fav.textContent = ud && ud.favorite ? '★' : '☆';
    fav.addEventListener('click', (e) => {
      e.stopPropagation();
      const u = getUD(v.hash);
      u.favorite = !u.favorite;
      schedulePatch(v.hash);
      refreshCard(v.hash);
    });
    bar.appendChild(fav);

    const sel = document.createElement('label');
    sel.className = 'act-select';
    sel.title = '多选（Shift+点击 按当前结果区间连选）';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'card-select';
    cb.checked = state.selectedHashes.has(v.hash);
    cb.addEventListener('click', (e) => {
      e.stopPropagation();
      const on = cb.checked;
      if (e.shiftKey && state.lastSelectedHash && state.lastSelectedHash !== v.hash) {
        // Shift 连选：按当前筛选结果 lastFiltered 中 锚点→当前项 的区间同步勾选态
        const list = state.lastFiltered;
        const a = list.findIndex((x) => x.hash === state.lastSelectedHash);
        const b = list.findIndex((x) => x.hash === v.hash);
        if (a >= 0 && b >= 0) {
          const lo = Math.min(a, b);
          const hi = Math.max(a, b);
          for (let i = lo; i <= hi; i++) {
            if (on) state.selectedHashes.add(list[i].hash);
            else state.selectedHashes.delete(list[i].hash);
          }
        } else if (on) state.selectedHashes.add(v.hash);
        else state.selectedHashes.delete(v.hash);
      } else if (on) state.selectedHashes.add(v.hash);
      else state.selectedHashes.delete(v.hash);
      state.lastSelectedHash = v.hash;
      updateSelectionUI();
    });
    sel.appendChild(cb);
    bar.appendChild(sel);

    card.appendChild(bar);
  }

  function makeCard(v) {
    const ud = state.userdata.byHash[v.hash];
    const mode = state.viewMode;
    const frames = framesOf(v);
    const coverIdx = coverIndexOf(ud, frames);
    const card = document.createElement('div');
    card.className = 'card' + (mode === 'list' ? ' list-card' : '') +
      (state.selectedHashes.has(v.hash) ? ' selected' : '');
    card.dataset.hash = v.hash;

    const wrap = document.createElement('div');
    wrap.className = 'thumb-wrap';

    const makeImg = (rel, alt) => {
      const img = document.createElement('img');
      const url = thumbUrl(rel);
      if (url) {
        img.dataset.src = url;
        img.src = PLACEHOLDER;
        if (io) io.observe(img);
      } else {
        img.src = PLACEHOLDER;
        img.classList.add('placeholder');
      }
      img.alt = alt || v.fileName;
      return img;
    };

    let dots = null;
    if (mode === 'quad') {
      // 2×2 四格平铺：静态展示 4 个时间点
      const quad = document.createElement('div');
      quad.className = 'quad-grid';
      const idxs = LVMCore.getQuadFrameIndices(frames.length);
      if (!idxs.length) {
        quad.appendChild(makeImg(null, v.fileName));
      } else {
        for (const i of idxs) quad.appendChild(makeImg(frames[i], `${v.fileName} 第${i + 1}帧`));
      }
      wrap.appendChild(quad);
      wrap.classList.add('quad-wrap');
      wrap.addEventListener('click', () => openModal(v.hash));
    } else if (mode === 'nine') {
      // 3×3 九格平铺：静态展示 9 个时间点
      const nine = document.createElement('div');
      nine.className = 'nine-grid';
      const idxs = LVMCore.getNineFrameIndices(frames.length);
      if (!idxs.length) {
        nine.appendChild(makeImg(null, v.fileName));
      } else {
        for (const i of idxs) nine.appendChild(makeImg(frames[i], `${v.fileName} 第${i + 1}帧`));
      }
      wrap.appendChild(nine);
      wrap.classList.add('quad-wrap');
      wrap.addEventListener('click', () => openModal(v.hash));
    } else if (mode === 'list') {
      wrap.classList.add('list-thumb');
      const img = makeImg(frames[coverIdx], v.fileName);
      wrap.appendChild(img);
      wrap.addEventListener('click', () => openModal(v.hash));
    } else {
      // grid：单图 + 水平刮擦预览（监听整个 card 顶部缩略区，滑过右侧悬浮按钮也能直达最后一帧）
      const img = makeImg(frames[coverIdx], v.fileName);
      wrap.appendChild(img);
      const scrubBar = document.createElement('div');
      scrubBar.className = 'scrub-bar';
      wrap.appendChild(scrubBar);

      const setDots = (i) => {
        if (!dots) return;
        const spans = dots.children;
        for (let k = 0; k < spans.length; k++) spans[k].classList.toggle('active', k === i);
      };

      if (frames.length > 1) {
        card.addEventListener('mousemove', (e) => {
          if (card.classList.contains('is-playing')) return;
          const rect = wrap.getBoundingClientRect();
          if (!rect.width || e.clientY < rect.top || e.clientY > rect.bottom) {
            scrubBar.classList.remove('on');
            return;
          }
          const rawRatio = (e.clientX - rect.left) / rect.width;
          // 留出左右各约 3%~5% 容差，保证从左滑到最右（或划过右侧按钮）稳定触发第 1 帧至最后一帧
          const adj = Math.max(0, Math.min(1, (rawRatio - 0.02) / 0.90));
          const idx = LVMCore.getScrubFrameIndex(adj, frames.length);
          const url = thumbUrl(frames[idx]);
          if (url) img.src = url;
          scrubBar.style.width = (adj * 100).toFixed(1) + '%';
          scrubBar.classList.add('on');
          setDots(idx);
        });
        card.addEventListener('mouseleave', () => {
          if (card.classList.contains('is-playing')) return;
          const url = thumbUrl(frames[coverIdx]);
          if (url) img.src = url;
          scrubBar.classList.remove('on');
          scrubBar.style.width = '0%';
          setDots(coverIdx);
        });
      }
      img.addEventListener('click', () => openModal(v.hash));
    }

    addBadges(wrap, v, ud);
    card.appendChild(wrap);

    // 卡片主体信息
    const body = document.createElement('div');
    body.className = 'card-body';

    if (mode === 'grid' && frames.length > 1) {
      dots = document.createElement('div');
      dots.className = 'card-dots';
      frames.forEach((_, i) => {
        const b = document.createElement('button');
        b.title = `第 ${i + 1} 帧`;
        if (i === coverIdx) b.classList.add('active');
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const img = wrap.querySelector('img');
          const url = thumbUrl(frames[i]);
          if (img && url) img.src = url;
          const spans = dots.children;
          for (let k = 0; k < spans.length; k++) spans[k].classList.toggle('active', k === i);
        });
        dots.appendChild(b);
      });
      body.appendChild(dots);
    }

    const title = (ud && ud.title) || v.fileName;
    const name = document.createElement('div');
    name.className = 'card-name';
    name.textContent = title;
    name.title = title;
    name.addEventListener('click', () => openModal(v.hash));
    body.appendChild(name);

    if (ud && ud.title) {
      const orig = document.createElement('div');
      orig.className = 'card-sub';
      orig.textContent = v.fileName;
      orig.title = v.fileName;
      body.appendChild(orig);
    }

    const dirLine = document.createElement('div');
    dirLine.className = 'card-dir';
    dirLine.textContent = v.dirPath || '';
    dirLine.title = v.dirPath || '';
    body.appendChild(dirLine);

    if (mode === 'list') {
      const meta = document.createElement('div');
      meta.className = 'list-meta';
      const tier = LVMCore.getResolutionTier(v.width, v.height);
      const orient = LVMCore.getOrientation(v.width, v.height);
      meta.textContent = `${tier}${orient === '竖屏' ? '·竖' : ''} · ${formatSize(v.sizeBytes)} · ${formatDuration(v.durationSec)}` +
        (ud && ud.rating ? ` · ★${ud.rating}` : '') +
        (ud && ud.playCount ? ` · 播${ud.playCount}` : '');
      body.appendChild(meta);
    }

    if (ud && ((ud.groups && ud.groups.length) || (ud.tags && ud.tags.length))) {
      const tagBox = document.createElement('div');
      tagBox.className = 'card-tags';
      (ud.groups || []).slice(0, 3).forEach((g) => {
        const mg = document.createElement('span');
        mg.className = 'mini-group';
        mg.textContent = `📁 ${g}`;
        mg.title = `分组：${g}`;
        tagBox.appendChild(mg);
      });
      (ud.tags || []).slice(0, 4).forEach((t) => {
        const mt = document.createElement('span');
        mt.className = 'mini-tag';
        mt.textContent = t;
        tagBox.appendChild(mt);
      });
      body.appendChild(tagBox);
    }

    card.appendChild(body);
    addActions(card, v, ud, wrap);
    return card;
  }

  function refreshCard(hash) {
    const card = el.grid.querySelector(`.card[data-hash="${cssEscape(hash)}"]`);
    const v = state.byHash.get(hash);
    if (card && v) card.replaceWith(makeCard(v));
  }

  // ---------------- 批量选择与底部操作栏（T3.1） ----------------
  function updateSelectionUI() {
    const n = state.selectedHashes.size;
    el.selectCount.hidden = n === 0;
    el.selectCount.textContent = n ? `已选 ${n}` : '';
    el.batchBar.hidden = n < 1;
    el.batchCount.textContent = `已选 ${n} 部`;
    el.batchNinePlayBtn.textContent = n ? `⊞ 9格同播 (${n}/9)` : '⊞ 9格同播';
    el.grid.querySelectorAll('.card').forEach((card) => {
      const sel = state.selectedHashes.has(card.dataset.hash);
      card.classList.toggle('selected', sel);
      const cb = card.querySelector('.card-select');
      if (cb) cb.checked = sel;
    });
  }

  function clearSelection() {
    state.selectedHashes.clear();
    state.lastSelectedHash = null;
    updateSelectionUI();
  }

  /** 对已选视频逐条应用 mutator（返回 true 表示有变更），统一增量保存并刷新 */
  function batchMutate(label, mutator) {
    const hashes = Array.from(state.selectedHashes).filter((h) => state.byHash.has(h));
    if (!hashes.length) { showToast('没有已选视频', true); return; }
    let changed = 0;
    for (const h of hashes) {
      if (mutator(getUD(h))) changed++;
    }
    if (!changed) { showToast('无需变更'); return; }
    schedulePatch(hashes);
    render({ resetPage: false }); // 保持当前页（分页上限会自动钳制）
    if (state.currentHash && state.selectedHashes.has(state.currentHash)) refreshModalEditors();
    showToast(`${label}：已更新 ${changed} 部`);
  }

  // ---------------- 分组筛选条 ----------------
  function renderGroupFilter() {
    const groups = allGroups();
    el.groupFilter.innerHTML = '';
    if (!groups.length) return;
    const lbl = document.createElement('span');
    lbl.className = 'filter-row-label';
    lbl.textContent = '分组';
    lbl.title = '点击按自定义分组筛选（再次点击取消）';
    el.groupFilter.appendChild(lbl);
    groups.forEach(({ name, count }) => {
      const chip = document.createElement('span');
      chip.className = 'chip group-chip' + (state.filters.groupSel === name ? ' active' : '');
      chip.textContent = `${name} (${count})`;
      chip.title = `筛选分组「${name}」（再次点击取消）`;
      chip.addEventListener('click', () => {
        state.filters.groupSel = state.filters.groupSel === name ? '' : name;
        render();
      });
      el.groupFilter.appendChild(chip);
    });
  }

  function populateGroupOptions() {
    const sel = el.groupSelect;
    const current = state.filters.groupSel;
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = '全部分组';
    sel.appendChild(all);
    const groups = allGroups();
    if (groups.length) {
      const un = document.createElement('option');
      un.value = '__ungrouped__';
      un.textContent = '（未分组）';
      sel.appendChild(un);
    }
    for (const { name, count } of groups) {
      const op = document.createElement('option');
      op.value = name;
      op.textContent = `${name} (${count})`;
      sel.appendChild(op);
    }
    const valid = current === '__ungrouped__' ? groups.length > 0 : groups.some((g) => g.name === current);
    sel.value = valid ? current : '';
    state.filters.groupSel = sel.value;
  }

  // ---------------- 标签筛选条 ----------------
  function renderTagFilter() {
    const tags = allTags();
    el.tagFilter.innerHTML = '';
    if (!tags.length) return;
    const lbl = document.createElement('span');
    lbl.className = 'filter-row-label';
    lbl.textContent = '标签';
    lbl.title = '点击按标签筛选（支持多选 AND，再次点击取消）';
    el.tagFilter.appendChild(lbl);
    tags.forEach((t) => {
      const chip = document.createElement('span');
      chip.className = 'chip' + (state.filters.activeTags.has(t) ? ' active' : '');
      chip.textContent = t;
      chip.title = `筛选标签「${t}」（支持多选，再次点击取消）`;
      chip.addEventListener('click', () => {
        if (state.filters.activeTags.has(t)) state.filters.activeTags.delete(t);
        else state.filters.activeTags.add(t);
        render();
      });
      el.tagFilter.appendChild(chip);
    });
  }

  function populateTagOptions() {
    const sel = el.tagSelect;
    const current = state.filters.tagSel;
    sel.innerHTML = '';
    const all = document.createElement('option');
    all.value = '';
    all.textContent = '全部标签';
    sel.appendChild(all);
    const tags = allTags();
    for (const t of tags) {
      const op = document.createElement('option');
      op.value = t;
      op.textContent = t;
      sel.appendChild(op);
    }
    sel.value = tags.includes(current) ? current : '';
    state.filters.tagSel = sel.value;
  }

  // ---------------- 视图切换 ----------------
  function setViewMode(mode) {
    state.viewMode = mode;
    try { localStorage.setItem(VIEW_LS_KEY, mode); } catch (_) {}
    el.viewSwitch.querySelectorAll('button[data-view]').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === mode);
    });
    if (el.settingsViewSelect) el.settingsViewSelect.value = mode;
    el.grid.classList.toggle('list-mode', mode === 'list');
    render();
  }

  // ---------------- 详情弹窗 ----------------
  let modalFrames = [];
  let modalFrameIdx = 0;

  // ---------------- 网页内嵌流式播放（GET /api/stream） ----------------
  /** 停止并复位内嵌播放器：暂停/清 src/隐藏 video 与错误条，恢复缩略图与帧导航。 */
  function stopModalVideo() {
    try { el.mVideo.pause(); } catch (_) { /* ignore */ }
    el.mVideo.removeAttribute('src');
    el.mVideo.load();
    el.mVideo.hidden = true;
    el.mVideoError.hidden = true;
    el.mThumb.hidden = false;
    const multi = modalFrames.length > 1;
    el.mPrev.hidden = false;
    el.mNext.hidden = false;
    el.mPrev.style.display = multi ? '' : 'none';
    el.mNext.style.display = multi ? '' : 'none';
  }

  /** 网页播放：隐藏缩略图/帧导航，加载 /api/stream 并自动播放，统一计数。 */
  function startWebPlay() {
    const v = state.byHash.get(state.currentHash);
    if (!v) return;
    if (state.persistMode !== 'server') {
      showToast('静态模式请使用「外部播放器」或通过 start.cmd 启动本地服务', true);
      return;
    }
    el.mThumb.hidden = true;
    el.mPrev.hidden = true;
    el.mNext.hidden = true;
    el.mVideoError.hidden = true;
    el.mVideo.hidden = false;
    el.mVideo.src = '/api/stream?hash=' + encodeURIComponent(v.hash);
    el.mVideo.play().catch(() => { /* 自动播放被拦截时由用户点控件播放 */ });
    recordPlay(v);
  }

  function openModal(hash) {
    const v = state.byHash.get(hash);
    if (!v) return;
    stopInlineVideo();
    stopModalVideo();
    state.currentHash = hash;
    const ud = getUD(hash);

    el.mName.textContent = ud.title || v.fileName;
    modalFrames = framesOf(v);
    modalFrameIdx = coverIndexOf(ud, modalFrames);
    renderModalMedia();
    renderMetaList();
    renderDuplicatesPanel(v);

    el.playBtn.onclick = () => doPlay(v);
    el.revealBtn.onclick = () => launchAction('reveal', v.fullPath);
    el.fileLink.href = fileUri(v.fullPath);
    el.fileLink.onclick = (e) => {
      if (isHttp) {
        e.preventDefault();
        copyText(el.fileLink.href);
        showToast('浏览器禁止从 http 页面直接打开本地文件，已复制 file:// 链接');
      }
    };

    el.titleInput.value = ud.title || '';
    el.noteInput.value = ud.note || '';
    renderRating();
    renderFavToggle();
    renderTagEditor();
    renderGroupEditor();
    renderQuickTags();
    el.quickTagEditor.hidden = true;

    el.modal.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  function renderModalMedia() {
    const url = thumbUrl(modalFrames[modalFrameIdx]);
    el.mThumb.src = url || PLACEHOLDER;
    const multi = modalFrames.length > 1;
    const disp = multi ? '' : 'none';
    el.mPrev.style.display = disp;
    el.mNext.style.display = disp;
    el.gPrev.style.display = disp;
    el.gNext.style.display = disp;
    el.mGrid.innerHTML = '';
    const ud = state.userdata.byHash[state.currentHash];
    const coverEff = coverIndexOf(ud, modalFrames);
    modalFrames.forEach((rel, i) => {
      const cell = document.createElement('div');
      cell.className = 'frame-cell' + (i === coverEff ? ' is-cover' : '');
      const b = document.createElement('button');
      b.className = 'frame-thumb' + (i === modalFrameIdx ? ' active' : '');
      b.title = `第 ${i + 1} 帧（点击设为主图，双击设为封面）`;
      const im = document.createElement('img');
      im.src = thumbUrl(rel) || PLACEHOLDER;
      im.alt = `第 ${i + 1} 帧`;
      b.appendChild(im);
      b.addEventListener('click', () => { stopModalVideo(); modalFrameIdx = i; renderModalMedia(); });
      b.addEventListener('dblclick', () => setCover(i));
      cell.appendChild(b);
      // 每帧快捷"设为封面"按钮（保留双击兼容）
      const cb = document.createElement('button');
      cb.className = 'frame-cover-btn' + (i === coverEff ? ' on' : '');
      cb.textContent = i === coverEff ? '★ 封面' : '设为封面';
      cb.title = i === coverEff ? '当前封面帧' : `将第 ${i + 1} 帧设为封面`;
      cb.addEventListener('click', (e) => { e.stopPropagation(); setCover(i); });
      cell.appendChild(cb);
      el.mGrid.appendChild(cell);
    });
    renderCoverBtn();
  }

  /** 大图下方"设为封面"按钮：显示当前帧是否为封面 */
  function renderCoverBtn() {
    const ud = state.userdata.byHash[state.currentHash];
    const eff = coverIndexOf(ud, modalFrames);
    const isCover = modalFrames.length > 0 && modalFrameIdx === eff;
    el.setCoverBtn.disabled = modalFrames.length === 0;
    el.setCoverBtn.classList.toggle('on', isCover);
    el.setCoverBtn.textContent = isCover
      ? `★ 当前封面（第 ${modalFrameIdx + 1} 帧）`
      : `🖼 设为封面（第 ${modalFrameIdx + 1} 帧）`;
  }

  /** 设置封面：即时刷新弹窗高亮与网格卡片封面，无需关闭弹窗 */
  function setCover(idx) {
    if (!state.currentHash || !modalFrames.length) return;
    const ud = getUD(state.currentHash);
    ud.coverIndex = idx;
    schedulePatch(state.currentHash);
    renderModalMedia();
    refreshCard(state.currentHash);
    showToast(`已将第 ${idx + 1} 帧设为封面`);
  }

  /** 元数据列表（含播放次数/最近播放，播放后即时刷新） */
  function renderMetaList() {
    const v = state.byHash.get(state.currentHash);
    if (!v) return;
    const ud = getUD(state.currentHash);
    const dups = Array.isArray(v.duplicates) ? v.duplicates : [];
    const rows = [
      ['格式 / 编码', `${(v.container || '未知')} / ${(v.videoCodec || '未知')}`],
      ['音频编码', v.audioCodec || '未知'],
      ['分辨率', (v.width && v.height) ? `${v.width}×${v.height}（${LVMCore.getResolutionTier(v.width, v.height)} / ${LVMCore.getOrientation(v.width, v.height)}）` : '未知'],
      ['时长', formatDuration(v.durationSec)],
      ['文件大小', formatSize(v.sizeBytes)],
      ['帧率', v.frameRate ? `${v.frameRate} fps` : '未知'],
      ['码率', v.bitrate ? `${(v.bitrate / 1000000).toFixed(2)} Mbps` : '未知'],
      ['所在目录', v.dirPath || '未知'],
      ['完整路径', v.fullPath || '未知'],
      ['创建时间', formatDate(v.createdAt)],
      ['修改时间', formatDate(v.modifiedAt)],
      ['缩略图状态', v.thumbnailStatus || '未知'],
      ['重复文件', dups.length ? `${dups.length} 个（见下方重复文件面板）` : '无'],
      ['播放次数', String(ud.playCount || 0)],
      ['最近播放', formatDate(ud.lastPlayedAt)],
    ];
    el.metaList.innerHTML = '';
    for (const [k, val] of rows) {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = val;
      el.metaList.appendChild(dt);
      el.metaList.appendChild(dd);
    }
  }

  /** 重复文件面板（T3.2）：每条路径提供 定位文件 / 复制路径 */
  function renderDuplicatesPanel(v) {
    const dups = Array.isArray(v.duplicates) ? v.duplicates : [];
    el.duplicatesPanel.hidden = dups.length === 0;
    el.duplicatesList.innerHTML = '';
    dups.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'dup-row';
      const span = document.createElement('span');
      span.className = 'dup-path';
      span.textContent = p;
      span.title = p;
      row.appendChild(span);
      const reveal = document.createElement('button');
      reveal.className = 'btn-ghost dup-btn local-only';
      reveal.textContent = '📁 定位文件';
      reveal.title = '在文件管理器中定位该重复文件';
      reveal.addEventListener('click', () => launchAction('reveal', p));
      row.appendChild(reveal);
      const copy = document.createElement('button');
      copy.className = 'btn-ghost dup-btn';
      copy.textContent = '⧉ 复制路径';
      copy.addEventListener('click', () => { copyText(p); showToast('已复制路径'); });
      row.appendChild(copy);
      el.duplicatesList.appendChild(row);
    });
  }

  /** 批量操作波及当前弹窗视频时，刷新弹窗内编辑器 */
  function refreshModalEditors() {
    if (el.modal.hidden || !state.currentHash) return;
    renderFavToggle();
    renderRating();
    renderTagEditor();
    renderGroupEditor();
    renderQuickTags();
  }

  /** 键盘速刷：在 lastFiltered 中切换上/下一部（弹窗内无刷新切换） */
  function switchModalVideo(delta) {
    stopModalVideo();
    const list = state.lastFiltered;
    if (!list.length) { showToast('当前筛选结果为空', true); return; }
    let idx = list.findIndex((v) => v.hash === state.currentHash);
    if (idx < 0) idx = delta > 0 ? -1 : list.length; // 当前视频不在结果中：从边界进入
    const next = idx + delta;
    if (next < 0) { showToast('已是第一部'); return; }
    if (next >= list.length) { showToast('已是最后一部'); return; }
    openModal(list[next].hash);
  }

  function toggleFavCurrent() {
    if (!state.currentHash) return;
    const ud = getUD(state.currentHash);
    ud.favorite = !ud.favorite;
    schedulePatch(state.currentHash);
    renderFavToggle();
    refreshCard(state.currentHash);
  }

  function renderFavToggle() {
    const ud = getUD(state.currentHash);
    el.favToggle.textContent = ud.favorite ? '★ 已收藏' : '☆ 收藏';
    el.favToggle.classList.toggle('on', ud.favorite);
  }

  function renderRating() {
    const ud = getUD(state.currentHash);
    el.ratingStars.innerHTML = '';
    for (let i = 1; i <= 5; i++) {
      const b = document.createElement('button');
      b.className = 'star' + (i <= (ud.rating || 0) ? ' on' : '');
      b.textContent = '★';
      b.title = `${i} 星（再次点击当前星级取消）`;
      b.addEventListener('click', () => {
        const u = getUD(state.currentHash);
        u.rating = (u.rating === i) ? 0 : i;
        schedulePatch(state.currentHash);
        renderRating();
        refreshCard(state.currentHash);
      });
      el.ratingStars.appendChild(b);
    }
  }

  function renderTagEditor() {
    const ud = getUD(state.currentHash);
    el.tagEditor.innerHTML = '';
    ud.tags.forEach((t) => {
      el.tagEditor.appendChild(makeEditableTag(t, () => {
        ud.tags = ud.tags.filter((x) => x !== t);
        schedulePatch(state.currentHash);
        renderTagEditor();
        refreshCard(state.currentHash);
        renderTagFilter();
      }));
    });
  }

  function renderGroupEditor() {
    const ud = getUD(state.currentHash);
    el.groupEditor.innerHTML = '';
    ud.groups.forEach((g) => {
      el.groupEditor.appendChild(makeEditableTag(g, () => {
        ud.groups = ud.groups.filter((x) => x !== g);
        schedulePatch(state.currentHash);
        renderGroupEditor();
        refreshCard(state.currentHash);
        renderGroupFilter();
        populateGroupOptions();
      }));
    });
  }

  function makeEditableTag(text, onRemove) {
    const span = document.createElement('span');
    span.className = 'tag';
    span.appendChild(document.createTextNode(text));
    const btn = document.createElement('button');
    btn.textContent = '×';
    btn.title = '移除';
    btn.addEventListener('click', onRemove);
    span.appendChild(btn);
    return span;
  }

  function renderQuickTags() {
    const qt = state.userdata.quickTags || [];
    const ud = state.currentHash ? state.userdata.byHash[state.currentHash] : null;
    el.quickTagBar.innerHTML = '';
    el.quickTagBar.hidden = !qt.length;
    qt.forEach((t, i) => {
      const chip = document.createElement('span');
      const has = !!(ud && Array.isArray(ud.tags) && ud.tags.includes(t));
      chip.className = 'chip quick-chip' + (has ? ' active' : '');
      chip.textContent = `${i + 1}: ${t}`;
      chip.title = `数字键 ${i + 1}：点击${has ? '移除' : '添加'}该标签；右键从快捷列表移除`;
      chip.addEventListener('click', () => toggleQuickTag(i));
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        state.userdata.quickTags = state.userdata.quickTags.filter((x) => x !== t);
        schedulePatch([], true);
        renderQuickTags();
      });
      el.quickTagBar.appendChild(chip);
    });
  }

  /** 快捷标签一键开关（数字键 1–9 与快捷条点击共用） */
  function toggleQuickTag(idx) {
    const t = (state.userdata.quickTags || [])[idx];
    if (!t) { showToast(`快捷标签 ${idx + 1} 未配置，可点「⚙ 配置快捷标签」设置`); return; }
    if (!state.currentHash) return;
    const ud = getUD(state.currentHash);
    if (ud.tags.includes(t)) ud.tags = ud.tags.filter((x) => x !== t);
    else ud.tags.push(t);
    schedulePatch(state.currentHash);
    renderTagEditor();
    renderQuickTags();
    refreshCard(state.currentHash);
    renderTagFilter();
  }

  function closeModal() {
    stopModalVideo();
    el.modal.hidden = true;
    document.body.style.overflow = '';
    state.currentHash = null;
  }

  // ---------------- 导入 / 导出 ----------------
  function exportUserData() {
    LVMCore.compactUD(state.userdata);
    const blob = new Blob([JSON.stringify(state.userdata, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'userdata.json';
    a.click();
    URL.revokeObjectURL(url);
    showToast('已导出 userdata.json');
  }

  function importUserData(file) {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const data = LVMCore.normalizeUD(JSON.parse(reader.result));
        for (const [h, u] of Object.entries(data.byHash)) {
          state.userdata.byHash[h] = u;
        }
        for (const t of data.quickTags) {
          if (!state.userdata.quickTags.includes(t)) state.userdata.quickTags.push(t);
        }
        scheduleSave();
        render();
        showToast('导入成功');
      } catch (e) {
        showToast('导入失败: ' + e.message, true);
      }
    };
    reader.readAsText(file);
  }

  // ---------------- 体积筛选 ----------------
  const SIZE_PRESETS = {
    all: [null, null],
    gt100: [100, null],
    gt500: [500, null],
    gt2048: [2048, null],
    lt50: [null, 50],
  };

  function syncSizeFromInputs() {
    const mn = parseFloat(el.sizeMinMB.value);
    const mx = parseFloat(el.sizeMaxMB.value);
    state.filters.sizeMin = (isFinite(mn) && mn >= 0) ? mn * LVMCore.MB : null;
    state.filters.sizeMax = (isFinite(mx) && mx >= 0) ? mx * LVMCore.MB : null;
  }

  // ---------------- 媒体库管理（NAS 风格文件夹配置与扫描） ----------------
  let libPollTimer = null;      // 扫描状态轮询定时器（800ms）
  let libPollInFlight = false;  // 防止轮询请求重叠
  let libLastScanState = 'idle';
  let libBusy = false;          // 添加/移除/启动扫描等写操作进行中

  function libOffline() { return state.persistMode !== 'server'; }

  /** /api/libraries* 请求封装：非 2xx 或 ok:false 抛出带中文信息的错误。 */
  async function libRequest(url, options) {
    const res = await fetch(url, options);
    let data = null;
    try { data = await res.json(); } catch (_) { /* 非 JSON 响应 */ }
    if (!res.ok || !data || data.ok === false) {
      const err = new Error((data && data.error) || ('HTTP ' + res.status));
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /** 按离线/扫描中/写操作状态统一启停按钮。 */
  function updateLibButtons() {
    const offline = libOffline();
    const running = libLastScanState === 'running';
    el.libPathInput.disabled = offline;
    el.libTagsInput.disabled = offline;
    el.libPickBtn.disabled = offline || libBusy;
    el.libPlayerInput.disabled = offline;
    el.libSavePlayerBtn.disabled = offline || libBusy;
    el.libClearPlayerBtn.disabled = offline || libBusy;
    el.libAddScanBtn.disabled = offline || running || libBusy;
    el.libAddBtn.disabled = offline || libBusy;
    el.libScanAllBtn.disabled = offline || running || libBusy;
    el.libRefreshBtn.disabled = offline;
    el.libCleanAllOrphansBtn.disabled = offline || running || libBusy;
    el.settingsPruneBtn.disabled = running || libBusy;
    el.settingsCleanThumbsBtn.disabled = offline || running || libBusy;
    [
      el.setHashMode, el.setConcurrency, el.setMinSizeMB, el.setIgnoreHidden,
      el.setExtensions, el.setThumbFrames, el.setThumbWidth, el.setThumbQuality,
    ].forEach((node) => { node.disabled = offline || libBusy; });
    el.saveScanSettingsBtn.disabled = offline || libBusy;
    el.resetScanSettingsBtn.disabled = offline || libBusy;
    el.libList.querySelectorAll('button[data-act="rescan"]').forEach((b) => {
      b.disabled = offline || running || libBusy;
    });
    el.libList.querySelectorAll('button[data-act="remove"]').forEach((b) => {
      b.disabled = offline || libBusy;
    });
    el.libOrphanList.querySelectorAll('button').forEach((b) => {
      b.disabled = offline || running || libBusy;
    });
  }

  function countActiveFilters() {
    const f = state.filters;
    let n = 0;
    if (f.dir) n++;
    if (f.includeSubdirs === false) n++;
    if (f.search.trim()) n++;
    if (f.tiers.size) n += f.tiers.size;
    if (f.orientation !== 'all') n++;
    if (f.durationBucket !== 'all') n++;
    if (f.sizeMin != null || f.sizeMax != null || f.sizePreset !== 'all') n++;
    if (f.status !== 'all') n++;
    if (f.tagSel) n++;
    if (f.groupSel) n++;
    if (f.activeTags.size) n += f.activeTags.size;
    if (f.groupBy !== 'none') n++;
    if (state.dirKeyword.trim()) n++;
    return n;
  }

  function updateClearFiltersBtn() {
    if (!el.clearFiltersBtn) return;
    const n = countActiveFilters();
    el.clearFiltersBtn.disabled = n === 0;
    el.clearFiltersBtn.classList.toggle('active', n > 0);
    el.clearFiltersBtn.textContent = n > 0 ? `✕ 清除筛选 (${n})` : '✕ 清除筛选';
  }

  function clearAllFilters() {
    const f = state.filters;
    f.search = '';
    f.dir = '';
    f.includeSubdirs = true;
    f.tiers.clear();
    f.orientation = 'all';
    f.durationBucket = 'all';
    f.sizePreset = 'all';
    f.sizeMin = null;
    f.sizeMax = null;
    f.status = 'all';
    f.tagSel = '';
    f.groupSel = '';
    f.activeTags.clear();
    f.groupBy = 'none';
    state.dirKeyword = '';

    el.search.value = '';
    el.dirSearch.value = '';
    el.includeSubdirs.checked = true;
    el.orientation.value = 'all';
    el.sizePreset.value = 'all';
    el.sizeMinMB.value = '';
    el.sizeMaxMB.value = '';
    el.statusFilter.value = 'all';
    el.favOnly.checked = false;
    el.tagSelect.value = '';
    el.groupSelect.value = '';
    el.groupBy.value = 'none';
    el.resChips.querySelectorAll('button[data-tier]').forEach((b) => b.classList.remove('active'));
    el.durationChips.querySelectorAll('button[data-bucket]').forEach((b) => b.classList.remove('active'));
    render();
    showToast('已清除全部筛选条件');
  }

  /** 渲染扫描状态卡片（标题/进度条/进度文本/日志自动滚动到底部）。 */
  function renderScanStatus(scan) {
    const s = scan || { state: 'idle' };
    libLastScanState = s.state || 'idle';
    const titles = { idle: '空闲', running: '正在扫描…', done: '扫描完成', error: '扫描失败' };
    let title = titles[libLastScanState] || libLastScanState;
    if (s.targetLabel && libLastScanState !== 'idle') title += ` · ${s.targetLabel}`;
    el.libScanTitle.textContent = title;
    el.libScanBox.dataset.state = libLastScanState;

    const total = s.totalToProcess || 0;
    const done = s.processed || 0;
    const elapsedSec = s.startedAt
      ? Math.max(0, Math.floor((Date.now() - Date.parse(s.startedAt)) / 1000))
      : 0;
    const elapsedText = (libLastScanState === 'running' && s.startedAt) ? ` · 已耗时 ${elapsedSec}s` : '';
    const logs = Array.isArray(s.logs) ? s.logs : [];
    const lastLog = logs.length ? logs[logs.length - 1] : '';

    const isIndeterminate = libLastScanState === 'running' && (total === 0 || done === 0);
    el.libScanProgressBar.classList.toggle('indeterminate', isIndeterminate);

    if (isIndeterminate) {
      el.libScanProgressBar.style.width = '100%';
    } else {
      const pct = total > 0
        ? Math.min(100, Math.round((done / total) * 100))
        : (libLastScanState === 'done' ? 100 : 0);
      el.libScanProgressBar.style.width = pct + '%';
    }

    if (total > 0 && done > 0) {
      const pct = Math.min(100, Math.round((done / total) * 100));
      el.libScanProgressText.textContent = `已处理 ${done} / ${total}（${pct}%，复用 ${s.reused || 0}）${elapsedText}`;
    } else if (total > 0 && libLastScanState === 'running') {
      el.libScanProgressText.textContent = `准备处理 ${total} 个视频（复用 ${s.reused || 0}）${elapsedText}`;
    } else if (libLastScanState === 'running') {
      let phase = '正在启动扫描并连接目录（网络/SMB 目录请稍候）…';
      if (lastLog.includes('计算文件哈希')) phase = '正在计算文件哈希（网络/SMB 目录可能较慢）…';
      else if (lastLog.includes('提取元数据')) phase = '正在提取元数据并生成缩略图…';
      else if (s.totalFiles) phase = `扫描到 ${s.totalFiles} 个视频文件，增量比对中…`;
      el.libScanProgressText.textContent = `${phase}${elapsedText}`;
    } else if (libLastScanState === 'done') {
      el.libScanProgressText.textContent = `共 ${s.totalFiles || 0} 个视频文件（复用 ${s.reused || 0}）`;
    } else if (libLastScanState === 'error') {
      el.libScanProgressText.textContent = s.error || '扫描失败';
    } else {
      el.libScanProgressText.textContent = '';
    }
    el.libScanLog.textContent = logs.join('\n');
    el.libScanLog.scrollTop = el.libScanLog.scrollHeight;
    updateLibButtons();
  }

  /** 已配置媒体库列表（状态徽标 / 数量体积 / 重扫 / 打开 / 移除）。 */
  function renderLibList(libs) {
    el.libList.innerHTML = '';
    if (!libs.length) {
      const empty = document.createElement('div');
      empty.className = 'lib-empty';
      empty.textContent = '尚未配置媒体库文件夹。在上方输入目录路径后点击「添加并扫描」。';
      el.libList.appendChild(empty);
      return;
    }
    for (const lib of libs) {
      const row = document.createElement('div');
      row.className = 'lib-row';

      const main = document.createElement('div');
      main.className = 'lib-row-main';
      const pathEl = document.createElement('div');
      pathEl.className = 'lib-path';
      pathEl.textContent = lib.path;
      pathEl.title = lib.path;
      main.appendChild(pathEl);

      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const healthy = lib.exists && lib.isDirectory && lib.accessible;
      const badge = document.createElement('span');
      badge.className = 'lib-badge ' + (healthy ? 'ok' : 'bad');
      badge.textContent = healthy ? '正常' : '目录缺失或不可访问';
      meta.appendChild(badge);
      const stats = document.createElement('span');
      stats.className = 'lib-stats';
      stats.textContent = `${lib.videoCount} 部 · ${formatSize(lib.totalSizeBytes)}`;
      meta.appendChild(stats);
      main.appendChild(meta);
      row.appendChild(main);

      const actions = document.createElement('div');
      actions.className = 'lib-row-actions';
      const rescan = document.createElement('button');
      rescan.className = 'btn-ghost';
      rescan.dataset.act = 'rescan';
      rescan.textContent = '重新扫描';
      rescan.title = '仅重新扫描该目录（尊重「强制全量重建」勾选）';
      rescan.addEventListener('click', () => startLibScan(lib.path));
      actions.appendChild(rescan);

      const open = document.createElement('button');
      open.className = 'btn-ghost local-only';
      open.textContent = '打开文件夹';
      open.addEventListener('click', () => launchAction('opendir', lib.path));
      actions.appendChild(open);

      const remove = document.createElement('button');
      remove.className = 'btn-ghost lib-remove';
      remove.dataset.act = 'remove';
      remove.textContent = '移除';
      remove.addEventListener('click', () => showLibRemoveConfirm(row, lib));
      actions.appendChild(remove);

      row.appendChild(actions);
      el.libList.appendChild(row);
    }
    updateLibButtons();
  }

  /** 行内轻量移除确认条（不使用阻塞的 window.confirm）。 */
  function showLibRemoveConfirm(row, lib) {
    if (row.querySelector('.lib-confirm')) return;
    const bar = document.createElement('div');
    bar.className = 'lib-confirm';
    const label = document.createElement('span');
    label.className = 'lib-confirm-label';
    label.textContent = '确认移除该文件夹？';
    bar.appendChild(label);
    const mk = (text, cls, fn) => {
      const b = document.createElement('button');
      b.className = cls;
      b.textContent = text;
      b.addEventListener('click', fn);
      bar.appendChild(b);
    };
    mk('移除并清理索引(保留标签)', 'btn-secondary lib-danger', () => removeLibrary(lib.path, true));
    mk('仅从配置移除', 'btn-secondary', () => removeLibrary(lib.path, false));
    mk('取消', 'btn-ghost', () => bar.remove());
    row.appendChild(bar);
  }

  /** 渲染未在 config.json 中的历史索引目录，支持纳入配置或清理索引。 */
  function renderOrphanDirs(orphans) {
    const list = Array.isArray(orphans) ? orphans : [];
    el.libOrphanList.innerHTML = '';
    el.libOrphanBox.hidden = list.length === 0;
    if (!list.length) return;
    for (const o of list) {
      const row = document.createElement('div');
      row.className = 'lib-row';
      const main = document.createElement('div');
      main.className = 'lib-row-main';
      const pathEl = document.createElement('div');
      pathEl.className = 'lib-path';
      pathEl.textContent = o.path;
      pathEl.title = o.path;
      main.appendChild(pathEl);
      const meta = document.createElement('div');
      meta.className = 'lib-meta';
      const badge = document.createElement('span');
      badge.className = 'lib-badge';
      badge.textContent = '历史索引（未在配置中）';
      meta.appendChild(badge);
      const stats = document.createElement('span');
      stats.className = 'lib-stats';
      stats.textContent = `${o.videoCount} 部 · ${formatSize(o.totalSizeBytes)}`;
      meta.appendChild(stats);
      main.appendChild(meta);
      row.appendChild(main);

      const actions = document.createElement('div');
      actions.className = 'lib-row-actions';
      const adopt = document.createElement('button');
      adopt.className = 'btn-ghost';
      adopt.textContent = '纳入配置';
      adopt.title = '将该目录加入媒体库配置';
      adopt.addEventListener('click', () => adoptOrphanDir(o.path));
      actions.appendChild(adopt);

      const clean = document.createElement('button');
      clean.className = 'btn-ghost lib-remove';
      clean.textContent = '清理索引';
      clean.title = '从索引中删除该目录视频及缩略图（用户标签保留）';
      clean.addEventListener('click', () => cleanOrphanDirs(o.path));
      actions.appendChild(clean);

      row.appendChild(actions);
      el.libOrphanList.appendChild(row);
    }
    updateLibButtons();
  }

  async function adoptOrphanDir(p) {
    libBusy = true;
    updateLibButtons();
    try {
      await libRequest('/api/libraries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p, scanNow: false }),
      });
      showToast('已纳入媒体库配置');
      await refreshLibraries();
    } catch (e) {
      showToast('纳入失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  async function cleanOrphanDirs(p) {
    libBusy = true;
    updateLibButtons();
    try {
      const data = await libRequest('/api/libraries/clean-orphans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(p ? { path: p } : {}),
      });
      showToast(`已清理历史索引 ${data.removedCount} 条、缩略图 ${data.removedThumbs} 个（用户标签默认保留）`);
      await reloadAfterIndexChange();
      await refreshLibraries();
    } catch (e) {
      showToast('清理失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  async function pruneStaleUserdata() {
    libBusy = true;
    updateLibButtons();
    try {
      if (state.persistMode === 'server') {
        const data = await libRequest('/api/userdata/prune', { method: 'POST' });
        await loadUserData();
        render();
        showToast(`已清理失效用户数据 ${data.pruned} 条${data.backedUp ? '（已备份 userdata.bak.json）' : ''}`);
      } else {
        const valid = new Set(state.videos.map((v) => v.hash));
        let pruned = 0;
        for (const h of Object.keys(state.userdata.byHash)) {
          if (!valid.has(h)) { delete state.userdata.byHash[h]; pruned++; }
        }
        await persistUserData();
        render();
        showToast(`已从浏览器本地存储清理失效数据 ${pruned} 条`);
      }
    } catch (e) {
      showToast('清理失效数据失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  async function removeLibrary(p, removeFromIndex) {
    libBusy = true;
    updateLibButtons();
    try {
      const data = await libRequest('/api/libraries', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p, removeFromIndex }),
      });
      if (removeFromIndex) {
        showToast(`已移除并清理：索引 ${data.removedCount} 条、孤立缩略图 ${data.removedThumbs} 个（标签默认保留）`);
        await reloadAfterIndexChange();
      } else {
        showToast('已从配置移除（索引与缩略图保留）');
      }
      await refreshLibraries();
    } catch (e) {
      showToast('移除失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  /** 离线 file:// 模式兜底：提示条 + 禁用写操作。 */
  function renderLibOffline() {
    el.libOfflineNotice.hidden = false;
    el.libList.innerHTML = '';
    el.libOrphanList.innerHTML = '';
    el.libOrphanBox.hidden = true;
    const tip = document.createElement('div');
    tip.className = 'lib-empty';
    tip.textContent = '离线模式下无法读取服务器配置。运行 start.vbs / node serve.js 后刷新页面即可管理媒体库。';
    el.libList.appendChild(tip);
    renderScanStatus({ state: 'idle' });
  }

  function fillScanSettingsForm(ss) {
    const s = ss || {};
    el.setHashMode.value = s.hashMode === 'full' ? 'full' : 'fast';
    el.setConcurrency.value = String(s.concurrency || 4);
    el.setMinSizeMB.value = String(s.minSizeMB != null ? s.minSizeMB : 0);
    el.setIgnoreHidden.checked = s.ignoreHidden !== false;
    el.setExtensions.value = Array.isArray(s.extensions)
      ? s.extensions.join(', ')
      : String(s.extensions || 'mp4, avi, mkv, mov, wmv, flv, webm, m4v, mpg, mpeg, ts');
    el.setThumbFrames.value = String(s.thumbFrames || 9);
    el.setThumbWidth.value = String(s.thumbWidth || 480);
    el.setThumbQuality.value = String(s.thumbQuality || 4);
  }

  async function saveScanSettings(reset) {
    libBusy = true;
    updateLibButtons();
    try {
      const payload = reset ? { resetScanSettings: true } : {
        scanSettings: {
          hashMode: el.setHashMode.value,
          concurrency: parseInt(el.setConcurrency.value, 10),
          minSizeMB: parseFloat(el.setMinSizeMB.value || '0'),
          ignoreHidden: el.setIgnoreHidden.checked,
          extensions: el.setExtensions.value,
          thumbFrames: parseInt(el.setThumbFrames.value, 10),
          thumbWidth: parseInt(el.setThumbWidth.value, 10),
          thumbQuality: parseInt(el.setThumbQuality.value, 10),
        },
      };
      const data = await libRequest('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (data.scanSettings) fillScanSettingsForm(data.scanSettings);
      showToast(reset ? '已恢复默认扫描与缩略图参数' : '已保存扫描与缩略图设置（下次扫描生效）');
    } catch (e) {
      showToast('保存扫描参数失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  async function cleanOrphanThumbs() {
    libBusy = true;
    updateLibButtons();
    try {
      const data = await libRequest('/api/cache/clean', { method: 'POST' });
      showToast(`清理完成：删除孤立缩略图 ${data.removedThumbs || 0} 个`);
    } catch (e) {
      showToast('清理缩略图失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  async function refreshLibraries() {
    if (libOffline()) { renderLibOffline(); return; }
    try {
      const data = await libRequest('/api/libraries', { cache: 'no-store' });
      renderLibList(data.libraries || []);
      renderOrphanDirs(data.orphanDirs || []);
      if (typeof data.playerPath === 'string') el.libPlayerInput.value = data.playerPath;
      if (data.scanSettings) fillScanSettingsForm(data.scanSettings);
      renderScanStatus(data.scan);
      if (data.scan && data.scan.state === 'running') startLibPolling();
    } catch (e) {
      showToast('读取媒体库列表失败: ' + e.message, true);
    }
  }

  async function addLibrary(scanNow) {
    const p = el.libPathInput.value.trim();
    if (!p) { showToast('请先输入或选择目录路径', true); return; }
    const tags = el.libTagsInput.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    libBusy = true;
    const addScanLabel = el.libAddScanBtn.textContent;
    const addOnlyLabel = el.libAddBtn.textContent;
    if (scanNow) el.libAddScanBtn.textContent = '⏳ 正在添加并扫描…';
    else el.libAddBtn.textContent = '⏳ 正在校验并添加…';
    el.libScanBox.dataset.state = 'running';
    el.libScanTitle.textContent = `⏳ 正在连接并校验目录 · ${p}`;
    el.libScanProgressBar.classList.add('indeterminate');
    el.libScanProgressBar.style.width = '100%';
    el.libScanProgressText.textContent = scanNow
      ? '正在校验目录并启动扫描（网络/SMB 目录可能需要数秒，请稍候）…'
      : '正在校验目录连通性并写入配置…';
    el.libScanBox.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    updateLibButtons();
    try {
      const data = await libRequest('/api/libraries', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: p, scanNow, tags }),
      });
      el.libPathInput.value = '';
      if (data.scanStarted) {
        showToast('已添加，扫描已启动');
        renderScanStatus(data.scan);
        startLibPolling();
      } else if (data.scanBusy) {
        showToast('已添加到配置；当前有扫描正在进行，完成后可再扫描该目录');
      } else {
        showToast('已添加到媒体库配置');
      }
      await refreshLibraries();
    } catch (e) {
      el.libScanBox.dataset.state = 'error';
      el.libScanTitle.textContent = '添加目录失败';
      el.libScanProgressBar.classList.remove('indeterminate');
      el.libScanProgressBar.style.width = '100%';
      el.libScanProgressText.textContent = e.message;
      showToast('添加失败: ' + e.message, true);
    } finally {
      el.libAddScanBtn.textContent = addScanLabel;
      el.libAddBtn.textContent = addOnlyLabel;
      libBusy = false;
      updateLibButtons();
    }
  }

  /** 启动扫描：p 为目录路径时仅扫该目录，否则扫全部（尊重强制重建勾选）。 */
  async function startLibScan(p) {
    const payload = { force: el.libForceCheck.checked };
    if (p) payload.path = p;
    libBusy = true;
    updateLibButtons();
    try {
      const data = await libRequest('/api/libraries/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      showToast(p ? '已启动单目录扫描' : '已启动全部重新扫描');
      renderScanStatus(data.scan);
      startLibPolling();
    } catch (e) {
      showToast('启动扫描失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  /** 保存自定义外部播放器路径（POST /api/settings；空串恢复系统默认）。 */
  async function savePlayerPath(p) {
    libBusy = true;
    updateLibButtons();
    try {
      const data = await libRequest('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ playerPath: p }),
      });
      el.libPlayerInput.value = typeof data.playerPath === 'string' ? data.playerPath : p;
      showToast(p ? '已保存自定义外部播放器' : '已恢复系统默认播放器');
    } catch (e) {
      showToast('保存播放器失败: ' + e.message, true);
    } finally {
      libBusy = false;
      updateLibButtons();
    }
  }

  // ---------------- 网页内置目录选择器（#dirPickerModal，GET /api/fs/list） ----------------
  const dirPick = { current: '', parent: null, entries: [], selected: '', loading: false };

  /** 当前确认目标：优先选中项，否则当前浏览目录。 */
  function dirPickChosen() { return dirPick.selected || dirPick.current || ''; }

  function updateDirPickFooter() {
    const chosen = dirPickChosen();
    el.dirPickSelected.textContent = chosen
      ? `将选择：${chosen}`
      : '尚未选择目录（单击列表选中，双击或点「进入」深入子目录）';
    el.dirPickConfirmBtn.disabled = !chosen || dirPick.loading;
    el.dirPickUpBtn.disabled = dirPick.loading || dirPick.parent === null;
    el.dirPickRootsBtn.disabled = dirPick.loading;
    el.dirPickGoBtn.disabled = dirPick.loading;
  }

  /** 渲染子目录列表（实时过滤）；单击高亮选中，双击/「进入」深入。 */
  function renderDirPickList() {
    const kw = el.dirPickFilterInput.value.trim().toLowerCase();
    el.dirPickList.innerHTML = '';
    const entries = dirPick.entries.filter((e) => !kw || e.name.toLowerCase().includes(kw));
    if (!entries.length) {
      const empty = document.createElement('div');
      empty.className = 'lib-empty dir-pick-empty';
      empty.textContent = dirPick.loading ? '加载中…'
        : kw ? '无匹配的子目录。'
          : '当前目录没有子目录（可直接「选择此目录」）。';
      el.dirPickList.appendChild(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'dir-pick-row' + (dirPick.selected === entry.path ? ' selected' : '');
      row.title = entry.path;
      const icon = document.createElement('span');
      icon.className = 'dir-pick-icon';
      icon.textContent = entry.type === 'drive' ? '💻' : '📁';
      row.appendChild(icon);
      const name = document.createElement('span');
      name.className = 'dir-pick-name';
      name.textContent = entry.name;
      row.appendChild(name);
      const enter = document.createElement('button');
      enter.className = 'btn-ghost dir-pick-enter';
      enter.textContent = '进入';
      enter.title = '进入该子目录';
      enter.addEventListener('click', (e) => { e.stopPropagation(); loadDirPick(entry.path); });
      row.appendChild(enter);
      // 单击仅切换高亮（不重建 DOM，保证双击事件可达）
      row.addEventListener('click', () => {
        dirPick.selected = entry.path;
        el.dirPickList.querySelectorAll('.dir-pick-row.selected').forEach((r) => r.classList.remove('selected'));
        row.classList.add('selected');
        updateDirPickFooter();
      });
      row.addEventListener('dblclick', () => loadDirPick(entry.path));
      el.dirPickList.appendChild(row);
    }
  }

  /** 加载目录列表；p 为空串时加载盘符/根列表。silent 时不弹错误 toast（供回退）。 */
  async function loadDirPick(p, silent) {
    if (dirPick.loading) return false;
    dirPick.loading = true;
    updateDirPickFooter();
    try {
      const data = await libRequest('/api/fs/list?path=' + encodeURIComponent(p || ''), { cache: 'no-store' });
      dirPick.current = data.current || '';
      dirPick.parent = data.parent === undefined ? null : data.parent;
      dirPick.entries = Array.isArray(data.entries) ? data.entries : [];
      dirPick.selected = '';
      el.dirPickPathInput.value = dirPick.current;
      el.dirPickFilterInput.value = '';
      renderDirPickList();
      return true;
    } catch (e) {
      if (!silent) showToast('读取目录失败: ' + e.message, true);
      return false;
    } finally {
      dirPick.loading = false;
      updateDirPickFooter();
    }
  }

  /** 打开目录选择器：优先尝试浏览已输入路径，失败回退盘符/根列表。 */
  async function openDirPicker() {
    el.dirPickerModal.hidden = false;
    document.body.style.overflow = 'hidden';
    dirPick.selected = '';
    const initial = el.libPathInput.value.trim();
    if (initial) {
      const ok = await loadDirPick(initial, true);
      if (ok) return;
      showToast('无法浏览已输入路径，已回退到盘符/根列表', true);
    }
    await loadDirPick('');
  }

  function closeDirPicker() {
    el.dirPickerModal.hidden = true;
    // 底下的媒体库/详情弹窗可能仍打开，仅在全部关闭时恢复滚动
    if (el.libraryModal.hidden && el.modal.hidden) document.body.style.overflow = '';
  }

  function confirmDirPick() {
    const chosen = dirPickChosen();
    if (!chosen) { showToast('请先选择一个目录', true); return; }
    el.libPathInput.value = chosen;
    closeDirPicker();
    showToast('已选择目录：' + chosen);
  }

  function bindDirPickerEvents() {
    el.dirPickerModal.querySelectorAll('[data-dirpick-close]').forEach((n) => n.addEventListener('click', closeDirPicker));
    el.dirPickRootsBtn.addEventListener('click', () => loadDirPick(''));
    el.dirPickUpBtn.addEventListener('click', () => {
      if (dirPick.parent !== null) loadDirPick(dirPick.parent);
    });
    el.dirPickGoBtn.addEventListener('click', () => loadDirPick(el.dirPickPathInput.value.trim()));
    el.dirPickPathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); loadDirPick(el.dirPickPathInput.value.trim()); }
    });
    el.dirPickFilterInput.addEventListener('input', renderDirPickList);
    el.dirPickConfirmBtn.addEventListener('click', confirmDirPick);
    el.dirPickCancelBtn.addEventListener('click', closeDirPicker);
  }

  // ---------------- 扫描状态轮询（running 时每 800ms） ----------------
  function startLibPolling() {
    if (libPollTimer) return;
    libPollTimer = setInterval(pollLibStatus, 800);
  }

  function stopLibPolling() {
    if (libPollTimer) { clearInterval(libPollTimer); libPollTimer = null; }
  }

  /** 索引变化后重载：loadIndex + 重建目录树 + 全量渲染。 */
  async function reloadAfterIndexChange() {
    try {
      await loadIndex();
      state.dirTree = LVMCore.buildDirTree(state.videos);
      state.dirTree.roots.forEach((r) => state.expandedDirs.add(r.path));
      render();
    } catch (e) {
      showToast('刷新索引失败: ' + e.message, true);
    }
  }

  async function pollLibStatus() {
    if (libOffline()) { stopLibPolling(); return; }
    if (libPollInFlight) return;
    libPollInFlight = true;
    try {
      let data;
      try {
        data = await libRequest('/api/libraries/status', { cache: 'no-store' });
      } catch (_) {
        return; // 网络抖动：下一轮再试
      }
      const scan = data.scan || {};
      const prev = libLastScanState;
      renderScanStatus(scan);
      if (prev === 'running' && (scan.state === 'done' || scan.state === 'error')) {
        stopLibPolling();
        await refreshLibraries();
        await reloadAfterIndexChange();
        if (scan.state === 'done') {
          showToast(`扫描完成：索引共 ${state.videos.length} 部（本次处理 ${scan.processed || 0}，复用 ${scan.reused || 0}）`);
        } else {
          showToast('扫描失败: ' + (scan.error || `退出码 ${scan.exitCode}`), true);
        }
      }
    } finally {
      libPollInFlight = false;
    }
  }

  function setSettingsTab(tab) {
    el.settingsTabs.querySelectorAll('button[data-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    el.tabLibraries.hidden = tab !== 'libraries';
    el.tabScan.hidden = tab !== 'scan';
    el.tabPlayback.hidden = tab !== 'playback';
    el.tabData.hidden = tab !== 'data';
  }

  function openLibraryModal(tab) {
    el.libraryModal.hidden = false;
    document.body.style.overflow = 'hidden';
    setSettingsTab(typeof tab === 'string' ? tab : 'libraries');
    el.settingsQuickTagInput.value = (state.userdata.quickTags || []).join(', ');
    el.settingsViewSelect.value = state.viewMode;
    updatePersistBadge();
    el.libOfflineNotice.hidden = !libOffline();
    if (libOffline()) { renderLibOffline(); return; }
    refreshLibraries();
  }

  function closeLibraryModal() {
    el.libraryModal.hidden = true;
    if (el.modal.hidden) document.body.style.overflow = '';
  }

  // ---------------- 九格同播弹窗（3×3 同时播放最多 9 个已选视频） ----------------
  let ninePlaySlots = [];
  let ninePlayMutedAll = false;

  function updateNineMuteBtn() {
    el.nineMuteAllBtn.textContent = ninePlayMutedAll ? '🔇 全部开声' : '🔊 全部静音';
  }

  function updateNinePlayTitle() {
    const active = ninePlaySlots.filter(Boolean).length;
    el.ninePlayTitle.textContent = `⊞ 9格同播（${active}/9）`;
  }

  function stopNineSlot(slot) {
    if (!slot) return;
    if (slot.video) {
      try { slot.video.pause(); } catch (_) { /* ignore */ }
      slot.video.removeAttribute('src');
      slot.video.load();
    }
  }

  function stopAllNineVideos() {
    for (const s of ninePlaySlots) stopNineSlot(s);
    ninePlaySlots = [];
    el.ninePlayGrid.innerHTML = '';
  }

  function makeEmptyNineCell(index) {
    const cell = document.createElement('div');
    cell.className = 'nine-play-cell empty';
    cell.textContent = `空位 ${index + 1}`;
    return cell;
  }

  function openNinePlayModal() {
    if (state.persistMode !== 'server') {
      showToast('9格同播需要本地服务模式，请通过 start.cmd 启动', true);
      return;
    }
    const hashes = Array.from(state.selectedHashes).filter((h) => state.byHash.has(h));
    if (!hashes.length) {
      showToast('请先勾选 1–9 个视频', true);
      return;
    }
    if (hashes.length > 9) {
      showToast(`最多支持 9 个视频同时播放（当前已选 ${hashes.length} 部），请取消多余勾选`, true);
      return;
    }
    stopInlineVideo();
    stopModalVideo();
    stopAllNineVideos();
    ninePlayMutedAll = false;
    updateNineMuteBtn();
    el.ninePlayModal.hidden = false;
    document.body.style.overflow = 'hidden';

    for (let i = 0; i < 9; i++) {
      if (i >= hashes.length) {
        ninePlaySlots.push(null);
        el.ninePlayGrid.appendChild(makeEmptyNineCell(i));
        continue;
      }
      const v = state.byHash.get(hashes[i]);
      const ud = state.userdata.byHash[v.hash];
      const title = (ud && ud.title) || v.fileName;
      recordPlay(v, { skipRefreshCard: true });

      const cell = document.createElement('div');
      cell.className = 'nine-play-cell';

      const head = document.createElement('div');
      head.className = 'nine-play-cell-head';
      const label = document.createElement('span');
      label.className = 'nine-play-cell-title';
      label.textContent = `${i + 1}. ${title}`;
      label.title = title;
      head.appendChild(label);

      const tools = document.createElement('div');
      tools.className = 'nine-play-cell-tools';

      const muteBtn = document.createElement('button');
      muteBtn.type = 'button';
      muteBtn.className = 'nine-mini-btn';
      muteBtn.title = '切换此格静音';
      muteBtn.textContent = '🔊';

      const extBtn = document.createElement('button');
      extBtn.type = 'button';
      extBtn.className = 'nine-mini-btn local-only';
      extBtn.title = '外部播放器打开';
      extBtn.textContent = '🖥';

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'nine-mini-btn';
      closeBtn.title = '关闭此格';
      closeBtn.textContent = '✕';

      tools.appendChild(muteBtn);
      tools.appendChild(extBtn);
      tools.appendChild(closeBtn);
      head.appendChild(tools);

      const video = document.createElement('video');
      video.className = 'nine-play-video';
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      video.preload = 'metadata';

      const errBox = document.createElement('div');
      errBox.className = 'nine-play-error';
      errBox.hidden = true;
      const errText = document.createElement('span');
      errText.textContent = '浏览器不支持该编码';
      const fbBtn = document.createElement('button');
      fbBtn.type = 'button';
      fbBtn.className = 'inline-fallback-btn local-only';
      fbBtn.textContent = '🖥 外部播放器';
      fbBtn.addEventListener('click', () => {
        try { video.pause(); } catch (_) { /* ignore */ }
        doPlay(v);
      });
      errBox.appendChild(errText);
      errBox.appendChild(fbBtn);

      const slotIdx = i;
      const slot = { hash: v.hash, v, video, muteBtn, cell };
      ninePlaySlots.push(slot);

      muteBtn.addEventListener('click', () => {
        video.muted = !video.muted;
        muteBtn.textContent = video.muted ? '🔇' : '🔊';
      });
      video.addEventListener('volumechange', () => {
        muteBtn.textContent = (video.muted || video.volume === 0) ? '🔇' : '🔊';
      });
      extBtn.addEventListener('click', () => {
        try { video.pause(); } catch (_) { /* ignore */ }
        doPlay(v);
      });
      closeBtn.addEventListener('click', () => {
        stopNineSlot(slot);
        ninePlaySlots[slotIdx] = null;
        cell.replaceWith(makeEmptyNineCell(slotIdx));
        updateNinePlayTitle();
      });
      video.addEventListener('error', () => {
        if (!video.getAttribute('src')) return;
        const err = video.error;
        if (err && err.code === 1) return;
        if (err && err.code === 2 && video.readyState >= 1) return;
        errBox.hidden = false;
      });

      cell.appendChild(head);
      cell.appendChild(video);
      cell.appendChild(errBox);
      el.ninePlayGrid.appendChild(cell);

      // chunk=1：单次 206 上限 2MB，确保 9 路视频共享浏览器 HTTP/1.1 连接池不会挂死
      video.src = '/api/stream?hash=' + encodeURIComponent(v.hash) + '&chunk=1';
      video.play().catch(() => {});
    }
    updateNinePlayTitle();
  }

  function closeNinePlayModal() {
    stopAllNineVideos();
    el.ninePlayModal.hidden = true;
    if (el.modal.hidden && el.libraryModal.hidden) document.body.style.overflow = '';
  }

  function bindNinePlayEvents() {
    el.batchNinePlayBtn.addEventListener('click', openNinePlayModal);
    el.ninePlayModal.querySelectorAll('[data-nine-close]').forEach((n) => {
      n.addEventListener('click', closeNinePlayModal);
    });
    el.ninePlayAllBtn.addEventListener('click', () => {
      for (const s of ninePlaySlots) if (s && s.video) s.video.play().catch(() => {});
    });
    el.ninePauseAllBtn.addEventListener('click', () => {
      for (const s of ninePlaySlots) if (s && s.video) { try { s.video.pause(); } catch (_) {} }
    });
    el.nineMuteAllBtn.addEventListener('click', () => {
      ninePlayMutedAll = !ninePlayMutedAll;
      updateNineMuteBtn();
      for (const s of ninePlaySlots) {
        if (s && s.video) {
          s.video.muted = ninePlayMutedAll;
          s.muteBtn.textContent = ninePlayMutedAll ? '🔇' : '🔊';
        }
      }
    });
    el.nineRestartAllBtn.addEventListener('click', () => {
      for (const s of ninePlaySlots) {
        if (s && s.video) {
          try { s.video.currentTime = 0; } catch (_) {}
          s.video.play().catch(() => {});
        }
      }
    });
  }

  let lanInfoDismissed = false;
  let networkInfo = null;
  let networkFetchPromise = null;

  function ensureNetworkInfo() {
    if (!isHttp) return Promise.resolve(null);
    if (networkInfo) return Promise.resolve(networkInfo);
    if (networkFetchPromise) return networkFetchPromise;
    networkFetchPromise = fetch('/api/network', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && d.ok) networkInfo = d; return networkInfo; })
      .catch(() => null);
    return networkFetchPromise;
  }

  function updateLanInfoBar() {
    if (!el.lanInfoBar) return;
    if (!isRemoteMode() || lanInfoDismissed) {
      el.lanInfoBar.hidden = true;
      return;
    }
    if (!isHttp) {
      el.lanInfoBar.hidden = false;
      el.lanInfoText.textContent = '当前为离线 file:// 模式，局域网/手机网页播放请双击 start-lan.cmd 启动服务。';
      el.lanInfoActions.innerHTML = '';
      return;
    }
    ensureNetworkInfo().then((info) => {
      if (!info || !isRemoteMode() || lanInfoDismissed || !info.clientIsLoopback) {
        el.lanInfoBar.hidden = true;
        return;
      }
      el.lanInfoBar.hidden = false;
      el.lanInfoActions.innerHTML = '';
      if (!info.lanEnabled) {
        el.lanInfoText.textContent = '当前服务仅监听本机 127.0.0.1；要让局域网/手机设备访问，请运行 stop.cmd 后双击 start-lan.cmd 启动。';
        return;
      }
      const urls = Array.isArray(info.lanUrls) ? info.lanUrls : [];
      if (!urls.length) {
        el.lanInfoText.textContent = `已开启局域网监听（端口 ${info.port}），未检测到可用 IPv4 网卡地址。`;
        return;
      }
      const targetUrl = urls[0] + '?mode=' + state.appMode;
      el.lanInfoText.textContent = (state.appMode === 'mobile' ? '手机访问地址：' : '局域网访问地址：') + targetUrl;
      const addCopy = (label, urlStr) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'btn-ghost lan-copy-btn';
        b.textContent = label;
        b.addEventListener('click', () => { copyText(urlStr); showToast('已复制：' + urlStr); });
        el.lanInfoActions.appendChild(b);
      };
      addCopy('复制当前模式链接', targetUrl);
      if (state.appMode === 'lan') addCopy('复制手机链接', urls[0] + '?mode=mobile');
    });
  }

  function applyAppMode(mode, persist) {
    const next = (mode === 'lan' || mode === 'mobile') ? mode : 'local';
    state.appMode = next;
    document.body.classList.toggle('mode-local', next === 'local');
    document.body.classList.toggle('mode-lan', next === 'lan');
    document.body.classList.toggle('mode-mobile', next === 'mobile');
    if (el.modeSwitch) {
      el.modeSwitch.querySelectorAll('button[data-mode]').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === next);
      });
    }
    const errSpan = el.mVideoError ? el.mVideoError.querySelector('span') : null;
    if (errSpan) {
      errSpan.textContent = isRemoteMode()
        ? '浏览器不支持该视频编码或加载失败'
        : '浏览器不支持该视频编码，可点击「外部播放器」打开';
    }
    const shortcutsBar = el.modal ? el.modal.querySelector('.modal-shortcuts') : null;
    if (shortcutsBar) {
      shortcutsBar.textContent = isRemoteMode()
        ? '↑/k 上一部 · ↓/j 下一部 · ←/→ 切帧 · 1-9 快捷标签 · f 收藏 · Space 网页播/停 · Esc 关闭'
        : '↑/k 上一部 · ↓/j 下一部 · ←/→ 切帧 · 1-9 快捷标签 · f 收藏 · Space 网页播/停 · Enter 外播 · e 定位 · Esc 关闭';
    }
    if (next !== 'mobile') closeDrawer();
    if (persist) {
      try { localStorage.setItem(APP_MODE_LS_KEY, next); } catch (_) {}
      lanInfoDismissed = false;
    }
    updateLanInfoBar();
    syncHeaderHeight();
  }

  function syncHeaderHeight() {
    const hdr = document.querySelector('.app-header');
    if (!hdr) return;
    const h = Math.round(hdr.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--header-h', h + 'px');
  }

  function bindLibraryEvents() {
    el.libraryBtn.addEventListener('click', () => openLibraryModal('libraries'));
    el.libraryModal.querySelectorAll('[data-lib-close]').forEach((n) => n.addEventListener('click', closeLibraryModal));
    el.settingsTabs.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tab]');
      if (b) setSettingsTab(b.dataset.tab);
    });
    el.libPickBtn.addEventListener('click', openDirPicker);
    el.libSavePlayerBtn.addEventListener('click', () => savePlayerPath(el.libPlayerInput.value.trim()));
    el.libClearPlayerBtn.addEventListener('click', () => savePlayerPath(''));
    el.settingsQuickTagSaveBtn.addEventListener('click', () => {
      const arr = [];
      for (const raw of el.settingsQuickTagInput.value.split(/[,，]/)) {
        const s = raw.trim();
        if (s && !arr.includes(s)) arr.push(s);
      }
      state.userdata.quickTags = arr.slice(0, 9);
      el.settingsQuickTagInput.value = state.userdata.quickTags.join(', ');
      schedulePatch([], true);
      if (!el.modal.hidden) renderQuickTags();
      showToast(`已保存 ${state.userdata.quickTags.length} 个快捷标签（数字键 1–9）`);
    });
    el.settingsViewSelect.addEventListener('change', () => setViewMode(el.settingsViewSelect.value));
    el.libCleanAllOrphansBtn.addEventListener('click', () => cleanOrphanDirs(null));
    el.settingsPruneBtn.addEventListener('click', pruneStaleUserdata);
    el.settingsCleanThumbsBtn.addEventListener('click', cleanOrphanThumbs);
    el.saveScanSettingsBtn.addEventListener('click', () => saveScanSettings(false));
    el.resetScanSettingsBtn.addEventListener('click', () => saveScanSettings(true));
    bindDirPickerEvents();
    el.libAddScanBtn.addEventListener('click', () => addLibrary(true));
    el.libAddBtn.addEventListener('click', () => addLibrary(false));
    el.libScanAllBtn.addEventListener('click', () => startLibScan(null));
    el.libRefreshBtn.addEventListener('click', refreshLibraries);
    el.libCopyCmdBtn.addEventListener('click', () => {
      copyText(el.libOfflineCmd.textContent);
      showToast('已复制命令行');
    });
    el.libPathInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); addLibrary(true); }
    });
  }

  // ---------------- 事件绑定 ----------------
  function bindEvents() {
    let searchTimer = null;
    el.search.addEventListener('input', () => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.filters.search = el.search.value;
        render();
      }, 180);
    });

    el.sort.addEventListener('change', () => { state.filters.sort = el.sort.value; render(); });
    el.sortDir.addEventListener('click', () => {
      const dir = el.sortDir.dataset.dir === 'asc' ? 'desc' : 'asc';
      state.filters.sortDir = dir;
      render();
    });
    // 主区快捷排序（名称 / 时间 / 大小 / 分辨率）
    el.mainSortBar.addEventListener('click', (e) => {
      const btn = e.target.closest('.main-sort-btn[data-sort]');
      if (!btn) return;
      const field = btn.dataset.sort;
      if (state.filters.sort === field) {
        state.filters.sortDir = state.filters.sortDir === 'asc' ? 'desc' : 'asc';
      } else {
        state.filters.sort = field;
        state.filters.sortDir = field === 'name' ? 'asc' : 'desc';
      }
      render();
    });
    // 每页显示数量与页码跳转
    el.pageSizeSelect.addEventListener('change', () => {
      const n = parseInt(el.pageSizeSelect.value, 10);
      if (!VALID_PAGE_SIZES.includes(n)) return;
      state.pageSize = n;
      try { localStorage.setItem(PAGE_SIZE_LS_KEY, String(n)); } catch (_) {}
      render();
    });
    const jumpPage = () => {
      const pg = LVMCore.paginate(state.lastFiltered.length, el.pageJumpInput.value, state.pageSize);
      goToPage(pg.currentPage);
    };
    el.pageJumpBtn.addEventListener('click', jumpPage);
    el.pageJumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); jumpPage(); }
    });
    el.tagSelect.addEventListener('change', () => { state.filters.tagSel = el.tagSelect.value; render(); });
    el.groupSelect.addEventListener('change', () => { state.filters.groupSel = el.groupSelect.value; render(); });
    el.groupBy.addEventListener('change', () => { state.filters.groupBy = el.groupBy.value; render(); });

    // 仅收藏勾选框 ↔ 整理状态下拉 双向联动
    el.favOnly.addEventListener('change', () => {
      state.filters.status = el.favOnly.checked ? 'favOnly' : 'all';
      el.statusFilter.value = state.filters.status;
      render();
    });
    el.statusFilter.addEventListener('change', () => {
      state.filters.status = el.statusFilter.value;
      el.favOnly.checked = state.filters.status === 'favOnly';
      render();
    });

    // 清晰度多选 chips
    el.resChips.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-tier]');
      if (!b) return;
      const tier = b.dataset.tier;
      if (state.filters.tiers.has(tier)) state.filters.tiers.delete(tier);
      else state.filters.tiers.add(tier);
      b.classList.toggle('active', state.filters.tiers.has(tier));
      render();
    });

    el.orientation.addEventListener('change', () => { state.filters.orientation = el.orientation.value; render(); });
    el.durationChips.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-bucket]');
      if (!b) return;
      const bucket = b.dataset.bucket;
      const next = state.filters.durationBucket === bucket ? 'all' : bucket;
      state.filters.durationBucket = next;
      el.durationChips.querySelectorAll('button[data-bucket]').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.bucket === next);
      });
      render();
    });

    el.sizePreset.addEventListener('change', () => {
      const val = el.sizePreset.value;
      state.filters.sizePreset = val;
      if (val === 'custom') return; // 自定义：保留输入框当前值
      const [mn, mx] = SIZE_PRESETS[val] || [null, null];
      el.sizeMinMB.value = mn == null ? '' : String(mn);
      el.sizeMaxMB.value = mx == null ? '' : String(mx);
      syncSizeFromInputs();
      render();
    });
    const onSizeInput = () => {
      state.filters.sizePreset = 'custom';
      el.sizePreset.value = 'custom';
      syncSizeFromInputs();
      render();
    };
    el.sizeMinMB.addEventListener('input', onSizeInput);
    el.sizeMaxMB.addEventListener('input', onSizeInput);
    el.clearFiltersBtn.addEventListener('click', clearAllFilters);

    // 目录树
    el.dirAllBtn.addEventListener('click', () => selectDir(''));
    let dirSearchTimer = null;
    el.dirSearch.addEventListener('input', () => {
      clearTimeout(dirSearchTimer);
      dirSearchTimer = setTimeout(() => {
        state.dirKeyword = el.dirSearch.value;
        renderDirTree();
      }, 120);
    });
    el.includeSubdirs.addEventListener('change', () => {
      state.filters.includeSubdirs = el.includeSubdirs.checked;
      render();
    });
    el.openDirBtn.addEventListener('click', () => {
      if (!state.filters.dir) return;
      launchAction('opendir', state.filters.dir);
    });

    // 侧边栏折叠 / 移动端抽屉
    el.sidebarToggle.addEventListener('click', () => {
      if (isMobile()) { closeDrawer(); return; }
      el.layout.classList.toggle('collapsed');
      el.sidebarToggle.textContent = el.layout.classList.contains('collapsed') ? '⟩' : '⟨';
    });
    el.drawerToggle.addEventListener('click', openDrawer);
    el.sidebarBackdrop.addEventListener('click', closeDrawer);

    // 视图切换
    el.viewSwitch.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-view]');
      if (b) setViewMode(b.dataset.view);
    });

    // 导入 / 导出
    el.exportBtn.addEventListener('click', exportUserData);
    el.importBtn.addEventListener('click', () => el.importFile.click());
    el.importFile.addEventListener('change', () => {
      if (el.importFile.files[0]) importUserData(el.importFile.files[0]);
      el.importFile.value = '';
    });

    // 弹窗帧导航（切帧时停止网页播放，回到缩略图浏览）
    const stepFrame = (delta) => {
      stopModalVideo();
      if (modalFrames.length > 1) {
        modalFrameIdx = (modalFrameIdx + delta + modalFrames.length) % modalFrames.length;
        renderModalMedia();
      }
    };
    el.mPrev.addEventListener('click', () => stepFrame(-1));
    el.mNext.addEventListener('click', () => stepFrame(1));
    el.gPrev.addEventListener('click', () => stepFrame(-1));
    el.gNext.addEventListener('click', () => stepFrame(1));

    el.modal.querySelectorAll('[data-close]').forEach((n) => n.addEventListener('click', closeModal));

    // ---- 网页内嵌播放：主按钮 / 解码失败兜底 ----
    el.webPlayBtn.addEventListener('click', startWebPlay);
    el.mVideo.addEventListener('error', () => {
      // 仅在确实加载过 src 时处理（stopModalVideo 清 src 不算错误）
      if (!el.mVideo.getAttribute('src')) return;
      const err = el.mVideo.error;
      // 忽略主动中止(1)；快速拖动进度条时若已完成元数据加载且仅出现瞬时网络中断(2)，不误报为编码不支持
      if (err && err.code === 1) return;
      if (err && err.code === 2 && el.mVideo.readyState >= 1) return;
      el.mVideo.hidden = true;
      el.mVideoError.hidden = false;
      el.mThumb.hidden = false;
      const multi = modalFrames.length > 1;
      el.mPrev.hidden = false;
      el.mNext.hidden = false;
      el.mPrev.style.display = multi ? '' : 'none';
      el.mNext.style.display = multi ? '' : 'none';
    });
    el.mVideoFallbackBtn.addEventListener('click', () => {
      const v = state.byHash.get(state.currentHash);
      if (v) doPlay(v);
    });

    // ---- 弹窗键盘速刷（T3.3） ----
    document.addEventListener('keydown', (e) => {
      // 目录选择器在最上层：Escape 仅关闭它，不波及底下的媒体库弹窗
      if (!el.dirPickerModal.hidden) {
        if (e.key === 'Escape') { e.preventDefault(); closeDirPicker(); }
        return;
      }
      if (!el.ninePlayModal.hidden) {
        if (e.key === 'Escape') { e.preventDefault(); closeNinePlayModal(); }
        return;
      }
      if (!el.libraryModal.hidden) {
        if (e.key === 'Escape') closeLibraryModal();
        return; // 媒体库弹窗打开时不响应详情弹窗速刷键
      }
      if (el.modal.hidden) return;
      if (e.key === 'Escape') { closeModal(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return; // 不劫持浏览器组合键
      const t = e.target;
      const editable = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' ||
        t.tagName === 'SELECT' || t.isContentEditable);
      if (editable) return; // 焦点在可输入控件时不响应速刷键
      switch (e.key) {
        case 'ArrowUp': case 'k': case 'K':
          e.preventDefault(); switchModalVideo(-1); break;
        case 'ArrowDown': case 'j': case 'J':
          e.preventDefault(); switchModalVideo(1); break;
        case 'ArrowLeft':
          e.preventDefault(); stepFrame(-1); break;
        case 'ArrowRight':
          e.preventDefault(); stepFrame(1); break;
        case 'f': case 'F':
          e.preventDefault(); toggleFavCurrent(); break;
        case 'e': case 'E': {
          if (isRemoteMode()) break;
          e.preventDefault();
          const v = state.byHash.get(state.currentHash);
          if (v) launchAction('reveal', v.fullPath);
          break;
        }
        case ' ': case 'Spacebar': {
          // 焦点在 video 控件上时交给原生行为，避免双重切换
          if (t && t.tagName === 'VIDEO') return;
          e.preventDefault();
          if (state.persistMode !== 'server') {
            showToast('静态模式请使用「外部播放器」或通过 start.cmd 启动本地服务', true);
            break;
          }
          if (!el.mVideo.hidden) {
            if (el.mVideo.paused) el.mVideo.play().catch(() => {});
            else el.mVideo.pause();
          } else {
            startWebPlay();
          }
          break;
        }
        case 'Enter': {
          // 焦点在按钮/链接上时交给浏览器默认触发，避免重复触发两次
          if (t && (t.tagName === 'BUTTON' || t.tagName === 'A')) return;
          e.preventDefault();
          if (isRemoteMode()) {
            if (el.mVideo.hidden) startWebPlay();
            break;
          }
          const v = state.byHash.get(state.currentHash);
          if (v) doPlay(v);
          break;
        }
        default:
          if (/^[1-9]$/.test(e.key)) {
            e.preventDefault();
            toggleQuickTag(Number(e.key) - 1);
          }
      }
    });

    el.favToggle.addEventListener('click', toggleFavCurrent);

    // 别名 / 备注
    el.titleInput.addEventListener('change', () => {
      const ud = getUD(state.currentHash);
      ud.title = el.titleInput.value.trim();
      schedulePatch(state.currentHash);
      const v = state.byHash.get(state.currentHash);
      if (v) el.mName.textContent = ud.title || v.fileName;
      refreshCard(state.currentHash);
    });
    el.noteInput.addEventListener('change', () => {
      const ud = getUD(state.currentHash);
      ud.note = el.noteInput.value.trim();
      schedulePatch(state.currentHash);
    });

    // 快捷标签：把当前视频全部标签存为快捷
    el.quickTagSave.addEventListener('click', () => {
      const ud = getUD(state.currentHash);
      let added = 0;
      for (const t of ud.tags) {
        if (!state.userdata.quickTags.includes(t)) { state.userdata.quickTags.push(t); added++; }
      }
      if (state.userdata.quickTags.length > 9) state.userdata.quickTags = state.userdata.quickTags.slice(0, 9);
      schedulePatch([], true);
      renderQuickTags();
      showToast(added ? `已添加 ${added} 个快捷标签` : '当前标签均已在快捷列表中');
    });

    // 快捷标签配置入口（最多 9 个槽位，对应数字键 1–9，PATCH 同步 quickTags）
    el.quickTagConfigBtn.addEventListener('click', () => {
      const show = el.quickTagEditor.hidden;
      el.quickTagEditor.hidden = !show;
      if (show) {
        el.quickTagInput.value = (state.userdata.quickTags || []).join(', ');
        el.quickTagInput.focus();
      }
    });
    el.quickTagCancelBtn.addEventListener('click', () => { el.quickTagEditor.hidden = true; });
    const applyQuickTagEditor = () => {
      const arr = [];
      for (const raw of el.quickTagInput.value.split(/[,，]/)) {
        const s = raw.trim();
        if (s && !arr.includes(s)) arr.push(s);
      }
      state.userdata.quickTags = arr.slice(0, 9);
      schedulePatch([], true);
      renderQuickTags();
      el.quickTagEditor.hidden = true;
      showToast(`已保存 ${state.userdata.quickTags.length} 个快捷标签（数字键 1–9）`);
    };
    el.quickTagApplyBtn.addEventListener('click', applyQuickTagEditor);
    el.quickTagInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyQuickTagEditor(); }
    });

    el.tagInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const val = el.tagInput.value.trim();
      if (!val) return;
      const ud = getUD(state.currentHash);
      if (!ud.tags.includes(val)) ud.tags.push(val);
      el.tagInput.value = '';
      schedulePatch(state.currentHash);
      renderTagEditor();
      refreshCard(state.currentHash);
      renderTagFilter();
    });

    el.groupInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const val = el.groupInput.value.trim();
      if (!val) return;
      const ud = getUD(state.currentHash);
      if (!ud.groups.includes(val)) ud.groups.push(val);
      el.groupInput.value = '';
      schedulePatch(state.currentHash);
      renderGroupEditor();
      refreshCard(state.currentHash);
      renderGroupFilter();
      populateGroupOptions();
    });

    // ---- 批量选择 / 底部悬浮操作栏（T3.1） ----
    el.selectAllBtn.addEventListener('click', () => {
      if (!state.lastFiltered.length) { showToast('当前筛选结果为空', true); return; }
      for (const v of state.lastFiltered) state.selectedHashes.add(v.hash);
      updateSelectionUI();
      showToast(`已选中当前结果 ${state.lastFiltered.length} 部`);
    });
    el.clearSelectBtn.addEventListener('click', clearSelection);
    el.batchClearBtn.addEventListener('click', clearSelection);

    const parseBatchInput = (input) => input.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);

    el.batchAddTagBtn.addEventListener('click', () => {
      const tags = parseBatchInput(el.batchTagInput);
      if (!tags.length) { showToast('请先输入标签', true); return; }
      batchMutate('批量加标签', (ud) => {
        let ch = false;
        for (const t of tags) if (!ud.tags.includes(t)) { ud.tags.push(t); ch = true; }
        return ch;
      });
      el.batchTagInput.value = '';
    });
    el.batchRemoveTagBtn.addEventListener('click', () => {
      const tags = parseBatchInput(el.batchTagInput);
      if (!tags.length) { showToast('请先输入要移除的标签', true); return; }
      batchMutate('批量删标签', (ud) => {
        const next = ud.tags.filter((t) => !tags.includes(t));
        if (next.length === ud.tags.length) return false;
        ud.tags = next;
        return true;
      });
      el.batchTagInput.value = '';
    });
    el.batchAddGroupBtn.addEventListener('click', () => {
      const groups = parseBatchInput(el.batchGroupInput);
      if (!groups.length) { showToast('请先输入分组名', true); return; }
      batchMutate('批量加分组', (ud) => {
        let ch = false;
        for (const g of groups) if (!ud.groups.includes(g)) { ud.groups.push(g); ch = true; }
        return ch;
      });
      el.batchGroupInput.value = '';
    });
    el.batchRemoveGroupBtn.addEventListener('click', () => {
      const groups = parseBatchInput(el.batchGroupInput);
      if (!groups.length) { showToast('请先输入要移出的分组名', true); return; }
      batchMutate('批量移出分组', (ud) => {
        const next = ud.groups.filter((g) => !groups.includes(g));
        if (next.length === ud.groups.length) return false;
        ud.groups = next;
        return true;
      });
      el.batchGroupInput.value = '';
    });
    el.batchFavBtn.addEventListener('click', () => {
      batchMutate('批量收藏', (ud) => {
        if (ud.favorite) return false;
        ud.favorite = true;
        return true;
      });
    });
    el.batchUnfavBtn.addEventListener('click', () => {
      batchMutate('批量取消收藏', (ud) => {
        if (!ud.favorite) return false;
        ud.favorite = false;
        return true;
      });
    });

    // ---- 大图下方"设为封面"按钮（T3.2） ----
    el.setCoverBtn.addEventListener('click', () => setCover(modalFrameIdx));

    // ---- 浏览模式切换（本地 / 局域网 / 手机） ----
    if (el.modeSwitch) {
      el.modeSwitch.addEventListener('click', (e) => {
        const b = e.target.closest('button[data-mode]');
        if (!b) return;
        applyAppMode(b.dataset.mode, true);
        if (b.dataset.mode === 'lan') showToast('已切换到局域网模式（仅网页播放，隐藏本地打开功能）');
        else if (b.dataset.mode === 'mobile') showToast('已切换到手机模式（适配触屏，仅网页播放）');
        else showToast('已切换回本地模式（完整功能）');
      });
    }
    if (el.lanInfoCloseBtn) {
      el.lanInfoCloseBtn.addEventListener('click', () => {
        lanInfoDismissed = true;
        el.lanInfoBar.hidden = true;
      });
    }

    // ---- 媒体库管理弹窗 & 九格同播弹窗 ----
    bindLibraryEvents();
    bindNinePlayEvents();
  }

  // ---------------- 启动 ----------------
  setupObserver();
  bindEvents();
  try {
    const urlMode = new URLSearchParams(location.search).get('mode');
    const savedMode = localStorage.getItem(APP_MODE_LS_KEY);
    const coarseSmall = window.matchMedia && window.matchMedia('(max-width: 768px) and (pointer: coarse)').matches;
    const initMode = LVMCore.resolveAppMode({
      urlMode,
      savedMode,
      ua: navigator.userAgent || '',
      hostname: location.hostname,
      coarseSmall,
    });
    applyAppMode(initMode, false);
  } catch (_) {
    applyAppMode('local', false);
  }
  syncHeaderHeight();
  const hdrEl = document.querySelector('.app-header');
  if (hdrEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(syncHeaderHeight).observe(hdrEl);
  }
  window.addEventListener('resize', syncHeaderHeight);
  try {
    const saved = localStorage.getItem(VIEW_LS_KEY);
    if (saved === 'grid' || saved === 'quad' || saved === 'nine' || saved === 'list') state.viewMode = saved;
    const savedSize = parseInt(localStorage.getItem(PAGE_SIZE_LS_KEY) || '', 10);
    if (VALID_PAGE_SIZES.includes(savedSize)) state.pageSize = savedSize;
  } catch (_) {}
  el.pageSizeSelect.value = String(state.pageSize);

  loadIndex().then(async () => {
    await loadUserData();
    updatePersistBadge();
    state.dirTree = LVMCore.buildDirTree(state.videos);
    state.dirTree.roots.forEach((r) => state.expandedDirs.add(r.path));
    setViewMode(state.viewMode); // 触发首次渲染
  }).catch((e) => {
    el.empty.hidden = false;
    el.emptyMsg.innerHTML = '无法读取 <code>video_cache/index.json</code>（或内嵌 <code>index.js</code>）。<br/>' +
      '请先运行 <code>node build.js --dir &lt;视频目录&gt;</code> 生成缓存；<br/>' +
      'file:// 直开需存在 <code>video_cache/index.js</code>；或改用 <code>node serve.js</code> 后访问 http://localhost:8787/。';
    el.stats.textContent = '';
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', init);
}

// Node 零依赖测试导出（浏览器中 module 未定义，自动跳过）
if (typeof module !== 'undefined' && module.exports) {
  module.exports = LVMCore;
}