// 高清图标：借第三方 favicondl 服务获取站点声明的高清图标。
// favicondl 的 JSON API 与图片代理通过 manifest 的 host_permissions 授权后访问；
// 浏览器 /_favicon/ 上限仅 64px，这里弥补这一差距。
//
// 直接使用 favicondl 的默认选择（响应顶层 proxyUrl/iconUrl）：服务方已按
// “全彩 SVG 优先，其次最大方形 PNG/ICO/WebP，mask-icon/maskable 降权”的规则
// 排序候选。扩展侧不再按 PNG 面积重排，避免覆盖服务方更合适的默认结果。
//
// 图片以 Blob 持久化到 IndexedDB（经 uploaded-icons.js，key 前缀 fd:），
// 内存 Map 存本次文档内的 blob URL。这样重开面板走本地 blob URL、零网络
// 请求（proxy 图片缓存头 max-age=0，仅靠 URL 缓存每次仍会重新下载）。
// 失败一律返回 null，由调用方回退 /_favicon/。
//
// 注意：favicondl 是第三方公共服务，这里只发送站点域名，不传用户数据；
// 服务不可用时自动回退浏览器 favicon，功能不受影响。

import { storeFaviconBlob, getFaviconBlob, getFaviconRecord, deleteFaviconBlob, listFaviconBlobs } from './uploaded-icons.js';
import { forgetIcon } from './icon-observer.js';

const API_BASE = 'https://favicondl.com/api/favicon';
const TIMEOUT = 8000;
const MAX_HOSTS = 40; // 单次预热最多处理的域名数，避免请求风暴
const FAILURE_TTL = 10 * 60 * 1000; // 失败域名的负缓存时长，与 favicondl 兜底源缓存对齐
const failedHosts = new Map(); // host -> 最近一次失败时间；避免刷新/拖拽后重复请求必失败的域名

// pageUrl(normalized host) -> 本地 blob URL（指向 IndexedDB 中的图片）
const memory = new Map();
// host -> 'dark' | 'light'：纯色 SVG 的字形明暗极性（无键 = 非纯色或未知）
const svgPolarity = new Map();
// 正在进行的请求去重：host -> Promise
const inflight = new Map();
// host -> AbortController：强制刷新时中止旧请求
const controllers = new Map();
// host -> generation：强制刷新时作废旧任务，防止旧结果覆盖新图标
const generations = new Map();
let hydrated = false;

function hostOf(pageUrl) {
  try {
    return new URL(pageUrl).hostname.toLowerCase();
  } catch (error) {
    return '';
  }
}

// 使用 favicondl 的默认选择：顶层 proxyUrl 指向服务方排序后的最佳图标代理，
// iconUrl 是对应的原始地址；仅当代理缺失时退回原始地址。
function pickProxyUrl(data) {
  return data.proxyUrl || data.iconUrl || '';
}

// ===== 纯色 SVG 明暗极性分析 =====
// 纯色 SVG 经 <img> 渲染时无法用 CSS 改内部 fill，也无法继承 currentColor：
// 暗色字形在深色主题、亮色字形在浅色主题都会融进背景。这里在下载后解析
// fill/stroke 颜色判断字形明暗极性，渲染层据此在主题不匹配时对 <img> 反色
// （见 style.css 的 .icon-mono-* 与 prefers-color-scheme 媒体查询）。

const NAMED_COLORS = {
  black: '#000000', white: '#ffffff', silver: '#c0c0c0',
  gray: '#808080', grey: '#808080', darkgray: '#a9a9a9', darkgrey: '#a9a9a9',
  lightgray: '#d3d3d3', lightgrey: '#d3d3d3', navy: '#000080', blue: '#0000ff',
  teal: '#008080', green: '#008000', red: '#ff0000', maroon: '#800000',
  orange: '#ffa500', yellow: '#ffff00', olive: '#808000', purple: '#800080',
  magenta: '#ff00ff', fuchsia: '#ff00ff', cyan: '#00ffff', aqua: '#00ffff',
  gold: '#ffd700', pink: '#ffc0cb',
};

// 解析单个颜色值为 {r,g,b,a}；不认识的值（none/transparent/currentColor/url()/var()）返回 null
function parseSvgColor(value) {
  const v = String(value || '').trim().toLowerCase();
  if (!v || /^(none|transparent|inherit|currentcolor|url\(|var\()/.test(v)) return null;
  let m = v.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    const h = m[1];
    if (h.length === 3) {
      return { r: parseInt(h[0] + h[0], 16), g: parseInt(h[1] + h[1], 16), b: parseInt(h[2] + h[2], 16), a: 1 };
    }
    if (h.length === 6 || h.length === 8) {
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16), a };
    }
    return null;
  }
  m = v.match(/^rgba?\(([^)]+)\)$/);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map((token) => {
      const n = parseFloat(token);
      return token.endsWith('%') ? (255 * n) / 100 : n;
    });
    if (parts.length < 3 || parts.slice(0, 3).some((n) => Number.isNaN(n))) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 && !Number.isNaN(parts[3]) ? parts[3] : 1 };
  }
  if (NAMED_COLORS[v]) return parseSvgColor(NAMED_COLORS[v]);
  return null;
}

// 字形相对亮度（0 黑 - 1 白）
function colorLuminance(c) {
  return (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
}

const FILL_ATTR_RE = /\b(?:fill|stroke)\s*=\s*["']([^"']+)["']/g;
const FILL_STYLE_RE = /\b(?:fill|stroke)\s*:\s*([^;"'}]+)/g;

// 分析 SVG 字形明暗极性：'dark'（暗字形，深色主题下需反色）| 'light'（亮字形，
// 浅色主题下需反色）| null（非纯色 / 混合色 / 中间灰，保守起见不做处理）。
export async function analyzeSvgPolarity(blob) {
  try {
    if (!blob || typeof blob.text !== 'function') return null;
    const text = await blob.text();
    if (!text || text.length > 512 * 1024) return null;
    // 含 currentColor 的 SVG 颜色不可知，交给渲染方；不轻率反色
    if (/currentcolor/i.test(text)) return null;
    const colors = [];
    let sawGradient = false;
    for (const re of [FILL_ATTR_RE, FILL_STYLE_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        const raw = m[1].trim();
        // 渐变引用（url(#...)）一票否决：渐变填充说明图形不是简单纯色，
        // 且渐变的 stop-color 无法可靠静态判定。若仅"跳过"，剩余的装饰色
        // /高光色会得出错误的单一极性（如 workbuddy.cn 的彩色渐变 logo 被
        // 误判为 light，浅色主题被整体反色而错乱）。
        if (/^url\(/i.test(raw)) { sawGradient = true; continue; }
        const c = parseSvgColor(raw);
        // 透明度极低的颜色视为不可见装饰，不参与判断
        if (c && c.a >= 0.2) colors.push(c);
      }
    }
    if (sawGradient) return null;
    // 无任何颜色声明：SVG 默认 fill 为黑
    if (!colors.length) return 'dark';
    const lums = colors.map(colorLuminance);
    if (lums.every((l) => l < 0.45)) return 'dark';
    if (lums.every((l) => l > 0.55)) return 'light';
    // 中间灰（两主题尚可辨认）或多色混合（彩色品牌标）：不动
    return null;
  } catch (error) {
    return null;
  }
}

// 冷启动时从 IndexedDB 读回所有 favicon Blob，重建 blob URL 到内存。
// 与 loadState 并行调用，使首次渲染就能命中本地图标（零网络、消除首屏延迟）。
export async function hydrateFromStorage() {
  if (hydrated) return;
  hydrated = true;
  try {
    const records = await listFaviconBlobs();
    for (const { host, blob, meta } of records) {
      cacheBlob(host, blob, meta);
    }
  } catch (error) { /* IndexedDB 不可用时忽略，退化为运行时获取 */ }
}

// 同步读取内存缓存，供 resolveIcon 渲染时使用
export function peekHighResUrl(pageUrl) {
  const host = hostOf(pageUrl);
  return (host && memory.get(host)) || '';
}

// 同步读取纯色 SVG 极性（'dark'|'light'|null），渲染层据此打反色标记
export function peekHighResPolarity(pageUrl) {
  const host = hostOf(pageUrl);
  return (host && svgPolarity.get(host)) || null;
}

// Blob 转成本地 blob URL 并登记到内存
function cacheBlob(host, blob, polarity = null) {
  // 先释放该 host 旧的 blob URL，避免泄漏
  const old = memory.get(host);
  if (old && old.startsWith('blob:')) { URL.revokeObjectURL(old); forgetIcon(old); }
  if (polarity) svgPolarity.set(host, polarity);
  else svgPolarity.delete(host);
  const url = URL.createObjectURL(blob);
  memory.set(host, url);
  return url;
}

// 获取单个站点的高清图标（本地 blob URL）。成功返回 URL，失败返回 null。
// force=true 时绕过内存缓存强制重新拉取，并覆盖 IndexedDB 中的 Blob
// （用于"再次获取"按钮）。
export function fetchHighResUrl(pageUrl, force = false) {
  const host = hostOf(pageUrl);
  if (!host) return Promise.resolve(null);
  if (force) {
    // 中止该 host 尚未完成的旧请求，并作废旧任务的所有后续写入
    const oldController = controllers.get(host);
    if (oldController) oldController.abort();
    controllers.delete(host);
    const old = memory.get(host);
    if (old && old.startsWith('blob:')) { URL.revokeObjectURL(old); forgetIcon(old); }
    memory.delete(host);
    svgPolarity.delete(host);
    inflight.delete(host);
    generations.set(host, (generations.get(host) || 0) + 1);
    failedHosts.delete(host); // 强制获取时清除负缓存，给用户重试机会
  }
  if (memory.has(host)) return Promise.resolve(memory.get(host));
  if (inflight.has(host)) return inflight.get(host);

  const token = generations.get(host) || 0;
  const controller = new AbortController();
  controllers.set(host, controller);
  let succeeded = false;
  let skippedByNegativeCache = false;

  const task = (async () => {
    const timer = setTimeout(() => controller.abort(), TIMEOUT);
    // generations 首次访问该 host 时为 undefined，按 0 处理；否则所有首次请求都会误判为过期
    const isCurrent = () => token === (generations.get(host) || 0);
    try {
      // 内存未命中（冷启动 hydrate 之后仍缺）时，先看 IndexedDB 有没有。
      // force 时跳过兜底，强制走网络重新拉取。
      if (!force) {
        const blob = await getFaviconBlob(host);
        if (!isCurrent()) return null;
        if (blob) {
          succeeded = true;
          failedHosts.delete(host);
          return cacheBlob(host, blob);
        }
        // 负缓存：刚失败过的域名在 TTL 内直接放弃，避免每次刷新/拖拽都重查
        const failedAt = failedHosts.get(host);
        if (failedAt && Date.now() - failedAt < FAILURE_TTL) {
          skippedByNegativeCache = true; // 不要因命中负缓存而续期，否则 TTL 永远不过期
          return null;
        }
      }
      // 加时间戳绕过 favicondl 的 CDN 缓存，确保拿到最新结果
      const resp = await fetch(
        `${API_BASE}?url=${encodeURIComponent(host)}&format=json&_=${Date.now()}`,
        { signal: controller.signal, cache: 'no-store' },
      );
      if (!isCurrent()) return null;
      if (!resp.ok) return null;
      const data = await resp.json();
      if (!isCurrent()) return null;
      if (!data || data.ok === false) return null;
      // 不要按 source 跳过 Google S2 / DuckDuckGo 兜底：这些源也可能返回可用图标
      // （如 chat.deepseek.com 的 google_s2 代理返回 200 PNG）。是否可用以代理请求
      // 结果为准；失败由下方的 failedHosts 负缓存抑制重复请求。
      // 直接采用 favicondl 的默认选择（proxyUrl/iconUrl）
      const proxyUrl = pickProxyUrl(data);
      if (!proxyUrl) return null;
      // 把图片下载成 Blob（CORS 允许），存 IndexedDB 供重开面板复用
      const imgResp = await fetch(proxyUrl, { signal: controller.signal });
      if (!isCurrent()) return null;
      if (!imgResp.ok) return null;
      const blob = await imgResp.blob();
      if (!isCurrent()) return null;
      if (!blob || !blob.size) return null;
      // 纯色 SVG：分析字形明暗极性，供渲染层按主题反色
      let polarity = null;
      if ((data.format === 'svg') || /svg/i.test(blob.type || '')) {
        polarity = await analyzeSvgPolarity(blob);
        if (!isCurrent()) return null;
      }
      await storeFaviconBlob(host, blob, polarity); // 同 key 覆盖，"再次获取"自动更新
      if (!isCurrent()) return null;
      succeeded = true;
      return cacheBlob(host, blob, polarity);
    } catch (error) {
      return null;
    } finally {
      clearTimeout(timer);
      // 只删除自己注册的那条，避免 force 重发时旧请求误删新引用
      if (controllers.get(host) === controller) controllers.delete(host);
      if (inflight.get(host) === task) inflight.delete(host);
      if (!succeeded && !skippedByNegativeCache) failedHosts.set(host, Date.now());
    }
  })();

  inflight.set(host, task);
  return task;
}

// 读取已缓存的 favicondl 图标 URL（内存 → IndexedDB），不触发任何网络请求。
// 用于编辑回显：即便 hydrate 尚未完成，也能从 IndexedDB 取回缓存图标。
export async function getCachedHighResUrl(pageUrl) {
  const host = hostOf(pageUrl);
  if (!host) return '';
  if (memory.has(host)) return memory.get(host);
  // 刷新进行中时不从 IndexedDB 回填旧缓存，避免覆盖新结果
  if (inflight.has(host)) return '';
  try {
    const record = await getFaviconRecord(host);
    if (inflight.has(host)) return '';
    return record ? cacheBlob(host, record.blob, record.meta) : '';
  } catch (error) {
    return '';
  }
}

// 是否已缓存 favicondl 高清图标（内存 blob URL 或 IndexedDB Blob）。
// 批量获取据此跳过已缓存项，避免无谓请求。
export async function isHighResCached(pageUrl) {
  const host = hostOf(pageUrl);
  if (!host) return false;
  if (memory.has(host)) return true;
  // 刷新进行中：视为未缓存，让调用方复用正在进行的那次请求
  if (inflight.has(host)) return false;
  try {
    const blob = await getFaviconBlob(host);
    return Boolean(blob) && !inflight.has(host);
  } catch (error) {
    return false;
  }
}

// 批量获取：对已按种类过滤好的项，以受限并发窗口逐个获取，避免瞬间打出
// 过多请求。默认跳过已缓存项；force=true 时全部重新拉取并覆盖缓存。
// 进度通过 onProgress 回报；items: [{ url }]；返回统计对象。
export async function batchFetchHighRes(items, onProgress, force = false) {
  const pending = [];
  const seenHosts = new Set();
  let skipped = 0;
  for (const item of items || []) {
    const url = item && item.url;
    if (!url) continue;
    // 图标缓存以 host 为 key：同一域名只处理一次，避免并发重复请求
    const host = hostOf(url);
    if (!host || seenHosts.has(host)) continue;
    seenHosts.add(host);
    // 强制模式：不跳过缓存，全部重新获取
    if (!force && await isHighResCached(url)) skipped += 1;
    else pending.push(url);
  }

  const total = pending.length;
  let done = 0;
  let succeeded = 0;
  let failed = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < total) {
      const url = pending[cursor++];
      const result = await fetchHighResUrl(url, force);
      if (result) succeeded += 1;
      else failed += 1;
      done += 1;
      if (typeof onProgress === 'function') onProgress(done, total, succeeded, failed);
    }
  };

  // 并发窗口取 MIN(5, total)，避免对第三方服务瞬间请求风暴
  if (total > 0) {
    const workers = Array.from({ length: Math.min(5, total) }, () => worker());
    await Promise.all(workers);
  }
  return { total, succeeded, failed, skipped };
}

// 删除某站点的 favicon 缓存（可选清理入口）
export function clearHighRes(host) {
  const controller = controllers.get(host);
  if (controller) controller.abort();
  controllers.delete(host);
  generations.set(host, (generations.get(host) || 0) + 1);
  inflight.delete(host);
  failedHosts.delete(host);
  const old = memory.get(host);
  if (old && old.startsWith('blob:')) { URL.revokeObjectURL(old); forgetIcon(old); }
  memory.delete(host);
  svgPolarity.delete(host);
  return deleteFaviconBlob(host);
}

// 批量预热：并发但限量。已缓存的项直接同步返回，不重复请求。
// onReady(host, url) 在每个新结果到达时回调，供调用方增量更新已渲染的图标。
// 注意：调用方不应 await 本函数阻塞首屏——渲染前用 hydrateFromStorage 命中缓存，
// 未命中的站点走后台获取 + onReady 增量回填。
export function preloadHighRes(pageUrls, onReady) {
  const hosts = [...new Set((pageUrls || []).map(hostOf).filter(Boolean))].slice(0, MAX_HOSTS);
  const tasks = hosts.map(async (host) => {
    const had = memory.has(host);
    const url = await fetchHighResUrl('https://' + host + '/');
    // 只对本次新获取的项回调（已缓存的渲染时已命中，无需更新）；
    // 极性一并回调，供回填时打反色标记
    if (!had && url && typeof onReady === 'function') onReady(host, url, svgPolarity.get(host) || null);
  });
  return Promise.allSettled(tasks);
}
