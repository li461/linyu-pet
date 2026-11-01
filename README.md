# 阳飙 🐾

一只住在 Windows 桌面上的灰白翼狐：透明置顶小窗、可以拖着甩、会自己走动、会歪头打盹，闲下来碎碎念一句。

**它从 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 分叉而来**，但不再需要 DeepSeek Harness —— 没有宿主、没有插件系统、没有网络请求，双击 exe 就跑。

<p align="center">
  <img src="docs/screenshot-idle.png" width="420" alt="阳飙 待机" />
  <img src="docs/screenshot-whisper.png" width="420" alt="阳飙 碎碎念" />
</p>

---

## 快速开始

### 直接用

1. 解压 `yangbiao-win32-x64.zip`
2. 双击 `yangbiao.exe`

宠物出现在右下角，托盘出现一个狐狸头像。**整文件夹一起搬**，单独拖 exe 出去会少 `resources/`。

首次启动会在 `%APPDATA%\yangbiao\` 生成：

| 文件 | 作用 |
| --- | --- |
| `yangbiao.config.jsonc` | 宠物配置（尺寸、落点、台词池、动画编排）。改完右键 →「重载配置」立刻生效 |
| `state.json` | 托盘里调过的大小、固定开关、开机自启 |
| `app.log` | 运行日志。**"双击没反应"先看这个文件**（打包后的 exe 没有控制台，所有诊断都在这里） |

> **首次启动可能要等几秒**：exe 是 286MB 的未签名程序，Windows 的实时防护会在每个子进程启动时扫一遍，
> 冷启动实测 5~10 秒（开发态 0.6 秒）。之后进程常驻，不再有额外开销。
> 给 `yangbiao.exe` 所在目录加一条杀软排除项，或签名后分发，都能把这个时间压回 1 秒内。

### 从源码跑

```bash
npm install          # Electron 33 + electron-packager
npm start            # 开发运行
npm run pack         # 打包到 dist/yangbiao-win32-x64/yangbiao.exe
```

---

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 透明置顶 | 无边框、无阴影、跳过任务栏；窗口只有宠物那块，四周透明区**点击穿透**，不挡下层应用 |
| 拖拽抛掷 | 按住拖走、松手按速度甩出去，有重力、地面摩擦、边缘反弹；可以拖到另一块屏 |
| 点击回应 | 单击抽一个反应：开心跃动 / 害羞惊讶 / 元气挥手 |
| 自己走动 | 每 40~120 秒掷一次骰子：待机 / 转头张望 / 挪一段路 / 做个小动作 |
| 小动作 | 原地小憩沉眠、超大伸懒腰、悠闲哼歌 |
| 碎碎念 | 每 3~8 分钟（随机）从台词池抽一句，弹气泡 + 播说话动画；台词池在配置里，随便加 |
| 右键菜单 | 说句话 / 回到初始位置 / 重载配置 + 全部动画点播（待机、转向、拖拽、点击回应、移动、小动作、碎碎念） |
| 多显示器 | 跨屏拖拽、跨屏漫游、跨屏抛掷；拔插显示器/改分辨率会自动重算边界 |
| 托盘 | 显示隐藏 / 四档大小 / 固定不动 / 开机自启 / 重载配置 / 打开配置文件 / 退出 |

## 交互

| 操作 | 效果 |
| --- | --- |
| 左键单击 | 随机一个点击反应 + 换个姿势 |
| 按住拖动 | 拎起来（四脚悬空乱蹬），松手按速度甩出去 |
| 右键 | 菜单：工具项 + 动作树 |
| 托盘图标单击 | 显示 / 隐藏 |
| 托盘右键 | 全部开关 |

---

## 配置

配置文件是 **JSONC**（可以写 `//` 注释），路径 `%APPDATA%\yangbiao\yangbiao.config.jsonc`。

### `pet`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `id` | `"yangbiao"` | 内部标识，别改 |
| `name` | `"阳飙"` | 显示名 |
| `size` | `420` | 宠物宽度（逻辑像素）。托盘四档 = 320/420/520/620 |
| `position.corner` | `"bottom-right"` | `bottom-right` / `bottom-left` / `top-right` / `top-left` |
| `position.marginX/marginY` | `24` / `96` | 离角落的边距 |
| `fixedEnabled` | `false` | `true` = 不主动走动（只待机、只回应点击），适合专注时用 |
| `whisperEnabled` | `true` | `false` = 不自动说碎碎念（右键手动"说句话"仍然可用） |

### `physics`

甩出去的手感。`gravity` 重力加速度、`restitution` 弹性（0~1）、`groundFriction` 地面摩擦、`throwPower` 甩出速度倍率、`ceilingBounce` 撞到顶边是否反弹。`confineToScreen: true` 让宠物永远锁在当前屏。

### `whisper`

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关 |
| `minSec` / `maxSec` | `180` / `480` | 两次碎碎念之间的随机间隔 |
| `lines` | 25 句 | 台词池，随机抽、尽量不连着重样 |

### `animations`

决定"哪段动画什么时候播"：

```jsonc
"idle":   ["待机呼吸休闲"],                    // 待机循环
"turn":   ["东张西望"],                        // 转头
"drag":   ["被鼠标拖拽悬空反馈"],               // 被拎起来
"clicks": ["点击回应-开心跃动", "..."],         // 点击时随机抽一个
"moves":  { "actions": [{ "name": "原地漂浮踏步", ... }] },  // 会真的挪一段的动画
"categories": [{ "id": "小动作", "weight": 20, "actions": [...] }],  // 待机时按权重抽的小动作
"events": { "whisper": ["碎碎念-托腮念叨"] }    // 说碎碎念时播哪个
```

`animationWeights` 是待机掷骰子的比例：`idle: 50 / turn: 10 / move: 20`，小动作看 `categories[].weight`。

### 换动画

把新的 `.webm`（**VP9 + alpha 透明通道**，640×360 为基准）丢进 `assets/animation/`，文件名即动画名，然后在配置里引用即可。

> 非 VP9-alpha 的视频会变成黑底方块。转码参考：
> `ffmpeg -i in.mov -c:v libvpx-vp9 -pix_fmt yuva420p -b:v 0 -crf 32 -an out.webm`

---

## 自带动画（11 段）

| 分类 | 动画 |
| --- | --- |
| 待机 | 待机呼吸休闲 |
| 转向 | 东张西望 |
| 移动 | 原地漂浮踏步 |
| 点击回应 | 点击回应-开心跃动 / 点击回应-害羞惊讶 / 点击回应-元气挥手 |
| 小动作 | 原地小憩沉眠 / 超大伸懒腰 / 悠闲哼歌 |
| 事件 | 碎碎念-托腮念叨 |
| 拖拽 | 被鼠标拖拽悬空反馈 |

全部 640×360 / VP9 + alpha / 10 秒循环，脚底统一落在 y≈306、角色高度统一 234px —— 换动画不会跳尺寸。

---

## 架构

```
yangbiao.exe（Electron 主进程，单进程）
├─ app/main.js        入口：定名、用户目录、单实例、托盘、启动顺序
├─ app/dpi.js         主屏缩放决策（必须在 ready 之前跑完）
├─ app/host.js        本地宿主：127.0.0.1 上的 HTTP 服务
│     GET  /yangbiao-7340/config           成品配置（已合并、字段填满）
│     GET  /yangbiao-7340/state            统一状态（说话 / 点播动画）
│     GET  /yangbiao-7340/thumb|font|pic   素材（视频支持 Range）
│     POST /yangbiao-7340/whisper|anim|reload|health
├─ app/settings.js    %APPDATA%\yangbiao\ 下两个文件的读写与 overlay
├─ app/tray.js        托盘菜单
└─ app/helper/        窗口层（每只宠物一个透明置顶小窗）
      main.js         窗口创建 / 逐帧跟随 / 点击穿透 / 多屏几何 / DPI 补偿
      sprite.js       宠物本体：动画状态机、物理、拖拽、气泡、右键菜单
      events.js       1s 一次拉 /state，把"说话/点播"分发给宠物
      renderer.js     启动装配
      shared-core.js  纯逻辑（配置拍平、菜单树、物理公式、气泡视图）
```

**为什么有"本地宿主"这一层**：渲染端（`sprite.js`）原本只认三条通道 —— 配置、素材、状态。在 DSH 里这三条由 DSH 的 WebServer 提供；分叉之后改由 `app/host.js` 在回环地址上自己提供，于是不依赖任何外部进程。窗口层、动画状态机、物理、菜单全部原样复用，行为与上游一致。

**数据流**：主进程起宿主 → 把 `宠物清单 / 配置地址 / 宿主 PID` 通过环境变量交给窗口层 → 窗口层建窗 → 渲染端 `fetch /config` → 建 sprite → 1s 轮询 `/state`（只有 counter 变了的叶子才渲染）。

---

## 已知边界

这些是"分叉出来"时**有意不做**的，不是漏了：

1. **没有余额 / 对话 / 系统通知**。这三样绑的是 DSH 的凭证、模型与会话，独立包里没有对应能力。右键菜单里也不出现对应入口，不会留点不开的死项。
2. **位置不跨启动记忆**。拖到哪算哪，但重开回到配置里的角落（与上游桌面模式一致）。要记住位置需要把窗口几何反写进渲染层的会话位置，属于下一版的事。
3. **一次只养一只**。配置文件是单宠结构；多只要改宿主与窗口层的实例分配（上游支持，这里收窄了）。
4. **没有音效**。素材包里没有音频，也不打算用系统提示音凑数。
5. **首次启动慢**。原因写在上面的"首次启动可能要等几秒"里，是环境（杀软扫描未签名 exe）而不是代码；加白名单即可。

## 排障

| 现象 | 先看 |
| --- | --- |
| 双击后没反应 | `%APPDATA%\yangbiao\app.log` 最后几行 |
| 宠物在但不动、点不动 | 日志里搜 `页面加载失败` / `渲染进程退出` |
| 改了配置没效果 | 右键宠物 →「重载配置」；还没变就看日志里有没有 `配置解析失败` |
| 想换回默认配置 | 删掉 `%APPDATA%\yangbiao\yangbiao.config.jsonc`，重启会重新生成 |

## 来源与许可

- 上游：[dsh-pet](https://github.com/PC2005-cloud/dsh-pet)（MIT，Copyright © 2026 PC2005-cloud）
- 本仓库复用了上游的桌面窗口层（`app/helper/`）、共享纯逻辑（`shared-core.js`）与动画素材，重写了宿主半侧（`app/host.js`、`app/main.js`、`app/tray.js`、`app/dpi.js`），并去掉了对 DSH 的全部依赖。
- 角色形象「阳飙」与 11 段动画为定制素材。
- 本项目同样以 MIT 发布，详见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。
