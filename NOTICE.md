# 来源说明（fork 溯源）

阳飙是一个**分叉项目**，不是从零写的。这份文件说明哪些部分来自上游、哪些是新的，
以及上游的许可与版权归属。

## 上游

| 项 | 值 |
| --- | --- |
| 项目 | dsh-pet |
| 仓库 | https://github.com/PC2005-cloud/dsh-pet |
| 许可 | MIT |
| 版权 | Copyright (c) 2026 PC2005-cloud |
| 分叉时版本 | 0.3.5 |

上游是 DeepSeek Harness（DSH）的一个插件：宿主半侧跑在 DSH 的 Cordis 容器里，
浏览器半侧是 DSH Web UI 里的浮层，另有一套 Electron 桌面窗口层让宠物能上桌面。

## 本仓库中来自上游的部分

| 路径 | 来源 | 改动 |
| --- | --- | --- |
| `app/helper/main.js` | `runtime/electron-helper/main.js` | 去掉 DSH bridge 协议、宿主存活探测的管道依赖；DPI 决策改由入口注入；`loadFile` 改绝对路径；环境变量前缀 `DSH_PET_*` → `YANGBIAO_*` |
| `app/helper/sprite.js` | 同上 | 右键菜单去掉「打开网站 / 查看余额 / 对话」三项（独立包没有对应服务），其余原样 |
| `app/helper/events.js` | 同上 | 原样 |
| `app/helper/renderer.js` | 同上 | 仅品牌字符串 |
| `app/helper/constants.js` | 同上 | 仅品牌字符串与 URL 前缀 |
| `app/helper/shared-core.js` | `src/shared` 的 iife 构建产物 | 仅品牌字符串 |
| `app/helper/preload.js` `pointer-target.js` `host-liveness.js` `index.html` | 同上 | 仅品牌字符串 |
| `assets/animation/*.webm` | 定制素材（AI 生成 + 自建抠像管线处理） | 新增 |
| `assets/font` `assets/pic` | 上游素材 | 原样 |

## 本仓库新写的部分

| 路径 | 作用 |
| --- | --- |
| `app/main.js` | 应用入口：定名、用户目录、单实例、启动顺序、托盘接线 |
| `app/host.js` | 本地宿主：取代 DSH 的 WebServer，提供 config / state / 素材 / 重载 / 点播 |
| `app/settings.js` | `%APPDATA%\yangbiao\` 的配置与状态读写、overlay 合并 |
| `app/tray.js` | 托盘菜单 |
| `app/dpi.js` | 主屏缩放决策（从 `helper/main.js` 抽出，改为 ready 前执行） |
| `app/jsonc.js` | JSONC 解析（认字符串的注释剥离） |
| `config/default.config.jsonc` | 单宠配置结构（上游是"默认 + 用户 + 宠物种类"三层合并，这里收窄成一份） |
| `tools/make-ico.js` | 从 PNG 生成多尺寸 ICO |
| `README.md` `docs/` | 文档与截图 |

## 没做的依赖

上游 `package.json` 里的 `peerDependencies`（`@deepseek-ai/*`、`cordis`、`react`）
在本仓库中**一个都没有**——宿主半侧被重写成 `app/host.js` 之后就不再需要它们。

## 关于上游的插件契约

上游为了能进 DSH 插件市场，保留了大量与商城、bundle 层栈、兼容性声明相关的东西
（`cordis.patch.yml`、`dsh.compatibility`、`scripts/prepack*` 等）。这些在本仓库中全部移除：
阳飙是独立应用，不是插件。

## 如果你要往回合并

本仓库的改动集中在"宿主半侧"，`app/helper/` 与上游保持接近，方便日后把上游的
窗口层修复（拖拽手感的、多屏 DPI 的）拣回来。合并时注意两处已分叉的约定：

1. DPI 决策由 `app/dpi.js` 在 ready 前完成，`helper/main.js` 只读环境变量；
2. `loadFile` 用的是绝对路径（包根与页面目录不再重合）。
