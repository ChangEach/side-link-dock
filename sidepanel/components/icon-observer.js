// 图标懒加载：只有进入（或接近）视口的图标才真正创建 Image 发起加载。
// 配合首字母占位，解决一次渲染上百个图标时的请求风暴。

const loadedImages = new Map();  // 跨渲染复用：URL -> 已解码的 img 模板
const pendingLoads = new Map();  // 同一 URL 的并发加载去重：URL -> { loader, nodes }
let observer = null;

function applyImage(node, img) {
  node.textContent = '';
  node.classList.add('has-img'); // 覆盖 .nav-letter 的占位背景（现由 CSS 类提供）
  img.style.width = '100%';
  img.style.height = '100%';
  img.style.objectFit = 'contain';
  // 纯色 SVG 极性标记（data-icon-polarity="dark"|"light"）：转成 class，
  // 由 style.css 按 prefers-color-scheme 决定是否反色
  const polarity = node.dataset.iconPolarity;
  if (polarity === 'dark' || polarity === 'light') img.classList.add(`icon-mono-${polarity}`);
  node.appendChild(img);
  node.removeAttribute('data-icon-url');
}

function loadIcon(node, url) {
  if (!url) return;
  const cached = loadedImages.get(url);
  if (cached) {
    // 已加载过：克隆已解码的 img 模板，零请求、零解码
    applyImage(node, cached.cloneNode(false));
    return;
  }

  // 同一 URL 在首帧/搜索多次渲染中可能被多个节点同时请求。
  // 复用同一个 loader，避免重复发起 /_favicon/ 请求。
  let pending = pendingLoads.get(url);
  if (!pending) {
    const loader = new Image();
    const nodes = new Set();
    pending = { loader, nodes };
    pendingLoads.set(url, pending);
    loader.onload = () => {
      loadedImages.set(url, loader);
      pendingLoads.delete(url);
      for (const target of nodes) {
        // 期间可能已被高清图标回填改成别的 URL；此时不要用低清图覆盖
        if (target.isConnected && target.dataset.iconUrl === url) {
          applyImage(target, loader.cloneNode(false));
        }
      }
    };
    loader.onerror = () => {
      // 加载失败：保留首字母兜底，不缓存，以便日后重试
      pendingLoads.delete(url);
    };
    loader.src = url;
  }
  pending.nodes.add(node);
}

// blob URL 被 revoke 后调用：清掉已解码模板和未完成的加载，避免残留/泄漏
export function forgetIcon(url) {
  if (!url) return;
  loadedImages.delete(url);
  const pending = pendingLoads.get(url);
  if (pending) {
    pending.loader.onload = null;
    pending.loader.onerror = null;
    pendingLoads.delete(url);
  }
}

function ensureObserver() {
  if (observer) return observer;
  observer = new IntersectionObserver((entries, obs) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const node = entry.target;
      obs.unobserve(node);
      loadIcon(node, node.dataset.iconUrl);
    }
  }, {
    // 视口上下各提前 100px 预加载，快速滚动时图标已就位
    rootMargin: '100px 0px',
  });
  return observer;
}

// 后台预热拿到高清 URL 后增量回填：找到标记为该 host、且尚未加载图片的
// 占位节点，把图标 URL 换成高清 URL 并重新走加载链路。不阻塞首屏渲染。
export function upgradeIconsForHost(host, url, polarity = null) {
  if (!host || !url) return;
  document.querySelectorAll(`.nav-letter[data-icon-host="${CSS.escape(host)}"]`).forEach((node) => {
    // 已是该高清 URL 则跳过，避免重复加载
    if (node.dataset.iconUrl === url && node.classList.contains('has-img')) return;
    // 之前可能已加载了 /_favicon/ 的低清图：移除旧图，避免高清加载失败时残留旧图
    node.classList.remove('has-img');
    const oldImg = node.querySelector('img');
    if (oldImg) oldImg.remove();
    node.dataset.iconUrl = url;
    // 极性随 URL 同步更新；新结果非纯色时清除旧标记
    if (polarity === 'dark' || polarity === 'light') node.dataset.iconPolarity = polarity;
    else delete node.dataset.iconPolarity;
    loadIcon(node, url);
  });
}

// 每次渲染后调用：回填已缓存图标，对未缓存的占位节点挂观察
export function observeIcons(root) {
  if (!root) return;
  const obs = typeof IntersectionObserver === 'function' ? ensureObserver() : null;
  // 每次渲染会整体替换 DOM。先清空上一批节点的观察列表：那些已脱离 DOM、
  // 却从未进入视口的节点若继续被观察，会被单例 observer 强引用而累积。
  // 下面的 forEach 会把当前批次的新节点重新挂上。
  if (obs) obs.disconnect();
  root.querySelectorAll('.nav-letter[data-icon-url]').forEach((node) => {
    const url = node.dataset.iconUrl;
    if (!url) return;
    // 环境不支持 IntersectionObserver 时降级为立即加载
    if (!obs) {
      loadIcon(node, url);
      return;
    }
    // 已缓存：在同一同步调用栈内直接回填（loadIcon 内部走 cached 分支，
    // cloneNode 已解码模板，零请求零解码）。必须在 innerHTML 赋值后的当前
    // 调用栈完成，浏览器才不会先绘制一帧首字母占位造成闪烁。
    if (loadedImages.has(url)) {
      loadIcon(node, url);
      return;
    }
    // 未命中：保持懒加载，进入（或接近）视口才加载
    obs.observe(node);
  });
}
