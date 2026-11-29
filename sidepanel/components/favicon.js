import { peekUploadUrl } from './uploaded-icons.js';
import { peekHighResUrl, peekHighResPolarity } from './highres-icon.js';

// 浅色主题：浅底深字（列表占位、浅色表单）
const LETTER_BG = [
  '#E6F1FB', '#E1F5EE', '#FAEEDA', '#FBEAF0',
  '#EEEDFE', '#EAF3DE', '#FAECE7', '#F1EFE8',
];
const LETTER_FG = [
  '#185FA5', '#0F6E56', '#854F0B', '#993556',
  '#534AB7', '#3B6D11', '#993C1D', '#5F5E5A',
];
// 深色主题：同色相的暗底亮字，融入深色 UI（索引与上面一一对应）
const LETTER_BG_DARK = [
  '#182b3e', '#16332b', '#3a2f18', '#3a2029',
  '#282542', '#26321c', '#38251e', '#2e2d28',
];
const LETTER_FG_DARK = [
  '#9ec5f0', '#8fd9bd', '#e8c98a', '#eda7bd',
  '#b8b0f0', '#bcd99c', '#edb39e', '#c9c6b8',
];

function getFaviconUrl(url, size = 64) {
  try {
    const base = chrome.runtime.getURL('/_favicon/');
    const target = new URL(base);
    target.searchParams.set('pageUrl', url);
    target.searchParams.set('size', String(size));
    return target.toString();
  } catch (error) {
    return '';
  }
}

// 图标来源优先级（均为同步返回，配合首字母占位实现零等待首屏）：
//  - letter：返回空 url，渲染层显示首字母占位（零网络）
//  - upload：返回预热好的本地 blob URL（零网络；未预热则空，回退首字母）
//  - 高清缓存（favicondl）：主动获取过的站点用它，本地 blob 零网络
//  - /_favicon/：兜底（浏览器缓存，上限 64px），进入视口后懒加载；
//    无缓存且加载失败时渲染层保留首字母（见 icon-observer.js）
export function resolveIcon(item, size = 64) {
  const custom = item && item.icon;
  if (custom && custom.type === 'letter') {
    return { url: '' };
  }
  if (custom && custom.type === 'upload') {
    return { url: peekUploadUrl(custom.value) };
  }
  const highRes = peekHighResUrl(item ? item.url : '');
  if (highRes) {
    // polarity：纯色 SVG 的字形明暗极性（'dark'|'light'|null），渲染层按主题反色
    return { url: highRes, polarity: peekHighResPolarity(item ? item.url : '') };
  }
  return { url: getFaviconUrl(item ? item.url : '', size) };
}

function hashString(value) {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

// 返回内联 CSS 变量：浅色值 + 深色值，由 CSS 的 prefers-color-scheme 自动切换。
// 这样主题切换时无需 JS 重渲染（表单打开中切主题也不会颜色错乱）。
export function getLetterStyle(title) {
  const index = hashString(String(title || '?')) % LETTER_BG.length;
  return {
    vars: `--lb-bg:${LETTER_BG[index]};--lb-fg:${LETTER_FG[index]};--dlb-bg:${LETTER_BG_DARK[index]};--dlb-fg:${LETTER_FG_DARK[index]}`,
  };
}

export function firstLetter(title) {
  const value = String(title || '?').trim();
  return value ? value.charAt(0).toUpperCase() : '?';
}
