# 变更说明 · AI 对话成本控制与入口额度闸门

| 项目 | 内容 |
| --- | --- |
| 项目 | 凌宇的桌宠（工程名 `yangbiao`） |
| 基线版本 | 0.3.6（`eaab46a`） |
| 变更日期 | 2026-11-28 |
| 变更类型 | 功能增强 / 成本控制 / 交互行为变更 |
| 影响范围 | 桌面端 AI 聊天链路、右键菜单、`/state` 与 `/chat` 接口、运行配置；不动动画与本地互动玩法 |
| 代码规模 | 新增 3 个模块共 754 行；修改 7 个既有文件 |

---

## 1. 摘要

给 AI 对话加上三道成本闸门，并把「仅聊天」做成代码层硬约束。

- **唯一入口**：只有用户主动点「聊一句」并发送消息时才会请求 DeepSeek。碎碎念、点击回应、待机、捉迷藏、右键点播全部走本地台词，不联网。
- **降本参数**：`deepseek-flash`、关闭思维链、输出上限 80 token、记忆 3 轮、输入截断 200 字、单飞请求。
- **三道闸门**：每日 200 条、每日估算 ¥1、最短间隔 1.2 秒。超限不弹错误框，自动改用本地回复，不产生费用。
- **入口静默隐藏**：额度到顶后，右键菜单里的「聊一句」直接消失，不提示、不报错；本地零点额度重置后自动恢复。

单条成本（按角色卡 + 3 轮记忆估算）：空闲时段约 ¥0.0013，高峰约 ¥0.0027。一天聊满 200 条约 ¥0.3~0.6。

---

## 2. 背景与决策

DeepSeek API 按 token 从账户余额扣费，与网页版/App 的免费额度是两套体系。桌宠的聊天如果无节制调用，存在两个失控风险：

1. **入口泛滥**：一旦把 AI 接到碎碎念或自动搭话上，用户不主动聊天也会持续产生费用，且难以察觉。
2. **单条不可控**：模型默认开启思维链（`thinking` 默认 `high`），一句「在吗」会先烧几百个推理 token 再开口；输出长度、上下文轮数不设上限时，成本随对话轮次线性上升。

决策：

- 不做「更聪明的自动搭话」，只做「用户主动聊」；
- 在代码里拒绝非聊天来源的调用，而不是靠约定；
- 成本控制放在请求参数和服务端闸门两层，渲染端只负责展示与入口显隐；
- 到顶后不打扰用户（不弹窗、不报错），只是安静地把入口收起来。

---

## 3. 变更明细

### 3.1 对话链路

| 文件 | 作用 |
| --- | --- |
| `app/character-cards.js`（新增，287 行） | 三只角色的结构化角色卡：外观锚点、性格行为、语气规则（字数上限/口癖/禁语）、关系四档、心情五档、示例对话、能力边界。`systemPrompt()` 拼装提示词，`clampToCard()` 按角色上限收口回复。 |
| `app/llm-chat.js`（新增，267 行） | DeepSeek 客户端。负责请求构造、超时中断、HTTP 错误映射、回复清洗、历史管理、用量回传。 |
| `app/host.js` | `/chat` 路由改为「有 key 走 LLM，失败/无 key 回退本地关键词引擎」；新增 `/character`、`/chat-config` 读写；`/state` 暴露 `sections.chatUsage`。 |

调用顺序：`POST /chat` → 闸门检查 → `LlmChat.reply(..., { source: 'chat' })` → 角色卡 system prompt + 历史 → DeepSeek → 清洗并按角色字数收口 → 写入 `pets.<id>.say` → 渲染端气泡。

### 3.2 仅聊天的硬约束

`LlmChat.reply()` 在发请求前检查：

```js
if (this.cfg.onlyOnChat !== false && (!opts || opts.source !== 'chat')) {
  return { ok: false, error: 'not-chat' };
}
```

`/chat` 是唯一传 `source: 'chat'` 的调用点。以后新增任何自动搭话入口，都会被这一层拦住，不会误产生费用。`onlyOnChat` 默认 `true`，改成 `false` 才会放开。

### 3.3 成本参数

| 参数 | 值 | 说明 |
| --- | --- | --- |
| `model` | `deepseek-flash` | 2026-09 起的主力模型；旧的 `deepseek-chat` 已下线，写旧名会 400 |
| `thinking` | `false` | 显式发送 `thinking: {type:"disabled"}`，避免默认 high 档思维链 |
| `maxTokens` | `80` | 单次输出上限，角色卡本身要求 28 字以内，80 足够 |
| `historyTurns` | `3` | 只带最近 3 轮（一问一答算一轮） |
| `historyTtlMinutes` | `30` | 超过 30 分钟没聊就清空上下文 |
| `maxInputChars` | `200` | 超长输入截断 |
| `timeoutMs` | `20000` | 超时中断，避免挂死 |
| 并发 | 单飞 | `chatBusy` 保证同一时刻只有一个请求在飞 |

### 3.4 三道闸门

`app/chat-budget.js`（新增，200 行）提供纯函数：

- `canChat()`：条数、预算、最短间隔三项检查，返回 `ok/reason/waitMs`；
- `addUsage()`：只在请求成功后累计，被拦截或失败不计数；
- `availability()`：给入口显隐用的状态，含 `available / reason / resetAt`；
- `normalizeUsage()`：按本地自然日 `dayKey()` 自动清零；
- `nextResetAt()`：下一个本地零点。

默认阈值：`dailyMessageLimit: 200`、`dailyBudgetCny: 1`、`minIntervalMs: 1200`。

预算按官方单价估算，高峰时段（北京时间周一至周五 9:00–12:00、14:00–18:00）自动按双倍计价；缓存命中 token 按缓存价计。预算是「防失控」的估算闸门，不等同于账单金额。

### 3.5 入口闸门

| 文件 | 作用 |
| --- | --- |
| `app/host.js` | `publishChatUsage()` 把 `{available, reason, resetAt, messages, limit, costCny, budgetCny}` 写入 `/state` 的 `sections.chatUsage`；`scheduleChatReset()` 用一次性定时器在零点重发并续排下一天。没填 key 时强制 `available: true`。 |
| `app/helper/events.js` | 从 `/state` 读该叶子到 `chatGate`，暴露 `window.__yangbiaoChatBlocked()`：`available === false && !(resetAt > 0 && Date.now() >= resetAt)`。 |
| `app/helper/sprite.js` | 构建右键菜单时判断 `__yangbiaoChatBlocked()`，为真则不 push「聊一句」；`showChatFromMenu()` 再兜一层，防止旧菜单或脚本路径绕过。 |

不新增轮询：复用现有 2 秒 `/state` 轮询与右键时重建菜单的时机。

---

## 4. 用户可见行为

| 场景 | 行为 |
| --- | --- |
| 未填 key | 菜单始终显示「聊一句」，聊天走本地关键词引擎，零延迟、零费用 |
| 填了 key，额度充足 | 正常调用 DeepSeek，按角色卡回话，弹窗显示「DeepSeek 已连接 · 今日 n/200」 |
| 达到 200 条或 ¥1 | 右键菜单不再出现「聊一句」，无任何提示；本地互动不受影响 |
| 已打开聊天框时恰好到顶 | 这一条用本地回复，提示「今天聊得够多啦，先用本地话陪你，明天再接着聊」 |
| 跨过本地零点 | 额度清零，入口自动回到菜单 |
| 请求失败（401/429/超时/断网/余额不足） | 自动回退本地回复，弹窗说明原因后关闭，不重试、不扣费 |

---

## 5. 零点恢复的可靠性

结论：**正常路径不会卡住；唯一可能永久隐藏的异常态已加本地兜底。**

四层保障：

1. **`resetAt` 由 host 计算**：`nextResetAt()` 取下一个本地零点，正常值必定在 24 小时内。
2. **渲染端自行放行**：`__yangbiaoChatBlocked()` 只在 `Date.now() < resetAt` 时隐藏；即使 host 没有重发状态，时间一过就自动恢复，不依赖消息到达。
3. **零点定时器兜底**：`scheduleChatReset()` 用一次性 `setTimeout` 到点重发状态并续排下一天，`unref`，不常驻；退出时清除。
4. **非法 `resetAt` 兜底**：若收到 `available: false` 但 `resetAt` 缺失/非法，渲染端本地计算下一个零点；若 `resetAt` 比当前时间远超过 26 小时（例如系统时钟被回拨），同样按本地零点重算。避免「false + 0」把入口永久藏住。

场景推演：

| 场景 | 结果 |
| --- | --- |
| 正常跨零点 | 定时器重发 + 闸门放行，入口显示 |
| 电脑睡眠跨零点 | 定时器延迟到唤醒；唤醒瞬间 `Date.now() >= resetAt`，闸门立即放行；随后定时器补发 |
| 零点前退出、零点后启动 | 启动时 `publishChatUsage()`，用量按新自然日归零，入口显示 |
| `resetAt` 缺失/非法 | 渲染端本地算下一个零点，最迟次日零点恢复 |
| 系统时钟被回拨 | 超过 26 小时的 `resetAt` 视为异常，按本地零点重算 |
| 23:59 已打开菜单 | 菜单不会自动插入条目，重新右键即可；入口本身未坏 |
| 未填 key | `available` 强制为 true，永不隐藏 |

已修复的唯一永久卡死路径：`available: false` + `resetAt: 0`（旧版会一直隐藏）。当前实现不再可能出现该组合。

---

## 6. 配置项

`config/default.config.jsonc` 的 `chat` 段：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `provider` | `deepseek` | 当前仅支持 DeepSeek |
| `endpoint` | `https://api.deepseek.com/chat/completions` | 对话接口 |
| `model` | `deepseek-flash` | 旧模型名已下线 |
| `temperature` | `1.1` | 角色口吻需要一点随机性 |
| `maxTokens` | `80` | 输出上限 |
| `timeoutMs` | `20000` | 请求超时 |
| `thinking` | `false` | 关闭思维链 |
| `historyTurns` | `3` | 记忆轮数 |
| `historyTtlMinutes` | `30` | 上下文过期 |
| `maxInputChars` | `200` | 输入截断 |
| `onlyOnChat` | `true` | 仅聊天入口可调用 AI |
| `dailyMessageLimit` | `200` | 每日条数上限 |
| `dailyBudgetCny` | `1` | 每日估算预算（元） |
| `minIntervalMs` | `1200` | 两次请求最短间隔 |

API Key 不存在配置文件里，而是存 `state.json` 的 `chat.apiKey`。配置文件是给人看和分享的，不该出现明文密钥。`/chat-config` 只返回「有没有配」，从不回传 key。

---

## 7. 验证记录

| 项目 | 结果 |
| --- | --- |
| 工程自测 | **178 / 178 通过**（本轮新增 3 项零点边界断言） |
| 零点边界 | `23:59:59` 的 `resetAt` = 次日 00:00；`availability()` 的 `resetAt` 始终在未来；跨过 `resetAt` 1 毫秒即放行 |
| 入口到顶 | 临时把 `state.json` 用量置为 200 → `/state` 返回 `available:false / reason:daily-limit`；还原后返回 `available:true`。测试数据已还原，当前 0/200、¥0 |
| 运行态 | `/state` 的 `chatUsage`：`available=true`、`0/200`、`¥0/¥1`、`resetAt=2026-11-29 00:00:00`（本地时间，距采样 4.52 小时） |
| 仅聊天 | `/chat-config` 返回 `onlyOnChat=true`；`LlmChat.reply()` 无 `source:'chat'` 时直接返回 `not-chat`，不发请求（自测覆盖） |
| 打包 | `app.asar` 34.6 MB、80 个文件；`events.js / chat-budget.js / llm-chat.js / host.js / sprite.js / config` 六个关键文件 md5 与源码一致；31 个动画 md5 全部一致 |
| 运行 | 6 个进程正常，三只宠物 `did-finish-load` / `ready-to-show`，日志无异常 |
| 真实计费 | **未发送真实对话**；key 仅用免费的 `/models` 接口验证有效性，余额未消耗 |

未覆盖：没有真的等到零点观察一次。零点行为由三部分保证——`chat-budget` 的边界断言、渲染端按 `Date.now()` 自行放行的表达式、host 的一次性定时器；其中前两项有测试或代码约束，定时器路径依赖运行时。

---

## 8. 回滚方案

**运行态回滚**（最快）：

```bat
copy /Y "dist\yangbiao-win32-x64\resources\app.asar.bak-202611281127" "dist\yangbiao-win32-x64\resources\app.asar"
taskkill /IM yangbiao.exe /F
start "" "dist\yangbiao-win32-x64\yangbiao.exe"
```

**配置回滚**：把 `%APPDATA%\yangbiao\yangbiao.config.jsonc.bak-budget-202611281114` 复制回 `yangbiao.config.jsonc`（本轮未改配置，这个备份对应引入预算闸门的那次同步）。

**源码回滚**：本轮改动尚未提交，`git checkout` 取不回来。需要保留旧行为时，优先用上面的 asar 备份；源码侧按本文第 3 节逐项反向修改，`chat-budget.js`、`llm-chat.js`、`character-cards.js` 可直接删除（同时移除 `host.js` / `main.js` 的 require 与注入）。

---

## 9. 风险与注意事项

1. **预算是估算，不是账单**：`dailyBudgetCny` 按官方单价和返回的 usage 计算，实际扣费以 DeepSeek 账单为准；缓存命中比例、峰谷判定可能有偏差。它只用于防失控，不用于对账。
2. **入口闸门在渲染端**：`events.js` 的 `__yangbiaoChatBlocked()` 没有独立单测（浏览器脚本依赖 DOM），依靠 `chat-budget` 的边界断言 + 端到端注入验证。逻辑只有一行，修改时需同步本文第 5 节。
3. **菜单已打开跨零点**：不会自动插入「聊一句」，需重新右键。入口功能本身正常。
4. **系统时钟异常**：手动把时钟大幅前拨会让 `resetAt` 提前到达，入口提前恢复（无害，聊天仍受服务端 `canChat` 按新的自然日判断）；大幅回拨由 26 小时上限兜底。
5. **`dailyMessageLimit: 0`** 等于对有 key 的用户永久关闭 AI 聊天入口；这是配置层面的显式关闭，不是 bug。
6. **`onlyOnChat` 是刻意的产品约束**：未来若要做自动搭话，不能只改调用点，必须同时评估成本与打扰，并更新本节。
7. **Key 明文存放**：`state.json` 在本机用户目录下，未加密。这是桌面单机应用的常见取舍；不要把该文件分享出去。
8. **角色卡效果依赖模型**：`deepseek-flash` 对长提示词的遵循度有限，字数收口在代码里做，但语气可能偶有漂移；可调 `temperature` 或补充示例对话。
