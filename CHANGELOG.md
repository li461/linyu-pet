# 更新日志

## 0.1.0 — 2026-11-01

第一个独立版本：从 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) 0.3.5 分叉出来，成为不依赖 DeepSeek Harness 的独立桌宠应用。

**新增**

- `app/host.js`：本地宿主。在 127.0.0.1 上提供 `config` / `state` / `thumb` / `font` / `pic` / `reload` / `whisper` / `anim` / `health`，取代 DSH 的 WebServer
- `app/main.js`：应用入口，定名 `阳飙`、用户目录 `%APPDATA%\yangbiao`、单实例、启动顺序、托盘接线
- `app/tray.js`：托盘菜单（显示隐藏 / 四档大小 / 固定不动 / 开机自启 / 重载配置 / 打开配置文件 / 退出）
- `app/settings.js`：用户配置与 `state.json` 的读写、overlay 合并（托盘改的偏好不污染手写配置）
- `app/dpi.js`：主屏缩放决策从窗口层抽出，改到 ready 之前执行（`force-device-scale-factor` 只在 ready 前有效）；打包版首次启动不再 spawn 探测子进程，改用"先按系统默认缩放跑，ready 后把真实缩放写进缓存"，第二次启动自动线性化；打包版首次启动不再 spawn 探测子进程，改用"先按系统默认缩放跑，ready 后把真实缩放写进缓存"，第二次启动自动线性化
- `app/jsonc.js`：认字符串的 JSONC 解析（配置里大量 `http://` 不会被当成注释）
- `app/log.js`：文件日志。打包后 exe 没有控制台，"双击没反应"只能靠它定位
- `config/default.config.jsonc`：单宠配置结构（宠物 / 物理 / 碎碎念台词池 / 动画编排 / 随机权重）
- `tools/make-ico.js`：从 PNG 生成 16~256 的多尺寸 ICO
- 角色「阳飙」与 11 段 VP9-alpha 动画（640×360，脚底与角色高度已统一）
- 文档：README、NOTICE（fork 溯源）、截图

**改动（相对上游）**

- 环境变量前缀 `DSH_PET_*` → `YANGBIAO_*`；路由前缀 `dsh-pet-7340` → `yangbiao-7340`；app 名、日志前缀同步改
- 去掉 DSH bridge 协议与宿主管道存活探测：独立包是同进程自起宿主，不走管道
- 右键菜单去掉「打开网站 / 查看余额 / 对话」：这三项依赖 DSH 的服务，独立包里没有对应能力，留着就是点不开的死项
- 碎碎念从"宿主调模型生成"改成"本地台词池按周期随机说一句"，离线可用、零成本
- `loadFile` 改绝对路径（包根与页面目录不再重合）
- 窗口改为创建即显示（`show:true` + `paintWhenInitiallyHidden:true`）：原设置会让渲染进程在被打出来前一直冻结

**已知问题**

- 打包版冷启动 5~10 秒（未签名 exe 被实时防护逐个进程扫描；开发态 0.6 秒）。加杀软白名单或签名可解
- 位置不跨启动记忆，重开回到配置的角落
- 一次只养一只
