# Side Link Dock

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE) [![Version](https://img.shields.io/badge/version-v1.1.0-blue.svg)](manifest.json) [![Manifest V3](https://img.shields.io/badge/Manifest-V3-green.svg)](manifest.json)

> 把常用网址与浏览器书签收进侧边栏的 Chrome / Edge 扩展。点开即用，可搜索、分组、拖拽排序；图标与主题均可自定义。

官网：[changeach.github.io/side-link-dock](https://changeach.github.io/side-link-dock/)

---

## 功能

| 功能 | 说明 |
|---|---|
| 侧边栏导航 | 分类整理网址，点击即开；支持新建 / 编辑 / 删除、折叠与拖拽排序 |
| 搜索 | 名称 / 网址实时搜索，支持拼音首字母、方向键选择、网址直达 |
| 我的书签 | 只读接入浏览器书签树，支持下钻、面包屑返回；可拖拽复制为导航项 |
| 图标 | 上传图标 → 高清图标缓存 → 浏览器 favicon → 首字母占位；纯色 SVG 自动适配明暗主题 |
| 外观 | 15 组预设主题色 + 自定义取色，三档图标尺寸，跟随系统浅色 / 深色 |
| 快捷键 | `Alt + N` 打开 / 关闭侧栏，`Alt + Shift + N` 添加当前页，可在浏览器设置中改绑 |
| 离线数据备份 | JSON 导出 / 导入分类与导航项，不含设置选项 |
| GitHub Gist 同步 | 可选；私有 Gist 仅同步分类与导航，设置保留在本地，LWW + 墓碑处理冲突。详见[同步指南](docs/GIST_SYNC_GUIDE.md) |

数据默认只保存在本地浏览器；Gist 同步需主动开启。

## 预览

| 功能展示 |
|---|
| <img src="docs/screenshots/00-all.png" alt="主界面" >  |

## 安装

- **Edge**：在 Microsoft Edge 加载项商店搜索 **Side Link Dock** 并安装。如果搜索不到，请直接访问 https://microsoftedge.microsoft.com/addons/detail/keplgeoaaghghkknblbfhbkbghejdhoc
- **Chrome / 源码**：Chrome 网上应用店暂未上架；下载仓库 → 打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择仓库根目录。

无需构建、无第三方运行时依赖。修改源码后在扩展详情页点「重新加载」即可。

## 使用

| 操作 | 方式 |
|---|---|
| 添加当前页 | 顶栏「书签 + 加号」按钮或 `Alt + Shift + N` |
| 新建分类 | 顶栏「文件夹 + 加号」按钮 |
| 编辑导航项 | 导航项右键 → 编辑 / 删除 |
| 获取高清图标 | 分类标题栏刷新按钮 → 获取 / 强制获取 |
| Gist 同步 | 设置 → Github Gist同步 → 填入 Token → 保存并连接 |

`chrome://`、`edge://`、`about:` 等浏览器内部页面无法添加为导航项。

## 权限与隐私

| 权限 | 用途 |
|---|---|
| `sidePanel` | 显示侧边栏 |
| `storage` | 本地保存导航数据与设置 |
| `favicon` | 读取缓存图标 |
| `bookmarks` | 只读访问书签树 |
| `tabs` | 读取当前页标题 / 网址 |
| `alarms` | 定时触发 Gist 同步 |
| `favicondl.com` | 请求站点图标，仅发送域名 |
| `api.github.com` | 用户启用后读写自己的私有 Gist |

无账号、无遥测。上传图标与图标缓存保存在本地 IndexedDB；导出 JSON 不包含图片。完整条款见[隐私政策](https://changeach.github.io/side-link-dock/privacy.html)。

## 开发

```bash
# 无依赖、无构建
# 浏览器加载仓库根目录后，在扩展详情页点击「重新加载」
# 侧边栏内右键「检查」打开 DevTools
```

## 许可证

[MIT](LICENSE) © Side Link Dock contributors

图标获取使用 [favicondl.com](https://favicondl.com/) 公开接口（仅发送域名），其可用性不受本项目保证。
