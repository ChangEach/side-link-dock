# Side Link Dock

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](manifest.json) [![Manifest V3](https://img.shields.io/badge/Manifest-V3-green.svg)](manifest.json) [![Platform](https://img.shields.io/badge/platform-Edge-blueviolet.svg)](#安装)

🌐 **官网**：[changeach.github.io/side-link-dock](https://changeach.github.io/side-link-dock/)

> 一个把常用网址与浏览器书签收进**侧边栏**的浏览器扩展。点开即用，可搜索、可分组、可拖拽排序，图标与主题都能自定义。

基于 Chrome / Edge **Manifest V3**，纯原生 HTML + CSS + ES Module，**无需构建、无第三方运行时依赖**。所有数据默认只保存在本地浏览器，不上传任何服务器。

---

## 目录

- [功能特性](#功能特性)
- [界面预览](#界面预览)
- [安装](#安装)
- [使用指南](#使用指南)
- [权限与隐私](#权限与隐私)
- [技术实现](#技术实现)
- [项目结构](#项目结构)
- [本地开发](#本地开发)
- [许可证](#许可证)

---

## 功能特性

### 导航与分组
- 按分类整理网址，导航项以「图标 + 标题」网格展示，点击在新标签页打开
- 分类可折叠 / 展开，可新建、重命名、删除；导航项支持增删改
- **分类和导航项均可拖拽排序**，导航项还能跨分类移动
- 删除导航项 / 分类后提供**撤销**；「恢复默认导航」带 5 秒倒计时确认与撤销

### 我的书签
- 把浏览器书签树作为只读虚拟分类接入侧边栏，支持文件夹下钻与面包屑返回
- 书签位置可设在队首 / 队尾，可记住上次下钻路径
- 完全只读：不修改、不上传你的书签

### 搜索
- 名称 / 网址实时搜索（150ms 防抖），支持 **拼音首字母**匹配（例如 `zh` 搜到「知乎」、`bili` 搜到「bilibili」）
- `↑` / `↓` 键循环选择，`Enter` 打开，`Esc` 清空
- 输入疑似网址时提供「网址直达」，可在设置里关闭

### 图标系统
- 四级图标来源：上传图标 → favicondl 高清图标缓存 → 浏览器内置 favicon → 首字母占位（零网络）
- 一键获取当前页网址 / 标题并添加为导航；分组合并展示「获取 / 强制获取」批量按钮
- 对**纯色 SVG** 自动分析明暗极性，跟随系统浅色 / 深色主题自动反色，不会在深色背景下变成一团黑
- 上传图标保存在本地 IndexedDB，支持点击选择与拖拽上传

### 外观与个性化
- 15 组预设主题色 + 自定义取色器，颜色在 OKLCH 空间派生整套界面变量
- 三档图标尺寸（小 / 中 / 大），自动联动首字符号与标题
- 跟随系统 `prefers-color-scheme` 自动切换明暗主题

### 数据与快捷键
- JSON 导出 / 导入（合并或覆盖），便于备份和迁移
- `Alt + N` 打开 / 关闭侧边栏，`Alt + Shift + N` 添加当前页；快捷键可在浏览器设置中改绑
- 快捷键仅在浏览器内生效，不注册全局系统热键

---

## 界面预览

<table>
  <tr>
    <td align="center"><b>侧边栏主界面</b><br><img src="docs/screenshots/01-main.png" alt="侧边栏主界面" width="300"></td>
    <td align="center"><b>搜索与拼音匹配</b><br><img src="docs/screenshots/02-search.png" alt="搜索与拼音匹配" width="300"></td>
      <td align="center"><b>设置面板</b><br><img src="docs/screenshots/03-settings.png" alt="设置面板" width="300"></td>
    <td align="center"><b>深色主题</b><br><img src="docs/screenshots/04-dark.png" alt="深色主题" width="300"></td>
  </tr>
</table>


---

## 安装

### Edge 用户：从加载项商店安装（推荐）

在 **Microsoft Edge 加载项商店**搜索 **Side Link Dock**，点击获取即可。这是最简单的方式，推荐 Edge 用户使用。
如果搜索不到，请直接访问https://microsoftedge.microsoft.com/addons/detail/keplgeoaaghghkknblbfhbkbghejdhoc
> 本扩展目前**仅在 Edge 加载项商店发布**，暂未在 Chrome 网上应用店上架。

### Chrome 用户 / 从源码安装：开发者模式本地加载

Chrome 用户请通过开发者模式加载本扩展（扩展本身兼容 Chromium 内核，可正常运行）：

1. 下载或克隆本仓库到本地
2. Chrome 打开 `chrome://extensions`（Edge 用户则为 `edge://extensions`）
3. 打开右上角「**开发者模式**」
4. 点击「**加载已解压的扩展程序**」，选择本仓库根目录（即包含 `manifest.json` 的那一层）
5. 点击工具栏中的扩展图标；Chrome 用户可在地址栏输入 `chrome://extensions/shortcuts`、Edge 用户为 `edge://extensions/shortcuts` 检查 / 修改快捷键

> 无需 npm install、无需打包。修改源码后回到扩展详情页点「重新加载」即可生效。

---

## 使用指南

| 操作 | 方式 |
|---|---|
| 打开 / 关闭侧边栏 | `Alt + N`，或点击工具栏图标 |
| 添加当前页 | 侧边栏右上角 `+` 按钮，或 `Alt + Shift + N` |
| 搜索 | 点击搜索框输入名称 / 网址 / 拼音，`↑` `↓` 选择，`Enter` 打开 |
| 编辑导航项 | 导航项上右键 → 编辑 / 删除 |
| 拖拽排序 | 按住分类或导航项拖动；导航项可跨分类移动 |
| 批量获取高清图标 | 点击分类标题栏的刷新按钮，选择「获取」或「强制」 |
| 备份 / 迁移 | 设置面板 → 导出 JSON / 导入 JSON |
| 恢复默认 | 设置面板 → 恢复默认导航（5 秒后可确认，支持撤销） |

**受限页面**：`chrome://`、`edge://`、`about:` 等浏览器内部页面无法添加为导航项。

---

## 权限与隐私

本扩展只申请以下权限，且全部用于本地功能：

| 权限 | 用途 |
|---|---|
| `sidePanel` | 注册并显示侧边栏导航面板 |
| `storage` | 在本地保存分组、网址、设置与临时状态 |
| `favicon` | 读取浏览器缓存的站点图标用于展示 |
| `bookmarks` | 只读访问书签树，实现「我的书签」分类 |
| `tabs` | 读取当前标签页标题 / 网址以实现「添加当前页」 |
| `favicondl.com` 主机权限 | 向第三方图标服务请求站点图标（**仅发送域名**） |

**数据说明**：

- 分组、网址、设置保存在 `chrome.storage.local`；上传图标与高清图标缓存在本地 IndexedDB
- 不收集、不上传任何用户数据，没有账号系统，没有遥测
- 第三方图标服务不可达时自动回退到浏览器内置 favicon，不影响核心功能
- 导出 JSON 不包含上传图片与图标缓存

完整条款见[隐私政策](https://changeach.github.io/side-link-dock/privacy.html)。

---

## 技术实现

- **Manifest V3**：`side_panel` + `background` service worker，点击工具栏图标由浏览器原生处理以保留用户手势
- **零构建**：原生 ES Module，浏览器直接加载；单页 DOM 渲染 + 事件委托
- **图标链路**：`resolveIcon()` 同步返回图标来源，首字母占位实现零等待首屏；`IntersectionObserver` + 并发去重实现懒加载；高清图标、上传图标以 Blob URL 存入 IndexedDB
- **并发安全**：高清图标请求使用 generation token + `AbortController`，强制刷新时作废旧任务，避免竞态覆盖
- **主题系统**：主色在 OKLCH 空间用 `color-mix()` 派生整套界面 CSS 变量；纯色 SVG 通过分析 `fill` / `stroke` 亮度判定极性，渐变 / 多色 / `currentColor` 保守跳过
- **拼音匹配**：内置常用汉字拼音表，支持全拼与首字母

---

## 项目结构

```
Side Link Dock/
├── manifest.json              # MV3 声明：权限、侧边栏、后台、快捷键
├── background.js              # 面板行为、标签切换广播、添加当前页命令
├── data/
│   └── default-nav.json       # 默认导航种子数据
├── icons/                     # 扩展图标 16/32/48/128
├── sidepanel/
│   ├── index.html             # 侧边栏页面骨架
│   ├── style.css              # 全部样式与主题变量
│   ├── main.js                # 应用主控：状态、渲染、事件、业务编排
│   └── components/
│       ├── bookmarks.js       # 书签树读取与遍历
│       ├── favicon.js         # 图标来源决策与首字母占位
│       ├── highres-icon.js    # favicondl 高清图标与 SVG 极性分析
│       ├── icon-observer.js   # 图标懒加载与回填
│       ├── uploaded-icons.js  # 上传图标与 IndexedDB
│       ├── storage.js         # chrome.storage 读写与默认数据
│       ├── theme-color.js     # 主题色派生
│       ├── reorder.js         # 分类 / 导航项排序
│       └── utils.js           # URL 规范化、拼音匹配等工具
├── docs/screenshots/          # README 截图（见「界面预览」）
├── CODE_REVIEW.md             # 代码审查与修复记录
└── README.md
```

---

## 本地开发

```bash
# 无依赖、无构建步骤
# 1. 用浏览器加载仓库根目录（见「安装 - 方式 B」）
# 2. 修改源码后，在扩展详情页点击「重新加载」
# 3. 在侧边栏内右键「检查」打开 DevTools 调试
```

建议调试入口：

- 侧边栏页面：打开面板后右键 → 检查
- Service worker：扩展详情页 → `service worker` 检查链接
- 快捷键：扩展详情页 → 检查快捷键 / `edge://extensions/shortcuts`

---

## 许可证

[MIT](LICENSE) © Side Link Dock contributors

第三方服务：图标获取使用 [favicondl.com](https://favicondl.com/) 的公开接口，仅发送站点域名。该服务独立于本项目，其可用性不受本项目保证。
