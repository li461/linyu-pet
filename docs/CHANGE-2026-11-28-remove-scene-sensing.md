# 变更说明 · 移除自动场景感知

| 项目 | 内容 |
| --- | --- |
| 项目 | 阳飙桌宠（yangbiao） |
| 基线版本 | 0.3.6（`eaab46a`） |
| 变更日期 | 2026-11-28 |
| 变更类型 | 功能移除 / 破坏性配置变更 |
| 影响范围 | 仅桌面端主进程与渲染端开关；不动动画、互动玩法、后台健康监控 |
| 代码规模 | 9 个文件，+14 / −807 行 |

---

## 1. 摘要

自动场景感知（`scene`）整体删除，不是关闭开关。

删除后：不再读取系统空闲状态、不再有任何屏幕采集路径、托盘与右键菜单不再出现「场景感知」项、屏角不再显示「👁 状态感知」角标、配置中不再有 `smart.scene` 段。久坐 / 深夜 / 离开回来三类自动提醒随之消失。

与角色互动相关的能力不受影响：碎碎念、点击回应、互动图鉴、聊天指令、捉迷藏、久别问候均保留。

---

## 2. 背景与决策

这个功能经历了两版，最终判定为无效：

- **v1**：每 60 秒调用 `desktopCapturer` 抓整屏缩略图，再做亮度/饱和度统计随机挑一句台词。实测在 Windows 上单次抓帧几十到几百毫秒，是明确的卡顿源，且台词与画面没有真实关联。
- **v2**：改为零截屏，只读系统空闲计数器，在离开回来 / 连续工作 50 分钟 / 深夜 / 解锁唤醒时给一句带具体信息的话。性能问题解决，但实际使用中价值仍然很低——这些提醒用户自己知道，且天然带打扰属性。
- **结论**：删除。同类「记得你」的体验已由更克制的机制承担：`pet-memory` + `play-modes` 的久别问候（启动时一次性，带具体时长），不依赖持续感知。

---

## 3. 变更明细

### 3.1 模块层

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `app/scene-watcher.js` | **删除（−519 行）** | 状态机、空闲检测、冷却、可选内容识别、视觉模型调用全部移除 |
| `app/main.js` | +5 / −21 | 去掉 `require`、实例化、`start()`、退出时 `stop()`；智能模块注释重新编号为 1~4 |

`stopSmartModules()` 现在只负责 health / resource / memory / disk 四个模块。

### 3.2 配置层

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `config/default.config.jsonc` | −51 行 | 删除 `smart.scene` 整段（`pollMs` / `idleMs` / `awayMs` / `workBreakMs` / `cooldownMs` / 深夜时段 / `contentAware` / `vision` / 台词池 / `linesByScene`）与顶部说明 |

`smart` 段现在只剩 `health` / `memory` / `disk`。

### 3.3 开关层

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `app/switches.js` | +1 / −6 | 删除 `scene` 开关定义与 `RAW_DEFAULTS.scene = false` |
| `app/helper/constants.js` | −2 | 删除渲染端 `SWITCH_ITEMS` 中的 `scene` 项 |

托盘菜单、宠物右键「功能开关」里不会再出现该项。

### 3.4 投递与渲染层

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `app/helper/preload.js` | −4 | 删除 `onSceneSay`（`pet:scene-say` 通道） |
| `app/helper/events.js` | −38 | 删除 `showSceneLine`、`speakText` 及其注册 |
| `app/helper/renderer.js` | −25 | 删除「👁 状态感知」角标：样式注入、`updateObserveBadge`、开关联动调用 |

### 3.5 测试

| 文件 | 变更 | 说明 |
| --- | --- | --- |
| `scripts/selftest.js` | +8 / −141 | 删除第 3 节整段（状态机 / 冷却 / 零截屏 / 内容识别 / 纯函数）与 w4、w5 两组；章节重新编号；新增一条 `smart.scene 已移除` 断言 |

---

## 4. 用户可见变化

| 场景 | 变更前 | 变更后 |
| --- | --- | --- |
| 功能开关列表 | 含「场景感知」 | 不再出现 |
| 屏角角标 | 开启时显示「👁 状态感知」 | 不再有 |
| 离开一段时间回来 | 气泡提示「你离开了 13 分钟」 | 无 |
| 连续工作 50 分钟 | 提醒起来走动 | 无 |
| 深夜 | 提醒睡觉 | 无 |
| 隔很久重新启动 | 启动约 2.5 秒后一句久别问候 | **保留**（由 `play-modes` 提供，与场景感知无关） |
| 屏幕读取 | 关闭时零截屏，开启且 `contentAware=true` 时低频截小图 | 代码中已无任何采集路径 |

---

## 5. 配置与数据迁移

- **配置文件**：`smart.scene` 已从模板删除。老配置里若残留该段，主进程不再读取，不会报错，可手动清理。
- **运行配置**：已同步删除 `%APPDATA%\yangbiao\yangbiao.config.jsonc` 中的该段，备份见第 7 节。
- **`state.json`**：`petSettings.<id>.switches.scene` 可能仍残留。`switches` 的整形函数只保留已知键，读到即丢弃，无行为影响，未改动用户状态文件。

---

## 6. 验证记录

| 项目 | 结果 |
| --- | --- |
| 工程自测 | **102 / 102 通过**（原 133 项；删除 32 条场景断言、新增 1 条「已移除」断言，净减 31 条） |
| `node --check` | 7 个改动 JS 文件全部通过 |
| 配置解析 | `smart` 解析为 `health / memory / disk` |
| 打包产物 | `app.asar` 34.3MB，77 个文件，**无任何 scene 相关文件** |
| 包内一致性 | 7 个改动文件 md5 与源码逐一相同 |
| 运行时开关表 | `whisper, sound, click, wander, drag, posMemory`，无 `scene` |
| 进程与日志 | 6 个进程正常，三只宠物 `did-finish-load`，无异常 |

---

## 7. 回滚方案

源码改动**尚未提交**，可按以下顺序完整回滚：

```bash
# 1) 恢复源码（scene-watcher.js 是已跟踪文件，可直接从 HEAD 取回）
git checkout -- app/scene-watcher.js app/main.js app/switches.js \
  app/helper/constants.js app/helper/events.js app/helper/preload.js \
  app/helper/renderer.js config/default.config.jsonc scripts/selftest.js

# 2) 恢复运行配置
copy "%APPDATA%\yangbiao\yangbiao.config.jsonc.bak-noscene-202611280405" ^
     "%APPDATA%\yangbiao\yangbiao.config.jsonc"

# 3) 恢复打包产物
copy "dist\yangbiao-win32-x64\resources\app.asar.bak-202611280405" ^
     "dist\yangbiao-win32-x64\resources\app.asar"

# 4) 重启桌宠
```

备份文件：

- asar：`dist/yangbiao-win32-x64/resources/app.asar.bak-202611280405`
- 配置：`%APPDATA%/yangbiao/yangbiao.config.jsonc.bak-noscene-202611280405`

---

## 8. 风险与注意事项

- **破坏性**：任何外部脚本若读取 `/config` 返回的 `pets[].switches.scene`，现在会拿不到。本项目内无此依赖。
- **无数据丢失**：删除的是运行时状态机与配置，不涉及宠物记忆、成就、位置、显隐。
- **性能**：只会更好。移除的是一个 30 秒周期定时器及其配置读盘路径。
- **`speakText` 一并删除**：它此前只被场景感知调用。若后续要做 TTS，需要重新引入。
