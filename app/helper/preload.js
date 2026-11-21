// preload 桥：只暴露窗口控制原语——
//   - setBounds：宠物窗口逐帧跟随（renderer 上报包围盒的屏幕坐标，主进程 setContentBounds）。
//     x/y/width/height = 窗口内容区坐标（用于移动窗口）；boxX/boxY = 宠物包围盒左上角
//     （工作区坐标）——碰撞站场必须用包围盒坐标，不能用窗口坐标（窗口 = 包围盒 + 四周外扩 margin，
//     差半只宠物宽，会让跨窗碰撞检测整体错位）。
//     size/bottomPad = 碰撞站场登记用（静止宠物只发 set-bounds，靠它带上尺寸才能被其它
//     飞行宠物撞到）；vx/vy = 当前速度（飞行中实时值，静止/拖拽 = 0）。
//   - setInteractive：点击穿透翻转——窗口默认整窗穿透（透明像素不挡下层应用），
//     renderer 在光标进/出宠物身体命中区时上报，主进程 setIgnoreMouseEvents 翻转。
//   - setInputBusy：**我正在用这个窗口的鼠标输入**（拖拽中 / 菜单开着 / 对话弹窗开着），
//     由渲染端上报。主进程光看光标位置与窗口位移分不清"拖拽跟手"和"漫游/抛掷"，而渲染端知道。
//     busy 期间主进程的兜底通道**绝不翻回穿透**（一旦翻回，渲染端正在用的 window 级
//     pointermove/pointerup 就断了：宠物会按旧速度飞出去，连松手的 pointerup 都收不到）。
//     只在状态翻转时发一次（幂等，不逐帧）。
//   - 宠物间碰撞（跨窗，主进程 broker）：
//       reportFlight：飞行中每 ~30ms 上报自己的状态（位置/速度/尺寸）→ 主进程汇聚并广播；
//       onFlightStates：订阅主进程广播的全量宠物状态（碰撞检测用其它宠物的最新位置/速度）；
//       reportCollide：本窗飞行方检测到撞到 targetId → 主进程把动量结果转发给目标窗；
//       onPetHit：订阅「你被撞了」→ 用新初速 startThrow 抛出去（与浏览器 onHit 同语义）。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('petBridge', {
  setBounds(x, y, width, height, boxX, boxY, size, bottomPad, vx, vy) {
    ipcRenderer.send('pet:set-bounds', { x, y, width, height, boxX, boxY, size, bottomPad, vx, vy });
  },
  setInteractive(interactive) {
    ipcRenderer.send('pet:set-interactive', !!interactive);
  },
  // 我正在用这个窗口的鼠标输入（拖拽中/菜单开/弹窗开）：主进程兜底通道在 busy 期间绝不翻回穿透
  setInputBusy(busy) {
    ipcRenderer.send('pet:input-busy', !!busy);
  },
  // 右键菜单「打开网站」：主进程用系统默认浏览器打开 阳飙 网站（等效网页 Ctrl+点击链接）
  openDshSite(url) {
    ipcRenderer.send('pet:open-site', { url });
  },
  // ---- 宠物间碰撞（跨窗 broker）----
  reportFlight(state) {
    ipcRenderer.send('pet:report-flight', state);
  },
  onFlightStates(cb) {
    ipcRenderer.on('pet:flight-states', (e, states) => cb(states));
  },
  reportCollide(targetId, vx, vy) {
    ipcRenderer.send('pet:collide-result', { targetId, vx, vy });
  },
  onPetHit(cb) {
    ipcRenderer.on('pet:hit', (e, payload) => cb(payload));
  },
  // 显示器热更新：分辨率/缩放变化、插拔屏、旋转后主进程重算桌面几何并推来
  // （{hull, areas, primaryIndex}，屏幕坐标）——渲染端就地重挂视口与边界。
  onDisplays(cb) {
    ipcRenderer.on('pet:displays', (e, geo) => cb(geo));
  },
  // 落点持久化：渲染端在宠物静下来之后上报一次（比例坐标）→ 主进程写 state.json，
  // 下次启动经 URL query 还原。rx/ry 传 null = 清除（「回到初始位置」）。
  savePosition(petId, rx, ry) {
    ipcRenderer.send('pet:save-pos', { petId, rx, ry });
  },
  // 逐项功能开关：托盘勾选后主进程推一份完整开关表过来，渲染端就地应用（不重载页面）。
  // 只在启动时读一次配置 + 这里订阅增量，两条路径都不会漏。
  onSwitches(cb) {
    ipcRenderer.on('pet:switches', (e, sw) => cb(sw));
  },
  // 右键菜单里勾选开关：只发请求，主进程写盘后会用 pet:switches 广播回来（单一数据来源）
  setSwitch(key, value) {
    ipcRenderer.send('pet:switch', { key, value: !!value });
  },
  // 按宠物显隐（与上面的「功能开关」不同：那个是全局行为，这个是这一只是否出现在桌面上）。
  // 右键「隐藏这只」→ 主进程执行 hide + 写盘 + 刷新托盘；恢复只能从托盘（窗口藏了就点不到了）。
  setSelfVisible(visible) {
    ipcRenderer.send('pet:set-visible', { visible: !!visible });
  },
  // 主进程改了本窗显隐后通知渲染端：隐藏时暂停视频与动画链（隐藏窗口仍在全速解码，
  // 因为本包关掉了后台节流），恢复时接着播。
  onVisible(cb) {
    ipcRenderer.on('pet:visible', (e, visible) => cb(!!visible));
  },
  // 场景感知：主进程在有意义的状态跃迁时发一句台词（payload 带 petId 定向），渲染端据此弹气泡+音效
  onSceneSay(cb) {
    ipcRenderer.on('pet:scene-say', (e, payload) => cb(payload));
  },
  // 捉迷藏：主进程挑中这只 → 缩小藏起来；用户点中它 → 渲染端上报 found
  onHideSeek(cb) {
    ipcRenderer.on('pet:hide-seek', (e, payload) => cb(payload || {}));
  },
  // 健康监控心跳：渲染端周期性上报"我还活着"，主进程据此判定卡死
  heartbeat(petId) {
    ipcRenderer.send('pet:heartbeat', { petId: String(petId || '') });
  },
});
