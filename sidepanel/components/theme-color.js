// 主题色派生：把用户选的主色（hex）转成整套界面色板。
// 借鉴 Chrome/Material 动态配色思路：在 OKLCH 感知均匀色彩空间里，
// 把主色以小比例混入中性底，得到"轻微染色"的背景色系；强调色系则
// 按浅/深模式取不同明度，保证对比度。危险色等语义色保持不动。

// 15 个预设色取自 Chromium 官方源码，顺序与 Chrome/Edge「自定义外观」面板一致：
// - 前两个是默认色（default blue / default grey），深浅两半由 Edge 截图逐像素
//   采样并与 color_utils.ts 的 LIGHT_BASELINE_BLUE/GREY_COLOR 交叉验证：
//     默认蓝: #0B57D0(深) / #D3E3FD(浅)
//     默认灰: #272320(深) / #E3E3E3(浅)
// - 其余 13 个来自 customize_chrome_colors.cc 的 kDynamicCustomizeChromeColors 数组。
//   variant 是浏览器派生深浅色对的算法：TonalSpot=彩色调色板，Neutral=中性灰调色板。
//   每项可选 pair 直接指定深浅两半；缺省时由 swatchPair 从 seed 派生。
// id 必须唯一：Blue/Cool Grey 同为 #8CABE4、Rose/Pink 同为 #F3B2BE，
// 靠 variant 区分，高亮判定必须用 id 而非 hex（否则成对的会一起高亮）。
export const PRESET_COLORS = [
  { id: 'default-blue', hex: '#0B57D0', name: '默认蓝', pair: { light: '#D3E3FD', dark: '#0B57D0' } },
  { id: 'default-grey', hex: '#272320', name: '默认灰', pair: { light: '#E3E3E3', dark: '#272320' } },
  { id: 'blue', hex: '#8CABE4', name: '蓝色', variant: 'tonal' },     // id=2  Blue
  { id: 'cool-grey', hex: '#8CABE4', name: '冷灰', variant: 'neutral' },   // id=3  Cool Grey
  { id: 'grey', hex: '#888888', name: '灰色', variant: 'neutral' },   // id=4  Grey
  { id: 'aqua', hex: '#26A69A', name: '青绿', variant: 'tonal' },     // id=5  Aqua
  { id: 'green', hex: '#00FF00', name: '绿色', variant: 'tonal' },     // id=6  Green
  { id: 'viridian', hex: '#87BA81', name: '翠绿', variant: 'neutral' },   // id=7  Viridian
  { id: 'citron', hex: '#FADF73', name: '香橼黄', variant: 'tonal' },   // id=8  Citron
  { id: 'orange', hex: '#FF8000', name: '橙色', variant: 'tonal' },     // id=9  Orange
  { id: 'apricot', hex: '#FCDBC9', name: '杏色', variant: 'neutral' },   // id=10 Apricot
  { id: 'rose', hex: '#F3B2BE', name: '玫瑰', variant: 'tonal' },     // id=11 Rose
  { id: 'pink', hex: '#F3B2BE', name: '粉色', variant: 'neutral' },   // id=12 Pink
  { id: 'fuchsia', hex: '#FF00FF', name: '紫红', variant: 'tonal' },     // id=13 Fuchsia
  { id: 'violet', hex: '#E5D5FC', name: '紫罗兰', variant: 'tonal' },   // id=14 Violet
];

// 浏览器默认蓝（GM3 baseline blue = 0xff0b57d0），初次安装的默认主题色。
// 取自 chromium ui/webui/resources/cr_components/theme_color_picker/color_utils.ts
export const DEFAULT_THEME_COLOR = '#0B57D0';

// HSL -> hex（用于彩虹 hue 条：固定饱和度/明度，仅色相变化）
export function hslToHex(h, s, l) {
  s /= 100; l /= 100;
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => Math.round(255 * (l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))));
  return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('').toUpperCase();
}

// 取色 -> 色相（用于彩虹条回显当前色位置）
export function hexToHue(hex) {
  const hsl = hexToHsl(hex);
  return hsl ? hsl.h : 217;
}

// 双色圆点的两半：Chrome 用 TonalSpot/Neutral 从 seed 派生深浅色对，
// 这里用 HSL 做等价的近似——tonal 保留饱和度出彩色对，neutral 降饱和出灰调对。
// 传入预设色对象：若带显式 pair（默认色，实测值）则直接返回；否则从 seed 派生。
// 返回 { light, dark }，用于圆点的对角渐变。
export function swatchPair(color) {
  if (color && color.pair) return color.pair;
  const hex = typeof color === 'string' ? color : (color && color.hex) || DEFAULT_THEME_COLOR;
  const variant = color && color.variant;
  const hsl = hexToHsl(hex) || hexToHsl(DEFAULT_THEME_COLOR);
  const neutral = variant === 'neutral';
  // neutral 变体：Chrome 出中性灰调色板，饱和度设为 0（灰色不出红相）
  if (neutral) {
    return {
      light: hslToHex(0, 0, 88),
      dark: hslToHex(0, 0, 42),
    };
  }
  // tonal 变体：保留色相出彩色对
  return {
    light: hslToHex(hsl.h, Math.max(35, hsl.s - 12), 88),
    dark: hslToHex(hsl.h, Math.max(45, hsl.s), 46),
  };
}

// hex -> {h,s,l}
function hexToHsl(hex) {
  const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(String(hex || '').trim());
  if (!m) return null;
  let r = parseInt(m[1], 16) / 255;
  let g = parseInt(m[2], 16) / 255;
  let b = parseInt(m[3], 16) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0, s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (max === g) h = ((b - r) / d + 2);
    else h = ((r - g) / d + 4);
    h /= 6;
  }
  return { h: Math.round(h * 360), s: Math.round(s * 100), l: Math.round(l * 100) };
}

// 校验 hex 合法性
export function normalizeColor(value) {
  const hsl = hexToHsl(value);
  return hsl ? String(value).trim().toUpperCase() : null;
}

// 派生整套 CSS 变量。isDark 决定中性底色与强调色明度。
// 背景色用 CSS color-mix(in oklch,...) 让浏览器在感知均匀空间里混色，
// 得到"带一点主题色相"的中性色，而非刺眼的主题色本身。
function deriveThemeVars(color, isDark) {
  const hsl = hexToHsl(color) || hexToHsl(DEFAULT_THEME_COLOR);
  const { h, s } = hsl;

  // —— 背景色系：主题色轻微混入中性底 ——
  // 浅色底：白底 + 少量主题色；深色底：深灰底 + 少量主题色。
  const tint = (pct, base) => `color-mix(in oklch, ${color} ${pct}, ${base})`;
  const bg = isDark ? tint('5%', '#14161a') : tint('4%', '#ffffff');
  const bgSecondary = isDark ? tint('8%', '#20232a') : tint('7%', '#f7f8fa');
  const bgHover = isDark ? tint('12%', '#2b2f37') : tint('11%', '#eef1f5');
  const border = isDark ? tint('12%', '#3a3f48') : tint('12%', '#e5e7eb');
  // 顶栏半透明：混色基础上带 86% 不透明度，保留毛玻璃效果
  const topbarBg = isDark
    ? `color-mix(in oklch, ${color} 5%, #14161a / 86%)`
    : `color-mix(in oklch, ${color} 4%, #ffffff / 86%)`;

  // —— 强调色系 ——
  const accentL = isDark ? Math.min(72, Math.max(62, hsl.l + 12)) : Math.min(52, Math.max(40, hsl.l));
  const accent = `hsl(${h} ${s}% ${accentL}%)`;
  const soft = isDark
    ? `hsl(${h} ${Math.max(35, s - 20)}% 28%)`
    : `hsl(${h} ${Math.max(60, s - 10)}% 94%)`;
  const dropBg = isDark ? `hsl(${h} ${Math.max(35, s - 15)}% 30%)` : `hsl(${h} ${Math.max(60, s - 10)}% 90%)`;
  const dropRing = `hsl(${h} ${s}% ${isDark ? 62 : 52}% / ${isDark ? 0.22 : 0.16})`;
  const dropBorder = `hsl(${h} ${s}% ${isDark ? 65 : 50}% / ${isDark ? 0.6 : 0.45})`;

  return {
    '--bg': bg,
    '--bg-secondary': bgSecondary,
    '--bg-hover': bgHover,
    '--border': border,
    '--topbar-bg': topbarBg,
    '--accent': accent,
    '--accent-soft': soft,
    '--drop-bg': dropBg,
    '--drop-ring': dropRing,
    '--drop-border': dropBorder,
  };
}

// 把派生的变量写到 documentElement；传入无效颜色时移除覆盖，回退到 CSS 默认
export function applyThemeColor(color, isDark) {
  const root = document.documentElement.style;
  const normalized = normalizeColor(color);
  if (!normalized) {
    Object.keys(deriveThemeVars(DEFAULT_THEME_COLOR, isDark)).forEach((k) => root.removeProperty(k));
    return;
  }
  const vars = deriveThemeVars(normalized, isDark);
  for (const [key, value] of Object.entries(vars)) root.setProperty(key, value);
}
