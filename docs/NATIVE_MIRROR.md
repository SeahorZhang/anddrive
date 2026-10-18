# 自研镜像引擎（实验）

> 除 scrcpy 原生窗口外，AndDrive 内置一个自研镜像客户端（现在它是**唯一**形态）。
> 本文档记录其现状、架构与**剩余待办**，以及真机取证记录。
> 相关原理与项目约定见 [`ARCHITECTURE.md`](ARCHITECTURE.md)，待办与缺陷见 [`TODO.md`](TODO.md)。

## 1. 它是什么

复用随包的 `scrcpy-server`，**整个客户端用 Tango（`@yume-chan`）官方库在渲染进程内直连**：
adb 走官方 `@yume-chan/adb-server-node-tcp`（镜像窗口启用 `nodeIntegration`），
scrcpy 会话用官方 `@yume-chan/adb-scrcpy` / `@yume-chan/scrcpy` 建立，视频/音频流
不再跨进程，由 WebCodecs 解码、WebGL canvas 渲染。
控制协议完全由 Tango 的 `ScrcpyControlMessageWriter` 序列化（应用只做 DOM 事件 → writer 入参的映射）。

自研引擎是启动镜像的**唯一**形态（原 scrcpy 引擎与随包 8.6MB 二进制已于 2026-09-16 删除）。
参数里那个 `engine` 字段（以及"引擎可切换"这件事的最后一丝痕迹）**已于 2026-09-28 彻底删除** —— 老存盘文件里残留的
`engine` 键由 `normalizeScrcpyConfig` 静默丢弃，不需要迁移。读到这句话时别以为还有回退开关。

主进程只承担：创建镜像窗口、下发启动参数（渲染层 invoke 拉取）、
维护会话记录（渲染层 ready/exit 上报）与断开/退出时关窗销毁。

## 2. 现状（已完成）

| 能力 | 位置 | 说明 |
| --- | --- | --- |
| 协议与连接 | `src/mirror/connect.js` | Tango 官方 `AdbServerNodeJsClient` + `AdbScrcpyClient`；push server、`AdbScrcpyOptions4_0`、scid 由官方库直接处理 |
| 会话形态 | `electron/mirror/session.js` + `electron/mirror/options.js` | **两条判据决定采不采主屏**：`packageName` 为空（顶栏「镜像手机」），或设备 API 级别 ≤ 33（`mirrorsMainDisplay`，2026-10-09 加）—— 两种都**连 `new_display` 键都不发**，上游 `Server.java:144-149` 据此走 `ScreenCapture` 采主屏，随之没有可 resize 的显示、没有接回对象，用的也是官方那份 server。带着包名时 `startApp` 照发：没有新建显示时上游用 `display_id` 的缺省值 0 = 手机主屏，于是 13 及以下点应用 = **在手机上打开这个 app、我们镜像这块屏**。判据在主进程定成 `pendingInit.deviceMirror` 下发，渲染层不重复判断 |
| 编码能力 | `shared/scrcpyConfig.js` + `src/utils/codecCaps.js` + `src/composables/useCodecCaps.js` | 设备侧扫 `media_codecs*.xml`（`electron/adb.js` 的 `getDeviceVideoCodecs`，按序列号缓存、断开时清），本机侧 `VideoDecoder.isConfigSupported`；两头的能力表喂给 `resolveVideoCodec` 落地 `auto`，设置页与启动对话框用它标记下拉项 |
| 参数映射 | `electron/mirror/options.js` | `ScrcpyConfig` → scrcpy 选项（形状是 Tango 的 `ScrcpyOptions4_1.Init`；随包 5.0.1 server 的选项集与 4.1 逐字相同）；不干预设备屏幕（原「屏幕策略」三选已于 2026-09-29 删除）。**2026-10-07 起分两种模式，都带 `flex_display`（跟随窗口）**：默认（上游原生产物）`new_display` = 窗口画面区的**物理像素**（CSS × DPR）+ `scaleDisplayDpi` 按主屏长边等比算出的密度 —— 1 显示像素 = 1 屏幕物理像素（按 px 写死的控件不再被整帧压小），长边 dp 数与主屏一致（版式仍由设备决定）。**密度必须自己算**：上游只在非 flex 那条路做 `scaleDpi`，实测 flex 缺密度时 Android 退成基准 **160**（`756x1640/density 160` ⇒ 长边 1640dp = 被当超大屏），带上算出来的就是 `308`；设备密度读 `wm density` 的 Physical。窗口形状在建之前照设备画面比例 fit（`mirrorWindowBounds(screenSize, workArea)`）。拿不到设备信息时 `new_display` 退空串且**不开 flex**（flex 缺尺寸撞 `prepare()` 断言）。大屏模式（补丁产物）按 `窗口 CSS × 画质档位倍率` + 同倍密度，1dp = 1 CSS px；**这条等式只在同一个大屏会话内成立**（`resizeDisplay` 只带宽高、不带 dpi，dpi 在建显示时定死，所以档位整场不变；跟随后长边 dp 数会随窗口漂移 —— 两种模式都一样）。详见 `shared/scrcpyConfig.js` 的档位表注释与 [`TODO.md`](TODO.md) §3 |
| 显示跟随去重 | `src/mirror/displayFollow.js` | 只在尺寸**真的变化**时下发 `resizeDisplay`：初始尺寸已用于创建虚拟显示，重复下发会让服务端白走一次 `virtualDisplay.resize()` → capture reset，设备侧应用随之重新决定方向（表现为画面反复旋转）；**停手 `RESIZE_SETTLE_MS`（250ms）后才发最终尺寸**（debounce，不是 throttle）。见 §3 排查记录 |
| 息屏协同保活 | `electron/mirror/miProjection.js` | HyperOS 在息屏时会停止合成那块虚拟显示（画面定住）。做法照小米互联：开会话往 `Settings.Secure` 写 `synergy_mode=1`（等价于它的 `beginSynergy()`），关会话写 0。**每个 MIUI/HyperOS 会话都生效**，且置位必须赶在息屏之前落地。机制与取证见 §3 排查记录 2026-09-29 |
| 插电不休眠（keepAwake） | `electron/mirror/keepAwake.js` | **只 Android 13 及以下那档**：它采的就是手机那块屏，面板灭了不再产生新帧，而那个版本进不了 HyperOS 的 `Hangup`。做法 = 开会话把 `Settings.Global.stay_on_while_plugged_in` 写成 7（AC\|USB\|无线，等价 `svc power stayon true`），**先读原值、最后一个会话关掉时原样写回**；读不到原值就不动（这是用户的电源偏好，不是我们的东西）。同设备多会话按引用计数共用一次改写。竞品的对应实现是 helper 持 `WAKE_LOCK`（文案「保持设备唤醒」），我们这条零安装、零常驻服务。真机量过（Mi 10/A13）：写 7 → `mStayOn=true`，15s 超时到点后 50s 仍 `Awake`；只写 USB 位不生效（该机报的是 `AC powered`）。⚠️ **2026-10-11 修了这条还原的一个漏口**：scrcpy server 意外退出 / 设备断开时渲染层报的 `mirror:state` `exit` 原来只 `sessions.delete`，把还原函数连同记录一起丢了（详见「会话生命周期」那一行）—— 真机就观察到 `stay_on_while_plugged_in` 停在 7。**残留的用户可见症状（2026-10-11 用户报「退出镜像后手机亮度调到最低而且不灭」）**：`mStayOn=true` 时**超时那条路走不到 `goToSleep`**（`isItBedTimeYetLocked()` = `!isBeingKeptAwakeLocked()`，而后者含 `mStayOn`），于是显示策略停在**息屏前的 `policy=DIM`** 那一档不动 —— `dumpsys display` 实测 `mPowerRequest=policy=DIM`、`mBrightness=0.001709819`（**正好等于 `mScreenBrightnessDimConfig`**），同时 `mWakefulness=Awake`、`mWakeLockSummary=0x0`、`mUserActivityTimeoutOverrideFromWindowManager=-1`（排除了 wakelock 与某个 app 的覆盖）。**看起来像"亮度被调低了"，其实是"永远停在变暗档、灭不下去"**，写回 `stay_on_while_plugged_in=0` 后 `mStayOn` 立刻转 false、策略转 `OFF`、正常睡下（同一台机实测）。⚠️ 所以以后看到「亮度最低 + 不灭」先查这一格，别去翻亮度代码（全仓库没有任何写设备亮度的地方）。`electron/main.js` 的 `before-quit` 注释里记过同一个症状（`app.exit(0)` 跳过还原），那条路已经修好，这次补的是 `exit` 那条 |
| 关会话回桌面 | `electron/mirror/session.js` 的 `goHome` 调用 | **只「带着包名 + Android 13 及以下」那一档**（`session.returnsHome`）：那个 app 是我们 `startApp` 到手机屏幕上的，关掉 Mac 这边的窗口就该把它放回桌面（用户 2026-10-09 点名）。虚拟显示那档不动手机（app 在我们那块显示上，会话结束显示就销毁），整机镜像也不动（没有「我们打开的 app」）。命令用 `am start -a MAIN -c HOME`，**不用 `input keyevent KEYCODE_HOME`**：实测 MIUI 14 上焦点在 `NotificationShade` 时按键不生效，而 `am start` 不占 `INJECT_EVENTS`；失败静默（设备断开时必然失败，别拖住关窗） |
| 休眠提示与唤醒 | `src/mirror/sleepWatch.js` + `App.vue` | 轮询设备两条电源读数（`mWakefulness` + `dumpsys SurfaceFlinger` 的 `powerMode`），`Asleep`/`Dozing` 时窗口盖「已休眠」+「继续使用」（竞品同名的两格），点了发 `input keyevent 224` 点亮屏幕。**不自动弹醒**（手按电源键是用户的决定），`Hangup` 也不算休眠（灭屏仍合成），一次读失败当「不知道」不弹。轮询把**两条读数一起**报出来（`{ wakefulness, screen }`，任一变了就报、读失败那一拍只是跳过不断链），页面里「已休眠」= `FROZEN_STATES.has(wakefulness)`、长条那颗「关屏 / 恢复亮屏」= 面板读数不是 `ON`（没有面板读数时退回睡没睡），**页面不另记自己的状态**；第一次读也报（开窗那一刻手机已睡着时也要弹横幅）。⚠️ 那颗按钮**非看面板读数不可**：`setDisplayPower(OFF)` 只关面板、`mWakefulness` 全程 `Awake`，只看睡没睡就「再点一次点不亮」（用户 10-10）。慢档 1500ms + `kick()` 后快档 300ms（持续 5s 自动回落），点按钮 / 长条显形时 kick ⇒ 设备真变了 300ms 内就撤横幅（用户 10-10「不灵敏」）。⚠️ **按钮成功后不要乐观改读数**（命令被接受 ≠ 设备醒了，还会把轮询基线带歪）—— `wakefulness` 只有轮询一个写入点（用户 10-10「点亮屏幕已休眠按钮就消失了，但其实手机无法操作」）。**2026-10-11 补上 `Hangup` 那半个洞**（用户：「手机已经是关闭屏幕，打开镜像后悬浮栏上的关闭屏幕按钮并没有打开」）：`Hangup` 面板物理灭着，但 SurfaceFlinger **照旧报 `powerMode=On`**（合成还在跑）⇒ 原来只按「面板读数不是 `ON`」判屏灭就会把它当亮屏，那颗按钮永远翻不到「恢复亮屏」。真机（Mi 10 / HyperOS V816）实测：走**超时灭屏**（bedtime → `updateWakefulnessLocked`）后 `mWakefulness=Hangup` + `powerMode=On` 稳定保持；而**按电源键**（`goToSleep`）进的是 `Asleep` + `powerMode=Off`，且 `keepAwake` 写的 `stay_on_while_plugged_in=7` 让 `mStayOn=true` 时 bedtime 压根不来 —— 这两条正是前几轮「复现不出 `Hangup`」的原因。判据因此拆成两个集合：`FROZEN_STATES`（弹不弹「已休眠」）仍只有 `Asleep`/`Dozing`，新加的 `PANEL_OFF_STATES` = 冻结态 + `Hangup`，管「算不算屏灭」（`panelIsOff` 用它）。⚠️ 同时「恢复亮屏」在 `Hangup` 下**必须走真唤醒**：实测 `setDisplayPower(Normal)` 下发后 8 秒仍是 `Hangup`（它只改 SurfaceFlinger、唤不动电源管理），只有 `input keyevent 224` 一秒内回 `Awake` ⇒ 新加 `needsRealWake(state)`（判据 = `wakefulness !== 'Awake'`）分流；设备醒着时才走 `setDisplayPower`（那条不占 `INJECT_EVENTS`，比真唤醒稳，别改） |
| 会话生命周期 | `electron/mirror/session.js` | 窗口管理、会话记录、断开/退出清理；`src/mirror/direct-session.js` 与官方流的接线（bootstrap/会话/接回都在这一份里）；横屏虚拟显示由随包 server 的 `VirtualDisplayConfig` 开关决定，见 §P3「真横屏虚拟显示」。**收摊只有一个入口 `stopMirrorSession(id)`**（还原 `miProjectionRestore` / `keepAwakeRestore`、`releaseMacKeyboard`、关窗、`goHome`），关窗 / 断开设备 / ⌘Q / **server 意外退出**四条路都走它。⚠️ **2026-10-11 修**：`mirror:state` 的 `exit` 分支原来只 `sessions.delete(session.id)`，还原函数跟着记录一起被丢掉，之后窗口 `closed` 再调 `stopMirrorSession` 时 `sessions.get` 已经拿不到 session（`if (!session) return false`）⇒ 设备的 `synergy_mode` / `stay_on_while_plugged_in` 与 Mac 键盘归属**永远留在我们改过的值上**（真机证据：`stay_on_while_plugged_in` 停在 7）。现在改成 `void stopMirrorSession(session.id)`；与 `onDeviceTeardown` 撞上时谁先谁后都安全（后到的拿不到记录、自然空转），回归测试在 `tests/electron/mirrorSession.test.js` 的「server 意外退出」那一组 |
| 输入控制 | `electron/mirror/control.js`、`src/mirror/useMirrorInput.js` | 单指触控、滚轮、键盘（特殊键 + 文本注入）；序列化全在 Tango（`injectTouch/...`），Android 键值/metaState 用官方 `AndroidKeyCode` / `AndroidKeyEventMeta` / `AndroidMotionEventAction` 常量。`kind:'action'` 那套消息通道 2026-09-28 整体删除、**没有恢复**；但 2026-10-10 用户点名把 **返回 / Home / 多任务**（`kind:'key'` → `injectKeyCode`）和 **关屏使用**（`kind:'screen'` → `setDisplayPower`，`AndroidScreenPowerMode` 只有 `Off=0` / `Normal=2`，走控制 socket、**不占 `INJECT_EVENTS`**）放回右侧长条。音量 / 旋转 / 通知栏仍然没有入口，**自动**的息屏干预也没有|
| 解码渲染 | `src/mirror/App.vue` | WebCodecs 解码；`AutoCanvasRenderer` 优先 WebGL，按显示尺寸出图（⚠️ 2026-10-17 起 dev 的 `tools` / HUD 诊断面板整块删掉，见 §P3「第十轮」） |
| 窗口外观（画面顶部右侧的玻璃胶囊） | `electron/mirror/options.js` 的 `MIRROR_FRAME` / `MIRROR_RAIL` + `App.vue` 的 `.mirror-rail` + `src/mirror/chromeReveal.js` | **窗口本体透明**（`transparent:true` + `backgroundColor:#00000000`）：收起时看见的是**那块圆角屏幕本身**（⚠️ **2026-10-16 起那圈常驻黑框已去掉**：`MIRROR_FRAME.bezel = 0`、`mirrorScreenInsets()` 恒 0 ⇒ **画面 = 窗口**、圆角 40 → 12 → 20 → **28**（2026-10-17 用户「投屏圆角再圆一点」），见 §P3「窗口里只剩画面 + 画面顶部右侧一条玻璃胶囊」）；⚠️ 镜像页共用 `src/styles/index.css`，那里 `#app` 有 `--color-canvas` 底色，会把透明窗口铺成一块浅色板（10-10 那两轮「一直有个框框」的真因），已在 `App.vue` 里 `:global(body #app){background-color:transparent}` 抹掉（⚠️ **必须带 `body`**：`main.js` 先 import 组件、后 import 全局样式，同特异度时后注入的赢）—— 以后"该透明却有颜色"先查 `#app`。鼠标**移进头部那条或胶囊的命中区**才**原地淡入**（**两个入口**，2026-10-17 第十七轮起顶边那条 0–26 **整条是系统拖窗区**、不再挖触发带：① 指针**从画面里往上踏进**这条 drag 区 —— 那一下只发一条 `relatedTarget = null` 的 `pointerout`，`onScreenPointerOut` 认成"还在 chrome 上"；② 胶囊自己的命中区 `.mirror-rail`（= 胶囊 + `hitPad` 一圈外扩）自己 `pointerenter` → poke，接着管"贴着胶囊上下挪"那一段。⚠️ **对价：鼠标从窗口外直接压到顶边不显形**（drag 区一个事件都不发），要弹得先在画面里往上推一下；**出**同样按坐标补一次 ⇒ 窗口态分支在 `onScreenPointerOut` / `onScreenPointerMove` 里；⚠️ 10-12 那套 L 形两条臂的 `chromeZone` 现在**只剩两档满屏**在用；⚠️ **10-13 起这层灰整块归一个元素 `.mirror-chrome`**：上臂 + 右臂 + 手机三个圆角外侧那三块同属一层、共用一条 `opacity`，见 §6.2「第四稿」）（只有 opacity，进来 180ms ease-out / 出去 260ms ease-in —— 用户 10-10：「不要从右侧往左展示，直接过渡展示出来就行」⇒ 没有任何位移/缩放；「消失的时候感觉不太协调」⇒ 出去慢一档），**离开那一格 1 秒后才收回**（判据：`chromeZone` 的进出两条线 + 迟滞，旧的格子 `pointerleave` + `isOutsideRect` 已废；进带 `poke()`、出带延 `RAIL_HIDE_DELAY_MS` 收，期间再进来撤掉计时）。**窗口态 = 一条横向玻璃胶囊、不占布局**（`MIRROR_RAIL` 的 `height: 28` / `right: 12` / `hitPad: 8`；`mirrorRailTop()` = 9px（2026-10-17 第九轮；三颗的纵坐标 5 → 9 → 14 → 9 一路跟着走） ⇒ 与三颗彩虹键**中线对齐**；**可拖** —— 2026-10-16 第二轮用户「右侧操作栏可拖动」：抓空白处能拖到窗口内任意位置、双击空白处回默认位置，落点走 `--rail-x/y` + 根节点 `is-rail-moved` 那条 CSS，换算在 `railDock.js` 的 `clampRailPos`，**不持久化**）：`.mirror-rail` 绝对定位在画面右上（`z-index: 3` + `no-drag`），面板 `border-radius: 999px` + `rgb(255 255 255 / 46%)` + `backdrop-filter: blur(20px) saturate(180%)`（⚠️ 玻璃只有浮在画面上才成立 —— 背后要有投屏内容可模糊）。**满屏那两档仍是「圆角 26 + 底色 `#fbfbfb` + 浅阴影」那颗白胶囊**（这一轮没动它们）。浅底深字图标不变。触发挂在两处（见上面那段：头部那条 + `.mirror-rail` 这个**命中区**）的 `pointerenter` / `pointerleave` 上 —— 面板收起时它自己 `pointer-events: none` 接不了事件，所以吃指针的是这一格；它必须自己 `no-drag`。**⚠️ 长条不再占窗口宽度**（2026-10-16）：`mirrorScreenInsets()` 恒 `{0,0,0,0}` ⇒ 画面 = 窗口，显隐只动胶囊自己的 `opacity`（画面矩形不随 hover 动 —— 那本来是为了不让 14+ 的跟随窗口会话每次 hover 都发 `resizeDisplay`，现在内缩压根不变，这条自动满足）。**红绿灯只能整组平移**（间距/大小/横竖都动不了，实测整组约 58px 宽）。⚠️ **2026-10-16 起窗口里只有一档落点**：`mirrorRailFloats` 恒真 ⇒ 永远 `mirrorTrafficLightPosition(true)` = `{20, 21}`（落在画面左上角、让开 28px 那圈圆角；`{12, 7}` 那套「标题栏里」只剩算式、窗口里不出现。2026-10-16 第二轮用户点了「彩虹见靠左一点」，`floatLightX` 36 → 26；**2026-10-17 又点「左上角 mac 3 个彩虹按钮再往左移一点」⇒ 26 → 20**，同一轮圆角 20 → 28；**同日第六轮「可拖拽高度再加4px」把顶边那条 12 → 16、三颗的纵坐标跟着 12 → 16**（见 §P3「第六轮」），**第八轮「可拖拽区域再加高5px」⇒ 16 → 21、三颗跟着 16 → 21**（见 §P3「第八轮」）），**跟着长条一起开关**（`mirror:windowButtons`，载荷 `{shown, railFloating}` —— `shown` 就是长条的显隐、`railFloating` 只决定落点，**落点与显隐每次都一起设**；2026-10-17 第六轮之前 `shown` 写的是 `railFloating || railShown`，`railFloating` 恒真 ⇒ 实际**永远显形**，用户「3个彩虹按钮没有跟着右边悬浮栏显示隐藏」报的就是它）。⚠️ **它们没有淡出可跟** ⇒ 藏要延 `fadeOutMs`（260ms）等面板淡完，否则条还在半透明三颗就没了（**2026-10-17 第六轮起真的实现了这个延时**，在 `App.vue` 的 `syncWindowButtons` 里，见 §P3「第七轮」）。⚠️ **每次 `setWindowButtonVisibility(true)` 之后必须再设一次位** —— 那一下会把三颗打回 AppKit 默认的左上角，构造参数的 `trafficLightPosition` 当场失效（10-10 探针实测，用户报的「彩虹按钮并没有靠右」就是它）。**⚠️ 2026-10-17 第十一轮起胶囊里只剩一颗「展开」键**（`.mirror-rail__key`，`aria-expanded` 跟着菜单走；图标第十二轮起是**跟着开合翻向的 caret**（`lucide:chevron-down` / `chevron-up`，14px），原来是 `lucide:ellipsis` 16px —— 三个小点浮在玻璃上没有边界，他报「点击出现下拉的按钮很丑」），下面那段「从左到右横排」是旧形态、留着只为说明有哪些功能：「关屏使用」等那几颗开关 →（一条细分隔线）→ 返回 / Home / 多任务（`.mirror-rail__keys` 横向 + `::before` 分隔线；满屏那两档仍是纵向一列 + `margin-top: auto` 压到底）。⚠️ **2026-10-17 第十轮起那颗 dev 专用的 `tools` 已删**（原本夹在开关组与分隔线之间），见 §P3「第十轮」。红绿灯那一截（`lightTop` / `keysTop` / `.mirror-rail__lights`）10-11 已随「三颗归系统」删掉。**⚠️ 2026-10-17 第十一轮整套餐点撤了**（用户：「单个 app 投屏时删除掉返回上一屏，回手机桌面，多任务卡片按钮。外面只留一个按钮，点击这个按钮会展开下拉，其他按钮都在这个下拉里」；追问后定**所有窗口档统一下拉**、下拉里放**全部**按钮）：长条 = 一颗展开键 + `DropdownMenuRoot` 那一组（`src/mirror/App.vue`），菜单项带图标 + 文字，所以 tooltip 那套（`TooltipProvider` / `TIP_CLASS` / `railTipSide`）全删 —— 菜单里每项都有字，气泡是重复。**三条实测出来的口径**：① 菜单本体 portal 到 `body`、**不带本组件的 `data-v`** ⇒ scoped 样式吃不到它，样式一律写 `:global(.mirror-rail-menu)`（窗口态玻璃卡片 / 满屏那两档 `--column` 做实色，底色与 `--rail-accent` 同一条理由必须写死色值）。⚠️ **并且必须给它显式 `z-index`（定稿 10）—— 这一条是"点了没反应"的真根因**：reka 的 portal 外层容器写的是 `z-index: auto`（真机读数 `parent 223,40 168x215 pos=fixed z=auto`），而在这扇**透明无边框窗**里画面那层是**视频合成层**（WebGL canvas），它会盖在 `z-index: auto` 的兄弟上面 ⇒ 菜单**布局全对**（矩形在窗口内、`opacity:1`、`visibility:visible`、背景/模糊都生效）却**一个像素都画不出来**，用户看到的就是"就一个按钮，点了也没反应"。**判据实验**（临时探针，已删）：另摆一块**同样**"半透明白 + `backdrop-filter`"、只是显式给了大 `z-index` 的元素 ⇒ 照常画得出来 ⇒ 排除"玻璃/半透明在透明窗里画不出"这条，锁定层级。取 10 的理由：portal 那层挂在 `body` 下、与 `#app` 是兄弟，`#app` 侧最高只到 `z-index: 3`（胶囊命中区）。② **菜单开着时长条不许收**：菜单落在胶囊命中区之外，指针从触发键滑进菜单那一下就是「离开命中区」⇒ `revealLeaveGuarded()` 在 `menuOpen` 时直接吃掉收线，菜单自己关（选项 / 点外面 / Esc）后由 watch 补一次 `leave()`；⚠️ **那一次补不能拿 `railShown` 挡**（开着菜单时指针可能早走了、状态机里仍是"显形"且没有挂着的计时 ⇒ 永远不收，dev 探针实测到才改的），只按 `railPinned` 挡。③ 展开键 `is-active` = 菜单开着（第十二轮起那一档是**更白的盘 + 主色 caret**，不再是实心蓝块）。往哪边展开看 `railMenuSide` / `railMenuAlign`（窗口态 `bottom` + `end`、满屏 `left` + `center`）。三个导航键走**已有**的 `kind:'key'` → Tango `injectKeyCode`（`AndroidHome=3` / `AndroidAppSwitch=187`，**不起 adb 进程**；MIUI 上这条吃「USB 调试（安全设置）」那道闸，没开就是点了没反应）。**以后加的功能键排在长条以下**（竞品 `mirror.nav.{back,home,recents}`、`mirror.menu.add_control`「添加按键」）。⚠️ **窗口里没有标题栏 ⇒ 拖窗靠头部那条 `.mirror-float-drag`**（整窗宽 × `MIRROR_TITLEBAR.floatDragHeight` = **26**，10-14 第四条定的形状、2026-10-17 第六轮 12 → 16、第八轮 16 → 21、**第九轮 21 → 26**；它就是**系统的** `-webkit-app-region: drag`（第八轮一度改成渲染层自己拖 `window.moveTo` 换 hover，**第十一轮按用户「直接用系统默认的」改回来** —— 双击顶边缩放 / 拖到别的显示器 · 空间两条系统行为回来了；代价也回来了：drag 区发不出指针事件 ⇒「移到头部就弹」改由压在它上面的那截 12px `no-drag` 触发带接）；胶囊那一段仍归胶囊 —— 它 `z-index: 3` 且 `no-drag`，按钮优先）。**⚠️ **全屏（绿色按钮 / 设置「全屏启动」）是另一种排法**（2026-10-10 用户拿 AndroMeld 的截图点单「抄过来」，同一晚再追三条「三颗别隐藏 / 右侧一直显示 / 背景别黑要亮」）：主进程把 `enter-full-screen` / `leave-full-screen` 推成 `mirror:fullscreen`（初值页面自己读 `pendingInit.prefs.fullscreen`），页面挂 `.is-fullscreen` ⇒ ① 长条那格**不挖窗口宽度、也不叠在画面上**，改成与画面**并排两格**（`minmax(0,1fr) auto`，贴右上角、按内容高 —— 10-11 先做过同格叠放，横屏时那块黑框一直顶到右沿把按钮压在画面上，已改；代价是画面中线比屏幕正中左移半条 = 43px）；② 黑框**按视频自己的比例收成手机那一块**（`aspect-ratio: var(--screen-ratio)`，比例由 `syncCanvasBox` 喂 —— ⚠️ 取 `meta.width/height` 不行，那是建会话那一刻的快照，实测那时上游尺寸还是 0）；③ 铺一块**亮底 `#d1e4e4`**（竞品那张图四周那圈浅薄荷，多点采样同一个值；⚠️ 全屏那一屏背后不是桌面，透明窗口在那儿就是一块黑）；④ 长条**常驻**（`opacity:1` + `pointer-events:auto`，特异度盖过 `.is-shown` ⇒ 不用动 `chromeReveal`），拖窗条与红绿灯那一截一起撤（真全屏里那三颗归系统，那一截=一块空白，10-11 他点名要去掉），顶边留白改面板 `padding-top`。⚠️ **那三颗红绿灯随系统，我们一个字节不动**：真全屏里它们被系统收进「移到顶边才浮出」，10-11 实测四条救法（`setWindowButtonVisibility(true)`、落定后再调、`setWindowButtonPosition(null)`、建窗口时压根不藏）像素扫描命中数全 0；试过 `fullscreenable:false` + `maximize()` 的 zoom 撑满（三颗确实常驻，代价是菜单栏与 Dock 仍占一条），用户 10-11 一句「**我要的是全屏，不是放大按钮**」回退，也明确拒绝自绘三颗。1920x1080 实测：画面矩形 `x=716 w=487`（中线 959.5 ≈ 屏幕正中）、上下各留 12px、面板 `74x263` 贴右上角；退出全屏回到上面那套常态排法。历史：2026-10-09/10 先做的是「hover 往外扩那一圈浅色窗口底」（参照 AndroMeld / 小米互联），10-10 晚用户整块删掉换成这条长条（先浮在画面右边缘），同一晚再来一句「任何 UI 都不要在手机里出现，都移到外边」⇒ 挪到手机右边外面、开始占窗口宽度。**2026-10-11 加了一颗「一直显示」（常驻）**（用户：「侧边悬浮按钮栏加一个始终显示悬浮的按钮」）：状态机（`chromeReveal.js`）加 `setPinned` —— 常驻期间 `leave` **不再排到期时间**（鼠标移到哪条都在），常驻那一刻顺带把条显出来（不必先 hover，那颗按钮该独立于 hover 生效），并撤掉已经在排队的那次收回；**取消常驻只解除"不许收"这一条、不自己排计时** —— 点那颗按钮时指针必然在条上，条不该在指针底下消失；指针真在条外的路径（键盘聚焦那颗按钮按回车）由 `App.vue` 的 `toggleRailPinned` 补一次 `leave()`（用 `matches(':hover')` 判，那是唯一能同步问到"指针在不在这个元素上"的办法）。按钮排在**关屏下面第二格**（关屏是 10-10 用户点名要放最上的，不挪），图标 `lucide:pin` + `is-active` 画状态（与关屏同一条规矩：不反着标）。⚠️ **不持久化** —— 窗口级一次性开关（与 `railShown` 同类），要跨会话记住得进 `prefs`，那连着 `shared/scrcpyConfig.js` 与设置界面，用户没要。**同日还把开关按键的选中态改明显了**（用户：「悬浮窗按钮选中状态不明显」）：原来只是把灰底从 5% 压到 14%，在 `#fbfbfb` 面板上几乎分不出来 ⇒ 改成**填实主色 + 白图标**（深浅对调），并补 `:hover`（`--rail-accent-press`）/ `:active`（`brightness(0.9)`）两档，照主窗口 `BaseButton` 那颗主按钮的规矩；三颗开关（关屏 / 常驻 / Mac 键盘）共用 `.mirror-rail__key.is-active`，一起变清楚。⚠️ 那三条**必须排在 `:hover` / `:active` 后面**（特异性都是两个选择器，靠源码顺序决胜）。⚠️⚠️ 色值**写死在长条自己声明的 `--rail-accent`**（`.mirror-rail__panel` 上，与 `--rail-side-gap` 同一处），**不能写 `var(--color-accent)`** —— 镜像页是**独立的一份 CSS 产物**，Tailwind v4 的 `@theme` 只发**真正被用到**的令牌，而镜像页一个 Tailwind 工具类都没有 ⇒ 产物里根本没有那段 `:root`，`var()` 取不到值 = `background` 无效 = 透明，配 `color: #fff` 就是**白图标贴白面板**（从"不明显"变成"看不见"，而且构建/lint/单测全绿、只有眼睛能发现）。用之前先 `grep -o -- '--color-[a-z0-9-]*:' dist/assets/mirror-*.css` 验一眼 |
| 音频转发 | `src/mirror/audio.js`（播放）、`electron/mirror/options.js` 的 `buildAudioOnlyOptions` / `AUDIO_SERVER_PATH`、`electron/mirror/audioHost.js`（宿主选举） | **音频是设备级的，单独一条会话**（2026-10-14）：镜像会话恒 `audio: false`，另起一条 `video:false / audio:true / control:false` 的纯音频会话，由该设备**最早打开的镜像窗口**承载、窗口关掉时移交（`mirror:audioHost`）。Opus → WebCodecs `AudioDecoder` → AudioContext 排程播放；不可用时自动降级纯画面 |
| 会话管理 UI | `src/composables/useScrcpySessions.js`、`src/components/ScrcpySessions.vue` | 与 scrcpy 会话合并展示，支持聚焦/关闭/全部关闭（2s 轮询主进程会话记录，见 [`TODO.md`](TODO.md) §5.1） |
| 无界面调试 | `scripts/mirror-spike.mjs` | `pnpm mirror:spike <serial> [h264\|h265] [raw-out] [秒数]` |

### 2.1 关键约束

- **协议层依赖 Tango beta**：`AdbScrcpyOptions4_1`（VP8/VP9 与 `getEncoders`）在 `3.0.0-beta.3` 里，版本已在 `package.json` 锁定，升级需回归。
  ⚠️ **Tango 目前没有 5.x 的选项类**（`AdbScrcpyOptionsLatest` 就是 `AdbScrcpyOptions4_1`），但**不需要**：scrcpy 5.0 与 5.0.1 的 server 侧 `Options.java` 与 4.1 一字未改，
  它只在 `Options.parse` 的**第一个参数**上比对客户端声明的版本号。所以随包 5.0.1 server 的做法是继续用 `AdbScrcpyOptions4_1`，
  第二个构造参数显式传 `{ version: SCRCPY_SERVER_VERSION }`（`shared/scrcpyConfig.js` 的常量，唯一出处；漏改 = server 当场退出 = 白屏）。
- **全用官方库、同一模块副本**：渲染层所有 `@yume-chan/*` 包必须经 preload 注入的
  `window.require` 获取（`sandbox:false` + `nodeIntegration`）。Vite 静态打包镜像侧的
  `@yume-chan/*` 会产生第二份模块实例，stream 内部类（`PushReadableStream`、
  `MaybeConsumable`）跨拷贝时写流会挂死——此坑已验证，改代码时务必保持
  `src/mirror/connect.js` 不静态 import 原生包。
- **编码**：设置里默认 `auto` —— 由「设备能编 + 本机 WebCodecs 能解」两头挑（H.265 优先）。清单 = 随包 server 的 `VideoCodec.java`，
  4.1 起含 **VP8 / VP9**（`c2.android.vp8.encoder` 真机出过帧）；**AV1 / VP8 / VP9 都不进自动档** —— AV1 没验过，VP8/VP9 设备上多是软件编码器，自动挑过去就是拿延迟换码率。
  设备侧能力 = 扫 `media_codecs*.xml` 里 encoder 行的 mime（`parseEncoderMimes`，多 SKU 取并集，**可能多报**），
  本机侧 = `VideoDecoder.isConfigSupported` 探测。已知格式全在 `VIDEO_CODEC_CATALOG` 一张表里（10 项，
  `protocol: true` = 随包 server 的 `VideoCodec` 枚举里有位置）；**下拉只列「协议认得 ∩ 设备能编 ∩ 本机能解」**，
  设备多出来但带不动的（APV / H.263 / Dolby Vision / MV-HEVC…）不进下拉，也**不在 UI 里逐条列**
  （2026-09-29 用户原话：「没必要这么多说明，不会有人看的」，副标题只剩一句「投屏协议」）。
  这套筛选是纯函数 `planCodecList`（有单测），组件只渲染。
  某一头整表没探测到（null）按未知放行，不因为探测失败把能用的藏掉；存盘里的值在当前设备不可用时
  仍列出来、标灰并写原因，不让下拉对着空选项。
  `auto` 只活在设置里：`buildMirrorOptions` 收到没解析过的 `auto` 直接抛错，不留静默兜底。
- **音频仅 Opus**：scrcpy 服务端的音频链路只支持 `opus`（`ScrcpyAudioCodec.Opus`），WebCodecs 直接解码；配置包是 `OpusHead`，`src/mirror/audio.js` 只从它取 channels/sampleRate 建 AudioContext —— **pre-skip 不在我们这边裁**：WebCodecs 的 Opus 注册把 OpusHead 的 pre-skip 定义成解码器的 `[[priming samples to discard]]`，Chromium 已实现（2026-10-07 实测：48kHz 编一段第 0 帧为冲激的 PCM 再解回，4800 帧进 / 4800 帧出、冲激仍在第 0 帧，OpusHead 里 preskip=312），自己再裁一遍等于丢两遍。音频不可用（disabled/errored）时自动降级纯画面。
- **音频与画面不在同一条会话里**（2026-10-14 改，起因是用户报障「打开两个镜像的话声音重叠了，关掉一个镜像，声音又从电脑回到了手机」）：**Android 上音频是设备级的** —— 只有一条 `AUDIO_DEVICE_OUT_REMOTE_SUBMIX`。两条采集同时跑时拿到的是**同一份混音**（两个窗口各播一遍 = 声音重叠），而**释放任意一条**会让 AudioPolicy 把那条输出整条拆掉、应用输出回到 `SPEAKER`、剩下那条采集从此静音（= 声音回到手机）。⇒ 同一台设备同时只允许**一条**采集，且它的生命周期不能挂在某一条窗口上。
  - **落地**：镜像会话恒 `audio: false`（`buildMirrorOptions` 写死）；另起一条**纯音频会话**（`buildAudioOnlyOptions`，`video:false / audio:true / control:false / sendDeviceMeta:false`），由该设备**最早打开的镜像窗口**承载（`pickAudioHost`），那个窗口关掉时交给下一个幸存者（`mirror:audioHost`）—— **只动音频**：重开一条会话就是了，幸存者那边的画面 / 虚拟显示 / 应用归属一律不碰。设置页「声音输出」那一项现在的语义是**要不要起那条音频会话**（`resolveRuntimePrefs().audio`）。
  - **jar 走独立路径**（`AUDIO_SERVER_PATH = /data/local/tmp/scrcpy-server-audio.jar`）：scrcpy server **一启动就把自己那份删掉**（`Server.java` 的 `CleanUp.unlinkSelf()`），两条会话推同一个路径会互相踩（实测第二条不重推直接 `Aborted`）。两个路径下**并行建**是安全的：实测并行推两份 733KB jar 与推一份同为 ~1.28s，两条会话 `start()` 合计 ~0.31s，第一条音频包落在 ~1.72s —— 与单条视频会话（~1.65s）同时。
  - ⚠️ **换人时必须等设备侧把旧采集拆干净**（`waitAudioCaptureReleased`，渲染层起会话前 `mirror:audioIdle` 问一句）：释放**不是瞬时的**，真机（Mi 10 / 随包 5.0.1）实测稳定 **1.24~1.30s**（三轮 1283 / 1241 / 1298ms）。反序实测（新采集先起、旧的随后释放）：新会话**一直在收包**（461 个），但设备侧 `Outputs` 从 9 掉回 7、`Devices:` 不再指向 `REMOTE_SUBMIX` —— **声音回到手机、包照收**，正是用户报的那个症状。判据 = `dumpsys media.audio_policy | grep -c 'Devices: {AUDIO_DEVICE_OUT_REMOTE_SUBMIX'`（`Devices: {` 前缀不能省：`Audio Patches` 段里那个同名字符串是静态配置，一直在）；轮询上限 4s，读不到就当已放开。
  - **移交有两条路，而生产走的是「当场交」那条**（`handOffAudioHost`）：用户关窗时，`stopMirrorSession` 是在 `closed` 的处理器里被调的（`win.on("closed", …)`），那一刻窗口已经销毁 ⇒ 走 `isDestroyed()` 早退**当场交接**。⚠️ **这条路上不能再等 `closed`** —— 我们正处在 `closed` 的派发途中，EventEmitter 对本次 emit 用的是监听器快照，`win.once("closed", hand)` 对这一次**永远不会触发**（去掉那条早退，交接就只剩 1.5s 兜底定时器）。另一条路（断开设备 / 菜单退出 / `mirrorStop`，窗口还活着）才需要真的等 `closed`，否则两条采集并存。交得早不要紧：接手那边起采集前会问 `mirror:audioIdle`，由设备侧那条采集**真的放开**把关（上一条）。两条路各有一条单测钉着（`tests/electron/mirrorSession.test.js` 的「设备级音频会话的宿主选举」那组）。
  - **设备静音仍是建会话时定死的**：默认 `audio_source=output` → `AudioDirectCapture` 走 `REMOTE_SUBMIX`，采到回环就不再渲染到设备（`audio_dup` 是 `playback` 源那一支的 `ROUTE_FLAG_LOOP_BACK_RENDER`，对直采源是空操作）。控制协议里**没有任何音频路由消息**（随包 5.0.1 server 的 `Controller.java` 那一串 `TYPE_*` 里没有）⇒ 想让某条**已经在跑**的会话开始/停止出声只能整条重来 —— 所以音频单独一条会话，接管时只动音频。2026-10-11 那次「另起一条只做音频的会话」是为了做运行时切换（当天删掉），当时的代价读数见 §3「音频转发」那条。
- **上游确实没有可复用的等价能力**（别再来问一遍）：`audio_source` / `audio_dup` 只在 `Options.parse()` 读一次，之后 `Server.java` 不再读参数；音频 socket 在 `DesktopConnection` 里只建一条，`Streamer` 的编码号是一次性写入；控制消息全表（`ControlMessage.java:10-32`，23 种）没有一项与音频有关，5.0.1 也没有 `change_settings` 那套东西。
- **帧率上限来自显示器**：可见帧率受屏幕刷新率限制（例如 4K@60 屏最高 60fps），与渲染管线无关。
- **只读之外的能力**：剪贴板、中文 IME、多指手势尚未接入。
- **构建请注意 chunk 隔离**：镜像页与主页共享模块被 rolldown 合并进主页入口 chunk 会导致镜像页执行主页的 `createApp().mount('#app')`，`vite.config.js` 里已用 `advancedChunks` 把共享代码拆成独立 `mirror-support` chunk，勿删。

## 3. 剩余待办& 排查记录

状态：`[ ]` 未开始 · `[~]` 进行中 · `[x]` 已完成。

### P1 输入与交互

- [ ] **剪贴板互通**
  - [ ] 本机 → 设备：`Cmd+V` 经 `controller.setClipboard` 下发（跳过 Cmd 组合键放行逻辑，仅拦截粘贴）
  - [ ] 设备 → 本机：订阅 `client.clipboard` 流，写入系统剪贴板
  - 验收：Android 输入框粘贴到本机复制的文本；设备复制后本机可粘贴
- [ ] **指针习惯补齐**（操作栏已在 2026-09-16 移除，鼠标侧手势成为高频操作的主要入口）
  - [ ] 右键 → 返回（`backOrScreenOn`）
  - [ ] 中键 → 主屏
  - 验收：仅用鼠标也能完成高频返回/回桌面
  - ⚠️ 2026-09-28 起**不要再走 `kind:'action'` 那条路**（整套已按产品决策删除，见 `electron/mirror/control.js` 顶部）。返回 / Home / 多任务 10-10 已经在长条上（`App.vue` 的 `RAIL_KEYS` → `KEY_CODES.{back,home,recents}` → `kind:'key'`），要加同类键照这条走，**别去恢复 `kind:'action'` 那层**
- [ ] **多指触控 / 捏合缩放**（当前 `pointerId` 固定为 0，仅单指）
  - 验收：地图/图片可双指缩放

### P2 会话与窗口

- [x] **悬浮栏那颗「桌面模式」**（2026-10-11 完成，用户口径：「安卓 14 往上加一个桌面模式，也就是现在点击 app 创建虚拟屏幕出来的镜像模式；如果是直接手机镜像打开 app，则在悬浮栏加一个桌面模式打开按钮」）
  - **桌面模式 = 现在「点应用 → 独立虚拟屏」那套**，没有新形态（用户当天在选项里选的就是这一条）。所以首页那侧**一行没动**：「安卓 14 往上」的入口就是点应用本身（14+ 点应用本来就建虚拟显示）。本轮新增的只有**从整机镜像进去的那一个入口**。
  - 落点：右侧长条上多一格（`App.vue` 的 `RAIL_KEYS` 之上、关屏那格下面，图标 `lucide:app-window` —— 与主窗口会话列表里「单应用会话」同一颗）。点下去 = **把手机主屏上正在用的那个应用抽到一块新的虚拟屏窗口里**（用户选的「另开一个窗口」，当前整机镜像窗口不动）。
  - 机制复用首页那条路，**没有新的 scrcpy 用法**：主进程 `getForegroundApp` 现问设备前台应用 → `startMirrorSession({ packageName })` 建虚拟显示 → 渲染层 `startApp` 之后由 `ensureAppHere` 用 `am display move-stack` 把 task 搬过去（不重启应用，见「无缝接回」那条）。已在播的应用由 `findAppSession` 复用，返回里带 `reused`。
  - **按钮出不出的判据在主进程定一次**（`pendingInit.desktopModeAvailable` = `deviceMirror && supportsDesktopMode(sdk)`，`mirror/options.js`），渲染层不自己判版本 —— 同 `deviceMirror` 那条规矩。两个条件缺一不可：① 只有**采主屏**的会话需要这个入口（虚拟显示那条路本身就是桌面模式）；② 只有 Android 14+（`DESKTOP_MODE_MIN_SDK = 34`，13 及以下建出来的显示拿不到焦点）。⚠️ `supportsDesktopMode` **读不到版本时回 false**，与 `mirrorsMainDisplay` 读不到时「照旧建虚拟显示」正好相反：那边是维持老行为，这边是多给一个入口，宁可少给（用户的原话就是「14 往上」）。
  - 设备侧读前台应用：`getForegroundApp(serial)`（`electron/adb.js`）并发发两条 shell —— `dumpsys activity activities | grep -m1 -E 'topResumedActivity|mResumedActivity|ResumedActivity'`（设备侧就 grep 掉，整份 dumpsys 是几百 KB，同 `getAppTask`）与 `cmd package resolve-activity --brief … HOME`。**停在桌面时回 null**（前台就是 launcher 自己）：那会儿没有「正在用的应用」可搬，而把 launcher 的 task 搬走会把手机主屏一起搞乱 —— 这时窗口里给一句「手机上现在没有打开的应用」。launcher 包名按 HOME intent 现问，**不写死任何 ROM 的包名**（仓库不留机型/应用特判）；问不到就跳过那道守卫。
  - 名称与图标取**本机那份应用缓存**（`getCachedApps`，不碰设备）：新窗口的「接回画面」横幅要用它们，为一格图标去问设备等于白花一轮 IO。
  - 判据：`tests/electron/mirrorOptions.test.js`（34/33 边界、读不到版本回 false）+ `tests/electron/adbForegroundApp.test.js`（三种 dumpsys 行形态、多用户 `u10`、停在桌面回 null、HOME 问不到时不做守卫、两条命令并发）+ `tests/electron/mirrorSession.test.js`（四种组合下 `desktopModeAvailable`、点开新窗口且 `deviceMirror=false`、停在桌面不开窗、复用已有会话、沿用当前窗口参数）。
  - 未验：真机上点一次（本条是纯逻辑 + 单测交付，没有真机截图）。已知的形态边界：长条竖排在窗口被拖到最矮（`minHeight: 280`）时会溢出面板圆角 —— **这是本轮之前就有的**（原来 4 格已经比 280 高），多一格只是让它更早发生；窗口按手机比例锁着，常态高度远大于此。
- [ ] **镜像窗口截图保存**：`decoder.snapshot()` → 主进程保存对话框/写文件
- [ ] **会话列表增强**：重开、截图、切换置顶等快捷动作（`ScrcpySessions.vue`）
- [ ] **窗口尺寸/位置记忆**：按应用或全局记住上次窗口大小
- ~~**设备断线自动重连**~~（**已决定不做**，2026-10-11）：心跳发现掉线后不再主动 `adb connect`、不再弹「正在尝试恢复与 xxx 的连接」，只提示一句并回到添加设备页；设备回到 adb 列表时由发现循环的自动接管接上。`reconnectDevice` 只剩一个调用方 = `.adr` / 深链唤起镜像时设备不在

### P3 引擎收尾

- [x] **虚拟显示跟随窗口**（2026-09-16 完成，2026-09-17 改为默认行为）：恒定 `flexDisplay` 服务端选项 + 官方 `resizeDisplay`，窗口尺寸变化即重排虚拟显示；对话框不再暴露 `newDisplay`/`renderFit`，虚拟显示尺寸按窗口 × 倍率计算（1dp = 1 CSS px；当时是常量 `DISPLAY_PIXEL_SCALE`，2026-09-23 起改为画质档位 `DISPLAY_QUALITY_TIERS`；倍率不再跟 devicePixelRatio，理由见下面「px 写死的控件」）

- [x] **跟随请求去重**（2026-09-19 完成）：启动阶段不再补发与 `newDisplay` 完全相同的 `resizeDisplay`，窗口拖动期间的多次变化合并为一次（`src/mirror/displayFollow.js` + `tests/mirror/displayFollow.test.js`）
- [x] **整机镜像（顶栏「镜像手机」）**（2026-10-09 完成）：以前每个镜像窗口都必须绑一个应用（`startMirrorSession` 硬校验包名、渲染层固定 `startApp` + 接回），**没有「看整台手机」这一档**。做法只有一处开关：**`packageName` 为空 ⇒ `deviceMirror`**，`buildMirrorOptions` 于是**连 `new_display` 键都不发** —— 上游 `Server.java:144-149` 按「这个键在不在」分叉（在 → `NewDisplayCapture` 建新显示；不在 → `ScreenCapture` 采主屏）。
  - ⚠️ **`new_display=`（空串）不等于不发键**，这是最容易踩的地方：空串是「新建一块**主屏尺寸与密度**的虚拟显示」这个**值**的语义（`Options.parseNewDisplay` 四种输入之一），画面里仍然是那块新显示（上面只有 `SecondaryDisplayLauncher`，应用还在主屏上）。实测两条分得很开：不发键 → server stdout `Display: using SurfaceControl API`、**没有** `New display: WxH/D (id=N)`；发空串 → 有 `New display` 与 id（5.0.1 官方产物 + Mi 10 各跑一遍，30 包 / 8s 出流，`controller` 照常可用）。
  - 连带不适用的三件事，都按 `deviceMirror` 跳过：`flex_display` 与「跟随窗口」（服务端 `requestResize` 对非 flex 显示直接抛错，而主屏不是我们能 resize 的东西）→ 窗口改大小只是本地缩放；`startApp` 与「接回画面」轮询（没有「这块显示上的应用」概念）；补丁产物（它的效果全在建显示上）→ `scrcpyServerPath({ largeScreenDisplay: false })` 显式要官方那份。
  - 入口：顶栏动作区「镜像手机」（`PageHeader.vue` 的 `actions`，与断开/设置并排）；设备切换下拉里当前设备那行有「发到桌面」，建的是**不带 `package` 参数**的 `anddrive://mirror?address=…`（`shortcutCore` 现在把「没有 package」读作整机镜像），双击即开这台设备的整机镜像。
  - 会话身份不变：键仍是「设备 + 包名」，整机 = 「设备 + 空」，所以**一台设备只有一个整机镜像窗口**，再点唤到前台；label 退「手机镜像」。窗口形状仍照 `wm size` 的设备画面比例在建之前 fit（`mirrorWindowBounds`），只是这之后不再跟随。
- [x] **顶部那条 chrome（三颗彩虹键 + 「app - 设备名」）+ 右边长条 = 一层 L 形涂装，鼠标贴上边或右边才浮出**（2026-10-12 连着改三稿）：
  - 第一稿（照竞品做常驻不透明浅灰窗）当天被否：「竞品是鼠标移动到边框上才那个样子，没移上去就是个手机样子」⇒ **窗口本体仍然透明**（10-09 那条定稿没被推翻），那层浅灰（`#dcdfe3`）是**涂装**，`is-chrome` 就是长条那个 `railShown`。
  - 第二稿（一整块浅灰窗底 + 12px 圆角）也被否：「**左下角不要有边框，只有上边和右边有**」⇒ 涂装拆成**两条臂**：`.is-chrome:not(.is-fullscreen) .mirror-titlebar` 与 `.is-chrome:not(.is-fullscreen) .mirror-rail` 各涂 `#dcdfe3`（`.mirror-window` 自己一条底色都没有 ⇒ 平时左/下两边就是透明，只剩那圈常驻黑框 = 手机）。两条臂都是 `transition: background-color`（跟着 `--rail-fade-in/out` 那两个数），与面板的淡入淡出同步。**第三稿（同一晚）把两条臂的 `border-radius` 全删了**（用户：「左上右上右下的圆角颜色和边框颜色一样，不要现在丑丑的黑色」）—— 臂的终点就是窗口的角，**窗口那圈圆角归 macOS 系统**（透明窗口照旧被裁成圆角），我们只要把灰铺到窗口边，圆角就是对的；自己再写一圈 CSS 半径 = 在系统那圈**里面**又挖一圈，两圈不重合 ⇒ 中间露出一条桌面 = 他说的黑缺口（实测 CSS 半径在时角上 `(58,58,60)`）。⚠️⚠️ **中途试过 `roundedCorners: false` 想把灰铺到尖角，代价是 macOS 那三颗彩虹键整组不画了**（他当场报「mac的三个彩虹按钮没了」）—— 窗角与标准按钮是同一套窗口外形，去掉圆角把按钮一起带走。已经**回退**，`createMirrorWindow` 里现在只留一段注释说明别再试；回归墓碑改成钉「`roundedCorners` 这个键压根没传」（`tests/electron/mirrorSession.test.js`「本体透明…」，把 `roundedCorners: false` 加回去当场红）。回退后实测：角上 `(1,1)`/`(3,3)` 是桌面、`(6,6)` 起就是 `#dcdfe3` ⇒ **圆角由系统给、灰由我们铺**，三颗彩虹键也在（截图核对）。
  - 同一条「**右侧操作栏和边框写在一起，不要分成 2 个叠在一起**」⇒ 窗口态面板不再浮一颗白胶囊：`.mirror-window:not(.is-fullscreen) .mirror-rail__panel { width: 格宽; margin-right: 0; background: transparent; box-shadow: none }`，键直接坐在那条灰臂上。**两档全屏没有灰臂 ⇒ 白胶囊照旧**（那条覆盖用 `:not(.is-fullscreen)` 挡住，特异度三个类，比 `.is-shown` 高，所以只覆盖外观、不碰 `opacity`）。
  - 「**上边高度窄一点**」：`MIRROR_TITLEBAR.height` 从照抄竞品的 41 → **28**（三颗约 14 高，上下各 7 = `mirrorTrafficLightPosition() = {x:12, y:7}`）。它进 `mirrorScreenInsets().top = bezel + 28 = 32`，10-12 一起改的三条窗口几何断言都按这个数重算（`tests/electron/mirrorOptions.test.js` 竖屏 `456x820` / 画面 `362x784`、横屏 `1360x620`；`mirrorSession.test.js` 建窗 `455x820`）。⚠️ **这一条已整条作废**（2026-10-16：内缩归零、标题栏在窗口里压根不画 ⇒ 那些读数现在只有历史意义）。
  - **第三稿之后又追一条：「3个角还是没有颜色呀」**（10-12）—— 我上一轮把三个窗角补成灰的，他说的其实是**手机那圈黑框的圆角与两条臂之间透出来的三块楔形**（黑框外沿半径 `--frame-radius` = 40 + 4 = 44，圆外、窗口矩形内那几块本来就是透的，实测楔形里取色 = 桌面色 `(55,55,56)`）。补法：`.is-chrome:not(.is-fullscreen) .mirror-main` 上**三层 `radial-gradient`，一层管一个角** —— 圆心落在该角方形的**内角**上、半径 = `--frame-radius`，圆内透明（黑框自己画）、圆外灰 ⇒ 一圈贴着黑框外沿的凹圆角；位置 `left top` / `right var(--rail-w) top` / `right var(--rail-w) bottom`（**左下角那一块不补**，那里没有臂，补了就是手机左下凭空一块灰）。
    ⚠️ **为什么不写在 `.mirror-frame` 上**：`border-radius` 会把**元素自己的背景一起裁掉**，楔形正好在裁剪线外面，画在框上永远补不到 —— `.mirror-main` 没有圆角，才补得着。
    ⚠️ 这三块跟着 `.is-chrome` 开关，而 `background-image` 不可过渡 ⇒ 它们比两条臂的淡入「啪」地早到一点（44px 见方三小块，先不为它单独加一层元素做 opacity）。
    真机复测（同一个窗口，光标走上顶带）：三块楔形 `(219,222,226)` = 臂本身的颜色、左下楔仍 `(30,31,32)` 透桌面、黑框上沿/左沿仍 `(19,19,21)`（没盖住边框）、chrome 收起那态楔形回到 `(60,60,62)` 桌面。
  - **第四稿（2026-10-13）：整层涂装收成「一个 div」**。用户原话：「上边和右边的边框以及左上角右上角右下角的圆角不协调，**不是一个图层**」→ 补一句「左上角右上角右下角和上边右边**改成一个 div**」。**他说的是 DOM 结构，不是观感**（我先把那张截图逐像素量了一遍：两条臂与三块楔形同为 `#dcdfe3`、楔形的圆弧与黑框外沿完全重合、没有缝也没有色差 —— 但那不解决问题：结构上它确实由**三个元素**在画同一层涂装，连淡入都分成两套，两条臂走 `background-color`（可过渡）、三块角走 `background-image`（不可过渡，"啪"地早到早走）。**下次遇到这类"不协调/不是一个图层"，先读 DOM 与样式，别先量像素**）。
    做法：新增一个 `.mirror-chrome`（模板里 `.mirror-body` 的第一个子元素，`position: absolute; inset: 0`），**整块填 `#dcdfe3`**；`.mirror-titlebar` 与 `.mirror-main` 各抬到 `position: relative; z-index: 1` ⇒ 手机画在它上面，**手机轮廓自己把中间那块"挖"掉**，剩下的正好是上臂（28px）+ 右臂（86px）+ 黑框三个圆角**外侧**那三块（黑框是 `--frame-radius` 的圆角矩形，其包围盒在圆角外还剩三块 —— 就是第三稿要用三层 `radial-gradient` 去补的楔形）。⇒ 形状不用算，一个 div + 一条 `opacity` 全有了，三块角与两条臂**天然同一层、同一个淡入**。
    - 左下角那块（「左下角不要有边框」）用 `clip-path: polygon(...)` 切一个 `--frame-radius` 见方的方口挖掉：方口比那块楔形略大，多出来的部分落在**黑框里面**、被手机盖住 ⇒ 不必真按圆弧裁也看不出接缝（裁圆弧反而要动态算路径）。
    - 顺手删掉的三条旧规则（`.is-chrome:not(.is-fullscreen)` 下的 `.mirror-titlebar` 底色 / `.mirror-rail` 底色 / `.mirror-main` 的三层 `radial-gradient`）与两条已无意义的 `transition: background-color`（`.mirror-rail` / `.mirror-titlebar` 基态）—— 底色现在只有 `.mirror-chrome` 一个出处。
    - ⚠️ **回归时先看这条**：涂装只有 `.mirror-chrome` 一处画灰；`.mirror-titlebar` / `.mirror-rail` 的底色必须保持 `transparent`（`.mirror-rail__panel` 的白色胶囊只剩两档全屏，那条 `:not(.is-fullscreen)` 覆盖照旧）。
    - 离屏核对（**构建产物** `dist/mirror.html` + 静态服务器 + 浏览器，视口取真窗口那套 `483×882`，`.mirror-frame` 实测 `[0,28,397,854]`，`is-chrome` 两态逐点取色）：显形态 —— 上臂 `(240,14)`、右臂按键之间 `(440,400)`、黑框三个圆角外那三块 `(6,34)` / `(391,34)` / `(391,876)` 全是 `(220,223,227)`；**左下角那块 `(6,876)` = `(255,255,255)`**（`clip-path` 挖掉了）；左沿 `(2,400)` 与下沿 `(200,880)` 仍是黑框 `(11,11,13)`（没被涂装盖住）；画面 `(200,400)` = `(0,0,0)`。收起态除画面外全透。⚠️ 浏览器里**没有 macOS 那圈窗口圆角**，所以三个窗角在离屏截图里是方的 —— 那圈圆角仍归系统，真机照旧（这条别拿离屏截图去质疑）。
  - ⚠️ **顶条最上面 12px 不当拖拽区，专门留给 hover 触发**（`MIRROR_TITLEBAR.revealHeight`，DOM 是 `.mirror-titlebar__reveal` 那一格 `no-drag`）。真机探针定位到的根因：`-webkit-app-region: drag` 那一片 **Chromium 一个指针事件都不往 DOM 发** —— 从画面中间一步一步往上移，`clientY ≥ 30` 一路都有 `pointermove`，踏进 drag 区那一步起 `pointermove` / `pointerover` **全空**（只剩一条 `relatedTarget=null` 的 `pointerout`），所以「整条都是拖拽区」= 上臂永远收不到信号、chrome 出不来。让出 12px 之后：贴上边显形（截图实测顶带 `(220,222,226)`）、剩下 16px 照样拖得动窗口（CGEvent 拖窗口角实测 `movedBy=[120,90]`）。
  - ⚠️ 同一条 `relatedTarget=null` 的 `pointerout` 有**两种**来源，`onScreenPointerOut` 按 y 分开：**`clientY ≤ 顶条高`** = 指针踏进 drag 区（当他"还在这条 chrome 上"，`poke()`，否则鼠标停在标题栏里 1 秒后条自己收了 —— 实测停在 `clientY=20` 两秒后 chrome 仍然在），其余 = 指针真离开窗口 ⇒ 照旧补一次收线。**drag 区只有顶部那一条**，所以这条判据是准的；以后给别的元素加 `drag` 要回来改它。
  - 代价（说清）：从窗口**外面一步飞进那 12px**（不经过任何 DOM 元素）Chromium 依然不发事件 ⇒ 那一下不显形，要往下/往左挪一点或走右边那条臂进来。连续移动鼠标必然经过带内，实测走得到的路径都显形。
  - 真机两态核对（Mi 10 整机镜像，`screencapture -x -R` + 逐点取色）：平时顶带/右带都是桌面色（涂装没画）、左 1px 与底 1px 两态都是 `(19,19,21)` 那圈黑框（**左下确实没有边框**）；贴边两态（贴右、贴上）顶带与右带都 `rgb(220,223,227)`，`reveal` 那一格自己永远透明（`rgba(0,0,0,0)`，只是命中层）。**两态画面矩形都是同一个 `[4,32,358,776]`**（= 没有误发 `resizeDisplay` 的证据）。

- [x] **画面够宽时右侧操作栏改成「浮在画面里」**（2026-10-14 完成。⚠️ **这一整条已被 2026-10-16 那轮取代**（长条改成浮在画面顶部的玻璃胶囊、`mirrorRailFloats` 恒真、`inScreenArea` 与阈值常量都删了），下面留着是因为「两档形态」与 `mirror:railFloat` 那条 IPC 的**链路**还在（值恒定），要恢复内缩时照它做。用户第一条：「如果手机投屏宽度足够宽，那就把手机投屏右侧的操作栏更改为全屏时在投屏里浮动的样子」；同日第二条把这一档的窗口形状也定死：「如果右侧操作栏变成浮动的话，上边头部就去掉，mac 的 3 个按键放进投屏中，标题去掉。右侧悬浮操作栏上下居中，且只有鼠标移入内容区才显示出来，不要移动到右边就展示」；同日第四条修两个报障：「app 投屏后不能拖拽了，mac3 个彩虹见往右往下点，超出屏幕了」—— 拖窗区从左上角小方块改成**顶边整条**、三颗落点从 `(12, 7)` 挪到 `(24, 24)`）
  - 判据只有一处：`mirror/options.js` 的 **`mirrorRailFloats(screenAreaWidth, previous)`** —— 入参是**画面区那一格的宽**（= 窗口内容宽；渲染层量 `.mirror-main` 的 `clientWidth`），**长条在外面**时画面宽 ≥ `MIRROR_RAIL_FLOAT_MIN_SCREEN_WIDTH = 640` 就浮起来。主进程建窗口时算一次（`previous = false`），渲染层用 `ResizeObserver` 实时跟（`previous` = 当前结论），翻转时报一条 `mirror:railFloat`。
  - ⚠️ **量的是 `.mirror-main` 而不是画面本身**：浮起来画面自己就宽 86px，拿画面宽判会被自己的结果推着走 —— 拖窗口经过临界点时来回跳（`railFloating` 的注释里写清了）。
  - ⚠️ **两条线（迟滞）**：判据按 `previous` 取不同的内缩扣掉长条那一截（在外面扣 94、浮着扣 8），于是「浮起来要 ≥640」「收回去要 <640」。一条线的话拖上下边时会抖：比例锁的余量也跟着形态差一条长条宽，而拖上下边时窗口宽是由高推出来的。⇒ 不变量是「**浮着的时候画面一定 ≥640**」。
  - 几何：那 86px 不再占位 ⇒ 主进程按 `mirrorScreenInsets(true)` **重 fit 一次窗口**（`mirrorWindowBounds(screenSize, workArea, true)`，同一个 `screenSize`/`workArea`）：横形显示宽被可用区顶住 ⇒ 窗口宽不变、画面吃掉这 86px；竖形显示高顶满 ⇒ 窗口高不变、画面长高并按比例宽一点。`initialCss` 与比例锁用**同一份** `insets`，否则三者各按一套几何算。
    - **10-14 第二条又让掉上边那 28px**（用户：「上边头部就去掉……标题去掉」）⇒ `mirrorScreenInsets(true)` 的 `top` 从 `bezel + MIRROR_TITLEBAR.height` 收成只有 `bezel`：浮动态四边**只剩黑框**。竖形显示那一档窗口高**不变**（两种形态都是"工作区高 − 余量"），让出来的 28px 落在画面上（画面长高 28、按设备比例再宽一点，窗口宽 = 新画面宽 + 8）。⚠️ 只藏 DOM 不改内缩（或反过来）= 画面与主进程算的差 28px，圆角里当场露 letterbox。
  - 比例锁：**翻转时必须重设**（`mirror:railFloat` → `relockAspect`），余量从 `{94, 36}` 变 `{8, 8}`（`mirrorContentExtraSize(extra, railFloating)`）—— 漏了这一步「画面 = 设备比例」当场破掉（画面比设备比例宽一条长条、高一截标题栏，圆角里露 letterbox 黑条）。⚠️ **这条 IPC 不动窗口尺寸**：窗口宽正是判据的输入，一动它就在阈值附近自己来回跳。
  - 样式（`App.vue` 的 `.mirror-window.is-rail-float:not(.is-fullscreen)` 那一组，全部带 `:not(.is-fullscreen)`）：`.mirror-main` 改**单格**（画面铺满那一格、长条同格叠在上面）、`.mirror-rail { position: relative; justify-self: end; align-self: start; pointer-events: none }`、面板**回到满屏那套白胶囊**（把窗口态那条「铺满整格、底色交给涂装」整条覆盖掉，特异度 4 > 3）、把手 `display: block`（面板不再与手机同高，纵向有可落区间，与桌面模式全屏同一条）。
    - **`.mirror-titlebar` 整条 `display: none`**（第二条）⇒ 名称与那条触发带一起没了。代价：**没有拖窗区**了 ⇒ 补一个 `.mirror-float-drag`（`position: absolute; left/top: 0; width: 100%; height: var(--float-drag-height) = MIRROR_TITLEBAR.floatDragHeight = 12（**第六轮改成 16、第八轮改成 21、第九轮改成 26，见下面那三条；第八轮起这里也不再是 `-webkit-app-region: drag`**）`）—— **顶边整条**（用户 10-14 第四条从三个候选形状里点定的）。⚠️ **第一版是左上角 80×28 的小方块**（`width = mirrorTitlebarNameLeft()`）被当场打回（用户原话「app 投屏后不能拖拽了」）：那块地方**本来就盖着三颗彩虹键**，而三颗是 AppKit 画在网页内容**之上**的 ⇒ 方块中间一大块根本抓不到、可抓的只剩几条缝。改成整条之后可抓面积与「按到三颗」无关。代价（说清）：手机画面最顶 12px 收不到触控（第四条那版是 24，第五、六条把三颗一路上移 ⇒ 这条跟着收到 12）。
    - **面板自己不吃点按**（第二条：「只有鼠标移入内容区才显示出来」）：这一档的显隐判据就是"指针在画面里" ⇒ 人在画面里的时候它几乎总是显形的，整块面板吃事件 = 把画面右缘那 74px 的触控**永久**拿走。所以 `.mirror-rail__panel { pointer-events: none }`，只有真正能点的东西（`.mirror-rail__key` / `__handle` / `__dev`）`pointer-events: auto`；底色与按键之间的空隙一律穿透给画面。
  - ⚠️ 连带：**整层浅灰涂装在这一档不画**（`.mirror-window.is-chrome:not(.is-fullscreen):not(.is-rail-float) .mirror-chrome`）。第一轮时只是"右臂那块灰没了"（手机铺满那一格，右侧没有涂装可露），第二条把标题栏也让掉之后，那层灰只剩**手机三个圆角外侧的三块孤零零的楔形**贴在角上，看着像脏点 —— 这一档窗口里除了手机不该有别的东西。
  - ⚠️ 面板 hover 判据补一处（`toggleRailPinned`）：浮动态长条格子**与面板**都是 `pointer-events: none`（否则画面右缘 86px 的点触全被它吃掉），问格子 `:hover` 会回 false ⇒ 取消常驻那一刻就排收回计时、鼠标还压在条上却被收走。现在问**面板**或格子 —— 面板自己不吃事件、**里面的按键吃**，`:hover` 会顺着命中目标往上传到面板，`matches(':hover')` 照样为真（离屏实测：指针压在 `关屏使用` 那颗上时 `panel.matches(':hover') === true`）。
  - 触发判据分两档（`onScreenPointerMove`）：**窗口态**照旧是 L 形两条臂 + 迟滞（`chromeZone`）；**浮动态**换成「指针在不在画面里」（第二条：「只有鼠标移入内容区才显示出来，不要移动到右边就展示」）—— 这一档没有右边那条臂了（那 86px 已归画面），按 `.mirror-main` 的矩形判，进就 poke、出就 leave（leave 本身还延 1s）。⚠️ 按**坐标**判而不是挂 DOM `enter/leave`：tooltip portal 到 body，挂 DOM 会被它判成"出界"；坐标判则天然没事（tooltip 浮在画面上，坐标仍在画面里）。`onScreenPointerOut` 那条 drag 特判**两档统一成「顶边整条」**：`clientY ≤ (浮动态 ? MIRROR_TITLEBAR.floatDragHeight : MIRROR_TITLEBAR.height)` —— 窗口态那条顶带整条可拖、浮动态那条 12px 整条可拖（不再按 `clientX` 分块）。
  - 纵向落点：浮动态的锚点是**上下居中**（第二条：「右侧悬浮操作栏上下居中」）—— `railDock.js` 新增 `railAnchorTop(panelHeight, viewportHeight)`（= 居中后交给 `clampRailTop` 夹一次）。⚠️ 它是**锚点不是约束**：只在「进浮动态」与「窗口改大小」两拍写进 `railTop`（`watch(railFloating, …, { flush: 'post' })` + `syncRailDock`），之后用户照样能拖 —— 每帧重算等于把拖拽功能废掉。⚠️ 必须 `flush: 'post'`：窗口态面板是**撑满整格**的（`offsetHeight` = 窗口高），拿它算居中会算出 0。
  - 判据：`tests/electron/mirrorOptions.test.js`（`mirrorRailFloats` 的阈值 / 迟滞两档 / 非法值维持「在外面」；浮动档的四边只剩黑框、余量两截都少掉、横形与竖形两种 fit 结果；`floatLightY === floatDragHeight`、`mirrorTrafficLightPosition` 的两档落点（浮动态整组落在画面圆内且离弧 ≥5px、旧落点 `{12,7}` 确实落在圆外 = 报障复现））+ `tests/electron/mirrorSession.test.js`（`mirror:railFloat` 翻转一次重设一次、重复报同一个值不再重设；850x600 兜底那档也走同一条判据）+ `tests/mirror/railDock.test.js`（`railAnchorTop` 的居中 / 面板高过窗口钉回顶格 / 只可能被上沿夹 / 脏值不写进 CSS）。
  - 离屏核对（构建产物 + 静态服务器 + 浏览器）：窄视口 `483×882` 与改动前逐值一致（`is-chrome`、`.mirror-frame` `[0,28,397,854]`、面板 `[397,28,86,854]` 透明、把手 `none`、无拖窗块、`--rail-top: 0px`）；宽视口 `1600×900` ⇒ `is-rail-float`，标题栏 `display: none`、拖窗块 `[0,0,1600,24]` `app-region: drag`、`.mirror-frame` `[0,0,1600,900]`、面板 `[1520,270,74,360]` 白底 26px 圆角（`--rail-top: 270px` = (900−360)/2，**上下居中**）、涂装 `opacity: 0`；面板与格子 `pointer-events: none` 而按键/把手 `auto`，`elementFromPoint` 在按键上命中 `svg`（`closest('button')` = `关屏使用`）、在按键空隙 / 面板左缘 / 面板圆角处一律命中 `mirror-canvas`（⇒ 真的穿透给画面）；指针移进画面中间 ⇒ 面板显形（`opacity 1`）；合成一条 `relatedTarget=null` 的 `pointerout`：落在画面里 `(800,500)` ⇒ 1.4s 后面板收起，落在拖窗块 `(40,14)` ⇒ 仍显形；拖把手 +60 ⇒ `--rail-top` 270→330（面板跟着走）；把视口改成 `1000×700` ⇒ 重锚回 `170px` = (700−360)/2；实时翻转与迟滞逐档实测：740 浮 → 700 仍浮 → 640 收回（画面 554 = 640−86）→ 620 不浮 → 740 再浮。
  - 真机核对「拖窗区 = 顶边整条」（10-14，`af3d7abd`；⚠️ **合成鼠标事件驱动不了原生拖窗** —— 在拖窗块里按下 + 移动 `120,90`，窗口位移是 `0,0` ⇒ 只能靠 `DOM.getNodeForLocation` 命中测试）：开窗即浮动态（`841×882`、`is-rail-float`），`.mirror-float-drag` = `[0,0,841,24]`；沿顶边 `(5,2) (5,12) (100,12) (300,12) (500,12) (700,12) (838,12)` **全部命中它**，而 `(300,26) / (300,30) / (300,60)` 命中 `canvas` ⇒ 整条可抓、`y ≥ 24` 画面正常接事件；缩到 500 宽回窗口态后无 float-drag、拖窗区回到标题栏。
  - 三颗彩虹键：`trafficLightPosition` 是**每档一个常量**（与窗口宽无关 ⇒ `resize` 里什么都不用做，10-10 那套跟窗口宽跑的坑没了）。**显隐分两档**（`syncWindowButtons`）：窗口态跟着 chrome 出/收（窗口本体透明，平时不藏就浮在桌面上），落点 `mirrorTrafficLightPosition(false) = {12, 7}`；**浮动态常驻**（第二条：「mac 的 3 个按键放进投屏中」）—— 这一档窗口顶就是画面顶（标题栏整条不存在），落点 `mirrorTrafficLightPosition(true) = {36, 12}`。⚠️ **不是** `{12, 7}`（第四条修正）：那个落点距画面圆角圆心 `(44,44)` 48.9 > 半径 40 ⇒ 红灯有一半压在黑色圆角**外面**，正是用户 10-14 报的「mac3 个彩虹见往右往下点，超出屏幕了」；`{24, 24}`（第四条）→ `{30, 18}`（第五条「往右移点、往上移点」）→ **`{36, 12}`**（第六条「离设备画面太近，往右上调整一点」）：整组最外沿距圆心 25.0、离弧还有 ~8px 余量，再往右上就撞测试那条 ≥5px 判据。**落点与显隐每次都一起设**（`setWindowButtonVisibility(true)` 会把三颗打回 AppKit 默认左上角 ⇒ 翻转形态那一拍也得重设）。满屏那两屏一概不碰（那三颗归系统收放），出满屏补一次对账。真机核对（10-14，`af3d7abd`）：开窗即浮动态 ⇒ 三颗完全落在手机亮面里、离黑色圆角有余量；缩到 500 宽回到窗口态 ⇒ 三颗回标题栏 `(12,7)`、标题就在旁边；再放大到 900 又回浮动态落点（来回翻转都对）。标题文字 = `app 名 - 设备名`（式子在主进程 `session.windowTitle`），原生窗口标题与屏上那行同一个串 —— ⚠️ 浮动态**画面上没有这行字了**（整条标题栏撤掉），但 `windowTitle` 照旧给原生标题 / Dock 用。

- [x] **独立虚拟屏那档：窗口尺寸点名 920 x 660**（2026-10-16 收口；用户先后四条：「独立虚拟屏幕打开的app修改下窗口样子，刚点开就要屏幕比例的缩小版」→「横屏的，不要竖屏」→「宽度调成920px。高度按 mac 屏幕比例调整」→「高度调整到660」。**前三条的做法都被最后一条取代了**，见下面的「历史」）：
  - 作用范围：只有 `deviceMirror === false` 那档（14+ 点应用 / 桌面模式建的 flex 显示）。采主屏那档（整机镜像、13 及以下点应用）**一行没动** —— 它照设备画面比例 fit 可用区（`mirrorWindowBounds`），因为窗口必须与手机那块屏一一对应（还要按它锁拖拽比例）。
  - **形状来源**：`mirrorVirtualWindowSize(deviceScreenSize)` —— 就是 `MIRROR_VIRTUAL_WINDOW_WIDTH = 920` × `MIRROR_VIRTUAL_WINDOW_HEIGHT = 660` 两个常量。**不读设备分辨率、也不读 Mac 分辨率**来定形状。画面 = 920 x 660（⚠️ 当时是 912 x 652「浮动态内缩 8」，**2026-10-16 内缩归零后画面 = 窗口**，见下面那轮）。
  - 为什么这一档的形状**不跟设备屏走**：它建的是一块**我们自己的** flex 显示（`new_display` + `flexDisplay`），窗口形状就是那块显示的形状 —— 与手机那块屏没有对应关系。而窗口形状必须在**建窗口**这一步定死：默认模式的虚拟显示尺寸取自**窗口画面区的物理像素**（`src/mirror/direct-session.js` 的 `displayFor`），窗口什么形状那块显示就什么形状，里面的 app 第一帧起就按它排版；等第一帧再改等于让人先看一次错的。
  - ⚠️ **这一档不重 fit**：它的尺寸是用户点名的固定值，长条浮不浮都不该改窗口（改了就不是 920x660 了）。⚠️ **当时写的是 `session.js` 里 `deviceMirror && railFloating ? … : baseBounds`** —— 2026-10-16 那一轮把内缩归零、`mirrorRailFloats` 改成恒真之后，采主屏那档**也不需要再 fit 一次**了，那句话变成 `deviceMirror ? mirrorWindowBounds(screenSize, workArea) : mirrorVirtualWindowSize(screenSize)`（两个参数都少一个）。
  - ⚠️ **连带那条已作废**（原文：920 宽 ⇒ 画面区 826 ≥ 640 ⇒ `mirrorRailFloats` 判成浮动态 ⇒ 没有标题栏、三颗落进画面左上角、长条浮在画面右上；「要改得动 `MIRROR_RAIL_FLOAT_MIN_SCREEN_WIDTH` 或给这一档单独开个口子」）：2026-10-16 起 `mirrorRailFloats()` **恒真、参数与阈值常量都删了** ⇒ **所有**窗口都长这样，不再是这一档独有的形态。
  - 与设备信息**同生共死**：`deviceScreenSize` 读不到 ⇒ 退回 `850x600`。理由：读不到分辨率/密度时渲染层压根不给虚拟显示尺寸（`new_display` 退空串、不开 flex），那块显示是**主屏尺寸的竖屏**，这时候开一个 920x660 的横窗只会把竖屏画面框得更死。
  - 判据：`tests/electron/mirrorOptions.test.js` 的 `mirrorVirtualWindowSize` 那组（就是那两个常量、换设备尺寸不变、设备信息读不到退 850x600、返回新对象）+ `tests/electron/mirrorSession.test.js`（独立虚拟屏 **`920x660`**、整机镜像 `377x820`（⚠️ 当时是 `455x820`，2026-10-16 内缩归零后重算）、13 及以下同样、兜底仍 `850x600`）。⚠️ session 那条断言的 mock **故意不给 `getPrimaryDisplay().size`**：这一档压根不读屏幕分辨率，接错线（又去读屏幕比例）会当场红成 `850x600`。
  - **历史（别照着旧记录找）**：这条路上先后试过 ①「照设备屏比例缩到 0.75」（⇒ 竖窗 414x731，常量 `MIRROR_VIRTUAL_WINDOW_SCALE`）、②「设备屏比例转置」（⇒ 横窗 1382x640，函数 `mirrorLandscapeSize`）、③「宽 920 + 高按 Mac 整块屏比例」（⇒ 920x518，读 `getPrimaryDisplay().size`），**全部已被 ④ 取代** —— 常量、函数、`mirrorWindowBounds` 的第 4 个 `scale` 参数**都已删除**。现在这一档只剩「两个常量 + 设备信息读不到就退兜底」。
  - ⚠️ **真机验收没跑成**（2026-10-16）：那台 `af3d7abd` 在验收途中从 USB 掉线（`adb devices` 与 `IOUSB` 都看不到它），所以「窗口开出来 920x660、画面无 letterbox」目前只有单测与几何推导，**没有真机截图**。复跑照 §4「真机验收怎么跑」（生产包 + `--remote-debugging-port=9333` + CDP 调 `window.electronAPI.mirror.start({serial, packageName, config:{audio:false}})` —— ⚠️ 验收实例必须 `audio:false`，否则会和用户那条设备级音频会话抢 `REMOTE_SUBMIX`）。**顺带实测到的**：设备不在时那档走 `850x600` 兜底。
  - 顺带发现（**当时未改，2026-10-16 随内缩归零自动消失**，留档）：`session.js` 那条判据传的是 `bounds.width - insets.left - insets.right`（画面宽），而渲染层量的是 `.mirror-main` 的**格宽**、`mirrorRailFloats` 自己再扣一次内缩 ⇒ 主进程的等效阈值比渲染层高 94px：格宽落在 **[734, 828)** 时窗口会先按窗口态建、渲染层随即翻成浮动态（画面被挤、圆角里露 letterbox）。独立虚拟屏那档（格宽 826）**正好落在 [734, 828) 的边上**，值得留意 —— 但两套口径下 826 都判「浮」（826−94=732 ≥ 640），所以当时不触发。⚠️ **现在内缩恒 0、判据恒真 ⇒ 这个 94px 的口径差与这条临界带都不存在了**（主进程与渲染层算的是同一个数：画面宽 = 窗口宽）。

- [x] **窗口里只剩画面 + 画面顶部右侧一条玻璃胶囊**（2026-10-16；用户：「镜像投屏的时候将黑色手机边框去掉，右侧悬浮更改为上方很小的悬浮，有一种透明玻璃质感」+「浮动到画面顶部右边，跟 mac 3 个彩虹按键对齐」+「鼠标移入到上边悬浮按钮区域才显示」）。**这是「窗口外观」这一路的第四版**，前三版（右侧外面占位 / 浮在画面右侧上下居中 / 黑框常驻）都已作废：
  - **① 去黑框**：`MIRROR_FRAME.bezel` 4 → **0**（10-10 那条「黑色那一圈边框要永远显示 = 就是个手机样子」随这一轮退场）。`mirrorScreenInsets()` 于是**恒 `{0,0,0,0}`、参数整个删掉** ⇒ **画面 = 窗口**，窗口里再没有一格是我们画的。⚠️ 常量与函数都**保留**（`initialCss` / 比例锁余量 / `mirrorWindowBounds` / 渲染层布局四处在用，删它要一起动那条链），将来要恢复内缩改这一处即可。
  - **② 画面圆角 40 → 12**（用户当场在「保留 40 / 12px 小圆角 / 直角」里点的 12）：黑框没了之后 40 那圈显得像一张卡片。⚠️ **它不只是样式**：圆角切掉的那块是圆心 `(bezel + r, bezel + r)`、半径 `r` 的四分之一圆，三颗彩虹键的落点要避开它 —— 半径变小、方角变小，判据**变宽松**。旧判据「整组落在弧内、离弧 ≥5px」在 12 上压根不成立（直径 14 的灯装不进半径 12 的圆）⇒ `mirrorOptions.test.js` 换成 `inCutCorner()`（落点横**或**纵至少一个 ≥ 半径 = 落在被切掉那块之外）。⚠️ **同日第二轮用户又点了「圆角稍微大点」⇒ 12 → 20**（12 在真机上像刀切的直角），见下面「第五版」那条。
  - **③ 右侧 86px 长条 → 顶部右侧一条横向玻璃胶囊**：`MIRROR_RAIL` 重写成 `{ height: 28, right: 12, hitPad: 8, fullscreenWidth: 86, fadeInMs, fadeOutMs }` —— `width: 86` 改名 `fullscreenWidth`（**只剩真全屏那屏「画面一格 + 长条一格」的两格排法还用得上**）。新增 `mirrorRailTop()` = `floatLightY + MIRROR_TRAFFIC_LIGHT_SIZE/2 − MIRROR_RAIL.height/2` = **5px** ⇒ 胶囊纵向与三颗彩虹键**中线对齐**（两者中心都在 19px）。顺带把三颗的直径抽成 `MIRROR_TRAFFIC_LIGHT_SIZE = 14`（原来散在算式与测试的字面量里，现在两处要它）。
  - **④ 两档形态退场**：`mirrorRailFloats()` **恒 `true`、参数删掉** —— 胶囊永远不占布局，2026-10-14 那条「画面宽 ≥ 640 才浮起来」失去分辨力；`MIRROR_RAIL_FLOAT_MIN_SCREEN_WIDTH` 删除，`mirrorContentExtraSize` / `mirrorWindowBounds` 的 `railFloating` 参数一并删掉。⚠️ **函数、渲染层的 `railFloating` 状态与 `mirror:railFloat` 这条 IPC 都保留**（主进程建窗那一拍、渲染层实时判、比例锁余量仍需一个布尔来选值，删它要一起动 IPC 链路）—— 这一轮只改外观。⇒ **所有窗口都是「浮动态」**：没有标题栏、三颗常驻落在画面左上角 `(36, 12)`（**同日第二轮 `(26, 12)`、2026-10-17 第八条 `(20, 12)`、第六轮 `(20, 16)`、第八轮 `(20, 21)`、第九轮又回到 `(20, 16)`，见下面「第五版」「第六轮」「第八轮」「第九轮」那几条**）、顶边整条是拖窗区（`.mirror-float-drag`，**第六轮 12 → 16、第八轮 16 → 21、第九轮 21 → 26，且第八轮起不再用 `-webkit-app-region: drag`、改成自己拖**）。
  - **⑤ 触发判据换成胶囊自己接**：`onScreenPointerMove` 在窗口态**直接 `return`**（`inScreenArea()` 删掉），模板里 `.mirror-rail` 挂 `@pointerenter="reveal.poke()" @pointerleave="reveal.leave()"`。**为什么不按坐标算**：胶囊浮在画面上、宽度由内容撑开（桌面模式那颗按钮只在采主屏那档出、dev 那格只在开发时出），DOM 自己就知道那个矩形；按坐标另算一套只会两边漂。⚠️ `onScreenPointerOut` 那条 drag 特判**也收回给满屏那两档**：窗口态贴到顶边 drag 区**不该**让胶囊冒出来（那是拖窗区、不是按钮区）。`CHROME_ENTER/EXIT` 改用 `MIRROR_RAIL.fullscreenWidth` —— `chromeZone` 现在**只剩两档满屏**在用。
  - **样式**（`App.vue` 的 `.mirror-window.is-rail-float:not(.is-fullscreen)` 那一组，判据恒真 ⇒ **就是唯一的窗口形态**）：`.mirror-main` 单格、画面铺满；`.mirror-rail` 改 `position: absolute; inset: 0 0 auto auto` + `padding: var(--rail-capsule-top) var(--rail-capsule-right) var(--rail-hit-pad) var(--rail-hit-pad)` + `z-index: 3` + `pointer-events: auto` + `-webkit-app-region: no-drag`；`.mirror-rail__panel` 改横向玻璃胶囊（`flex-direction: row` / `border-radius: 999px` / `rgb(255 255 255 / 46%)` / `backdrop-filter: blur(20px) saturate(180%)` / `translate: none` 压掉基础样式里那条纵向拖拽位移）；新增 `.mirror-rail__keys`（横向 + `::before` 一条细分隔线；**2026-10-17 第十一轮随"全部按钮进下拉"删掉**）；把手 `display: none`（胶囊钉在顶部、纵向没有可落区间，画个把手就是骗人抓的假开关）；按键 22px、不画灰底（玻璃面够浅，灰底会糊成一片）；图标 18 → 16。
    - ⚠️ 命中区**必须自己声明 `-webkit-app-region: no-drag`**：它压在顶边那条拖窗区上（`z-index: 3` > 2），而 drag 区里 Chromium **一个指针事件都不发** ⇒ 不声明就收不到 `pointerenter`（胶囊永远不出来）。
    - ⚠️ 命中区**必须自己也是定位元素**才画得到画面上面：`.mirror-screen` 带 `position: relative`，静态兄弟会被它整个盖住 —— DOM 查出来 `opacity:1`、矩形也对，屏幕上却什么都没有（10-11 截图实锤过这个坑）。
    - ⚠️ 玻璃底色与边框**写死色值、不跟主题走**：镜像页是**另一份 CSS 产物**（Tailwind `@theme` 只发被用到的令牌），`var(--color-*)` 在这里取不到值 = 透明（见 §2 那一行里那段 `--rail-accent` 的老坑）。
  - **踩到的坑**：CSS 变量 `--rail-capsule-h` **以 `-h` 结尾 ⇒ lightningcss minify 把整份 CSS 判成 `Unexpected end of input`**。`pnpm lint` 全绿、`pnpm dev` 不压缩也看不出来，**只有 `vite build` 会炸**（仓库里 `--titlebar-h` 那次同款）⇒ 改名 `--rail-capsule-height`。
  - **判据**：`tests/electron/mirrorOptions.test.js`（`mirrorScreenInsets` 恒 0 且传任何参数都一样、`mirrorRailFloats` 恒真、新增 `MIRROR_RAIL` / `mirrorRailTop` 三条、`mirrorWindowBounds` 新读数竖屏 `{378, 820}` / 横屏 `{1360, 628}` + 「窗口 = 画面」、`mirrorTrafficLightPosition` 改按 `inCutCorner()` 判）+ `tests/electron/mirrorSession.test.js`（`initialCss` = 窗口内容区、采主屏那档建窗 `377x820`、红绿灯落点恒用 `mirrorTrafficLightPosition(true)`、`mirror:railFloat` 组重写成「判据恒真 ⇒ 报反值才重设一次」）。门禁：**630 passed / 1 skipped（47 文件）**、`pnpm lint` 0 warnings 0 errors、`pnpm typecheck` 干净、`npx vite build` 通过。
  - **2026-10-16 第五版：同一形态上又点了四条**（用户：「圆角稍微大点，彩虹见靠左一点。右侧操作栏tools提醒小一点，从下边展示。右侧操作栏可拖动」）—— 这一轮**只动外观与交互，没碰几何出处那套结构**（`mirrorScreenInsets` / `mirrorRailFloats` / `mirror:railFloat` 一律没动）：
    - **① 圆角 12 → 20**（`MIRROR_SCREEN_RADIUS`）：12 看着像刀切的直角。⚠️ 它**同时是几何**：圆角切掉那块 = `[0,r]×[0,r]` 方角里、以 `(r,r)` 为圆心半径 `r` 的弧外侧 ⇒ 半径变大、方角变大，三颗的落点判据跟着**变紧**（现 `floatLightX = 26 ≥ 20`，仍在区外）。`--frame-radius` 是 `calc(var(--radius) + var(--bezel))` ⇒ 跟着自动走（bezel 为 0 ⇒ 也是 20）。
    - **② 三颗彩虹键靠左：`MIRROR_TITLEBAR.floatLightX` 36 → 26**（用户「彩虹见靠左一点」）。⚠️ 它是**系统的落点**，横向与胶囊无关 —— 胶囊只跟 `floatLightY` 对齐中线（`mirrorRailTop()` 当时仍是 5px；2026-10-17 第六轮之后 9px、第八轮之后 14px、第九轮之后又回 9px），改 `floatLightX` 不会让胶囊跟着跑。
    - **③ 操作栏的气泡收小 + 改成从下边弹**：`TIP_CLASS` 内边距 `3.5/2 → 2.5/1.5`、字号 `12 → 11`、阴影跟着收；新增 `railTipSide` / `railTipOffset` 两个 computed —— **窗口态 `bottom` / 8**（胶囊本来就贴着画面顶边，气泡摆在它上面会顶出窗口），**满屏那两档仍 `left` / 12**（那边是贴窗口右缘的纵向一列，改成从下边出来会盖住它自己下面那几颗）。⚠️ 这条**一次改了所有按键的气泡**（不是只改 `tools` 那颗）—— 整条操作栏统一，用户那句「tools 提醒」指的是操作栏上的提示气泡。
    - **④ 胶囊可拖**（用户「右侧操作栏可拖动」）：默认贴右上；抓它的**空白处**能拖到窗口内任意位置，**双击空白处回默认位置**。按到按钮 / 把手上不拖（`onRailDragDown` 里 `closest('button, .mirror-rail__handle')` 让开）；落点存 `railPos`（胶囊左上角，窗口内容区坐标系）⇒ `--rail-x/y` + 根节点 `is-rail-moved` 那条 CSS（定位从 `inset: 0 0 auto auto` 换成 `left/top + translate`，`translate` 里要往回退一圈 `hitPad` —— `--rail-x/y` 存的是**胶囊**左上角，而 padding 是命中区外扩）。纯换算抽到 `railDock.js` 的 **`clampRailPos`**（横纵各夹一遍，`pad = 0` —— 胶囊露到窗口外那一截会被窗口裁掉，半个按钮看不见）；指针捕获（`setPointerCapture`）保证滑出胶囊也继续跟手；窗口 resize 时 `syncRailDock` 会重夹一次。⚠️ 拖动**不改窗口尺寸、也不改画面矩形**（浮在画面上、不占布局）⇒ 不会白发一条 `resizeDisplay`。⚠️ **不持久化**（与 `railPinned` 同类）：换一扇窗口 / 重开应用回到默认位置。
      - ⚠️ 顺带修掉上一轮留下的一处错：窗口态 `.mirror-rail` 的宽度**没被覆盖**，仍是基础样式那条 `width: var(--rail-w)`（= 满屏那档的 86）⇒ 命中区比胶囊还窄（胶囊宽度是内容撑开的，按钮一多就超过 86），"命中区 = 胶囊 + 一圈外扩"不成立；而且拖动那套 `left/top` 定位会被这个宽度钉死。现在窗口态显式 `width: max-content`。
      - ⚠️ 手感：空白处 `cursor: grab` / 按住 `grabbing`（按钮自己的 `cursor: pointer` 更具体 ⇒ 按钮上不显示抓手）；`touch-action: none`（触摸板上拖它别被当成滚动手势吞掉）+ `user-select: none`。没画把手（整条都能抓，画个把手就是骗人抓的假开关）。
    - **判据**：`tests/mirror/railDock.test.js` 新增 `clampRailPos` 那组 6 条（区间内原样、两轴各自夹、`pad = 0` 不许露出去、默认呼吸位、胶囊比窗口还大时钉回起始边、脏值当 0）+ 原有 `mirrorTrafficLightPosition` 那组跟着新半径自动换口径。门禁：**636 passed / 1 skipped（47 文件）**、`pnpm lint` 0 warnings 0 errors、`pnpm typecheck` 干净、`npx vite build` 通过。
    - **真机验收跑成了**（2026-10-16 晚，`fb637d72` Mi 10 插回来了；生产包 + `--remote-debugging-port=9333` + CDP，手法照 §4）。量到的：
      - `--radius` = **20px** ✓；画面矩形 = 窗口内容区（407x882，`x=0 y=0`）⇒ 内缩归零 ✓。
      - 胶囊默认落点 **(236, 5)**（窗口宽 407 − `right` 12 − 胶囊宽 159 = 236；顶边 = `mirrorRailTop()` = 5）✓；命中区 `228,0,179x41` = 胶囊 + 一圈外扩 ⇒ **`width: max-content` 那条修正确实生效**（改之前命中区被基础样式的 86 钉住）。默认 padding = `5px 12px 8px 8px` ✓。⚠️ **2026-10-17 第六轮之后这组数是 `(236, 9)` / 命中区 `228,0,179x45`**（顶边那条 12 → 16，三颗与胶囊一起下移 4px）；**第八轮之后是 `(237, 14)` / 命中区 `229,0,179x50`**（那条 16 → 21，再下移 5px；真机实测见 §P3「第八轮」）；**第九轮之后是 `(237, 9)` / 命中区 `229,0,179x45`**（那条 21 → 26、三颗自己上移 5px ⇒ 胶囊跟着上移 5px；真机实测见 §P3「第九轮」）。
      - **拖动**（用 `Runtime.evaluate` 里 `dispatchEvent(new PointerEvent(...))` 测，见下面那个坑）：按在**按钮上**挪 2px ⇒ 位置不动、按钮的 `click` 照常触发（`clicked: 1`）✓；挪 80px ⇒ 胶囊跟着走（(236,5) → (145,134) = 位移 −91/+129 逐像素吻合）、那一下 `click` **被吃掉**（`clicked2: 0`）✓；双击回到 (236,5)、`--rail-x/y` 归 0、`is-rail-moved` 摘掉 ✓。
      - 气泡：字号 **11px** ✓、落在按钮**下方**（`tooltip.y 139 > 按钮 y 111`）✓。
      - ⚠️ **三颗彩虹键的落点没验到**（`trafficLightPosition` 是 AppKit 画的，CDP 量不到 DOM；截图里那一块又被别的窗口盖住）。`{26, 12}` 目前只有代码 + 单测保证。
    - ⚠️⚠️ **顺手挖出并修掉一个上一轮的真 bug：玻璃质感从来没生效过**（真机 CDP 读到 `getComputedStyle(panel).backdropFilter === "none"`，肉眼就是一块半透明白底）。根因不在值、在**写法**：源码里同时写了 `backdrop-filter` 与 `-webkit-backdrop-filter`，lightningcss 把它们当成**同一属性的重复声明** ⇒ 留下前缀版、**删掉标准版**；而 Electron 44 / Chromium 138 **不认那个前缀版**（实测 `el.style.webkitBackdropFilter = 'blur(4px)'` 赋不进去、`getComputedStyle` 读回 `none`；标准 `el.style.backdropFilter` 才生效）。**只写标准属性**时 lightningcss 自己会把前缀版加上、两条都留（产物实测 `;-webkit-backdrop-filter:blur(20px)saturate(180%);;backdrop-filter:blur(20px)saturate(180%)`）⇒ 修好后 `backdropFilter: "blur(20px) saturate(1.8)"` ✓。⚠️ 换成 `var(--rail-blur)` 绕不过去（lightningcss 按属性名处理，不看值）；也**别自己写 `-webkit-` 那行**。
    - ⚠️ **验收手法的坑**：CDP 的 `Input.dispatchMouseEvent`（`mousePressed`/`mouseMoved`）**到不了 renderer**（在面板上挂探针，`pointerdown/pointermove` 一个都没收到；同一条链路里 `mouseMoved` 却能触发 hover 显示 ⇒ 不是坐标问题）。要测 DOM 事件就用 `Runtime.evaluate` 里 `el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, pointerId: 7, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1, clientX, clientY }))` —— 事件真的走了一遍 Vue 的处理链（阈值、clamp、click 守卫都验到了）。⚠️ 这样派发时 `setPointerCapture` 会抛（指针 id 不在活跃表里）⇒ 代码里那个 `try/catch` 是必需的，不是保险。⚠️⚠️ **这条结论是错的，已被同日第三轮推翻**（合成事件测不出指针捕获的语义，上一轮的"按钮还能点"因此是**假绿**）—— 见下面那条。
    - **体验上的第二处改动（真机验收时发现"拖不动"）**：胶囊里 6 颗 22px 的键 + 2px 间隙把 159px 占满，**只剩 3px padding 能抓** ⇒ 只认"抓空白处"等于没法拖。改成**阈值拖动**（`railDock.js` 的 `RAIL_DRAG_THRESHOLD = 4`）：按在按钮上不动 = 点它，按住挪过 4px = 拖整条；拖起来那一拍才切定位（按下时**不写** `railPos`、也不 `preventDefault`，否则按按钮会白闪一下），并用 `@click.capture` 的守卫把拖完那一下 `click` 吃掉（不然拖过"返回"键就返回一次）。
    - ⚠️⚠️ **同日第三轮：修掉上一轮那条拖动实现带回来的回归 ——「悬浮的操作栏按钮不能点了」**（用户 2026-10-16 报）。根因 = `onRailDragDown` 里**按下即 `setPointerCapture`**：Chromium 里指针捕获会把**兼容鼠标事件一起重定向**到捕获元素 ⇒ `mousedown` / `mouseup` 都落在面板上，`click` 于是派发到「两者的最近公共祖先」= 面板本身，**胶囊里的按钮一个都收不到**。最小复现台（Electron 44 + CDP 真实鼠标事件，4 档对照）钉死的读数：`pointerdown` 里捕获 ⇒ 只点不挪 `clickBtn: []` / `clickPanel: 1` ✗；把捕获挪到「挪过阈值那一拍」⇒ 只点不挪 `clickBtn: ["b1"]` ✓，按住挪 80px 仍是 `clickBtn: []` 且 `captured: 1`（拖动照样跟手）✓。修法三件：
      - ① **捕获只在"真的拖起来"那一拍要**（`onRailDragMove` 里 `moved = true` 之后那一句），`pointerdown` 只记现场（不写 `railPos`、不 `preventDefault`、不捕获）⇒ 点 = 点、拖 = 拖，两条路互不打扰。
      - ② 拖动那对 `pointermove` / `pointerup` / `pointercancel` 从**面板**挪到 **`window`**（新增 `attachRailDragWatch` / `detachRailDragWatch`，`onBeforeUnmount` 里成对摘下）：胶囊只有 3px 边距 + 2px 缝是空白，挂在面板上时「按住往外拖」会在迈过阈值**之前**就滑出面板 ⇒ 再也收不到 move、当场哑掉。挂 `window` 则只要指针还在窗口里就一直跟手；捕获之后 `pointermove` 仍会从面板冒泡到 window，两条不打架。
      - ③ `@click.capture` 那道守卫**保留**：捕获成功时 `click` 本来就落不到按钮上，它现在只剩兜底（捕获失败 / 目标漂移那几条路）。
    - ⚠️⚠️ **「`Input.dispatchMouseEvent` 到不了 renderer」那条结论已作废**（同日第三轮实测推翻）：在**页面 target** 上发 `Input.dispatchMouseEvent`（`mouseMoved` → `mousePressed {button:'left', buttons:1, clickCount:1}` → `mouseReleased {buttons:0}`）**确实到达 renderer** —— 最小复现台与真机镜像窗都验到 `pointerdown` / `click` 正常派发（`pointerenter` 触发的 reveal 也照常）。当时收不到八成是发在了别的 target、或 `button` / `buttons` 没带全。⚠️ **这条很要紧**：合成 `PointerEvent` 测不出指针捕获的语义（`setPointerCapture` 对不在活跃表里的指针 id 会抛、走 `catch`）⇒ 上一轮那句"验过按钮还能点"是**假绿**，这个回归才漏到用户手里。**以后凡是要验"真实输入语义"（指针捕获、hover 链、点击链、原生拖拽），一律用 `Input.dispatchMouseEvent`。**
    - **第三轮真机验收（真实鼠标事件，`fb637d72`）**：点「常驻」按钮 ⇒ `aria-pressed` `false → true`（label 跟着翻成「恢复自动收起」）、再点回 `false` ✓；**从按钮上**按住拖 80×60 ⇒ 胶囊 `(237,5) → (249,65)`（x 被 `clampRailPos` 夹到 `408 − 159 = 249`，`pad = 0` 生效）✓、`is-rail-moved` 挂上、`aria-pressed` **不变**（拖动不误触按钮）✓；双击空白回 `(237,5)`、`is-rail-moved` 摘掉 ✓；**拖完再点按钮仍然可点** ✓；`backdrop-filter: blur(20px) saturate(1.8)` ✓（玻璃没被这轮改动碰坏）；画面矩形 `[0,0,408,883]` = 窗口内容区 ✓。门禁：**637 passed / 1 skipped（47 文件）**、`pnpm lint` 0 warnings 0 errors、`pnpm typecheck` 干净、`npx vite build` 通过。
    - ⚠️ **同日第四轮：「悬浮按钮点击后变为白色，和背景同色了」**（用户 2026-10-16 第三条）。**不是值写错，是特异性**：窗口态那条 `.mirror-window.is-rail-float:not(.is-fullscreen) .mirror-rail__key { background: transparent }`（(0,4,0)）压过了基础样式里的 `.mirror-rail__key.is-active { background: var(--rail-accent); color: #fff }`（(0,2,0)）—— 但**只压掉了 `background`，`color: #fff` 照样生效** ⇒ 「开着」那三颗（关屏 / 常驻 / Mac 键盘）变成**透明底 + 白图标**，白图标画在 `rgba(255,255,255,0.46)` 的玻璃胶囊上 = 那颗按键当场消失。
      - **真机读数（`fb637d72`，真鼠标点击「常驻」）**：点击前 `bg: rgba(0,0,0,0)` / `color: rgba(0,0,0,0.62)`；点击后 `class: mirror-rail__key is-active`、`bg: rgba(0,0,0,0)`、`color: rgb(255,255,255)` —— 面板底色 `rgba(255,255,255,0.46)`，完全对上"和背景同色"。
      - **修法**：在窗口态那一组里按满屏那档同一条规矩**把填色加回来**（`.mirror-window.is-rail-float:not(.is-fullscreen) .mirror-rail__key.is-active { background: var(--rail-accent) }`，特异性 (0,5,0) > (0,4,0)）；⚠️ **`:hover` 必须一并写**（基础样式那条 `.is-active:hover` 同样被 (0,4,0) 压掉，不补的话鼠标压上去反而又变回透明）。按下那一下的 `filter: brightness(0.9)` 走基础样式、不受影响。
      - **修后真机读数**：静止档 `bg: rgb(0,122,255)`（`#007aff` = `--rail-accent`）+ 白图标 ✓；鼠标压着 `bg: rgb(0,100,210)`（`#0064d2` = `--rail-accent-press`）✓；再点回关闭 ⇒ 透明底 + `rgba(0,0,0,0.82)` 深图标 ✓；按键尺寸 22×22 未变 ✓。门禁同上（637 passed / 1 skipped）。
      - ⚠️ **教训（与"镜像页 CSS 是独立产物"同一类）**：窗口态那一组全是 (0,4,0) 起步的选择器，**任何"按状态换样式"的基础规则都可能被它静默压掉一半**（压掉一半比全压掉更坏 —— 白图标留下、蓝底没了，看起来像"设计成白色"）。改这一组时，凡是 `background` / `color` / `border` 这类会成对表达状态的属性，都要回头确认状态规则有没有被压。
    - **2026-10-17 第五轮：圆角再圆一点 + 三颗再往左移一点**（用户：「投屏圆角再圆一点，做烧焦mac3个彩虹按钮在往左移一点」—— 后半句按「**左上角** mac 3 个彩虹按钮再往左移一点」读）：
      - **① `MIRROR_SCREEN_RADIUS` 20 → 28**（20 看了一天还是偏方；28 仍远小于当初被否掉的 40）。`--frame-radius` = `calc(var(--radius) + var(--bezel))` 自动跟（bezel 0 ⇒ 也是 28）。
      - **② `MIRROR_TITLEBAR.floatLightX` 26 → 20**（第八条；前七条一路是"往右上挪"与"半径变大"在互相挤）。
      - ⚠️ **这一轮两条是在挤同一个方角**：半径变大 ⇒ 切掉那块变大（判据变紧），落点又要往左 ⇒ 更贴那个角。⚠️ 于是**判据口径第三次换**：20 那会儿用的捷径「落点的 x 或 y ≥ 半径 ⇒ 必在区外」在 `20 < 28` 之后**不再成立**（它只是充分条件）⇒ 现在只认**按定义**算的那条：整组离弧心最近的那个角是左上角 `(floatLightX, floatLightY)`（该角到弧心的距离在整块矩形里最大），它到 `(r, r)` 的距离 ≤ r 就没被啃掉。现值 `(20,12)` → `(28,28)` ≈ **17.9 < 28** ✓。
      - **判据**：`mirrorOptions.test.js` 里那条「落点的横或纵至少有一个 ≥ 半径」**删掉**（前提已不成立），换成「**离弧心的余量 > 5px**」（余量被吃光 = 圆角开始啃灯，半径再涨就得回头重算落点）；`inCutCorner` 那条按定义算的判据照旧钉着整组四角 + 中心。门禁：**637 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。
  - **2026-10-18 圆角 28 → 12（回到 10-16 那档小圆角）**：用户「投屏的圆角改成跟应用的圆角一样」。取的数 = 应用那边贴边面板/卡片那一档 `rounded-[12px]`（`src/components/**` 里出现最多的那档，12 次）；⚠️ 他这句话也可能指 **macOS 系统窗口那圈**（约 10~12，视觉上几乎同数）—— 要对准系统那圈就改 `MIRROR_SCREEN_RADIUS` 这一个数（`--radius` 与 `--frame-radius` 全部由它推出来，没有第二处硬编码）。**连带换掉判据口径**：半径 12 时落点 `(20, 16)` 横纵都 ≥ 半径 ⇒ 整组在圆角那个方角**之外**，「横或纵 ≥ 半径」那条捷径判据重新成立，于是 `mirrorOptions.test.js` 里 10-17 那条「离弧心余量 > 5px」换成「`min(x, y) ≥ r` + 按定义再算一遍」（半径哪天再涨过 `min(x,y)` 这条会红，那时要回到按定义那条，别当测试写错改掉）。
      - **真机验收（`fb637d72`）**：`--radius` = **28px**、`.mirror-screen` 的 `border-radius` = 28px ✓；画面矩形 `[0,0,407,882]` = 窗口内容区（内缩归零那条不变量没被碰）✓；胶囊仍在 `(236, 5)`、尺寸 `159x28` 未变 ✓。
      - 🎉 **三颗彩虹键的落点第一次真实验到**（前两轮都记着"AppKit 画的、CDP 量不到 DOM"这个缺口）：**用截屏量的** —— `window.screenX/screenY + innerWidth/outerHeight` 拿到窗口在屏幕上的矩形，`screencapture -x -R` 截下来看图：红点左缘在窗口 **x ≈ 20**、上缘 **y ≈ 12**、直径 **≈ 14**，与 `(20,12)` / `MIRROR_TRAFFIC_LIGHT_SIZE = 14` 逐项吻合，而且**没被 28px 的圆角啃到** ✓。顺手截了右上角：**胶囊没被变大的圆角碰到**（右端离弧线还有 ~10px 余量 —— 算一遍也是：胶囊右端圆角弧上离弧心最远那点 23.2 < 28）✓。
      - ⚠️ **验收手法补一条**（写进 `MEMORY.md`「真机验收怎么跑」）：**AppKit 画的东西（三颗彩虹键、窗口圆角外的透明区）只能靠系统截屏验**，CDP 看不到。`screencapture -R` 不可靠的前提是"窗口被别的窗口盖住"—— **先把窗口 `mirror.focus(id)` 提到前台、再用渲染层报的 `screenX/screenY` 算矩形**就可靠了（本轮两块截图都对得上）。
    - **2026-10-17 第六轮：气泡跟着长条一起收 + 拖窗区再加 4px**（用户：「胶囊也跟着右侧悬浮栏隐藏。可拖拽高度再加4px」）：
      - **① 前半句的真身是「tooltip 气泡」，不是长条本身。** 先按老规矩勘查（扫整个 `document.body`，因为气泡是 portal 出去的）：鼠标离开后长条**确实收干净了**（`.mirror-rail__panel` `opacity: 0`）、屏幕上什么都不剩 ⇒ 说明他说的「胶囊」是**另一个东西**。用真实 `PointerEvent` 把 reka 的气泡逼出来（CDP 的 `mouseMoved` 单发一条**逼不出来**，要连续几条模拟轨迹）之后真身露出来：鼠标从按钮**往下滑到气泡上** ⇒ 长条 `opacity: 0`、**气泡仍 `opacity: 1 / display: block` 挂在画面上**。
      - **根因（读 reka-ui 源码定的）**：`TooltipContent` 默认渲染 `TooltipContentHoverable`，它用 `useGraceArea(trigger, content)` 算一块「过渡区」= 触发元素退出点 ∪ **气泡自己的矩形**的凸包；指针落在气泡上就算"还没离开"，`pointerExit` 不触发 ⇒ 不收。而气泡是 portal 到 `body` 的、**落在长条命中区之外**（真机读数：长条面板 `[237,5,159,28]`、命中区 `[229,0,179,41]`、气泡 `[186,38,132,31]`）⇒ 从按钮往下一滑这一下**同时**做了两件事：离开命中区（长条开始淡出）+ 落进气泡（气泡把自己钉住）。**长条会收，气泡不会**。
      - **修法一行**：`<TooltipProvider :delay-duration="0" disable-hoverable-content>`。打开这一位后 `TooltipRoot.onTriggerLeave()` 从 `clearTimer()` 改走 `handleClose()`，`TooltipContent` 也从 Hoverable 换成 `TooltipContentImpl`（没有过渡区）⇒ 指针一离开按钮气泡就收，**结构上不可能比长条活得久**。气泡里只有一行纯文字、本来也不需要悬停交互。⚠️ `pointer-events: none` **不管用** —— 过渡区是**几何**算的（凸包含气泡矩形），不是按 hit-test 判的，指针停在那个坐标上照样在区内。
      - **真机验收（`fb637d72`）**：① 指针在画面中间 ⇒ 长条 `opacity: 0`、无气泡 ✓；② 指针压住第一颗按钮 ⇒ 气泡 `[185,42,132,31]` 出来 ✓；③ **指针停在气泡中心 1.8s ⇒ 长条 `opacity: 0` 且气泡残留 0 个** ✓（改之前这一步气泡是 `opacity: 1`）；④ 再滑回按钮 ⇒ 气泡照样出来（没把 tooltip 弄坏）✓；⑤ 六颗按钮之间横移逐颗采样：文案 `关掉手机屏…→让这条一直显示→用 Mac 键盘→返回上一屏→回手机桌面→多任务卡片` 逐颗正确切换、`n=2` / `panelOp=1` 全程无空档（**没有引入闪烁**）✓。
      - **② 拖窗区 12 → 16px，三颗跟着一起下移 4px**（用户选的方案：要"整条全宽都能拖的 16px"）。`MIRROR_TITLEBAR.floatDragHeight` 与 `floatLightY` **同时** `12 → 16` —— 硬等式 `floatLightY === floatDragHeight`（规矩：三颗不许压进拖窗区，压进去那截被 AppKit 按钮吃掉、拖不动）保住。⚠️ 只抬拖窗区不动三颗的话，多出来的 4px 正好压在 x 20-78 那 58px 宽的一列上（y 12-16），那截照样拖不动 ⇒ 等于没加。
      - **连带（都是同一条链自动走的）**：胶囊 `mirrorRailTop()` `5 → 9`（与三颗中线对齐）；命中区 `[229,0,179,41] → [228,0,179,45]`；离左上角 28px 圆弧的余量 `28 − hypot(8,12)` ≈ **13.6px**（仍远够，测试门槛是 > 5px）。⚠️ `MIRROR_RAIL.right` **不动**（仍是 12）—— 它跟的是窗口右沿，与拖窗区无关，原先"与 `floatLightY` 同数、视觉对称"那句注释已改写。
      - **真机读数**：`--float-drag-height` = **16px**、`.mirror-float-drag` 矩形 `[0,0,407,16]` ✓；`--rail-capsule-top` = **9px**、面板 `[236,9,159,28]` ✓；截屏量三颗：红点**左 20.5 / 上 16.0 / 直径 13**（上一轮是上 12.0）⇒ 确实下移了 4px、没被 28px 圆角啃到 ✓。门禁：**637 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（产物里核对过 `floatDragHeight:16` 与 `"disable-hoverable-content"`）。
      - ⚠️ **教训（与「镜像页 CSS 是独立产物」同一类）**：**"鼠标离开后还剩什么可见"不能只查 `.mirror-window *`** —— portal 到 `body` 的东西（reka 的气泡、任何 Teleport）在窗外，只扫窗口那一棵子树永远看不见它。第一轮勘查就是只扫 `.mirror-window *`、加上悬停只等了 600ms（reka 逼出气泡要连续几条真实 `pointermove`），于是漏掉了真凶、差点去改命中区。**报"还有东西留在屏幕上"时，一律扫 `document.body`。**
    - **2026-10-17 第七轮：三颗彩虹键跟着长条显隐**（用户：「3个彩虹按钮没有跟着右边悬浮栏显示隐藏」）：
      - **根因**：`App.vue` 的 `syncWindowButtons()` 报的是 `setWindowButtons(railFloating.value || railShown.value, …)`。这句是"两档形态"时代写的（窗口态跟 chrome 显隐、**浮动态常驻** —— 理由"浮动态窗口里只剩画面，没有'浮在桌面上'这回事"，那是**我们自己推的**、不是用户点的）；2026-10-16 两档退场后 `railFloating` **恒真** ⇒ `||` 左边永远成立，三颗被钉成**永远显形**。
      - **修法**：只认一条规矩 —— `shown = railShown.value`。⚠️ **收要延 `MIRROR_RAIL.fadeOutMs`（260ms）**：面板是淡出的，三颗是 AppKit 画的、没有淡出可跟，立刻收会看到"条还在半透明、三颗已经啪地没了"（10-10 他就报过这个不协调）⇒ 加 `hideButtonsTimer`，这 260ms 里又显形就撤掉这次收；`onBeforeUnmount` 里撤计时器。另加 `buttonsShown` 记"上一次真报了什么"，**开窗第一拍**（本来就收着）直接报收、不走延时 —— 否则三颗会先闪 260ms。落点那一半一个字没改（仍 `mirrorTrafficLightPosition(railFloating)`）。
      - **真机验收（`fb637d72`，AppKit 画的三颗只能截屏数像素）**：① 鼠标在画面中间 ⇒ 红 0 / 黄 0（**三颗不在**）✓；② 指针压住胶囊 ⇒ 红 **301** / 黄 530（**三颗在**，与第五轮同位置读数逐字一致 ⇒ 落点没动，还是 `(20,16)`）✓；③ **离开 150ms**（面板还在淡出、`is-chrome` 仍挂着）⇒ 红 301 / 黄 530，**三颗还在** ✓ —— 这条专门验那个 260ms 延时真的生效；④ 离开 1.85s ⇒ 红 0 / 黄 0 ✓。上下拼图肉眼复核：收着那张只有手机状态栏（`1:46` + MI logo），显形那张三颗整齐地排在时钟左边。
      - ⚠️ **验收手法的坑（新）**：**窗口没聚焦时 macOS 把三颗画成灰色空心圈**（不是彩色）⇒ 按 macOS 原色 `#FF5F57/#FEBC2E/#28C840` 数像素会**一张都数不到**（第一版四张全 0，差点判成"改坏了"）。**每张截屏前都要 `mirror.focus(id)`**（第三轮那套是"截屏前 focus 一次"，这轮第一版只在开头 focus 了一次就不够）。
      - ⚠️ **连带的行为变化（已告知用户）**：三颗现在**只在鼠标进到胶囊命中区时**才出现 ⇒ **窗口的红点（关闭）平时也看不见**，要先把鼠标移到画面右上那条命中区（`[228,0,179,45]`）才出来。这是"跟着长条走"的直接后果，不是 bug；他要换成别的耦合方式（比如"指针在窗口里就放出来"）再说。
      - 门禁：**637 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。
    - **2026-10-17 第八轮：头部那条既弹 chrome 又自己拖窗**（用户：「鼠标移动到头部可拖拽的地方就展示出来3个彩虹按钮和悬浮栏。然后可拖拽区域再加高5px」）：
      - **① 前半句撞上一条硬约束，先把事实钉死再动手。** 顶边那条 `.mirror-float-drag` 原本是 `-webkit-app-region: drag`，而 drag 区是 Chromium 的**事件黑洞**。搭了个最小 Electron 探针台（建窗参数照抄 `createMirrorWindow`）+ **真光标**（Quartz `CGEventPost`，`pyobjc-framework-Quartz`）实测三档：
        - 只留 drag 条，指针**从画面往上进顶边** ⇒ 只发**一条** `pointerout`（`relatedTarget = null`，坐标是新位置），之后连 `pointermove` 都没有；
        - 指针**从 drag 条往上滑出窗口** ⇒ **一个事件都没有**（`pointerout` 也没有）⇒ 想拿它做"指针还在不在头上"的判据会留一个**永久卡住**的状态；
        - 在 drag 条上另铺一层 `no-drag` 的命中层 ⇒ **指针事件照常送到 DOM**（顶层元素的 `app-region` 说了算）。⚠️ 反过来在 `no-drag` 层上面再压一层 `pointer-events: none` 的 `drag` 层，drag 又赢了 ⇒ 想"两层各管一半"不成立。
        ⇒ 同一条带**既要收 hover 又要能拖**，只能二选一。
      - **② 选的是"留 hover、自己拖窗"**（用户要的是"移到头部就弹"，而 hover 只有 DOM 收得到）。做法：`.mirror-float-drag` 改 `-webkit-app-region: no-drag`，`pointerenter/pointerleave` → `reveal.poke()/leave()`；拖动由 `onFloatDragDown/Move/Up` 三兄弟自己做，位移走**渲染层的 `window.moveTo()`**。
      - **实测（探针台，`win.getBounds()` 对账）**：`window.moveTo` 在 Electron 44 里**生效**、位移逐像素一致（(200,200) → (300,340)，拖的是 +100/+140）；**拖拽期间 client 坐标恒定** ⇒ 跟手；连续第二次拖不跳（`window.screenX/screenY` 与真实 bounds 同步）；`titleBarStyle: 'hiddenInset'` + `transparent` + `setAspectRatio` 三样都不影响它。写的是**绝对定位**（`moveTo(指针屏幕坐标 − 按下时指针相对窗口左上角的偏移)`）而不是累加位移 ⇒ 窗口跟不跟得上都不漂。捕获放在 `pointerdown`（这条带上没有可点的东西，安全；胶囊那条不能这么干，见第三轮的墓碑）。
      - ⚠️ **代价（说清、已告知用户）**：系统给 drag 区的附加行为没了 —— **双击顶边缩放**、把窗口拖到别的显示器/空间。自己 `moveTo` 只有位移。⚠️ 三颗彩虹键那一片**仍然收不到指针**（AppKit 画在网页**之上**）⇒ `floatLightY === floatDragHeight` 那条让位的硬等式**照样成立**，挡路的从来不是 drag 区。
      - **③ 后半句：拖窗区 16 → 21px，三颗跟着一起下移 5px。** `MIRROR_TITLEBAR.floatDragHeight` 与 `floatLightY` **同时** `16 → 21`（硬等式保住）；胶囊 `mirrorRailTop()` 自动 `9 → 14`（与三颗中线对齐）；离左上角 28px 圆弧的余量 `28 − hypot(8,7)` ≈ **17.4px**（比上一轮还宽，门槛 > 5px）。
      - **④ 真机验收（`fb637d72` / Mi 10，SDK 33 ⇒ 整机镜像走采主屏）**：几何 `--float-drag-height` = **21px**、`.mirror-float-drag` 矩形 `[0,0,408,21]` + 计算值 `-webkit-app-region: no-drag` + `pointer-events: auto` ✓、`--rail-capsule-top` = **14px**、胶囊面板 `[237,14,159,28]` ✓、命中区 `[229,0,179,50]`、`--radius` 仍 28px ✓。行为（真光标）：
        - 光标移到头部条**最左边**（client x=44，离胶囊 185px 远）⇒ 面板 `opacity 0 → 1`、`is-chrome` 挂上，**三颗像素 红 47→628 / 黄 16→601 / 绿 0→416**（AppKit 画的只能截屏数）✓ —— 这就是他这一轮要的"移到头部就弹"；
        - 离开 0.35s ⇒ 仍显形（1s 延时内）；离开 1.85s ⇒ 收干净，三颗像素回基线（47/16/0）✓；
        - **光标停在头部条上 2.2s ⇒ 仍显形**（这条带上事件是连续的，`pointerenter` 之后没有 `leave` ⇒ 不排收回计时）✓ —— 换成"靠 drag 区那条边界信号"就做不到（进 drag 区后一个事件都没有，1s 后必收）；
        - **从窗口上方滑进头部条**（`(900,20) → (900,45)`，跨窗口顶边）⇒ 弹 ✓；**直接落进胶囊** ⇒ 弹 ✓；
        - **拖窗**：从头部条按住拖 +100/+100 ⇒ 窗口 `(756,35) → (856,110)`（x 精确 +100；y 被 macOS 自己的窗口位置夹取截到 +75，**同一条带往上拖 −80 逐像素精确**，证明是我们的位移算对了、不是夹取）✓；
        - **回归**：胶囊按钮照旧能点（「一直显示悬浮栏」`aria-pressed` `false → true → false`）✓；在按钮上按住拖 ⇒ **胶囊**移动 `(237,14) → (177,74)` = −60/+60、窗口**不动** ✓；双击胶囊空白处回默认位置（`is-rail-moved` 消失、回 `(237,14)`）✓；胶囊命中区那圈 padding 上按下仍然什么都不做（**与改之前一致** —— 那一格从来是 `no-drag` 且没有处理器）。
      - ⚠️ **验收手法的坑（新，两条）**：① **窗口不是 key window 时收不到 `mouseMoved`** —— 探针台第一版一个事件都没有，`win.focus()` 之后全回来了（真机那一侧照旧每张截屏前 `mirror.focus(id)`）；② **合成的双击认不出来** —— `CGEventCreateMouseEvent` 造的点击 `clickState` 恒为 1，macOS/Chromium 永远不当双击 ⇒ 要 `CGEventSetIntegerValueField(ev, kCGMouseEventClickState, 2)` 补第二下（补上之后 `dblclick` 才真的到面板）。这两条写进记忆「真机验收怎么跑」。
      - 门禁：**637 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（产物里核对过 `floatDragHeight:21` / `floatLightY:21` 与 `.mirror-float-drag{…-webkit-app-region:no-drag}`）。
    - **2026-10-17 第九轮：三颗与胶囊一起上移 5px、拖拽带再加高 5px**（用户：「3个彩虹按钮和悬浮操作栏往上移一点，拖拽高度再加5px」）：
      - **① 先把"三颗能不能压进拖拽带"钉死。** 这一轮两个要求**方向相反**：三颗上移 = 把顶边往上抬，加高 = 把下沿往下推 ⇒ 上一轮那条硬等式 `floatLightY === floatDragHeight`（三颗正好让开这条带）**必然被打破**，三颗会压进带里。而仓库里一直写着"AppKit 画的三颗吃指针 ⇒ 三颗那一列收不到 DOM 指针"，历次"三颗跟着带子一起挪"正是照它推的 —— 于是先搭探针台把它测准（`/tmp/bandprobe`，建窗参数照抄 `createMirrorWindow`，`trafficLightPosition = (20,16)`，真光标 + Quartz）：
        - 像素扫描：三颗落在窗口内 `x[20,80] y[16,30]`，与 `trafficLightPosition` 逐项吻合；
        - 沿 `y = 23` 横扫 `clientX 2..90`：**全部收到 `pointermove`**，三颗那一段（20..80）**没有洞**；
        - 带子 `(100,8)` → 三颗 `(27,23)`：只收到 `pointermove @(27,23)`，**`pointerleave` 不触发**；停在灯上 1.5s 也一条都不发；
        - 对照（按下）：带子空白 `(150,20)` ⇒ `pointerdown` + `pointerup` ✓；**三颗上 `(73,23)` ⇒ 没有 `pointerdown` / `pointerup`**（绿灯的 zoom 反而生效，窗口被放大到 1920 宽）。
        ⇒ 结论：**三颗只吃"按下"（NSButton 处理 mouseDown），不吃"移动"**。仓库里那条说法**只对了一半** —— 压进去**不会让 hover 闪断**，代价只有"灯本身那一小块按下 = 点灯"（灯一直可见，那是它自己的地盘）。真机复核与探针台一致（见下面 ③）。
      - **② 几何：`MIRROR_TITLEBAR.floatLightY` 21 → 16、`floatDragHeight` 21 → 26。** 三颗上移 5px、带子加高 5px ⇒ 三颗压进带里 10px（带子上方仍留 16px 干净带面）；`floatLightX` 横向不动。胶囊跟三颗中线对齐 ⇒ `mirrorRailTop()` 自动 `14 → 9`。离左上角 28px 圆弧的余量 `28 − hypot(8,12)` ≈ **13.6px**（往上挪是变安全的方向，门槛 > 5px）。
      - **③ 真机验收（`fb637d72` / Mi 10，SDK 33 ⇒ 整机镜像走采主屏；生产包 + `--remote-debugging-port=9333` + CDP + 真光标）**：
        - 几何：`.mirror-float-drag` 矩形 **`[0,0,408,26]`** + `-webkit-app-region: no-drag` + `pointer-events: auto` + `z-index: 2` ✓；胶囊面板 **`[237,9,159,28]`**（顶边 9）、命中区 `[229,0,179,45]` ✓。
        - 显形：光标移到头部条**最左边**（clientX 44）⇒ 面板 `opacity 0 → 1`、`is-chrome` 挂上、`pointerenter` 触发 ✓；停在带上 2.2s ⇒ 仍显形 ✓；离开 0.35s ⇒ 仍显形（1s 延时内）、2.05s ⇒ 收干净（`opacity 0`、`is-chrome` 摘掉）✓。
        - **本轮核心（三颗压进带里到底闪不闪）**：光标从带子滑到三颗上 ⇒ **只有 `pointermove @(27,23)`、没有 `pointerleave`** ✓（换起点复跑两次都一样；首次那次 `leave`+`enter` 成对抖动复现不出，是 `window.focus()` 那一拍的偶发）。
        - 拖窗：从带子空白按下拖 +100/+100 ⇒ 窗口 `(756,34) → (856,110)`（x 精确 +100、y 被 macOS 夹取截到 +76）；换到带子内往上拖 −80 ⇒ `(856,110) → (856,30)` **逐像素精确** ✓。
        - 回归：胶囊「一直显示悬浮栏」`aria-pressed` `false → true → false` ✓；在按钮上按住拖 +60/+60 ⇒ 胶囊 `(237,9) → (249,69)`（x 被 `clampRailPos` 夹到 `408 − 159 = 249`）、**窗口不动**、按钮没被误触 ✓。
        - 三颗（AppKit 画的只能截屏数）：显形档 黄 `x[43.5,78.5] y[16,29.5]` / 绿 `x[66.5,79.5] y[16,27.5]`；收起档 黄绿**都归零** ✓ —— 落点仍是 `(20,16)`（没被这一轮碰坏），"跟着长条显隐"那条也没破。
      - **判据**：`mirrorOptions.test.js` 里那条硬等式 `floatLightY === floatDragHeight` **换成语义正确的三条** —— 正数、`floatLightY < floatDragHeight`（三颗压在带里）、`floatDragHeight − floatLightY ≥ 8`（三颗顶上仍留一截干净带面，那是"从窗口外滑进来"真正能用的落点）；`mirrorRailTop()` 那条 `14 → 9`；余量注释 `17.4 → 13.6`。
      - 门禁：**637 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（最新产物 `mirror-support-p82eR3fP.js` 里核对过 `floatDragHeight:26` / `floatLightY:16` / `floatLightX:20`）。
      - ⚠️ **收摊已走 `stopAll()`**（镜像窗口关净、只剩主窗口），复查设备 `synergy_mode = 0`、`stay_on_while_plugged_in = 7`（原值）。
    - **2026-10-17 第十轮：把 dev 专用的 `tools` 按钮与它背后的整套 HUD 删掉**（用户：「把开发环境的悬浮操作栏中tools按钮和功能删除掉」）：
      - **删的是什么**：胶囊里那颗只在 `import.meta.env.DEV` 下渲染的 `tools` 键、它开合的那块右侧浅色浮栏（`.mirror-hud`，23 个字段：WebGL / 渲染方式 / 已显示 / 已绘制 / 跳过绘制 / 解码队列 / 跳过解码 / 解码器重置 / 画面区 / 视频 / 尺寸变化 / 视频包 / 接收字节 + 音频那组）、撑宽窗口让 HUD 不挤画面的那条 IPC（`mirror:windowHud`：主进程 `hudExtras` WeakMap + `ipcMain.on`）、以及只喂它的 `hud` 响应式数据 / `bytesText()` / `statsTimer` + `fps` / `bootstrap` 的 `audioStats` 出口 / `direct-session.js` 的 `setHudExtra`。那个只在「dev 且面板打开」时渲染的 caret 探针 `.mirror-mactext-probe` 也一起删了。
      - **顺带收口的三处**：① `mirrorContentExtraSize(extraWidth)` 那个只用来承载「dev 边栏占多宽」的参数**删掉**（与 `mirrorScreenInsets()` 当年"参数已删"同一条规矩；`session.js` 的 `createMirrorWindow` 与 `relockAspect` 两处调用改成无参）；② `App.vue` 里 `statsTimer`（1s 轮询 `videoDecoder.framesDisplayed`，只为 HUD 的 fps 字段）与 `fps` ref 一起删；③ `ipcContract.js` 里 `mirrorWindowHud` 那一项，以及它上面那条**已经悬空的**红绿灯注释（它对应的通道早已不存在，且与「红绿灯零定制」相悖）。
      - **测试**：删 `mirrorSession.test.js` 的「调试边栏撑宽窗口（`mirror:windowHud`）」整组（2 条）+「dev 边栏开合会把那一截算进余量」+「与 dev 边栏那一截叠加」，并清掉 mock 里只服务它的 `setContentSize` / `sizeCalls`；`mirrorOptions.test.js` 那条「余量 = 内缩横竖总量」去掉 `extraWidth` 的三个断言。
      - **真机验收（`fb637d72` / Mi 10，SDK 33 ⇒ 采主屏；生产包 + `--remote-debugging-port=9333` + CDP）**：
        - 胶囊里 **6 颗键**（关屏使用 / 一直显示悬浮栏 / 使用 Mac 键盘 / 返回 / 桌面 / 多任务）—— **没有 `tools`**，`document.body.innerHTML` 里也搜不到 `tools` ✓；
        - `document.querySelector('.mirror-hud')` / `.mirror-rail__dev` / `.mirror-mactext-probe` **全是 `null`**，`[class*=hud|dev|probe]` 命中 **0** ✓；
        - **窗口没被 HUD 撑宽**：`innerWidth 407`、`882 × 1080/2340 = 407.1` ⇒ 窗口严格等于设备比例（那 240px 的边栏余量确实没了）✓；`.mirror-float-drag` 仍是 `[0,0,407,26]`、`.mirror-screen` = `[0,0,407,882]`（画面 = 窗口）✓；
        - **回归**：头部条 `pointerenter` ⇒ `is-chrome` 挂上，`pointerleave` 1.5s 后摘掉 ✓；「一直显示悬浮栏」点得动（`aria-label` 从「一直显示悬浮栏」翻成「恢复自动收起」）✓；canvas `886x1920`（解码在跑、比例对）✓；页面无未处理错误 ✓。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（最新产物里 `rail__dev` / `mirror-hud` / `windowHud` / `showHud` / `mactext-probe` 命中 0）。
      - ⚠️ **收摊走 `stopAll()`**（只剩主窗口），复查设备 `synergy_mode = 0`、`stay_on_while_plugged_in = 7`（原值）。
    - **2026-10-17 第十一轮：顶边那条拖窗区交回系统（「双击拖拽栏不能全屏了」）**（用户：「双击拖拽栏不能全屏了。其实不用特殊适配的吧？直接用系统默认的不就好了」—— 正是第八轮那条「除非用户回头要那两条系统行为」的预案）：
      - **改法 = 减法**：`.mirror-float-drag` 的 `-webkit-app-region` 从 `no-drag` 改回 **`drag`**，`onFloatDragDown/Move/Up` 三兄弟与 `floatDrag` 现场、`onBeforeUnmount` 里那次清现场**整组删除**。双击落点归 macOS（系统设置 → 桌面与程序坞 →「双击窗口标题栏」那一档），我们一个字节不定制 —— 与「红绿灯零定制」同一条规矩。
      - **hover 那条要求没有作废，换了载体**：压在拖窗区上面的 `.mirror-float-drag__reveal`（整窗宽 × `MIRROR_TITLEBAR.revealHeight` = 12px，`no-drag`）= 显形触发带。指针从窗口外滑进来**必经**它 ⇒ 「移到头部就弹」照旧；代价是**顶上 12px 不能拖、12–26 那一截不能触发显形**（同一条带既收 hover 又能拖是第八轮实测过的二选一，这次选拖）。与满屏那档 `.mirror-titlebar` / `__reveal` 是同一套排法（10-12 起在用）。 ⚠️ **这截触发带已在同日第十七轮删掉**（它让顶边最上 12px 拖不动），别照这条找现状。
      - **收线补了两条窗口态分支**（drag 区发不出 `pointerleave`，第八轮那版靠 DOM 的 `leave`，现在拿不到了）：① `onScreenPointerOut` —— `relatedTarget = null` 且 `clientY` 落在 `(revealHeight, floatDragHeight]` = 踏进拖窗区 ⇒ poke（指针停在带里之后一个事件都没有，1s 后必收是第八轮实测过的），在触发带里（y ≤ 12）消失 = 真从顶边滑出窗口 ⇒ 照旧延 1s 收；② `onScreenPointerMove` —— 窗口态下 `clientY > floatDragHeight` 且事件目标不在胶囊命中区（`.mirror-rail`）里 ⇒ 收线。满屏那两档的分支一条没动（那条界历来读 `floatDragHeight`，指针出不了满屏顶边）。
      - ⚠️ **一条已知缺口**（drag 区"没有事件"的直接结果，记录）：指针**从带里横着 / 斜着滑出窗口左右边**（y ∈ (12, 26]）时 DOM 收不到任何事件 ⇒ chrome 会挂着，直到下一次窗口内的 `pointermove` 才按 ② 收。从**顶边**出去不受影响（必经触发带）。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（产物里核对过 `.mirror-float-drag{-webkit-app-region:drag}` 与 `.mirror-float-drag__reveal{-webkit-app-region:no-drag}`）。**真机（双击显形 / 拖窗 / 触发带弹收）未跑** —— 那两条只有真光标能证，合成 PointerEvent 复现不出 drag 区的命中层。
    - **2026-10-17 第十二轮：那颗「展开」触发键很丑**（用户原话先说「下拉功能弹窗的按钮不好看，改好看点」，我按**菜单里那几行**改了一整轮 ⇒ 他当场否：「**下拉还是之前的好看。我是说点击出现下拉的按钮很丑**」）：
      - ⚠️ **教训（记下来别再犯）**：「弹窗的按钮」这类指代**先问清是哪一块**再动手 —— 他指的是胶囊上那颗触发键，不是菜单里那些行。整组回退只花几分钟，但白跑一轮。
      - **回退**：菜单那七条改动（字号 12 → 13、图标压到 15 并淡一档、面板 184 / padding 5 / 圆角 12、hover 改主色淡蓝、disabled 不降整行、分隔线 8%、开关行改行尾勾）**全部退回原值**，`.mirror-rail-menu__item.is-active` 仍是**整条填主色 + 白字**。**唯一留下的一条**：`:global(.mirror-rail-menu__item[data-highlighted])` 与 `:hover` 共用高亮 —— reka 给键盘导航那一项的是 `[data-highlighted]`，只写 `:hover` 时上下键选菜单**看不见光标在哪一行**；这是补漏，鼠标路径一模一样。⚠️ 别再照"macOS 原生菜单用勾更规范"重提 —— 他这次明确要回来的是填蓝。
      - **真正改的：那颗键**（`App.vue` 的 `.mirror-window.is-rail-float:not(.is-fullscreen) .mirror-rail__key` 那一组）。量出来的四条：① 平时 `background: transparent` ⇒ 三个小点直接浮在玻璃上，**没有边界 = 看不出这是个可按的键**；② 开着整颗填实心 `#007aff`，22px 的实心蓝几乎顶满 28 高的胶囊 ⇒ **关着没形状、开着顶一块蓝**，两态反差过大；③ 图标是 `lucide:ellipsis` 16px（24 viewBox 缩到 16 ⇒ 点径约 1.3px）太小太淡，读起来像省略号文本不像按钮；④ **hover 根本没有反馈** —— 基础样式那条 `.mirror-rail__key[data-v]:hover` 是 (0,3,0)，被浮动态这条 (0,5,0) 的 `background: transparent` 压掉（同 10-16「点击后变白、和背景同色」那条特异性坑的另一个方向）。
      - **改成**：平时 `rgb(255 255 255/62%)` 的**淡白圆盘** + `inset 0 0 0 1px rgb(255 255 255/70%)` 一圈内描边（有形状，但只比胶囊亮一档，不抢画面）；hover 盘提到 `/86%`；开着 = **更白的盘 `/94%` + 主色图标 + 主色淡描边**（不再实心蓝块）；图标换成**跟着开合翻向的 caret**（`lucide:chevron-down` ↔ `chevron-up`，14px，模板里跟着 `menuOpen` 走）—— 这颗键唯一的动作就是开这个菜单，箭头比省略号说得准。⚠️ `:hover` 与 `.is-active` / `.is-active:hover` **必须逐条重述在浮动态那一组里**（(0,5,0) 压掉基础样式的同名规则，少写一条就是"压上去没反应"）。
      - **取证手法（新，值得记）**：这一轮的像素**不是**真窗口截的。① 起 dev 服务器 `npx vite --port 5199`，用 browser-use 开 `http://localhost:5199/mirror.html` —— 页面在纯浏览器里**能挂载**（`require('electron')` 那条没崩，胶囊与下拉都渲染、能读 `document.styleSheets` 与计算值），但那个内置浏览器给不出可见表面（视口 `0x0`，`take_screenshot` 直接报 `NATIVE_BROWSER_VIEWPORT_UNAVAILABLE`）⇒ **读得到、截不出**。② 于是走「**抽真规则 + 复刻 DOM + 无头 Chrome 出图**」：从 `document.styleSheets` 把 `.mirror-rail*` 那几条**原样**导出（scoped 的 `[data-v-*]` 一起抄），拼一个 `/tmp` 静态页（背景铺渐变冒充投屏画面，玻璃才有东西可模糊），`"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --window-size=… --force-device-scale-factor=3 --screenshot=…` ⇒ 一次排五版（V0 现况 + 四个候选）横向比。⚠️ 这条只适合**样式取舍**：层级、显形、命中层那类症状仍然必须真窗口 + 真光标（合成 PointerEvent 复现不出 drag 区，第八轮那条坑没变）。⚠️ **副作用**：`npx vite` 会经 `vite-plugin-electron` **顺带起一个 dev Electron 实例**（这次起了一个，用完 `kill` 掉了）—— 他在跑生产包或另一个 dev 时，这条要提前说清并收摊。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。**真窗口里的观感未验**（他跑的是 `/Applications/AndDrive.app` 生产包，这轮要重新构建才看得见）。
    - **2026-10-17 第十三轮：那颗键改成「文字 + 右边下拉箭头」**（用户对着上一版（圆盘 + 居中 caret）只回一句：「**还是丑，加上文字，右边再加个下拉箭头**」）：
      - **词照竞品，不自造**：`AndroMeld.app/Contents/Resources/AppLocalizations.json` 里 `mirror.menu.more_options` = **「更多」**（另有 `mirror.game.menu.section.controls` = 「控制」）⇒ 用「更多」。
      - **模板**（`App.vue` 那颗 `DropdownMenuTrigger as-child` 里的按钮）：`<span class="mirror-rail__key-label">更多</span>` + `<Icon class="mirror-rail__key-caret" :icon="menuOpen ? 'lucide:chevron-up' : 'lucide:chevron-down'" :width="14" :height="14" />`。⚠️ **同时撤掉那颗按钮的 `aria-label`**（原来写的是「展开操作菜单 / 收起操作菜单」）—— 有可见文字之后，按钮的可访问名就该是那两个字段落；再挂 `aria-label` 会把 reka 菜单的 `aria-labelledby`（它指向触发键）带偏成读 label 而不是读文字。
      - **样式（定稿 = 他点的 W3）**：先落地的是"白盘药丸 + 文字 + 箭头"（把第十二轮那块淡白圆盘放大），他对着渲染图回「**w3 好看**」⇒ 最终形态是**整条玻璃胶囊就是那颗按钮**：面板浮动态那圈 `padding: 3px` 改成 `0 4px 0 9px`（左让文字、右让箭头，不再托一块"盘中盘"），键自己 `width:auto; height:100%; padding:0 5px; gap:2px; border-radius:999px; background:transparent; color:rgb(0 0 0/70%); font-size:12px`；hover 淡白填充 `rgb(255 255 255/40%)`；**开着只转主色**（`--rail-accent`）、不填蓝 —— 整条才 28 高，填实等于把胶囊点着。⚠️ 这一档"平时透明、形状全靠 hover"的代价在**第十四轮**被用户抓到（菜单一开键就"消失"），修法见那条。⚠️ `:hover` / `.is-active` / `.is-active:hover` 三条**必须在浮动态这一组里逐条重述**（基础样式那几条是 (0,2,0)/(0,3,0)，会被这一组 (0,5,0) 压掉 ⇒ 少写一条就是"压上去没反应"或"开着看不见"）。**满屏那档不显字**（那条只有 86 宽、纵向一列）⇒ `.mirror-window.is-fullscreen .mirror-rail__key-label{display:none}`，并把那一档的箭头放大回 16 与 44×44 的按键成比例。
      - ⚠️ **胶囊变宽不影响"抓着胶囊拖"**：拖拽绑在**面板** `.mirror-rail__panel` 上（`onRailDragDown`），按下那一拍不写定位、不 `preventDefault`、不捕获，**过阈值才算拖**（10-16 那条 `setPointerCapture` 的墓碑）⇒ 按钮铺满胶囊内侧也照样拖得动。
      - **渲染取舍的手法（值得沿用）**：这一轮把四种形状与两个候选词排成一张图给他点单 ⇒ **"还是丑"这类模糊评价，先渲候选图再动手**，比改一版猜一版快（临时页 `/tmp/menuprobe/label-variants.html`，未入库）。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（产物里核对过 `padding:0 4px 0 9px`、键的 `background:0 0` + `color:#000000b3` + hover `#fff6`、`is-fullscreen` 那条 `display:none`）。**真窗口观感仍未验**（他跑生产包，要重新构建才看得见）。
    - **2026-10-17 第十四轮：菜单开着时那颗键"消失"了**（用户：「下拉菜单出来的时候，下拉按钮和 3 个彩虹按钮等不要消失，效果跟鼠标移上一样」；追问后定**只有那颗「更多」键**收，且是在**改过的 dev/新构建**上看到的）：
      - **根因**：W3 那一档**平时是透明的**（形状全靠 `:hover` 那层淡白底 —— 这正是我上轮提醒过的"不画盘"的代价）。菜单一开、指针滑进菜单（portal 在 `.mirror-rail` 之外）⇒ `:hover` 掉 ⇒ 键退回没有形状那副样子，肉眼读作"键消失了"。
      - **修法**：`.is-active` 那一档**自己把同一层底穿上**（`background: rgb(255 255 255/40%)`，与 `:hover` **同值**，注释里钉了"别写成两个数"），`:hover` 与 `.is-active:hover` 合成一条选择器 ⇒ 开着 = 鼠标压在上面的那个样子，正是他要的效果。字仍转主色、**不填蓝**。
      - **顺手补的不变量**（`App.vue` 的 `watch(menuOpen)`）：开菜单那一刻调 `reveal.poke()`。原来的 `revealLeaveGuarded()` 只**挡住新的收线**，漏两件事：① 已经排着的 1 秒收回计时照旧会烧（守卫不撤挂着的计时）；② 那一刻 `railShown` 若是 false（键盘触发、淡出途中按下），没人把它点亮。`poke()` 一条同时解决（撤计时 + 显形，显形顺带 `syncWindowButtons` 放三颗）。⚠️ 这两条路径**在浏览器里合成事件复现不出来**（指针回到条上必然先发 `pointerenter` → 自己就把计时撤了），所以这条是**加固**、不是这一轮症状的因 —— 别把它当修复写进验收。
      - **挖到一条事实（记着，以后查"菜单开着时鼠标不对劲"先看它）**：reka 的 `DropdownMenuRoot` 默认 modal ⇒ **菜单开着时 `document.body` 被写 `pointer-events: none`**（实测 `before=auto` / `during=none`）。整页除了胶囊（自己显式写了 `pointer-events: auto`）都不吃指针。要放开就是 `:modal="false"`，这一轮没动。
      - ⚠️ **取证坑（新，会骗人）**：在 dev/preview 页里**手工给 `.mirror-window` 加 `is-rail-float`** 是靠不住的 —— 那条 class 是 Vue 绑定出来的，**任何一次重渲染都会把它抹掉**，于是读到的计算值是**基础样式**那一套（我因此误判过一次"浮动态规则没生效/特异性出问题"）。要么每次触发状态变化后**重新加一遍并复验 `root.classList`**，要么直接跑真会话。
      - **变异验证**：把 `.is-active` 那层底改回 `transparent` ⇒ 同一套读数变 `bg: rgba(0,0,0,0)`（键没形状）；补回来 ⇒ `rgba(255,255,255,.4)` + `color: rgb(0,122,255)`，且 `hover:false`（证明不是鼠标还压着）。改完 `cp` 备份还原、`diff -q` 逐字节校过。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过（产物里核对过那条 `…__key.is-active[…]:hover{color:var(--rail-accent);background:#fff6}`）。**真窗口观感仍未验**（三颗彩虹键是 AppKit 画的，浏览器里根本没有那一层）。
    - **2026-10-17 第十五轮：把"这条胶囊能拖"画出来**（用户：「体现一下悬浮按钮可以拖动」）：
      - **这不是功能缺失，是 affordance 缺失**：胶囊可拖是 2026-10-16 第二轮就有的（按住挪过 4px 就拖、双击空白回位，落点 `--rail-x/y` + `is-rail-moved`，夹取在 `railDock.js` 的 `clampRailPos`）。但 W3 那一档"整条胶囊就是那颗按钮"之后，指针落在哪儿都是 `cursor: pointer`（按钮铺满了胶囊）⇒ 系统光标层面**完全看不出来能拖**。
      - **做法**：胶囊里、按钮**左边**加一小节抓手 `.mirror-rail__grip`（`lucide:grip-vertical` 12px、`rgb(0 0 0/34%)`、`cursor: grab`、`:active` 换 `grabbing`），面板那条 `padding: 0 4px 0 9px` 的左 9 改成 3（那一截让给抓手）。
      - ⚠️ **它不挂任何处理器**（也不 `stopPropagation`）：拖仍然由**面板**的 `onRailDragDown` 负责（按哪儿都一样，它只排除 `.mirror-rail__handle`），点它**不开菜单**（触发键是隔壁那颗「更多」）。实测两条读数：点抓手 ⇒ `menuAfterGripClick=false`；点「更多」⇒ `menuAfterKeyClick=true`、`cursor: pointer`。
      - **默认 `display:none`**，只有窗口态那一档（`.mirror-window.is-rail-float:not(.is-fullscreen)`）亮出来 —— 满屏那两档纵向没有可落区间，且那一档另有 `.mirror-rail__handle` 那套（10-16 定过"画个假把手就是骗人抓的"）。
      - ⚠️ **探针能验到哪一步**：DOM 里有没有抓手、点它开不开菜单、产物 CSS 那三条（`display:flex` / `cursor:grab` / `:active grabbing`）都核到了；**抓手在真窗口里的显形没在浏览器里验** —— `mirrorRailFloats()` 恒真，但 `railFloating` 要等 `.mirror-main` 的 ResizeObserver 才落值，0×0 视口里那条 observer 不触发 ⇒ 那一档 class 起不来，浮动态那组样式（含抓手）自然量不到。真窗口里由他眼睛收。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。
    - **2026-10-17 第十六轮：全屏那一屏删掉"四周亮底"与"长条那一格"**（用户：「这种悬浮显示菜单的形式很好，把其他展示按钮的方式都删除掉，只留这一种。全屏时候的按钮展示方式先不变」+ 追问后定「投屏的时候窄屏显示上边白边和右侧按钮栏删掉」= **四周那圈 `#d1e4e4` 亮底** + **给长条留的 86px 那一格**）：
      - **改的三处**（全在 `App.vue` 的 `.is-fullscreen` 那一组）：① `.mirror-window.is-fullscreen{background:#d1e4e4}` **整条删掉**；② `.mirror-main` 的 `grid-template` 从 `minmax(0,1fr)/minmax(0,1fr) auto`（画面一格 + 长条一格）改成**单格**；③ `.mirror-rail` 从 `grid-area:1/2; align-self:start` 改成 `position:absolute; top/right: var(--fs-pad)` + `z-index:3` ⇒ **浮在画面右上**。连带 `.mirror-frame` 的宽度算式从 `min(100cqw − var(--rail-w) − var(--fs-pad), 100cqh × 比例)` 改成 `min(100cqw, …)`（`100cqw` 量的就是这一格的内容盒，四周 `padding` 已减 ⇒ 一个像素都不必再扣）。
      - **没动**：那一档的面板本身（纵向一列白胶囊、`--column` 实色下拉、往左展开、常驻）—— 他这轮明确「全屏时候的按钮展示方式先不变」，改的只是它**摆在哪**。`MIRROR_RAIL.fullscreenWidth` 也从"那一格的宽"降级成"浮着的面板自己的布局宽"（注释同步改了）。
      - ⚠️ **两条代价（都在方案前面说过、他选了）**：① **亮底没了 ⇒ 那一圈是黑的** —— 这扇窗口本体透明，而 macOS 全屏那一屏背后不是桌面（10-10 实测就是黑，当时他点名「背景不要黑色要亮」才铺的 `#d1e4e4`）；本轮以他这次的口径为准。② **横屏全屏时长条会压在画面右上角** —— 那正是 10-11 立"两格"的原因（「不要覆盖掉右侧操作按钮」）；选了"浮"就把这个代价带回来了。竖屏（窄）那一档不压（画面居中、两侧是黑）。
      - **量到的几何**（静态探针复刻 `.is-fullscreen` 那组真规则 + 无头 Chrome 1280×720，比例按 1080×2340 竖屏）：画面矩形 `x[480,801]`、中线 **640 = 屏宽一半**（原来两格那版中线左移 43px，现在这个偏移没了）；长条白胶囊 `x[1188,1260]`（= 右边 12 呼吸 + 6 内缩）落在黑区里、不压画面。
      - **产物核对**：`grep -c d1e4e4 dist/assets/mirror-*.css` = **0**；`.mirror-main` 那条 `grid-template:minmax(0,1fr)/minmax(0,1fr)`；`.mirror-rail` 那条 `position:absolute;top/right:var(--fs-pad);z-index:3`；`.mirror-frame` 那条 `width:min(100cqw, calc(100cqh * var(--screen-ratio-n)))`。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。**真窗口里全屏那一屏没验**（要接设备 + 进 macOS 全屏 Space，浏览器探针里 `fullscreen` 标志位起不来）—— 尤其"那一圈变黑"与"横屏压画面"两条，得他亲眼过一遍再定要不要回滚某一条。
    - **2026-10-17 第十七轮：顶边整条交回拖窗（删掉那截 12px 触发带）**（用户：「拖拽有问题，好像不是从最顶部往下都能拖拽」）：
      - **先把"到底哪儿能拖"量出来**（全从规则推，不是猜）：顶边那条 26px 里 —— `y 0–12` 是第十一轮为救 hover 挖的 `no-drag` 触发带 ⇒ **拖不动**；`y 12–26` 是系统 `drag` ⇒ 能拖；右上角那一截被胶囊命中区（`no-drag`，高 = 上 9 + 胶囊 28 + 下 8 = 45）吃掉 ⇒ 按上去拖的是胶囊。**所以"能拖的只有中间那 14px、右边还缺一段"是真的**，不是错觉。
      - **两个分法摆给他选**（Chromium 的死规矩：`drag` 区里一个指针事件都不发 ⇒ 同一条带既收 hover 又能拖，DOM 层面无解）：A 顶边整条给拖（最简单）；B 主进程轮询 `screen.getCursorScreenPoint()` 推 IPC（两头都要，代价是多一个常驻计时器、属于他上次不想要的"特殊适配"）；C 触发带压薄到 6px。**他点 A。**
      - **改了什么**：① 模板里 `.mirror-float-drag__reveal` 那一格**删掉**（CSS 那条 `.mirror-float-drag__reveal{…no-drag}` 一起删）⇒ 顶边 0–26 全是系统拖窗区；② `onScreenPointerOut` 两档**共用一条界**（原来是 `fullscreen || clientY > revealHeight`，现在只剩 `clientY ≤ floatDragHeight` ⇒ poke），触发带那个分支连同注释一起清掉。显形入口如今只剩两个：**从画面里往上踏进 drag 区**那一条 `relatedTarget = null` 的 `pointerout`，与右上角胶囊命中区的 `pointerenter`。
      - ⚠️ **两条对价（用户知情选的，别再当 bug 报回来）**：① **鼠标从窗口外直接压到顶边不显形**（那一片一个事件都不发）—— 要弹得先在画面里往上推一下，或去贴胶囊；② 指针**从 drag 区里横着/斜着滑出窗口**同样无事件 ⇒ chrome 挂着，直到下一次窗口内的 `pointermove` 才收（这条第十一轮就记过，没变）。
      - **产物核对**：`mirror-float-drag` 只剩一条 `-webkit-app-region:drag`；`grep -c "mirror-float-drag__reveal"` 在 CSS 与 `dist-electron/main.js` 里都是 **0**。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。**真窗口未验**（拖窗与显形都要真光标，合成事件复现不出 drag 命中层 —— 第八轮那条坑没变）。
    - **2026-10-17 第十八轮：三点抓手并进那颗按钮**（用户：「右上角悬浮下拉按钮文字和拖拽图标div合成一个，不要分开」）：
      - **改法 = 删一个元素**：第十七轮那版是胶囊里两格并排 —— `<span class="mirror-rail__grip">`（三点，`cursor: grab`）+ `<button class="mirror-rail__key">`（「更多 ▾」）。现在 span 整格删掉（连它的三条 CSS：`display:none` 基础条、浮动态 `display:flex` 条、`:active{cursor:grabbing}` 条），三点变成按钮里的第一个图标：`<Icon class="mirror-rail__key-grip" icon="lucide:grip-vertical" :width="12" :height="12" />`，排在文字前面 ⇒ 一棵按钮 = **⠿ 更多 ▾**。
      - **行为一点没变**（这是能并的前提）：拖从来不是那格 span 做的 —— 面板 `.mirror-rail__panel` 上的 `onRailDragDown` 对**任何落点**都生效（按住挪过 4px 就拖、不捕获、`onRailClickCapture` 挡掉误触的 click）⇒ 并成一颗之后：点 = 开菜单，按住拖 = 挪胶囊，同一条按钮两件事。
      - **光标回到 `pointer`**（不再有 `grab` 那一档）：一棵按钮两种动作时，`grab` 会把"点它开菜单"这件事说没 —— 现在"能拖"只靠那三点图形自己说。⚠️ 要改回 `grab` 就一条：浮动态那组 `.mirror-rail__key{cursor:grab}`。
      - **三点自己定色** `rgb(0 0 0/34%)`（比文字 `/70%` 淡一档，读作把手不是第二个按钮）：写 `.mirror-rail__key .mirror-rail__key-grip`（两个类）而不是单类 —— `.is-active` 那条会改按钮自己的 `color`，单类压不住继承链上后来的规则？不，压得住：本条更具体（(0,3,0) 带 data-v）且 `.is-active` 只设在按钮本身、svg 上有自己的 `color` ⇒ 开着时三点仍淡灰。满屏那档与文字一起藏（`.is-fullscreen .mirror-rail__key-label, .is-fullscreen .mirror-rail__key-grip{display:none}`）。
      - **产物核对**：`.mirror-rail__key-grip` 两条（`color:#00000057` / `display:none`）都在；`grep -c mirror-rail__grip` 在 CSS 与 `dist-electron/main.js` 里都是 **0**（旧元素清干净，没留死样式）。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。**真窗口未验**（拖/点的分界要真光标）。
    - **2026-10-17 第十九轮：状态面从按钮挪到胶囊（去掉"按钮外面那一层"）**（用户：「菜单开着不好看，一个按钮外边又套了一层，改成就一个按钮」）：
      - **根因**：W3 之后那颗按钮 `height:100%` 铺满胶囊，而第十四轮为了救"开着像鼠标压着"给**按钮自己**穿了一层淡白底（`rgb(255 255 255/40%)` + `border-radius:999px`）⇒ 肉眼就是"白药丸外面又套一层玻璃药丸"。
      - **改法 = 换承载，不删要求**：那层状态底挪到**胶囊本身**（`.mirror-rail__panel`）：悬停 `46% → 56%`、开着 `→ 66%` 且描边 `55% → 75%`；按钮只留字色（平时 `/70%`、开着 `--rail-accent`）。面板的类绑定多一位 `is-open`（`:class="{ 'is-shown': railShown, 'is-open': menuOpen }"`）。⇒ 第十四轮那条"菜单开着要像鼠标压着"**仍然成立**（指针滑进菜单把 `:hover` 摘掉之后，`is-open` 还亮着），只是不再出现两层。
      - ⚠️ 两条要记住：① 新的两条状态规则**必须排在**浮动态那条基础面板规则之后、且各带自己的 `:hover` / `.is-open`（特异性 (0,6,0) 才盖得过基础 (0,5,0) —— 同"状态规则被压掉"那个坑）；② 满屏那两档不受影响（这两条都锁在 `.is-rail-float:not(.is-fullscreen)` 里，那一档的 `is-open` 没有任何样式）。
      - **产物核对**：`.mirror-rail__panel:hover{background:#ffffff8f}`、`.mirror-rail__panel.is-open{background:#ffffffa8;border-color:#ffffffbf}`、`.mirror-rail__key{background:0 0…}`、`.mirror-rail__key.is-active{color:var(--rail-accent)}` —— 按钮侧不再有 `background`。
      - 门禁：**632 passed / 1 skipped（47 文件）**、lint 0/0、typecheck 干净、`vite build` 通过。**真窗口未验**（三档亮度差只有眼睛能收）。
  - ⚠️ **真机验收没跑成**（同上面那条：`af3d7abd` 从 USB 掉线）。「黑框去掉 / 顶部玻璃胶囊 / 12px 小圆角 / 移入胶囊才显示」目前**只有单测与几何推导，没有真机截图**。复跑照 §4「真机验收怎么跑」。
  - **历史（别照着旧记录找）**：① 2026-10-10 长条挪到**画面右边外面**（占窗口宽度 86px、按坐标筛触发）；② 2026-10-14 画面够宽时改成「浮在画面右侧、上下居中」（`MIRROR_RAIL_FLOAT_MIN_SCREEN_WIDTH = 640` + 迟滞两条线 + `mirror:railFloat` 上报）。两者连同「两档形态」一起作废 —— `MIRROR_RAIL.width` 与 `MIRROR_RAIL_FLOAT_MIN_SCREEN_WIDTH` 这两个名字**都已不存在**。黑框那圈（`MIRROR_FRAME.bezel = 4`）与「两档各一套 `mirrorScreenInsets`」也一并没有了。

- [x] **镜像窗口的拖拽比例：采主屏那档按手机比例锁**（2026-10-11，用户：「不可以随意更改，只能按手机比例拖拽宽度和高度」；同一天追一条把桌面模式放开，见下面那条子条）：用上游的 `BrowserWindow.setAspectRatio(比例, 不参与比例的余量)`（= AppKit 的 `contentAspectRatio`，拖哪条边系统自己锁，**不是**我们在 `resize` 里回弹）。两个参数各有一个出处：比例 = `mirrorAspectRatio(screenSize)`（与 `mirrorWindowBounds` 同一份 `wm size`），余量 = `mirrorContentExtraSize()`（= `mirrorScreenInsets()` 的横 94 / 纵 8）。⚠️ **2026-10-16 起内缩归零 ⇒ 余量恒 `{0, 0}`**（横 94 / 纵 8 那对数已不存在，函数与调用链保留是为了不动 IPC；2026-10-17 起那个只用来承载「dev 调试边栏占多宽」的 `extraWidth` 参数随 `tools` 按钮一起删了，`mirrorContentExtraSize()` 现在不接受参数）。**锁的是画面那块矩形**，直接把窗口等比会把长条那 86px 算进比例，画面就不是设备比例了。读不到 `wm size` ⇒ 比例 0 = **不锁**，不自己编一个。
  - **10-11 追一条：这条锁只给采主屏那档**（用户：「桌面模式宽度高度可以自定义拖拽」）。`session.js` 里 `ratio = deviceMirror ? mirrorAspectRatio(screenSize) : 0`（0 = 上游那档取消锁）：**桌面模式那档是我们自己建的 flex 显示**，画面区一变就走 `resizeDisplay`，拖成什么形状设备就重排出什么形状 —— 锁住反而做不成"桌面窗口"。真鼠标拖窗口角实测：桌面模式 拖成 703x658 ⇒ 画面 `609x650`(0.937)、**视频也变成 1218x1300**(0.937)，零黑边；再拖成 361x893 ⇒ 0.302 / 视频 534x1770 跟着 0.302。整机镜像同一动作 ⇒ 窗口被比例公式拉回，画面与视频都还是 0.46（锁照旧）。判据与分流见 `tests/electron/mirrorSession.test.js`「镜像窗口的拖拽比例：采主屏锁、桌面模式放开」。
  - 实测（Mi 10 `fb637d72`，1080x2340）：拖右下角 `466x814 → 502x892`，`(宽−94)/(高−8)` 两档都是 `0.4615`；带锁进 macOS 真全屏 `1600x1000` 正常、退出回原尺寸（上游文档那条「程序化 `setSize` 不受比例约束」也一并验了 —— 测试还原走得动）。
  - 判据：`tests/electron/mirrorOptions.test.js`（余量 = 内缩横竖总量（恒 0）；比例取设备读数、读不到回 0）+ `tests/electron/mirrorSession.test.js`（建窗口就锁一次、读不到分辨率不锁）。
  - 代价：**手机转到横屏时窗口不跟着换形状**，画面在锁住的比例里 letterbox（以前能手动拖成横的）。
- [x] **全屏那一屏的黑框改成往外画**（2026-10-11，用户：「全屏的时候手机镜像画面有点黑边」）：`.is-fullscreen .mirror-frame` 那一档原来是 `border: var(--bezel)` + `aspect-ratio: var(--screen-ratio)` —— `aspect-ratio` 管的是**含边框那个盒**（全局 `box-sizing: border-box`），边框吃掉的 4px 让里面真正放画面的内容盒比视频窄一圈，contain 之后上下各露 ~5px 黑（1600x1000 实测内容盒 `442x968`=0.4566，视频 `1080x2340`=0.4615）。改成 `border: none` + `box-shadow: 0 0 0 var(--bezel) #0b0b0d`（往外画、不吃布局；圆角只写内圈 `--radius`，阴影外扩一档自动等于 `radius + bezel`，与窗口态同心）。复测内框 `450x976`=0.4611，残差不到 1px，上下边缘截图确认画面直接顶到黑框。**窗口态一行没动**（那边内容盒由主进程按 `mirrorScreenInsets()` 定死 = 画面矩形，本来就没有这问题；复测中心行/列除 4px 黑框外没有第二段黑）。⚠️ **2026-10-16 起 `bezel = 0` ⇒ 这条 `box-shadow: 0 0 0 var(--bezel)` 外扩 0，满屏里那圈黑框也跟着没了**（`--radius` 同时 40 → 12）；这条现在只剩「当年为什么用 `box-shadow` 不用 `border`」的历史价值。取证手法见记忆 `mirror-device-probing`（AX 设 `AXFullScreen` + `screencapture` 数黑段）。
- [x] **全屏横屏不再出黑边、长条不再被画面压住**（2026-10-11，用户：「全屏横屏画面出现了黑边。而且不要覆盖掉右侧操作按钮」）：两个症状同一个根因 —— `.is-fullscreen` 那一档原来是「画面与长条**同格叠放**」+ 画面 `height:100%; width:auto; max-width:100%`。竖屏恰好没事；**横屏**（视频 2340x1080 = 2.1667，比屏幕还横）`max-width` 把宽掐死、高却仍按 100% ⇒ **盒子比例不等于视频比例**，画布在里面 contain 就上下留黑（同一套规则 A/B 量出来：盒 `1576x876`=1.7991 vs 视频 2.1667 ⇒ 黑边总高 149px）；同时那块盒一直顶到窗口右沿 ⇒ 长条浮在画面上（实测 `frameRight 1588 > panelLeft 1508`，竖屏时 `969 < 1508` 所以只有横屏暴露）。
  - 改法：那一档的 `.mirror-main` 换 **两格**（`minmax(0,1fr) auto`，长条占自己那一格，不再叠在画面上），画面尺寸**两个方向一起判** —— `width: min(calc(100cqw - var(--rail-w) - var(--fs-pad)), calc(100cqh * var(--screen-ratio-n)))` + `aspect-ratio: var(--screen-ratio)`：竖屏落到「按高铺满」、横屏落到「按宽铺满」，两种都让盒子**正好等于视频比例** ⇒ 画布铺满、零黑边。要额外喂一份数值比例 `--screen-ratio-n`（同一个 `syncCanvasBox` 喂）是因为 `calc()` 里乘不了 `1080 / 2340` 那种表达式。`100cq*` 用容器单位而不是 `vw/vh`：它天然跟着这一格走、窗口改大小都不用另算。
  - 复测（**真页 CSS + 真 DOM**：浏览器里开 `mirror.html`，把 `.mirror-window` 撑成 1600x900 与 522x755 两档、`is-fullscreen` + 两档比例）：横屏盒 `1478x682`=2.1667、黑边 `0x0`、画面右沿距面板 12px；竖屏盒 0.4615 = 视频、距面板 43px；两档都不重叠。
  - 代价（按「不要覆盖按钮」这条换来的，写清楚）：① 画面不再铺到窗口右沿 ⇒ 横屏那块比原来小约 6%（1576→1478）；② 画面中线从屏幕正中**左移半条长条 = 43px**（右边那一格归长条）。③ `container-type: size` 会给 `.mirror-main` 带上 layout containment（成为绝对定位祖先 + 新层叠上下文）—— 已核：页内那几处 `position:absolute`（收字字段/胶囊）本来就以 `.mirror-screen` 为定位祖先，都不受影响。**窗口态一行没动。**
- [x] **桌面模式那一屏全屏 = 纯视频铺满整屏**（2026-10-11，用户：「桌面模式的全屏改一下，我想只把视频全屏，其他什么东西都不要有，镜像比例跟显示器一样」）：判据 `edgeToEdge = fullscreen && virtualDisplay`（`virtualDisplay` = 启动参数里的 `deviceMirror === false`，也就是**这块显示是我们建的 flex 显示**）。排法在 CSS 的 `.mirror-window.is-edge-to-edge` 那一组：单格、`padding:0`、画面 `100%x100%` + `aspect-ratio:auto` + 无 `box-shadow` 无圆角 ⇒ 黑框/亮底/内缩全撤，底色换回黑。⚠️ **「比例跟显示器一样」不是拉伸**：画面区铺满之后 `contentCss()` 就是整屏，现有那条 ResizeObserver → `displayFollower` → `resizeDisplay` 会把虚拟显示**重排成显示器的形状**（退出全屏同一条路排回手机形状）；拉伸与裁切两条都不走（用户 10-10 明确否过）。采主屏那档（整机镜像、13 及以下点应用）**保持原样**（形状归手机，改不了），他 10-11 也是这么点的。
- 长条与顶带的触发**现在只有一条路**（窗口态与满屏共用）：`window` 上的 `pointermove` + `pointerout`，判据是 `chromeReveal.js` 的 `chromeZone({clientX, clientY}, 窗口宽, 窗口高, enter, exit)` —— **L 形两条臂**（用户 10-12「鼠标移动到右侧和上边都要展示边框」）：`fromRight = 宽 − clientX ≤ enter.x(86)` **或** `fromTop = clientY ≤ enter.y(12)` 就 `enter`，两条臂**都**越出各自的 `exit`（各 +120）才 `leave`，其余 `hold`（迟滞）。单测在 `tests/mirror/chromeReveal.test.js`（把 `||` 改成只看横坐标、或把 `leave` 的 `&&` 改成 `||`，各红 3 条 / 1 条 —— 都红过才留下的断言）。`pointerout` 且 `relatedTarget` 为空要**先按 y 分清是"踏进顶部 drag 区"还是"真离开窗口"**，理由与实测见上面那条 chrome 定稿。⚠️ 为什么把旧的三条都废了：① 挂在**长条那一格**的 `pointermove` 上 —— 满屏那一档格子浮在画面上会吃掉右缘 86px 的点按；② 按**格子矩形**判移出（`onRailLeave` + `isOutsideRect`，两者已删）—— 格子只到面板那么高（实测 86x361），而人是**从任意高度**贴右边缘过来的，顺边缘往下挪一点就被判"移出"当场收 = 用户 10-11 追的「移过去显示后立马消失」；③ 只有一条线没有迟滞 —— 鼠标停在按钮上或左移一点去看 tooltip（portal 到 body，事件不经过这棵树）就收一半再弹回 = 「一闪一闪、移几次才出」。另外满屏那一档 `.mirror-rail{pointer-events:none}`（只有显形的面板接点击），**两档全屏都不碰红绿灯**（真全屏那三颗归系统，10-11 实测钉不住）。

  - ⚠️ **真凶不是状态机，是层叠顺序**（10-11 追了两轮才抓到）：`.mirror-screen` 带 `position: relative`（收字字段要它当定位祖先），定位元素在同一层叠上下文里排在**静态兄弟之后** ⇒ 作为静态兄弟的 `.mirror-rail` 整个被视频盖住：DOM 查出来 `opacity:1`、矩形也对（1840,0,74x361），**屏幕上什么都没有**。他看到的「移过去显示一下又没了」是那颗 **tooltip**（reka 的 portal 挂在 body，层级在视频之上，所以只有它闪出来又收回去）。修法一行：`.is-edge-to-edge .mirror-rail{position:relative}`⇒ 两个都是 `z-index:auto` 的定位元素，按 DOM 顺序后面的压在视频上，**不写一个 z-index**。窗口态不受影响（那 86px 本来就在画面外）。
- [x] **满屏那一档的长条可以上下拖**（2026-10-11，用户：「加个可以拖拽功能」）：**只给纵向、只给满屏那一档**。横向永远钉在窗口右边缘那一格 —— 窗口态那格在**画面外面**（10-10 定稿「任何 UI 都不要出现在手机里」），满屏态拖横向就等于把条摆到手机画面中间盖内容；窗口态则根本没有可拖区间（面板与手机同高、整格占满，实测 814 = 窗口高，`clampRailTop` 只会回 0）⇒ **把手在窗口态不画**（`display:none`，只 `.is-edge-to-edge` 画），免得留个抓不动的假把手。落点用 `translate: 0 var(--rail-top)`（不吃布局 ⇒ 画面那块矩形一寸不动，实测拖完 canvas 仍是 `[0,0,1600,1000]`，**不会白发一条 `resizeDisplay` 让手机重排**）；夹取抽成 `src/mirror/railDock.js` 的 `clampRailTop(desired, panelHeight, viewportHeight, pad=12)`（面板比窗口高 / 高读不到 = 钉回 0，脏值当 0；单测 5 条，去掉 max 夹取会当场红 3 条）。位置只活在窗口生命周期内（与 `railShown`/`railPinned` 同一类，不进 `prefs`）。拖完从右边缘任意高度进来都还在你拖到的那一格（触发只按横坐标判）。
- ⚠️ 拖拽 handler 的顺序坑（真鼠标试出来的一次）：`setPointerCapture` 对某些来源的事件会抛（指针 id 不在活跃指针表里），原来写成"先 preventDefault + 捕获、再记拖拽现场"，一抛就把这次拖拽整个吞了 ⇒ 表现是"按住把手拖不动"、而 DOM 一切正常。⇒ **先把现场记进 `railDrag`，再 try/catch 捕获**。这类"看起来没反应"的分支只有真光标 + 截图能抓到。
  - 取证手法（这次的教训，值得复用）：**DOM 状态会骗人，必须看像素**。① 合成 `PointerEvent` 复现不了命中层相关的问题（它不改 hit-test）⇒ 用 JXA 调 `CGWarpMouseCursorPosition`/`CGEventPost` 移**真光标**；② 判"显形"不能只读 `getComputedStyle().opacity` ⇒ `screencapture -x` 截屏后按区域数亮白像素（本次：光标不在条上 0.000、进条 0.415、2.4s 后仍 0.416）；③ 调试端口要在 `electron/main.js` 临时加 env-gated `appendSwitch("remote-debugging-port")`，**验完删并把 dev 还原成不带端口**。
- [x] **Android 13 及以下点应用不再建虚拟显示**（2026-10-09 完成，用户口径：「不要用虚拟屏幕打开 app，直接手机打开这个 app 然后镜像手机」）：分流只加在主进程那一处判据上 —— `deviceMirror = 包名为空 || mirrorsMainDisplay(sdk)`（`electron/mirror/options.js`，上限常量 `MAIN_DISPLAY_MIRROR_MAX_SDK = 33`；`ro.build.version.sdk` 由新的 `getDeviceSdk` 读，与 `wm size`/`wm density` 并列发，不多等一个来回；**读不到版本回 false**，形态不靠猜）。
  - 为什么 33 是那条线：14 起 scrcpy 建虚拟显示才会自动补 `OWN_FOCUS`（`NewDisplayCapture` 里 `SDK_INT >= API_34` 那段），13 及以下那块显示拿不到焦点。
  - **不新写「在手机上打开 app」的实现**：`startApp` 那条控制消息本来就用得上 —— 上游 `Controller.getStartAppDisplayId()` 在 `display_id` 有值时直接用它，而 `Options.java` 里 `display_id` 的缺省值就是 **0（主屏）**（只有 `new_display` 那条路才把它置成 `DISPLAY_ID_NONE` 再等虚拟显示的 id）。所以渲染层的门槛从 `!deviceMirror` 改成 **`packageName` 有没有**：接回与跟随仍按 `deviceMirror` 跳过，`startApp` 在采主屏时照发、落点就是手机那块屏。
  - 连带效果（都是采主屏那一档本来就有的）：状态栏会出现在画面里（`vd_system_decorations` 不发）、窗口改大小只本地缩放、走官方那份 server。会话身份没动：13 及以下点不同 app 仍是不同窗口，看的是同一条主屏画面。
  - 单测：`tests/electron/mirrorOptions.test.js` 的 `mirrorsMainDisplay`（33/34 边界、null/`'33'`/0 都回 false）+ `tests/electron/mirrorSession.test.js` 的「Android 13 及以下点应用 = 采主屏」（含 `serverPath` 要的是官方那份）。阈值当 34 写过一次，两边各红一条；把 `Number.isInteger` 那层去掉也红过三条。
- [x] **拖宽时画面反复重排 → 改成停手才发**（2026-09-19）：原来的 150ms 是 **throttle**（第一次变化起计时，期间每 150ms 仍发一条），拖一次宽度要发十几条。真机量过：每 150ms 发一步把 920 宽拖到 1880，服务端 300ms 去抖**并没有**合掉中间值，每一步都真的改了显示 → app 每一步重新决定布局（`≤1560x1800` 跟着填满，`1720x1800` 翻成固定比例竖条 + 左右黑边，`1880x1800` 又重排），就是「转好几次」。改成 **debounce**（每次变化都把定时器推后，`RESIZE_SETTLE_MS = 250`），一次拖拽只剩最后一次重排。
  - 剩下的那一次重排仍然看得见（画面跳一下/翻一次），用户否掉了「不越过方向」「不跟随窗口」「重编 server 抹 flag」三条（都会牺牲跟随或引入黑边），选了**遮罩**：`src/mirror/App.vue` 里 `covering` + `showCover/hideCover` —— 窗口比例与当前画面比例差超过 2%（`aspectDiffers`，容差防止抖动就盖）时盖上遮罩（`.mirror-cover`：不透明径向渐变 + 居中小胶囊「转圈 + 调整画面尺寸…」；毛玻璃被否掉 —— 模糊挡不住整体位移，透明度低于 ~95% 就看得见闪烁。出现 90ms、淡出 320ms，元素常驻只切 opacity 才有渐变消失）。**盖上/揭开的时机（2026-09-20 改过一次）**：先做过「一有尺寸变化就盖」，当时被否（`resizeDisplay` 还没发，盖住的是什么都没发生的一段时间）；改成在 `createDisplayFollower` 真正下发的那一刻由 `onReflowStart` 通知页面盖。真横屏落地后（拖一次只剩一次重排）用户又要求回到**手一拖就盖**，所以现在是：`createDisplayFollower` 每次收到尺寸请求都回调 `onIntent` → 页面盖并把总兜底线往前推（慢拖超过 3s 也不会中途露出），真正下发 `resizeDisplay` 与否不再影响盖的时机；停手合并后如果发现尺寸其实没变（拖出去又拖回来）回调 `onSkip` → `cancelCover` 立刻撤罩。揭开不用「第一次画面尺寸变化」，而是等尺寸**连续 420ms 不再变**（设备往往先翻方向再改尺寸，看到第一次就揭会露出旋转），另有 3s 总兜底。同比例的纯缩放不触发遮盖（`aspectDiffers` 容差 2%），解码器报回新画面尺寸（`sizeChanged`）后 180ms 揭开，另有 3s 兜底自动揭开（设备没回传也不能一直盖着）。
- [x] **虚拟显示比例吸附（已回退）**（2026-09-19 试错）：曾把显示尺寸吸附到横 16:9 / 竖 9:16 的内接盒，当天回退。黑边的真正变量不是比例，而是 **Android 的 600dp 大屏门槛**：`smallestWidth ≥ 600dp` 时系统判定大屏并**忽略 app 的方向锁**，锁方向的 app 走 size-compat 被 letterbox 在帧内（双层黑）；`sw < 600dp` 时锁被尊重，`FLAG_ROTATES_WITH_CONTENT` 让显示跟着 app 转，app 填满帧。实测（Redmi 2509FPN0BC / Android 17 / 抖音）：`1920x1080/320`(sw540) 与 `3424x1926/640`(sw481) → 转竖填满；`3424x1926/320`(sw963) 与 `1920x1080/160`(sw1080) → 保持横并 letterbox。`flexDisplay` 对该行为无影响（A/B 过）
- [x] **真横屏虚拟显示（大屏 / pad 的唯一形态）**（2026-09-20 落地）：随包的 `resources/scrcpy/scrcpy-server` 换成**我们自己编的 scrcpy 4.0**，它建虚拟显示时走隐藏的 `VirtualDisplayConfig` 路径并打开 `setIgnoreActivitySizeRestrictions(true)`，于是固定竖屏的 app 在横形逻辑尺寸的虚拟显示上**真的按横屏铺满**，不再被 size-compat 压成中间一条竖屏带。窗口初始尺寸**固定 850x600**（`mirrorWindowBounds`，2026-09-29 用户改口：不再按设备宽高比算；之前那套「长边封顶 1000 CSS px、留 80 边距、查不到分辨率按 9:19.5 兜底」已作废，也因此开会话时不再查设备分辨率）。**2026-10-07 再改口**：默认模式的显示尺寸既然由我们给（= 窗口画面区的物理像素），窗口形状就得**在建之前**照设备画面比例 fit 可用区（`mirrorWindowBounds(screenSize, workArea)`，`screenSize` 走 `getPhysicalScreenSize` 读 `wm size` 的 Physical）；试过「先开 850x600、第一帧到了再收一次」那一版，会跳一次可见的错误形状（横窗开出一块横显示，竖屏 app 当场换版式），当天就被替掉。850x600 只剩「读不到设备分辨率时」的形状，且那种情况下渲染层同时不给显示尺寸（`new_display` 退空串 = 上游默认）。
  - 机制来源：对照 AndroMeld Fusion 的虚拟显示（`dumpsys window displays` → `DisplayWindowSettingsProvider SettingsEntry{... mIsHomeSupported=true, mShouldShowIme=0, mForceAppsUniversalResizable=true}`，我们的显示这一项是 `null`）。该字段由 `VirtualDisplayConfig.Builder#setIgnoreActivitySizeRestrictions` 写入（HyperOS/Android 16 里 dump 名作 `mForceAppsUniversalResizable`，服务端读作 `shouldIgnoreActivitySizeRestrictionsForDisplay`）。它的 `uniqueId` 形如 `virtual:com.android.shell:andromeld-fusion-<uuid>` 也来自 `VirtualDisplayConfig.Builder#setUniqueId`。
  - **单变量对照（同一台机、同一显示几何 `2462x1924/256`、抖音冷启动）**：开关开 → `sw1203dp w1539dp h1113dp 256dpi land`，`mBounds == mAppBounds == mMaxBounds == Rect(0,0-2462,1924)`；开关关（只走 config 路径）→ `sw985dp w985dp h1112dp port`，`mBounds=Rect(443,0-2019,1924)` 竖条。
  - **不动主屏**：全程没有 `wm size`/`wm density`、没有 compat 开关、没有 force-stop + 重启 app。开会话前后 `wm size` 都只有 `Physical size: 1200x2608`（无 Override），手机本体画面不变，之前「先在手机上打开 app 又消失」的闪动随配方一起消失。
  - 开关位置：server 侧 `debug.anddrive.vd.isr`（默认 `"1"` 生效，设 `0` 可临时关掉做对比）；系统没有该 @hide API 时 `NewDisplayCapture` 自动退回公开 `createVirtualDisplay(name,w,h,dpi,surface,flags)`，老设备不受影响。
  - **2026-10-07 变更**：这份自编产物不再是默认。随包默认换成**上游 5.0 官方产物**（`resources/scrcpy/scrcpy-server`，dex 里 0 个 `anddrive` 字符串），补丁那份挪到 `resources/scrcpy/patched/scrcpy-server`，由设置页「大屏模式」开关选；补丁源码也已从 `~/code/scrcpy-5.0-patched` 撤出（留档在 `anddrive-patch/`）。上面这组横屏铺满的效果因此**只在开关打开时存在**，判据仍是 `dumpsys window displays` 里那块显示的 `mForceAppsUniversalResizable`；默认路径建显示不传尺寸，直接就是主屏尺寸与密度。
  - 重编方式（改动在 `NewDisplayCapture.startNew` 与 `wrappers/DisplayManager.createNewVirtualDisplay(..., ignoreActivitySizeRestrictions, homeSupported)`）：
    `cd /Users/xh/code/scrcpy-5.0.1-patched/server && JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ANDROID_HOME=~/Library/Android/sdk ANDROID_PLATFORM=36 ANDROID_BUILD_TOOLS=36.1.0 BUILD_DIR=/tmp/vd-build ./build_without_gradle.sh`，产物 `scrcpy-server` 覆盖到 `resources/scrcpy/scrcpy-server`。替换前已用同一份 client 链路验证视频（h265）+ 音频（Opus，6s 内 245 个音频包）+ `new-display` + `startApp` 全部正常。
  - **升级到新版本 scrcpy 的做法（2026-09-29 从 4.0 → 4.1、2026-10-07 从 4.1 → 5.0 各走过一遍）**：我们的补丁只碰**两个文件** ——
    `video/NewDisplayCapture.java`（三个 `debug.anddrive.vd.*` prop 钩子 + flags 日志 + 无 VirtualDisplayConfig 时的回退）与
    `wrappers/DisplayManager.java`（反射 `VirtualDisplayConfig.Builder` 的那条 `createNewVirtualDisplay(..., ignoreActivitySizeRestrictions, homeSupported)` + `tryOptional`）。
    步骤：下载**上游同版本**与**旧版本**源码 → `diff -u --label a/... --label b/...` 从旧 patched 树抽出补丁 → 在新版本树里 `patch -p1` →
    `BUILD_DIR` 要先 `mkdir`（脚本不会自己建）→ 编出的 server 版本烤成 `SCRCPY_VERSION_NAME`，**客户端必须把 `SCRCPY_SERVER_VERSION` 改成同一份**（`src/mirror/connect.js` 与 `scripts/mirror-spike.mjs` 都读它，`pnpm verify-resources` 会拿产物里的版本对账）。
    验证：server stdout 里要看到 `anddrive vd flags=0x… ignoreSizeRestrictions=true`，这行在就说明补丁没丢。
  - **2026-10-07 那次（4.1 → 5.0）的两条便宜**：① 上游那**两个文件在 5.0 里一字未改** → 补丁不用重做、不用 `patch`，直接从旧 patched 树 `cp` 过去即可；
    ② 5.0 的全部改动都在 **C 客户端**（`--hwdec` 硬解、EGL/interop、FFmpeg 9.0.2、SDL），我们走 WebCodecs 本来就硬解，**拿不到任何收益**；
    server 侧只有 `AudioPlaybackCapture`（把可捕获的 `AudioAttributes.USAGE_*` 从 1 种扩到 13 种）与 `CameraCapture.stop()` 不再抛 ——
    前者只在 `audio_source=playback` 时实例化，我们用的是默认 `output`（`AudioCapture`），**所以这条也碰不到我们**。
    → 结论：随包 server 该跟着上游走，但**别把「升 scrcpy」当成能拿来承诺体验的项**；真要 `audio_source` 那一档的收益，Tango 从 2.6 起就暴露了 `audioSource: "playback"` 与 `audioDup`（`@yume-chan/scrcpy@3.0.0-beta.3/esm/2_6/impl/compute-option-values.js`：`audioDup` 会把源强制改成 `playback`），传参这条路是通的 —— 卡点在语义不在客户端。
  - **2026-10-09（5.0 → 5.0.1）**：照上面那两条便宜**又一次成立** —— `diff -rq` 整棵 `server/`，5.0.1 相对 5.0 只改了 `build.gradle` 与 `build_without_gradle.sh` 里的版本号（`versionCode 50000→50001`、`versionName 5.0→5.0.1`），**Java 源码一字未动** → 补丁直接 `cp` 无需重做；5.0.1 的全部改动仍在 C 客户端（`hwdec`/EGL/interop/`scrcpy.c`），我们走 WebCodecs，**没有任何体验收益**。做法：官方产物 `scrcpy-server-v5.0.1`（release 资产，dex 里烤的版本实测 `5.0.1`、`anddrive` 字符串 0 次）覆盖 `resources/scrcpy/scrcpy-server`；新树 `~/code/scrcpy-5.0.1-patched`（上游 5.0.1 + `anddrive-patch/` 两份 .java）用同款命令重编覆盖 `resources/scrcpy/patched/scrcpy-server`，产物 dex 里 `The server version (5.0.1)`、`anddrive vd flags=0x` 与三个 `debug.anddrive.vd.*` 字符串都在（这是补丁没丢的判据，运行时对应 server stdout 那行日志）；`SCRCPY_SERVER_VERSION` 改 `5.0.1`，`pnpm verify-resources` 两份都对账通过。
  - 同时删除：`electron/mirror/padMode.js`（compat + 物理屏改写 + 重启轮询那套配方）、`mirror:padMode` IPC、`LARGE_SCREEN_COMPAT` 常量、`adb.js` 里只为配方服务的 `setLargeScreenCompat` / `overrideDisplayGeometry` / `resetDisplayGeometry` / `getAppWindowGeometry`。
  - 已删的历史方案：`tablet` 平板模式（1.5x 上报）与「dpi 下限把 sw 钉在 600dp 以下」的小屏方案；`computeDisplayMetrics` 就是 `窗口 × DISPLAY_PIXEL_SCALE` + `dpi = 160 × DISPLAY_PIXEL_SCALE`，即 1dp = 1 CSS px。旧参数存盘里的 `tablet` 字段由 `normalizeScrcpyConfig` 静默丢弃。
  - **px 写死的控件 → 倍率现在做成「画质档位」`DISPLAY_QUALITY_TIERS`（compat 1.5 / native 2 / sharp 3，默认 sharp = 老行为）**：抖音有一批控件按 px 写死，顶部那排 tab 最明显 —— 真机量过 dpi 480 下它的字高只有 ~16 物理像素（14sp 本该 42），且 `settings put system font_scale 1.3` 对它**完全无效**（前后两帧一模一样，抖音不吃系统字体缩放）。唯一能动它的是「同样 dp 少给像素」：倍率减半、dp 不变（布局完全一样），那排字相对画面大一倍；对照实验是同一块 588dp 显示的 `1766x2412` 与 `882x1206` 两帧。**但倍率 1 会把整帧放大 2 倍铺到 Retina 背衬上**，用户实测「不光字不清晰，整个画面都不清晰」→ 定回 2（清晰度优先），字随之回到小。两个诉求物理上顶着，只能选落点（1.5 是中间档）。2026-09-20 真横屏之后用户反馈「抖音上边文字有点大」→ 抬到 **2.5**（那排字小约 20%，dp 布局不变；超过 2 属于过采样，码流按平方涨，觉得发软就回 2）。
    还剩一条**未验**的两全路子：那排字也可能是按**物理屏 density**（恒 480）算的而不是真写死 —— 若是，开会话时临时抬 `wm density` 就能撑大它同时保住 2 倍像素。这条要手机处于解锁状态才能测（设备有锁屏密码，adb 的 swipe 解不开）。
  - 未验：只有竖屏排版、没有宽布局的 app 在横形显示上会怎样（大概是被拉成横屏后排版变形）；真机反馈后再决定要不要按包豁免。
  - 已回退的历史结论（2026-09-19 记录，2026-09-20 推翻）：当时判断「Android 16 只认物理屏为大屏，所以 compat 只在物理屏生效、虚拟显示拿不到横屏」。那是对**没有** `ignoreActivitySizeRestrictions` 的显示做的四种顺序测量得出的，结论只适用于官方 scrcpy 的创建方式。
- [x] **同一设备 + 同一应用只开一个镜像窗口**（2026-09-20 完成）：一个会话 = 一块虚拟显示，同一应用开两个窗口时后建的那块会把应用搬走（真机量过：`startApp` 之后应用窗口从 138 挪到 139，**138 上只剩 MIUI 的 `SecondaryDisplayLauncher`**），先开的窗口变成一块没人用的启动器镜像 —— 就是「两个窗口抢同一条画面」。现在 `startMirrorSession` 先用 `findAppSession`（`electron/mirror/appSession.js`，纯逻辑 + 单测）按「设备 + 包名」查已有会话，命中就 `focusMirrorSession` 把它唤到前台并返回 `reused: true`，不再建第二个窗口；窗口记录还在但窗口已销毁时 `focus` 抛错，就照常新建。
  - 另一条路（参照 app 的「直接把同一块显示看走」）：**采集**别人的虚拟显示是可行的（AndroMeld 就能直接显示我们这块显示上的画面），做不到的只有 **resize 与销毁** —— `VirtualDisplay` 与创建它的进程绑死，只有属主办得到。所以多窗口共览一块显示仍然需要一个常驻持有者，这一档暂不做。
- [x] **无缝接回被别处拿走的应用**（2026-09-20 完成）：应用可能挂在别的显示上 —— 被另一个投屏软件搬走，或本来就在手机主屏上用着。这种时候 `startApp` 只把它留在原处（真机量过 `am start --display <id>` 对**已存在的 task 不改显示**），本窗口就只剩启动器画面。现在的做法是**搬任务、不重启**：`adb shell am display move-stack <taskId> <displayId>`（`electron/adb.js` 的 `moveAppTaskToDisplay`），taskId/当前显示从 `getAppTask` 读（`dumpsys window windows` 里应用窗口的 `mDisplayId=.. taskId=..`），本会话的显示 id 从 server stdout 的 `New display: WxH/D (id=N)` 解析（`direct-session.js` 的 `current.displayId`，stdout 是异步到的所以 `ensureAppHere` 会等它并重试 4×400ms）。
  - 真机验证（抖音被 AndroMeld 的显示 118 占着时开我们的镜像）：pid 30912 → **30912 不变**、taskId 22409 不变，窗口从 118 挪到我们的 147，`mBounds=Rect(0,0-812,1764)` 铺满 —— 进程与页面状态都留着，不是重新启动。
  - 手动入口：**只在画面被抢走时**出现在画面正中间（`.mirror-reclaim`：应用图标 + 「接回画面」，45% 黑底；图标取自启动参数 `pendingInit.iconUrl`（开会话时由 `startMirrorSession` 的 request 带进来，`.adr` 唤起则接力快捷方式里那份），没有就退化成首字母方块 —— 镜像页**不再读整台设备的图标缓存**）。检测靠 `watchAppStolen` 每 2.5s 查一次应用还在不在本会话这块显示上（`document.hidden` 时跳过），状态翻转才回调页面；**只亮入口、不自动搬**，自动搬回去等于两边来回抢。接回结果走底部一次性提示（已接回画面 / 画面已经在这个窗口 / 失败原因）。
- [x] ~~镜像窗口「重新启动」按钮~~（2026-09-20 当天加了又删）：`force-stop` + 冷启那颗按用户要求**去掉**了 —— 它和「接回」是两件事，并排放着会误点成重新加载。要救挂死的应用目前只能关窗重开。
- [ ] **剪贴板同步（2026-09-21 做过一版，按用户要求整条撤掉，先不做）**：链路上能用的部分都已验证 —— `SET_CLIPBOARD{sequence,paste}` 客户端写入 + ACK、`client.clipboard` 流（服务端 `clipboardAutosync` 注册的 `addPrimaryClipChangedListener`）。**没验证成功的是"到底哪一头被挡"**：服务端写完立刻同进程回读拿到 `null`，但这一条判据分不清「读被挡」与「shell 的 `setPrimaryClip` 根本没落地」，不足以下"ROM 挡剪贴板"的结论（我当时据此说 ROM，被用户驳回，记录在此免得重犯）。参照 app 的实现供参考：它**不靠 shell 读**，而是拉一个透明无动画的 `ReadClipboardActivity` **借前台焦点**读，再通过广播里塞进去的 IBinder 直接 `transact` 回传给 shell agent（helper 也回赠自己的 Binder 建立双向通道；日志 tag 还叫 `AndDriveReadClipboard`）。真要做，走这条路，别改 appop（`READ_CLIPBOARD` 本来就是 allow）。

- [x] **⌘Q 在镜像窗口上只关这个窗口**（2026-09-21 完成）：以前没装应用菜单，用的是 Electron 默认菜单，Quit 就是 `app.quit()` —— 焦点在镜像窗口按 ⌘Q 会把整个程序带走。现在 `electron/menu.js` 装了自定义菜单，「退出」项自己判断焦点窗口：是镜像会话的窗口（`isMirrorWindow`）就 `win.close()`，否则才真退出；另留了「退出 AndDrive（全部窗口）」= **⌥⌘Q** 作为硬退出。`installAppMenu()` 在 `app.whenReady()` 里、建窗口之前调用（晚于窗口就会被默认菜单抢先）。注意 macOS 语义：镜像窗口关完后若一个窗口都不剩，程序仍留在 Dock（`window-all-closed` 不退出，点图标走 `activate` 重开主窗口）。
- [x] **镜像窗口绿色按钮 = 全屏**（2026-09-19 完成；2026-10-11 为救红绿灯试过 zoom 撑满，已回退成真全屏；同一天红绿灯整体恢复默认、不再有任何定制，见 `ARCHITECTURE.md` §4）：`electron/mirror/session.js` 显式 `fullscreenable: true`。Electron 44 上只要构造时显式传了 `fullscreen`（未勾「全屏启动」即 `false`），窗口就被标成不可全屏，macOS 绿色按钮退化成 zoom（最大化、保留菜单栏）；置顶与全屏启动两种组合下均已验证为可全屏
- [ ] **设备侧旋转的剩余观感**：虚拟显示带 `VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT`，方向由设备上的应用决定；应用自身在启动过程中换向（例如抖音）仍会让画面转一次。可选缓解：`--no-vd-system-decorations`（不渲染虚拟显示里的 launcher/系统装饰）、或把启动应用放到服务端侧，避免「先显示 launcher 再启动应用」这段换向窗口

- [x] **音频转发**（2026-09-16 完成；2026-09-21 修两处；2026-10-07 删掉自造的 pre-skip 裁剪）：scrcpy 服务端 Opus → WebCodecs `AudioDecoder`（pre-skip 由解码器负责，见 §2.1）→ AudioContext 排程播放，落后丢帧。
  - **音频开关以前是死的**：`buildMirrorOptions` 把 `audio: true` 写死、完全不读 `config.audio`，所以设置页那个开关没有任何作用（实测存盘 `audio:true` 也掩盖了这点）。现在按设置下发，关掉的会话不建音频采集。
  - **投屏时手机静音是刻意的**：服务端 `AudioPlaybackCapture(keepPlayingOnDevice)` 为 false（scrcpy 默认，即不传 `audio_dup`）时给 `AudioMix` 设 `ROUTE_FLAG_LOOP_BACK` —— 只回环、**不在本机渲染**，所以声音只在电脑上出。用户 2026-09-21 明确要求「投屏时手机不要发出声音」，因此我们不开 `audioDup`。要知道的副作用：会话结束、AudioPolicy 撤销后手机恢复渲染，正在播的内容会当场出声（这正是「电脑上结束投屏，手机立马响起声音」的由来，不是 bug）；要两边同时出声才需要 `audioDup: true`（`ROUTE_FLAG_LOOP_BACK_RENDER`）。真机验证过两种都能跑：`c2.android.opus.encoder`、5 秒 253 个 Opus 包。
  - 默认值 2026-10-08 翻成**开**（`DEFAULT_SCRCPY_CONFIG.audio = true`，归一化只认显式 `false`）—— 定的就是「都不加 `--audio-dup`」那一档：声音转到电脑、手机静音；不想要就在设置页选「手机」。
  - **2026-10-11 做过「声音在电脑 / 在手机」的运行时切换，当天删掉**（用户点单：「投屏右侧悬浮控制再加一个功能，选择音频是在手机还是电脑」；实测下来不值 → 「不要抄了，把切换相关的代码删掉，就保留默认」）。当时的实现：音频拆成一条 `video:false / audio:true / control:false` 的独立会话，起它 = 声音到电脑（设备被回环走、本机不出声），停它 = 声音回手机，画面会话一行不动、不重连。
    - 真机验证（Mi 10 / Android 13 / 随包 5.0.1 server）：单跑 4s 出 200 个 Opus 包、与视频会话**并存 4/4 成功**、开→停循环 3 轮每轮 ~100 包；设备侧判据 `dumpsys media.audio_flinger`：跑着有 `type 3 (RECORD)` + `Audio source: 8 (AUDIO_SOURCE_REMOTE_SUBMIX)`，关掉约 1 秒消失。**但一次「切到电脑」实测 1.8–3.5s 才出第一个音频包**（推 jar 1245ms + 起 server ~290ms + 音频元数据 ~280ms + 编码器首包 ~1.2s），还偶发 `disabled` 要重试 ⇒ 整块删。
    - 留档的两条硬约束（再往这条路上想之前先看这两条）：① **每条会话都要自己推一次 jar**（`Server.java:249` 建会话就 `CleanUp.unlinkSelf()` 删掉 `/data/local/tmp` 那份，第二条不重推就 `ClassNotFoundException`），一次 1.25s；② 音频-only 会话必须 `sendDeviceMeta: false` —— 上游把 64 字节设备名写在**第一个 socket** 上，没有视频时那就是音频 socket，客户端会把设备名头 4 字节当编码号（真机报 `Unknown audio codec metadata value: 1298735153` = `0x4D692031` = "Mi 1"）。
    - 「静音」那一档（`capture on` + 本地 `gain 0`，与「电脑」一样会让设备静音）用户 2026-10-11 明确**先不做** —— 别当成需求捡回来。
  - **2026-10-14 第三条：音频从镜像会话里剥出来，改成「每设备一条」**（用户报障：「打开两个镜像的话声音重叠了，关掉一个镜像，声音又从电脑回到了手机」）。同一台设备开两个镜像窗口时，两条会话各自采集 → 拿到的是同一份混音（两个窗口各播一遍 = 重叠）；关掉一个 → AudioPolicy 把 `AUDIO_DEVICE_OUT_REMOTE_SUBMIX` 整条输出拆掉、应用输出回到 `SPEAKER`、剩下那条采集从此静音 = 声音回到手机。**根因是 Android 上音频是设备级的（只有一条 `REMOTE_SUBMIX`），不是窗口级的。**
    - 落地与全部实测读数见 §2.1「音频与画面不在同一条会话里」那一条（含：jar 独立路径、并行建会话耗时、释放要 1.24~1.30s、反序会让接手那条静音、`mirror:audioIdle` 那个探针判据）。
    - **端到端实测（2026-10-14，生产包 `dist/` + `dist-electron/`，真机 `af3d7abd` / Android 17 / SDK 37 / 随包 5.0.1）**：用 `--remote-debugging-port` 挂 CDP、经**生产 IPC**（`electronAPI.mirror.start/stop`）开窗，关窗走渲染层原生 `window.close()`（= 用户点红点那条路）。四个场景全过：
      1. **两窗口并存 → 设备侧只有 1 条采集**（`dumpsys media.audio_policy | grep -c 'Devices: {AUDIO_DEVICE_OUT_REMOTE_SUBMIX'` = **1**；修复前会是 2 = 重叠）。设备侧进程：2 条视频（`audio=false`、`scid=392fda72` / `50e1211a`）+ **1 条音频**（`scrcpy-server-audio.jar`、`video=false / control=false / send_device_meta=false`、`scid=23094f05`）。两个 jar 路径建完都被 `CleanUp.unlinkSelf()` 删掉（`/data/local/tmp` 无残留）。
      2. **关宿主窗（真实关窗路径）→ 接管成功**：`mirror:audioHost` 推送在关窗后 **+276ms** 到达幸存者（正是 `isDestroyed()` 那条**当场交接**分支，不是 1.5s 兜底）；设备侧采集 **1422ms → 0**（旧会话释放，与 §2.1 那条 ~1.3s 吻合）、**1745ms → 1**，音频会话 scid 由 `23094f05` 换成新的 `0906b486`。
      3. **接管后确实在实时收音频**：`dumpsys media.audio_flinger` 的 REMOTE_SUBMIX **输入**线程（`AudioIn_E36`，`type 3 (RECORD)`）`Frames read` 4 秒内 **2519040 → 2716672**（+197,632 帧 ≈ 48kHz 实时速率）；全设备只有 **1** 个这样的输入线程。
      4. **关非宿主窗 → 音频毫无波动**：采集数全程恒为 1（200ms 一采样、连续 8s 无一次掉 0），音频会话 scid 不变（没被重建）。**关掉最后一个窗口** → 采集归 0，设备上无残留进程、无残留 jar。
    - 顺带查清的一处**遗留不一致（当前不影响用户）**：`session.hasAudio` 只在 `startSession` 那条 `onMeta` 里写过，接管（`mirror:audioHost`）之后不会更新 ⇒ `mirror.list()` 对幸存者仍回 `hasAudio: false`（实测确认）。现在**没有任何 UI 读这个字段**（`ScrcpySessions.vue` 只读 `label` / `codecName` / `packageName` / `startedAt`），所以不可见；哪天真要显示「这个窗口有没有声音」，得让渲染层在接管成功后补报一次。
    - 未做的优化（想做先看这里）：接管那一下的空档 = 「等设备放开（~1.3s）」+「推 jar + 起 server（~1.6s）」≈ 2.9s。把音频 jar 在**建镜像会话时顺手并行预推**（非宿主窗口也推一份），接管就只剩 `start()`（~0.3s），空档降到 ~1.6s；代价是每窗口多推一份 733KB（并行时几乎免费，实测两份与一份同耗时），且要处理「宿主窗口的音频 server 启动时会删掉自己那份 jar」这个竞态。用户 2026-10-14 未提这件事，先不做。
- [x] **渲染层直连**（2026-09-16 完成）：镜像窗口 `nodeIntegration` + 官方 Tango 库直连 adb server；去掉主进程 per-packet 转发（曾做 ws 桥方案后替换为官方 connector）
- [ ] **AV1 进自动档**：真机验过设备编码 + 本机硬解之后，把它加进 `AUTO_ORDER`（现在只能手动强选）
- [ ] **控制错误可见性**：控制失败目前仅 `console.warn`，可上报到会话 UI
- [ ] **服务端输出采集**：消费 `client.output`，把 scrcpy 报错并入异常退出提示
- [x] **移除旧 scrcpy 引擎**（2026-09-16 完成）：删除 `electron/adb.js` 的 `startScrcpy`/命令行/会话管理路径、`electron/scrcpyApp.js`、随包 `resources/scrcpy/scrcpy` 二进制（8.6MB）、相关 IPC/preload/API/UI；`.adr`/`anddrive://` 唤起改走自研镜像窗口

排查记录（2026-09-16 首次接通）：

1. 音频无声 —— `push()` 原先在 `configuration` 包前就有 `decoder` 空值守卫导致从未配置；`pts` 是 Tango 的 u64 BigInt，直接传给 `EncodedAudioChunk` 会抛 `Cannot convert a BigInt value to a number`。已修。
2. 镜像页页面 JS 报 `Cannot read properties of null (reading 'nextSibling')` —— rolldown 把首页入口 chunk modulepreload 给镜像页，连带执行主页 `createApp().mount('#app')`；用 `advancedChunks` 分组独立解决。

排查记录（2026-09-19 画面旋转）：

1. 现象：点某个应用（如抖音）镜像到电脑时，画面会连续旋转/翻正几下。
2. 服务端机制（scrcpy 4.0，`server/.../video/NewDisplayCapture.java`）：虚拟显示以 `--new-display` 的尺寸创建，之后每条 `resizeDisplay` 都走 `virtualDisplay.resize()`；显示属性变化即 `capture.reset()` 重启编码器。虚拟显示带 `VIRTUAL_DISPLAY_FLAG_ROTATES_WITH_CONTENT`，**旋转由设备上的应用决定**，每次配置变更应用都会重新决定方向。
3. 客户端问题：`direct-session.js` 原先在 `startApp` 之后无条件补发一次 `resizeDisplay`，尺寸与 `connect.js` 创建虚拟显示时用的 `newDisplay` 完全相同；`ResizeObserver` 首次回调又发一次。这两次重复请求都会让服务端再走一遍 resize → reset，应用随之重新取向，于是画面「旋转几下」。
4. 修复：`src/mirror/displayFollow.js` 记录「已下发尺寸」，相同尺寸直接丢弃；多次变化在 150ms 合并窗口内只发最后一次（服务端另有 300ms 去抖 `DisplayResizeDebouncer`）。`connect.js` 的 `startScrcpy` 现在返回实际用于创建虚拟显示的尺寸，供 `seed()` 初始化。
5. 验证：启动后**不该出现重复的 `resizeDisplay`**，拖动窗口时只增长一次、画面不反复翻正（原先用镜像页那个 dev HUD 的「尺寸变化」计数看，该面板 2026-10-17 已删；纯逻辑判据在 `tests/mirror/displayFollow.test.js`）。

排查记录（2026-09-22 窗口拖大后画面被切 / 超出窗口）——**2026-09-28 结案：用户已找到原因，不再追查；根因未记入本仓库**：



1. 现象（用户描述，我全程没亲眼见到）：把抖音的镜像窗口往大拖，画面「超出屏幕 / 展示不完整」。**这句话至少有两种读法**：画面在窗口内被裁掉一圈，或窗口自己跑到 Mac 屏幕外看不见 —— 两种根因完全不同。下面这条记录只证明了「比例被裁」这个缺陷存在，**它不是用户的那个症状**。

2. 取证（可复用）：真机上起一个 flex display 会话，按档发 `resizeDisplay`，比对「请求尺寸」与 server 回传的 session 尺寸（`dumpsys display` 里 `virtual:com.android.shell,2000,scrcpy,<scid>` 的 logicalFrame 与之一致）。这台机器的 h265 上限是**短边 4320、长边 8192**：5600x5600 → 5600x4320、6800x4400 → 6800x4320、4320x9000 → 4320x8192。倍率 3 下窗口任一边超过 ~1440 CSS px 就会越界。注：`dumpsys media.codec` 在这台 ROM 上**没有服务**，查不到 caps，只能这样实测。

3. 顺带发现的一条真实缺陷：上游 `NewDisplayCapture` 对 flex display 用 `Size.constrain(constraints, false)` —— **逐维裁剪**，越界时只砍超的那一维，于是虚拟显示形状与窗口形状脱钩（5600x5600 变 1.296 比例）。这在正常窗口尺寸下不会触发（要某一维 >1440 CSS px），所以大概不是用户看到的那个。

4. 试过并已回退：把上述三处改成按比例收缩 `constrain(constraints, true)`，重建替换 `resources/scrcpy/scrcpy-server`。几何上确实生效（同一批请求 5600x5600 → 4320x4320、4320x9000 → 3932x8192，比例全保住；音频照常），**但用户实测症状照旧，所以整个改动已回退**（server 回到 85b7fb1 之前那份、fork 源码同步改回 `false`）。回退时顺便验了一件有用的小事：从回退后的 fork 源码重建，产物哈希与仓库里那份**逐字节相同**（`2df957b2…`，98893 字节），说明 server 构建是可复现的、源码树与随包二进制对得上。

5. 下一步该查什么（**2026-09-28 起作废**：用户已找到原因，两种读法不必再区分，根因未入库）：原先列的是——先弄清症状到底是哪一种；若是窗口跑到屏幕外/贴边 → 看 Electron 侧窗口边界（`electron/mirror/session.js` 的初始 `mirrorWindowBounds` 只约束**初始**尺寸，用户手动拖拽没有 workArea 上限）；若是画面在窗口内被裁 → 看 contain-fit 用的尺寸来源（`src/mirror/App.vue` `syncCanvasBox` 取的是解码器帧尺寸，与 `resizeDisplay` 之后的真实显示尺寸之间是否有一次没同步）。



排查记录（2026-09-22 大窗口画面卡 → 2026-09-23 干净复测定案）：

1. 现象：镜像窗口拖大后播放发卡。
2. 第一版结论（"11.5MP → 入站 33.8fps，降到 6MP 预算 → 67.9fps"）**作废**，两个测量错误叠加：
   - 手机上同时跑着**两个 `app_process` 采集会话**（用户自己那个 2784x2154 的镜像窗口 + 探针），
     并发抢编码器与 Wi-Fi。`ps -A -o PID,NAME | grep app_process` 数出 2 才暴露。
   - scrcpy **只在画面变化时出帧**：没有受控运动源时「每秒入站包数」量的是内容动静，不是设备能力。
     更早就还踩过第三个坑 —— `input swipe` 不带 `-d <displayId>` 会打到手机主屏，镜像画面根本没动。
3. 按 §4.0 重测（唯一会话 + 打开系统设置列表 + 来回匀速滑动 + 按秒统计入站包），三档实测：
   `1200x2400`(2.9MP) / `1600x3200`(5.1MP) / `2400x4800`(11.5MP) **稳态都是 60fps**，码率分别是
   ~5 / ~5.2 / ~27Mbps（最后一档吃满并越过设定的 24M 上限）。同尺寸把码率上限从 24M 压到 8M，
   帧率仍是 60（实测吞吐 21.0 → 13.6Mbps）。
4. **所以"像素多 → 掉帧"不成立，"卡"更可能出在 Wi-Fi 带宽被大突发打满**。落地改动：
   - 删掉建在坏数据上的 `MAX_DISPLAY_PIXELS` 面积预算，改成**画质档位**（compat 1.5 / native 2 /
     sharp 3，默认 sharp 保持老观感），设置面板可直接换档；`computeDisplayMetrics` 按档位算倍率。
   - 遮罩收尾改成**等关键帧**（`createReflowGate`：下发过 resize 之后要凑齐 configuration + 关键帧
     这一对，时间到了但没等到就再延 150ms，总时长仍被 3s 上限卡住）。
5. 未解的代价与下一步：scrcpy 的 `resizeDisplay` 不带 dpi，dpi 在建显示时定死 → **档位只在开会话时
   生效**（中途换档会造成 1dp ≠ 1 CSS px），所以 `displayFor()` 固定读会话建立时那份 config。
   AndroMeld 的 resize 命令带 dpi（三个 int w/h/dpi），我们要跟就得扩自己的协议 —— 那才能真正做到
   "拖窗口任意大也不掉清晰度/不漂移"。

### G1 切片：Mac 键盘输入法（2026-10-11 开工，`[~]` 进行中）


用户点单「把竞品的键盘功能抄过来」，并选定 **b2 形状**（输入法自己当客户端连 `adb forward` 的本地 socket，**不新增设备端常驻进程**；协议形状仍照竞品的能力位信封）。待办口径在 `TODO.md` §6.2 G1。

**为什么非要做输入法**（三条实测，别再往上游找现成出口）：

- `controller.injectText("中文abc123测试")` 在 Mi 10 上**只落地 `abc123`**，中文整段被吞 —— 而且**与设备上装的是哪个输入法无关**（两组单变量：竞品输入法激活、搜狗输入法激活，结果逐字相同）。上游那条消息里根本没有 `escape_non_ascii` 那个字段（`@yume-chan/scrcpy` 的 `ScrcpyInjectTextControlMessage` = `type u8 + text string(u32)`），非 ASCII 走不通是设计如此。
- `adb shell input text '中文abc'` 在 MIUI 14 直接 `NullPointerException @ InputShellCommand.sendText`；`cmd clipboard set-text` 回 `No shell command implementation`。⇒ 平台 shell 那条也不行。
- **但 `setClipboard` + `KEYCODE_PASTE(279)` 能整串送中文**（实测搜索框落地 `剪贴板中文abc123测试`，全程只走 scrcpy 控制消息）。这一条是 Slice 5 文本剪贴板同步的地基，**不是**键盘输入的替代方案（它每次覆盖手机剪贴板，与同步功能互斥）。

**竞品的实现地图**（照抄形状的来源，全部取自它的包体与设备日志）：胶囊是**手机上它自己的输入法**画的（`com.catchingnow.andfiles.helper/.MirrorInputMethodService`，APK 资源 `mirror_ime_status_title`="AndroMeld" 且所有语言都不翻译、`mirror_ime_action_close`="关闭输入法"、`mirror_ime_subtype`="屏幕镜像"），Mac 端只做 `ime set` + 记原输入法 + 还原；⚠️ **它记原输入法的存根实测是 `/data/local/tmp/anddrive-mirror-ime-state-user-0.json`**（JSON：`originalInputMethodId` + `activeSessionTokens` / `enabledSessionTokens` / `pendingRestoreOriginalInputMethod` / `pendingDisableMirrorInputMethod` / `lastUpdatedAtMs`，10-11 晚在设备上直接读到），早先记的 `anddrive-mirror-ime-original.txt` 在设备上**不存在**，以实测的 `.json` 为准；Mac 侧文本走 `NSTextInputClient`（`setMarkedText` 收候选、`insertText:` 才提交）。它设备侧日志暴露的状态形状 = `sessions=[<uuid>{display=0,user=0,alive=true,text=true,clipboard=true}]` + `hasBridge/dispatch/selected` ⇒ 我们的信封按这几个字段定。⚠️ 它用 binder 的前提是设备上本来就有常驻 `MirrorServerMain`（兼 WebRTC 信令），我们没有那个前提 ⇒ 走 b2。

**切换与夺回（10-11 实测，Slice 2 的地基）**：

- `ime enable` + `ime set` 都合法，但 **`ime set` 那句 `selected for user #0` 不可信** —— 实测它报成功后 `settings get secure default_input_method` 仍是别人的。
- **直写 `settings put secure default_input_method <我们的>` 有效且守得住**：连着 4 次写入、每次 1.2s 后回读都是我们的；静置 6s、以及重新聚焦搜索框之后都还是我们的 —— **同场 AndroMeld 正在镜像这台手机**（它的输入法此前会秒级夺回）。⇒ 自动切换不需要用户点头，写这一条就够；但要配「写完回读校验 + 被抢走时重断言 / 或给反馈」，别只看命令返回值。
- ⚠️ 两个镜像 app 同时跑夺回循环会**互相乒乓**。所以我们这边要有「让出（parked）」语义：用户按胶囊上的 ×、或在系统里手动切走，就**不再夺回**（竞品的 × 也正是这个意思，它日志里那句 `X is now a transient device-side yield`）。

**Slice 1 已验收**（2026-10-11）：helper **1.6 / versionCode 7**（`resources/helper-app.apk` 已随构建回填），装 Mi 10 后 `ime list -a -s` 有我们那条，切过去后 `dumpsys input_method` 报 `mCurId=com.anddrive.helper/.MirrorInputMethodService mBoundToMethod=true`，手机右下角画出我们的胶囊（键盘图标 + `AndDrive` + ×，形状照竞品），按 × → `mInputShown=false` 胶囊消失。**测完已把用户手机还原回他原来的输入法**。构建配方（本机 PATH 里没有 java）：`JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home" ANDROID_HOME=~/Library/Android/sdk bash scripts/build-helper.sh`。

**Slice 2 已验收**（2026-10-11，同一晚）：归属状态机在 `electron/mirror/macKeyboard.js`（**不 import adb**，设备读写全由 `session.js` 注入），入口是长条上新加的那颗 `lucide:keyboard`（在「关屏使用」下面；原本在 `tools` 上面，那颗 2026-10-17 已删），IPC 走 `mirror:macKeyboard`（`on` / `off` / `state`），状态回推走 `mirror:macKeyboardState`。

- **归属是设备级的**：一台手机一份管理器（`macKeyboards` 按 serial 存），同一设备的第二个窗口复用同一份、不重复夺回；**最后一个镜像窗口关掉时自动还原**（`stopMirrorSession` → `releaseMacKeyboard`）。
- 用户原输入法记两份：Mac 内存 + 设备侧 `/data/local/tmp/anddrive-mac-keyboard-original.txt`（Mac 被强杀后下次开启从设备那份捡回原值；捡不到就报 `unavailable` 并**不开** —— 不能把用户键盘永久留在我们手里）。设备回读的值要拼进 `echo > 文件`，所以过一道 `isSafeImeId` 卡死字符集。
- 三条反馈文案照竞品 `mirror.ime.feedback.*`（`switched_away` / `unavailable`），走既有的 `showNotice`。
- 真机端到端（Mi 10，同场 AndroMeld 仍在镜像）：点开关 → 变成我们的、stash 是原值；**手动 `settings put` 抢走 → 3.5s 内我们的循环自己抢回来**；再点一次 → 还原成开启前那一格、stash 清空。
- ⚠️ 修掉一个自己造的 bug：**停手（防乒乓上限）之后再点「开」是空转** —— `enable()` 在 `running` 时直接 return，额度再也不装满，用户表现为"被抢走之后怎么点都回不来"。现在 `enable()` 在已运行时重置 `attempts` 并立刻对账一次（判据在 `tests/electron/macKeyboard.test.js`）。上限本身留着：两家无限互写不是解决问题。
- ⚠️ 页面把「用户想要的」与「实际归属」分成两个 ref（`macKeyboardWanted` / `macKeyboard`）：合成一个之后，被抢走（`switched_away`）时再点一次会变成"重试"而不是"关掉这一格"，用户点两下都关不掉。
- **× 的「让出（parked）」已接**（见下面 Slice 3）。

**Slice 3 已验收**（2026-10-11）：通道 = 设备侧输入法监听**抽象** socket（`android.net.LocalServerSocket("anddrive-mac-keyboard")`），桌面侧 `adb.createSocket('localabstract:anddrive-mac-keyboard')` 连过去 —— 与 scrcpy 自己那条 `localabstract:scrcpy_<scid>` 同机制，**不需要 `forward`、两端都不开 TCP 端口**（这就是 b2；竞品用 binder 是因为它设备上本来就有常驻 `MirrorServerMain`）。线格式一行一条 JSON：Mac→设备 `hello{token}` / `commit{text}` / `ping`；设备→Mac `hello{proto,caps}` / `yield` / `pong`。三个文件：`helper-app/.../MirrorBridge.java`、`src/mirror/macBridge.js`、`src/mirror/macTextSink.js`。

- ⚠️ **抽象 socket 在设备上任何 app 都连得上**（没有文件权限位、Java 侧拿不到对端 uid）⇒ 连上第一句必须对上 token，值走 `Settings.Global.anddrive_mac_keyboard_token`（桌面端每次开启换一个；输入法读它不需要权限）。真机验过：假 token 连上即被断，输入框一个字没进。
- ⚠️ **半开连接是真实存在的**：设备侧早就关了，桌面侧 `read()` 永不返回、`writer` 还在 ⇒ `commit` 与 `yield` 一起静默消失（10-11 第一次"× 没反应"就是这个）。解法 = 保活：每 4s 一条 `ping`，任何来自设备的话都刷新 `lastPongAt`，超过 9s 没回话就主动 `socket.close()` 让重连循环重来。
- ⚠️ **桥必须是进程内单例**：输入法服务会被系统反复重建，每建一个实例就各起一条监听线程的话，先起来那个占着 socket 并持有连接、后起来那个 `bind` 失败且 `out` 永远是 null —— `notifyYield` 读新实例、ping/pong 跑在旧实例上，× 就"发了但没人收到"。现在 `MirrorBridge.get(context)` 单例 + `setSink/clearSink`（服务实例只换落点，**`onDestroy` 不关桥**，关了会把 Mac 正在用的连接一起掐掉）。日志里带实例 id，一眼看得出是不是又冒出第二个。
- 归属状态多了一格 `parked`（用户在手机上按了 ×）。⚠️ **× 必须把用户的原输入法真的写回去**：第一版只做「不再抢、不再送字、归属不动」，当场被打回 —— 我们这条输入法**没有键**，占着归属不还原就等于手机上打不出任何字（用户原话「关不掉 mac 打字了，调不出来手机输入法」；竞品的 × 也是还原，它日志里那句 `restoreOriginalInputMethodIfNeeded`）。现在 `park()` = 写回原值 + 清 stash + 撤夺回定时器；桌面那颗再点一下 = 重新接管（`enable()` 的 running 分支会补回 stash 与定时器），不是「关掉」。真机验过：接管（stash=搜狗）→ 按 × → `default_input_method` 回搜狗、stash 清空 → 再点搜索框，搜狗键盘正常弹出 ✓。
- 真机端到端（Mi 10，helper 1.7/8）：`client authorized` → `notifyYield, connected=true` → 主进程 `[mackbd] parked` → 页面 tooltip 变「已在手机上关闭 Mac 键盘输入」；parked 期间手动把输入法改成百度的，6s 后**没被抢回** ✓；点一下恢复（那颗重新变亮）；再点一下关掉 → `default_input_method` 还原成用户原来那条、token 与 stash 都清空 ✓。
- ⚠️ 排查这类"跨三层的状态没动"的问题，别猜：一次把三层都插临时日志（渲染层没有控制台出口就 `appendFileSync('/tmp/...')`，见记忆 `mirror-device-probing`），一轮就定位到是哪一段断的。本轮三处日志各命中一个根因（半开 / 多实例 / 下面那条）。
- ⚠️ 顺带一个低级但阴间的 bug：主进程推的负载从「字符串」改成「对象」时，`watchMacKeyboardState` 里那句 `String(state ?? "off")` 没跟着改 ⇒ 页面收到 `"[object Object]"`，一律读成 `off`，表现成"× 按了没反应、状态推不上来"。**改 IPC 负载形状必须同时改订阅端**（这条在 `direct-session.js` 的注释里也写了）。
- 还没做：Mac 侧中文候选（Slice 4 的代码与单测已就位，缺真人打一次拼音）；图片/文件剪贴板（Slice 5，走同一条桥的其它 op）。

**Slice 4 已验（2026-10-11）+ 一个"关不掉"的真 bug**：

- 中文这条通了，判据是**真键盘 + 临时探针**：`focus: active=true`（收字字段确实拿到焦点）→ 敲 `abc7` 全程 `input … composing=true` 一条都不送 → 提交候选（空格/回车）→ `compositionend data="abc7"` → 桥 → 手机搜索框出现 `abc7`。⚠️ **用户"打不了汉字"的第一层原因不是链路断**：Mac 处在拼音输入法时，字母全进合成态，**必须提交候选**才会发出去 —— 排查这类反馈先确认他提没提交。
- **合成态也同步到手机**（用户 10-11：「竞品打字比我们的好看，它会将输入法文字显示在光标后」）：Mac 每次 `compositionupdate` 把**当前整串拼音**经桥送 `{op:'compose',text}` → 输入法 `InputConnection.setComposingText()` ⇒ 手机上出现带下划线的合成文字，提交时 `commitText` 直接替换它。真机验过：敲 `shd` 不提交 → 手机搜索框显示带下划线的 `sh d`；按空格选定 → 变成「手动」 ✓。协议上 compose 是高频的（每键一条），**不回 ack**（下一条就来覆盖，丢了无所谓）；空串走 `finishComposingText()`，桥断了也不会把半截拼音留在人家输入框里。
  - ⚠️ **10-11 晚这条被改掉了**：合成串改成**只在 Mac 上画**（见 Slice 4d），**不再送手机** —— 用户拿截图说「不对」，指的正是同一串在手机上（下划线那段）与 Mac 胶囊里**各显示一遍**。竞品也不在手机上显示拼音。桥的 `{op:'compose'}` 与设备侧 `setComposingText` **都还在**（是桥的能力，不是死代码），要恢复就把它接回 `App.vue` 的 `compose` 里（见 `direct-session.js` 上那条注释）。
  - 同一轮还修了一个隐患：`onCompositionEnd` 现在**一定**发一次空串。原先只有 `emit()` 那条路，而它对空串提前 `return` ⇒ **Esc 取消合成时没人通知**，Mac 胶囊会一直挂着。
- ⚠️ **候选词表拿不到，但候选窗不用我们做**：macOS 不把第三方输入法的候选词表暴露给应用（`NSTextInputClient` 只有 marked text，没有 candidates）。⚠️ **旧结论更正（10-11 晚）**：这里原先写的是"截图里那排「1 史蒂夫舒服 2 啥的方式」是**手机自己的输入法**在合成（外接键盘模式），要那个观感只能走 UHID" —— 那个推断**不成立**："macOS 不给词表" 推不出 "候选条不是 macOS 画的"；**系统候选窗本来就是 macOS 自己画的，应用根本不需要知道词表**。复核（用户确认那张截图取自**竞品的 Mac 窗口**）：候选条就是 **macOS 的系统候选窗**，按我们交给它的 caret 矩形往下摆 —— 这一块**我们本来就有**，4c 做的是把位置定对。真要"手机自己出候选"那条路（UHID + Mac 切英文模式）仍然存在，但它会换掉整条输入链路、与我们的 helper 输入法互斥，**不是**拿到候选条的前提。
- 补了 ack/nack：手机上没有聚焦的输入框时，提交以前是**静默丢**（发了字什么都没发生也没人说），现在设备回 `{op:'ack'}` / `{op:'nack',reason:'no-editor'}`，画面给一句「手机上没有正在输入的输入框」。⚠️ nack 那条**只有代码与链路，真人演示没做出来**（adb 侧焦点控制不稳，测出来的一次是"字进了别处"）。
- ⚠️ 中途出现的 `abc7abc7` 双份是**探针自己造的**（模板字符串里 `committed=${commit(text)}` 把真正的 commit 又调了一遍）。**临时探针不许有副作用**，这条记下来免得再犯。
- ⚠️ **「关闭 mac 打字失效」的真因 = 归属只活在内存里**：dev 实例重启（或进程被强杀）后主进程没有 owner，而设备上还是我们的输入法 ⇒ 页面查到 `off`、按钮是暗的；点一下走 `enable()`，又因为 stash 已被上一任清掉、认不出原值 ⇒ 回 `unavailable`，**谁也关不掉，手机还没有键盘**。解法 = `adopt()`：`state` 那一次查询顺带认领残留（原值优先取设备侧 stash，stash 没了从 `ime list -s` 里挑第一条不是我们的输入法兜底，并把原值补回 stash），认领后那颗是亮的、点一下即还原。一个别的输入法都没有时**不认领**（不装懂）。真机复现验过：把设备写成我们的 + 删掉 stash → 重启 dev → 页面一开那颗就是「Mac 键盘输入中」、stash 被补成兜底值 → 点一下关掉、输入法还原、token 与 stash 都清 ✓。
- ⚠️ **「输入中感觉会多个空格」= 选候选的那个空格被送了两遍**（10-11 用户报）。中文输入法用**空格选候选**时，macOS 吃掉空格并提交候选词（走我们桥的 `commitText`），**同一个空格还照旧冒到 `window` 的 `keydown` 上** —— 而 `' '` 就在 `KEYBOARD_KEYS` 里（`shared/keys.js`），`onKeyDown` 在 `keyCode !== undefined` 时**提前 `return`**，那句"Mac 键盘在收字就别再发一遍"的 `captureText()` 闸在后面的可打印字符分支里，**根本轮不到空格**。设备端我们的输入法**不拦按键**（`MirrorInputMethodService` 没实现 `onKeyDown`），所以那条 `KEYCODE_SPACE` 被编辑器当成真的空格插了进去 ⇒ 手机上多一个空格。**回车选候选同理**（会多一个换行），只是没人报。
  - **改法**：按键归属抽成纯函数 `src/mirror/keyRouting.js` 的 `routeKeyDown()` / `isImeKey()`，**"输入法正在消化这个键"（`event.isComposing || keyCode === 229`）这条判据排到查 `KEYBOARD_KEYS` 之前**，命中的键一个都不转发（候选词本身走 `compositionend` 那条文本路，不靠这个键）。`useMirrorInput.js` 改成按 `routeKeyDown` 的返回值分派，并加了 `forwardedKeys` 集合 —— `keyup` 只补发真的发过 `down` 的键，免得被吞掉的键再冒出一个无主的 up。判据在 `tests/mirror/keyRouting.test.js`（14 条，含"合成态的空格/回车/退格都不转发"与"不在合成态的空格照旧走按键"）。
  - ⚠️ **教训**：同一个"谁负责这个键"的问题上有**两条判据叠着**（输入法有没有吃掉、可打印字符归谁），写成一行行 `if` 时极易把一条漏在提前 `return` 后面。**判据叠两层就抽成纯函数并补单测**，别靠读代码确认。

**Slice 4d：拼音胶囊 —— 把 marked text 画在 Mac 上（2026-10-11，照竞品补的）**

用户 10-11 拿竞品截图点单：「**可以做成竟品的样子吗**」。图里是「白底圆角胶囊（下划线拼音 + 光标）」+ 下面一排候选。

- **先拆图，别整块照抄**：那是**两件东西叠着**。
  - **候选条 = macOS 的系统候选窗**，不是竞品画的，也不是我们能自绘的（词表拿不到，见上一条的更正）。它按 caret 矩形的下沿往下摆 ⇒ **我们本来就有**。
  - **胶囊 = 竞品自己画的**。判据取自竞品 Mac 二进制：它实现了完整的 `NSTextInputClient`（`setMarkedText:selectedRange:replacementRange:` / `hasMarkedText` / `markedTextStorage` / `unmarkText` / `validAttributesForMarkedText`）并带一个 **`inlineInputOverlayView`**。**macOS 不代画 marked text** —— 宿主收到 `setMarkedText:` 之后自己负责呈现，所以这块必须应用自己画。
  - 顺手排掉一个误判：那个橙色块**不是**竞品的品牌标记（竞品图标是绿白，`AppIcon.icns` 导出比对过），它是 Mac 输入法自己那套预编辑窗的一部分。
- **我们的缺口正好是胶囊**：收字字段 1×1 全透明、`font-size:1px`，Chromium 把合成串画在里面等于看不见；拼音又被我们送去手机（`setComposingText`），所以 Mac 上什么都不显示。
- **落地**：新增纯模块 `src/mirror/macTextCapsule.js`（`macTextCapsule()` 判据 + `capsuleBox()` 几何，判据在 `tests/mirror/macTextCapsule.test.js`）；`App.vue` 里加 `.mirror-mactext-capsule` 覆盖层，位置由 `capsuleBox()` 给 —— ⚠️ 初版是**横向贴锚点、纵向以那一行为中心**（`translateY(-50%)`），**第三轮已改成"顶边贴正文行下沿、高 1.3 个行高"**（见下）。
- **判据三条叠着**（任一条不成立都不画）：归属是我们的 + 收字字段**真的拿到焦点** + 正在合成。画错的表现是"用户没在打字，画面上却挂着一个胶囊"。
- ⚠️ 胶囊**只是显示器**：不接指针、不参与输入、不进无障碍树；锚点仍由收字字段决定。
- ⚠️ 它是**产品的一部分**（不像探针那样藏在 dev 开关后面）—— 但只在**合成期间**出现，纯 ASCII 直接落字时没有它。
- **第二轮（同日，用户拿我们自己那版截图说「不对」）**：拼音**显示了两次** —— 手机上那一行已经用下划线画了（`setComposingText` 送过去的），胶囊里又一遍。**修法 = 照竞品：合成串只画在 Mac 上，不送手机。**
  - `App.vue` 的 `compose` 回调**只** `noteMacTextComposing(text)`，不再 `composeViaMacKeyboard(text)`；`macTextSink.onCompositionEnd` 现在一定补发一次空串（理由见上）。
  - ⚠️ **教训**：用户说「输入法文字显示在光标后」时，我们当成了"送手机、让手机画"。**他说的是 Mac 上的胶囊。** 竞品那张图里手机上根本没有拼音 —— 当时就该从图上读出这一点，而不是从字面推。
  - 顺带量到的两处差异（用户**没**要求改，先记着）：竞品的胶囊浮在那一行的**下方**、高约 **2 倍行高**；我们的骑在行上、1 倍行高。竞品那套看起来是把**胶囊自己的矩形**当 caret 矩形交给 macOS，所以候选窗正好落在胶囊下面（「行 → 胶囊 → 候选条」）。要跟就得动交给 macOS 的矩形，与 4c 定准的锚点有取舍，**没动**。
- **第三轮（同日，用户贴竞品图说「对比一下，还是有差距」）**：上一条那两处差异就是差距本体，**已改**。这一轮先把两张图逐像素量了一遍（脚本临时写的，用 Pillow 找蓝/白/深色像素的包围盒），把"看着不一样"变成数字：

  | 量到的元素 | 竞品（560×248） | 我们（816×242，改前） |
  |---|---|---|
  | 正文行墨迹（中文） | y[52,79]，高 **28** | y[71,102]，高 **32** |
  | 拼音胶囊 | y[90,146]，高 **56**；**顶边贴正文行下沿**（90 > 79） | y[69,111]，高 **42**；**骑在正文行上**（中心 90 ≈ 行心 86） |
  | 胶囊高 / 正文墨高 | **2.0×** | 1.3× |
  | 系统候选条 | y[154,201]；**顶边贴胶囊下沿**（154 vs 146） | y[128,175]；顶边贴**正文行**下沿 |

  - **差距是结构性的**：竞品是「正文行 → 胶囊 → 候选条」**三层**；我们是「正文行（胶囊骑在上面）→ 候选条」**两层** —— 胶囊没有自己的那一层。
  - **改法**：把**交给 macOS 的 caret 矩形**从「正文行那一格」换成**胶囊那一格**。新增 `capsuleRect()`（`src/mirror/macTextCapsule.js`）：横向贴锚点不变，纵向 `top + height`（顶边贴正文行下沿），高度 `× CAPSULE_HEIGHT_RATIO = 1.3`；`macTextAnchorStyle` 改用这个矩形 ⇒ 系统候选条自然落在胶囊**下面**。胶囊字号比例 `CAPSULE_FONT_RATIO = 0.48`（换算回行高仍是 0.62，与旧版一致 —— **拼音本身没变大，变大的是胶囊壳**），并去掉 `.mirror-mactext-capsule` 的 `translateY(-50%)`。
  - **取舍**：caret 矩形不再落在手机光标那一行，而是下移一格。这个矩形的**唯一用途**就是给 macOS 摆候选条，所以 4c 定准的锚点（横向 x、以及"从手机光标推出来"这件事）**完全不受影响**；代价是矩形不再与手机上闪烁的竖线重合，dev 探针的判据跟着改成"与胶囊重合"。
  - 两个常量都按上表反推：胶囊高 56 / 行高（墨高 28 ⇒ em≈32 ⇒ 行高≈43）≈ **1.3**；拼音字高 20 ⇒ em≈27 / 胶囊高 56 ≈ **0.48**。
  - 横向那半边**没动**：竞品胶囊左边贴着正文行的 caret x（259 vs 正文末 256），与我们一致。竞品候选条比胶囊再往右 13px（272 vs 259），那是 macOS 自己的偏移，不归我们管。
    - ⚠️ **更正（第四轮量得更细）**：那 13px 里**大部分是候选窗自己的内缩** —— 蓝色选中块离窗沿还有一圈，两者的**外框左缘**只差几个像素（胶囊 259 / 候选窗外沿 ≈266）。不是 macOS 把胶囊和候选条错开，别按那条改。
- **第四轮（同日，用户：「上个功能不要了，我已恢复。拼音框不要无限长，固定宽度，而且不要超出屏幕」）**：胶囊从"随合成串变长"改成**固定宽度 + 夹在画面内**。
  - **先把"固定宽度"这个取值量出来**（复用同一批竞品图，Pillow 逐行扫边框 + 深色墨迹包围盒）：胶囊外框 x[259,450] 宽 **192**、高 **56** ⇒ 宽/高 **≈3.43**。两张图（06-16 / 06-29，同一段 `s d f s d f`）量出来**完全一致**（墨迹宽 108、右边距 60）。
  - ⚠️ **判据是它不裹文字**：拼音墨迹只占 108，**左边距 24、右边距 60** —— 左右不对称，右边多出来的约 36px 是**预留**。这是"固定宽度、文字靠左"的形状，不是"按文字收紧"。所以直接拿 3.43 当我们的常量是站得住的。
  - **改法**：`CAPSULE_WIDTH_RATIO = 3.4`（新增）；`capsuleRect()` 多返回 `width`（只由高度决定，与合成串无关），并按第二个入参 `screenWidth` 把 `left` 夹进画面（`0 ≤ left ≤ screenWidth − width`）。画面宽未知（缺省 / 0 / 非有限数）**不夹** —— 宁可按真实锚点摆。
  - ⚠️ **夹的是同一个矩形**：`macTextAnchorStyle`（= 交给 macOS 的 caret 矩形 = 字段位置）与胶囊样式都出自 `capsuleRect()`，所以**字段与胶囊一起夹**，"两层同源"这条不变量守住了。只夹胶囊、不夹字段的话，两层会在同一屏里错开 —— 那正是前几轮一直在修的现象。**代价**：靠近画面右缘打字时矩形整体左移，候选窗跟着左移，与手机光标错开**最多一个胶囊宽**。
  - `App.vue`：新增 `macTextScreenWidth`，与 `macTextAnchorCss` **同一个出处** —— `syncMacTextAnchor()` 里那次 `getBoundingClientRect()` 只量一次、两个用途（换算坐标 + 夹取宽度），不会出现"位置是新的、宽度是旧的"。
  - CSS：`.mirror-mactext-capsule` 由 `inline-flex` 改 `flex`（宽度定死，内容不许再撑开）+ `overflow: hidden`；文字段 `flex: 0 1 auto; min-width: 0; direction: rtl` —— 装不下时**从头部裁**（`direction: rtl` 让 LTR 文本在盒内右对齐、溢出裁在左边，拼音是纯 LTR 强字符不会触发双向重排），保住靠近光标的尾部；光标段 `flex: none`，合成串再长它也留在胶囊内。
  - `capsuleBox()` 的输出统一过一遍两位小数：`26 × 3.4` 在浮点里是 `88.39999999999999`，不收敛就会绑成 `width: 88.39999999999999px`。
  - ⚠️ **未真机验证**：固定宽度与夹取的观感（尤其是短拼音时右侧的留白）还没在真机上打过字。
  - **单测**：`tests/mirror/macTextCapsule.test.js` 11 → 16 条（新增固定宽度只由高度决定、右缘夹取、画面比胶囊窄/锚点在画面外贴 0、画面宽未知不夹；`capsuleBox` 加 `width` 与夹取同源两条）。

**Slice 4b：候选窗锚点（2026-10-11，真机两轮，机制成立但不精确）**

用户 10-11 反馈：「竞品的候选词就在光标下边，我们飘在别处」。

- **根因**：macOS 摆放输入法候选窗**只认宿主交给它的 caret 矩形**。原生应用（竞品）自己实现 `NSTextInputClient`，`firstRectForCharacterRange:actualRange:` 返回**手机光标换算到屏幕**的矩形，所以候选窗贴着手机光标。Electron 里这条方法**改不了** —— Chromium 拿**聚焦元素的 DOM caret 矩形**充当它。我们的收字字段原来靠 grid 同格叠、**没有任何 `left/top`**，它的 caret 就落在画面左上角 ⇒ 候选窗跟着跑偏。**元素没定位，候选窗就没锚点。**
- ⚠️ 这条与 Slice 4 那条「读不到第三方输入法候选词表」**无关**，别混：候选窗本来就是 macOS 画的、词表本来就来自 Mac 输入法，我们缺的不是词表，是锚点。那条结论只对「把候选词画进手机画面」成立。
- **改法（Electron 内可行）**：收字字段改 `position: absolute`（`.mirror-screen` 补 `position: relative` 当定位祖先），`left/top` 绑到**用户点画面那个点**的显示位置 —— 点哪儿，手机光标就在哪儿，候选窗就贴哪儿。`.mirror-frame` 上原来的 `focusMacText()` 保留，取点挂在 `.mirror-screen` 的 `pointerdown`（它先于冒泡到 frame 的聚焦跑）。
- 两个方向的换算抽成 `src/mirror/macTextAnchor.js` 的 `clientToDevice` / `deviceToScreen`（纯函数，判据在 `tests/mirror/macTextAnchor.test.js`）：量的是与 `useMirrorInput.videoCoords()` **同一块 canvas 显示矩形**，两者互为逆变换，letterbox 的黑边被同一套比例排除；点到黑边上时夹进 `[0, size]`，不把候选窗甩出画面。
- ⚠️ 换算的退化输入（尺寸未知 / 矩形为零）一律返回 `null`，**不许兜底成 0** —— 那就是把候选窗锚回左上角，正是这次要修的现象。锚点缺失时由页面兜底到画面正中。
- 锚点存**设备坐标**、显示位置每次现算 ⇒ 窗口缩放与黑边比例变化自动跟上（`ResizeObserver` 里补一次 `syncMacTextAnchor()`），不用另存一份记忆。
- ⚠️ 收字字段**不能用 `display:none` / `visibility:hidden` / 零尺寸**收掉：那样 DOM caret 矩形不存在，候选窗会退回窗口左上角。1×1 + 全透明 + `pointer-events: none` 是它的正确形状。
- ⚠️ 挪位置只能用 `left/top`，**不能重挂 DOM**（重挂会 blur，输入法当场断）。
- **真机第一轮（2026-10-11 下午，用户口述）**：**候选窗位置确实变了** ⇒ 「把收字字段挪过去」这条机制成立，Electron 里 Chromium 用 DOM caret 矩形充当 `firstRectForCharacterRange` 也成立。但**「不是特别精确」**。
- **真机第二轮**：用户点明「红点跟着鼠标点击走，候选窗在红点下方 —— 我要的是**在光标下方**」。⇒ 红点（= 我们交给 macOS 的 caret 点）与手机上真实的闪烁光标**不是同一个东西**，锚点必须跟光标走，不能跟鼠标走。
- ⚠️ **「设备侧拿不到光标的像素位置」这个结论是错的，Slice 4c 已推翻**（见下）。第一轮据 `dumpsys input_method` 的 `mCursorRect=Rect(0, 0 - 0, 0)`（WebView 编辑器 `com.miui.notes` 的 `RichEditorWebView` 与原生 `miuix.androidbasewidget.widget.ClearableEditText` 各测一次都恒为 0）断定"此路不通"，把 `CursorAnchorInfo` 记成"精确解作废"。**真相是：不主动要就不下发。** 留这两行是为了记住这个坑 —— 静态观测"没看到值"不等于"拿不到值"，尤其在它本来就有"需先订阅"语义的时候。（但要读全：4c 真机验下来还有第二个坑 —— **回调会来、坐标却要先过 `getMatrix()`** 才是屏幕坐标；"能拿到值"与"值直接能用"是两件事。见下。）
  - 同批被排除的还有 `uiautomator dump`：对 WebView **只给一个整块矩形**（`class="android.webkit.WebView"`，内部节点 `NAF="true"` 无子节点）；原生 `ClearableEditText` 能给节点矩形，但**给不了光标在文本里的像素位置**。这条结论**仍然成立**，只是它不再重要 —— 有了 4c 那条，不再需要从控件树里挖。
- **落地的形状（4b，自攒锚点 —— 现在是 4c 的退路）**：
  - **位置** = `点画面定基准` + `按我们送出去的文本往前推`。推进宽度 = 宽字符 1 em / 其余 0.55 em（`estimateAdvancePx`），em 由设备密度换算（`wm density` → `scaleDisplayDpi` → 1sp = dpi/160 px，正文按 16sp）。**宽字符估得准**（方块字），拉丁有 ±10%；估小了候选窗落在光标后面，估大了超前。合成串（拼音）也计入推进宽度（它顶替光标），退格往回退一个字。
  - **高度** = **一个行高**（`LINE_HEIGHT_RATIO = 1.35`），且矩形**以锚点为中心**。用户第一轮的观察"候选窗在红点下方"正好证明 macOS 是**按 caret 矩形的底边**摆放的 —— 所以给 1px 高的矩形，窗口就压在文字行上；给一个行高、底边落在文字行底，它才落在**文字行下方**。实现上靠 `font-size`/`line-height` 撑高 DOM caret（不给高度的话 Chromium 报的还是那条 1px 的线）。
- **dev 探针改了形状**：从"红圈"改成**交给 macOS 的那个 caret 矩形本身**（1px 宽 × 一个行高）。判据三条：与手机竖线重合 ⇒ 位置对；候选窗仍压在文字行上 ⇒ 高度不对；打字后落在光标后面 ⇒ 推进宽度估小了。
  - ⚠️ **它默认不画**（10-11 用户：「**我不要自定义光标，输入选择框位置对就行**」），且**2026-10-17 第十轮起这个探针元素整个删掉**了（它原本只在 dev 且调试面板打开时才渲染）。**镜像里没有任何自定义光标** —— 收字字段 `.mirror-mactext` 带 `caret-color: transparent`，它自己的 DOM 光标不可见。候选窗是 **macOS 画的**，它只认我们交出去的 caret 矩形，跟任何诊断件都没关系。要再验锚点就临时加回一个同样形状的 div（1px 宽 × 一个行高），别再挂回 dev 面板。
- **4b 的自攒锚点缺陷**：手机应用自己改文本（自动纠错、联想补全、选中替换）时账会错位，没有纠偏手段 —— 只能靠用户重新点一下画面定基准。这正是要上 4c 的动因。

**Slice 4c：抄竞品的 `CursorAnchorInfo`（2026-10-11，已真机验证可用 —— 关键在 `getMatrix()`）**

用户 10-11 追问：「andromeld 怎么做的？能不能抄」。拆了竞品 Mac 二进制与设备 APK，照抄、真机验完、并修掉了一个自己踩进去的坑。**结论：能抄，链路通，补上 `getMatrix()` 之后坐标正确，已启用。**

- **竞品怎么做的（拆包所见）**：
  - Mac 端是**原生 AppKit**（无 Electron Framework），自带 `adb` 与 `andromeld-mcp-server`，含 `WebRTC.framework`。二进制里能搜到 `caretRect` / `caretWidth` / `caretSpacing` / `currentCaretX` / `currentCaretHeight` / `currentCaretOriginY` / `leadingText` / `currentSelectionLocation` 这一组字段，以及 `NSTextInputClient` / `firstRectForCharacterRange:actualRange:` / `setMarkedText:selectedRange:replacementRange:`（是 Swift 应用，类名被 name-mangling，但这几个 ObjC 选择器名原样保留）。
  - 设备端 APK 里有 `MirrorInputMethodService` / `MirrorImeServerBridge` / `MirrorImeBridgeBinderParcel` / `Shizuku`，以及 `requestCursorUpdates` 与 `getInsertionMarkerHorizontal/Top/Bottom`。
  - ⚠️ **一处推断要标清楚**：把 Mac 端那组 `caret*` 字段与设备端那几个 API 连起来看，"竞品用 `CursorAnchorInfo` 定位候选窗"是**推断**，不是实证 —— dex 里出现这两个符号也可能来自它捆绑的某个库。它 Mac 端那组字段名（`caretSpacing` / `leadingText` / `leadingTextStartX`）反而更像**自攒**的账（与 4b 同思路）。别再把这句当定论引用。
- **机制**：`InputConnection.requestCursorUpdates(int)`（API 21+）**主动订阅**，编辑器随后把 `CursorAnchorInfo` 推进 `InputMethodService.onUpdateCursorAnchorInfo()`。常量：`CURSOR_UPDATE_IMMEDIATE = 1`、`CURSOR_UPDATE_MONITOR = 2`（后者持续跟随，选它）。已核对 android-36 SDK，两处 API 都在。
- ⚠️⚠️ **必须再补一步 `getMatrix()`**（这条是本次最大的坑，单独列出来）：
  - `getInsertionMarkerHorizontal/Top/Bottom`（以及 `Baseline`、`getCharacterBounds`）报的是**编辑器本地坐标**，官方文档逐字写着"在本地坐标中返回……将在屏幕上呈现时使用 `getMatrix()` 进行转换"。
  - 但 `CursorAnchorInfo` 的**类摘要**写的是"此类将文本插入点和组合字符串的位置封装在**屏幕坐标**中"—— 那句话说的是**过矩阵之后**的结果。只看摘要就会以为拿到的已经是屏幕坐标。
  - 正确做法：`float[] pts = {x, top, x, bottom}; info.getMatrix().mapPoints(pts);` —— 变换后才是屏幕坐标。
  - 漏掉这一步的后果：拿到的是控件局部坐标（个位数），锚到画面原点附近，**比不采信更差**。
- **落地（三处，各归各位）**：
  - **设备侧** `MirrorInputMethodService`：`onStartInput` / `onStartInputView` 里调 `requestCaretUpdates()`（`CURSOR_UPDATE_MONITOR`，`try/catch (Throwable)` 包住）；`onUpdateCursorAnchorInfo` 读三个 `getInsertionMarker*`，`NaN` 跳过，**再过 `getMatrix().mapPoints()` 转成屏幕坐标**，然后 `bridge.notifyCaret(true, x, top, bottom)`；`onFinishInput` 报 `notifyCaret(false, …)`。**纯上报，不改任何输入行为**。`MirrorBridge` 加 `notifyCaret`，经 `out` 发 `{"op":"caret","valid":…,x,top,bottom}`。
  - **桥** `macBridge.js`：`handleLine` 认 `op === "caret"` → `readCaret(msg)` → `onCaret?.(rect)`；`readCaret` 对 `valid === false` 或字段非有限数一律回 `null`。`direct-session.js` 透传 + 导出 `onMacKeyboardCaret(listener)` 订阅口。
  - **渲染层** `App.vue`：`macTextDeviceCaret` 收设备上报，`TRUST_DEVICE_CARET = true` **采信**；`macTextAnchor` / `macTextCaretHeightPx()` 都过 `reportedDeviceCaret()`，设备没报时才退回 4b 自攒。换算在 `macTextAnchor.js` 的 `caretRectToAnchor`（纯函数，判据在 `tests/mirror/macTextAnchor.test.js`）。
- **真机验证（Mi 10 / MIUI，2026-10-11）**：
  - **通的**：`onStartInput pkg=…` 会来；`requestCursorUpdates(MONITOR) -> true`（编辑器**接受**了请求）；`onUpdateCursorAnchorInfo` **确实被回调**，还带着有意义的 `selStart/selEnd`（笔记那条是 `selStart=249`，正是正文里光标的位置）。`onFinishInput` 也在输入框没了时报 `valid:false`。整条桥 `{op:'caret'}` 到 Mac 侧收得到（用 `adb forward tcp:9999 localabstract:anddrive-mac-keyboard` + 自写旁听器验的，不依赖 Electron 应用）。
  - **第一轮（漏了矩阵）**：报回的值都是个位数，与控件真实屏幕位置对不上，一度误判成"平台给不出屏幕坐标、这条路作废"。
  - **第二轮（补上 `getMatrix()`）**：两类编辑器都精确吻合。`raw` 是本地坐标，`matrix` 是官方给的那个变换，`screen` 是变换后的结果：

    | 应用 / 控件 | 控件屏幕边界（uiautomator） | raw（本地） | matrix | 变换后（屏幕） |
    | --- | --- | --- | --- | --- |
    | MIUI 短信 · 收件人框 | `[526,467][609,579]`（高 112） | `0 / 30 / 82` | 纯平移 `(526, 467)` | `526 / 497 / 549` |
    | MIUI 笔记 · 正文（`RichEditorWebView`） | `[66,491][1017,2206]` | `195.6 / 335.3 / 356.4` | 缩放 `2.75` + Y 平移 `244` | `538 / 1166 / 1224` |

  - **为什么说它是对的（两处独立佐证，不是"看着像"）**：
    - 收件人框：矩阵平移量 `(526,467)` **恰好等于该控件的屏幕原点**；变换后行顶 `497 = 467 + 30`，而该框高 112、行高 52、垂直居中 ⇒ 行顶应为 `(112−52)/2 = 30` 偏移 —— 两条路算出来同一个数。
    - 笔记 WebView：矩阵是缩放 `2.75`（= 设备像素比）+ Y 平移 `244`，而 uiautomator 报的 WebView 边界正是 `[0,244][1080,2206]`；`195.6 × 2.75 = 538`、`335.3 × 2.75 + 244 = 1166`，而 1166 落在正文框 `[66,491][1017,2206]` 内。**WebView 那条同时印证了"raw 是 CSS px"**（高度 21.1 ≈ 16px 字号 × 1.3 行高）。
  - **第三轮：跨应用一致性（5 个应用 / 4 类输入表面，2026-10-11 晚）**。第二轮只覆盖了"纯平移"与"缩放"各一例，担心是个例。补测三个应用后结论不变 —— **每一例上报的坐标都落在控件真实边界内，且打字时光标随插入点推进**：

    | 应用 / 控件 | 输入面 | 控件屏幕边界（uiautomator） | 上报（屏幕坐标） |
    | --- | --- | --- | --- |
    | MIUI 短信 · 收件人框 | MIUI 原生 `EditText`（纯平移） | `[526,467][609,579]` | 空框 `x=526 / top=497 / bottom=549` |
    | MIUI 笔记 · 正文 | Chromium `RichEditorWebView`（缩放 2.75 + Y 平移 244） | `[66,491][1017,2206]` | `x=538 / top=1166 / bottom=1224` |
    | 设置 · 搜索框 | AOSP Settings `EditText`（纯平移） | `[187,101][863,222]` | 空框 `187 / 129 / 193`；打 `hello` 后 `x` 走 `242 → 294 → 373 → 401`，纵向恒定 `129 / 193` |
    | MIUI 浏览器 · 地址栏 | Chromium 原生 `EditText`（纯平移） | `[152,101][879,217]` | 空框 `152 / 131 / 187`；打 `abc` 后 `x` 走 `200 → 222 → 291.578125`，纵向恒定 `131 / 187` |
    | MIUI 相册 · 搜索框 | MIUI `EditText`（纯平移，左侧含搜索图标内边距） | `[73,112][870,232]` | 空框 `189 / 144 / 200`；打 `abc` 后 `x` 走 `212 → 238 → 261 → 332.56640625`，纵向恒定 `144 / 200` |

    - 判据三条：**① `x` 落在控件左右沿之间**（空框时贴内容左沿；相册那条 `189 > 73`，因为该框左侧有搜索图标与内边距）；**② `top`/`bottom` 落在控件上下沿之间**，且 `bottom − top` 为一个行高（设置/浏览器/相册分别是 64 / 56 / 56 px，同框内恒定）；**③ 打字时 `x` 单调推进、纵向不动** —— 这条才真正证明上报的是**插入点**而不是固定左沿。
    - ⚠️ **矩阵那一步在每个应用上都必需，不是只有 WebView 才需要**：三个"纯平移"编辑器上报的 `top` 都比控件屏幕顶边高约 28–32px（设置 `129−101=28`、浏览器 `131−101=30`、相册 `144−112=32`）—— 那正是**本地坐标**。若跳过 `getMatrix()`，这三例都会把候选窗抬高 101–112px（约两个行高），错得比不采信更明显。**这条从反面再次证明矩阵变换是主链路的一部分。**
    - 上报值出现**小数**（浏览器 `291.578125`、相册 `332.56640625`）是好事：说明是设备端真实排版测量出来的，不是整数吸附的近似。
    - 覆盖的输入面：MIUI 原生 `EditText` / AOSP Settings `EditText` / Chromium 原生 `EditText`（地址栏）/ Chromium `WebView` 正文 —— 4 类，其中 WebView 带**非平凡矩阵（缩放）**，其余为**纯平移**，两类都过。
- **仍未解（都不影响主路）**：
  - 短信那两例里 `dumpsys input_method` 的 `mServedView=DecorView`、主 `inputContext` 的 `isActive()=false`（另有 `mFallbackInputConnection` 是 active）—— 不确定这是 MIUI 常态，还是我们的输入法没有真正的输入视图导致的。**存疑，别当结论**（现在坐标已经对了，这条的优先级很低）。
  - 有没有编辑器把 `getMatrix()` 设成 identity 却又给本地坐标（那样变换救不回来）。5 个应用（含 WebView 与三种原生 `EditText`）都没遇到；真遇到就是那个 app 的问题，靠 4b 兜底。
- **踩坑记录（可复用）**：
  - ⚠️ **别只看 API 的类摘要，去看每个 getter 的逐字说明。** 这次就是被类摘要那句 "in the screen coordinates" 带偏，漏了 `getMatrix()`，白跑一轮。**平台 API 里出现"配套的变换矩阵/坐标系"时，默认它不是给你白拿的。**
  - ⚠️ 排查"数值不对"别靠猜：把**原始值 + 中间量 + 变换后的值**一起打出来（本轮就是靠同时打 raw/matrix/screen 一次定位）。同时用 uiautomator 取控件真实边界做**独立基准**，别拿自己的推算当基准。
  - 装包后系统**不会自动重新绑定**输入法服务：`settings put secure default_input_method` 回读已是我们的，但 `ps` 里没有 `com.anddrive.helper:ime`。解法 = 先切到别的输入法再切回来。
  - ⚠️ **`onUpdateCursorAnchorInfo` 只在光标/选区变化时触发**：对着已经聚焦的同一个输入框反复 `input tap` **不会**产生回调（第一次旁听只收到 `hello`、没有 `caret`，就是这个原因，不是链路坏了）。要验证得**制造新的输入会话** —— 先 `KEYCODE_HOME` 再重新拉起界面，或换一个输入框。
  - 同场竞品在跑时，它会**秒级夺回**归属（force-stop 它的 helper 也没用，Mac 端会重新拉起）。所以"我们的输入法 + 聚焦编辑器"这个状态很窗口化，测的时候要连写带点一起下发。
  - **临时探针只能打日志、不许有副作用**，验完必须撤掉并重建 APK（本轮已撤，`grep AndDriveImeProbe` 在 dex 里为 0）。





### 2026-09-27~28 结案：抖音直播「上下裁」= 抖音按「设备类别」选版式，镜像侧无解（本文档相关代码已全部移除，仓库不留单 app 适配）

**结论先行**：裁切发生在抖音 App 内部（播放器 cover 稳态），与显示几何、虚拟性、ISR、镜像链路全部无关；
它在设备级判定里选「phone 分支」就永远 cover。非 root 手机无任何可行触发器，唯一出路是**换信源**
（平板 AVD / 真平板 / 折叠机，均已实测：同一条 AndDrive 链路直播版式天然正常）。

取证链（全部单变量，判据 = `dumpsys SurfaceFlinger` 里 visible 那层 live-player 的 `toDisplayTransform`，
`ty=0,tx≠0`=FIT / `ty=-(缩放高-显示高)/2`=CROP；截图走 `screencap -d <SF 显示 id>`）：

1. **平板 AVD 对照（Medium_Tablet / Pixel Tablet / Android 15）**：内置屏与 **scrcpy `--new-display` 建的虚拟显示**
   （sw700dp/800dp 横形，与手机上出裁切的几何完全相同）上直播都是 FIT 双列（视频竖列 + 弹幕列 + 信息列）。
   附带：AVD 上 `setIgnoreActivitySizeRestrictions` 不存在（NoSuchMethod，随包 server 静默回退公开 API）
   仍全屏 land → ISR 也不是门。
2. **root（KernelSU）复刻**：`resetprop` 整套指纹换 Pixel Tablet + `pm clear` 抖音 → 手机虚拟显示上出平板版式。
   单变量隔离矩阵：还原 model 仍平板（model 无关）；还原 `ro.build.characteristics` 掉回裁切（必要）；
   全还原只留 characteristics=tablet 仍平板（充分）。**改 prop 必须配 `pm clear`**（判定结果缓存在应用数据）。
3. **APK 逆向（jadx 拆 40.7.0，classes54/classes48）**：判定是两个「按品牌分发」的识别器——
   - `PadIdentifyUtils`：小米/Redmi = `ro.build.characteristics == "tablet" && isMiui()`；vivo = `FtDeviceInfo.getDeviceType()`；
     OPPO = `oplus.hardware.type.tablet` feature；华为 = `SystemPropertiesEx`；一加 = characteristics 列表；联想 = 4 个 prop；
     其他品牌 = characteristics &&（`screenLayout≥large` 或 **xdpi 对角线 ≥ 7.0″**）。结果缓存 Keva（`pad_identify`）。
   - `FoldIdentifyUtils`：小米折叠 = `persist.sys.muiltdisplay_type == 2`（一个 prop）；华为/荣耀 = posture PM feature；
     vivo = `FtDeviceInfo=="foldable"`；三星/OPPO 私有；**无通用兜底分支** → 折叠机走 `DuxWindowAdaptManager`
     的 `"fold_screen"` 形态进双列版式，全程不读 characteristics（用户「折叠机不依赖它」的判断被代码证实）。
   - 另有服务端 AB：`android_pad_model_white_list` / `PadModelBlackList`。
4. **非 root 判死**：`ro.*` 与 `persist.sys.*` 的 SELinux 标签（`system_prop`）adb shell（uid 2000）写不动
   （模拟器 user 镜像实测被拒）。手机上试过的替代触发器全部落空：显示 dpi/比例/对角线（含 1:1 方形）、
   真 freeform 多窗（`--windowingMode 5` + `cmd activity task resize` 横浮窗仍 CROP）、`cmd uimode car`、
   物理屏 `wm density`、「屏幕镜像：大屏扩展播放中」（那是投屏遥控面板的起播前瞬态，视频一起播就回 cover）。
5. **平板 AVD 当信源的工程注意**（模拟器编码器与真机不同）：
   - **h265：建显示 3000x1800 没问题，但 `resizeDisplay` 完全不生效**（任意尺寸静默失败）→ 模拟器信源会话
     要么固定显示尺寸不跟随，要么走 h264。
   - h264：resize 生效但**高度被钳到 ≤1024**（2000x1200→2000x1024，比例丢）→ 显示尺寸要按设备上限**等比**预钳。
   - 快照易被强杀打坏（`goldfish_pipe`/`goldfish_address_space` 加载失败）→ `-no-snapshot-load` 冷启动可救。
   - WiFi 虚拟热点（AndroidWifi）会死（scan 空）→ `adb reboot` 救不回，需重启模拟器进程。
6. ~~**已知未落地的修复**~~ **已落地（2026-09-28）**：deep-link 冷启动开会话时初始虚拟显示 = 512x512/480 ——
   `startScrcpy` 读 `document.documentElement.clientWidth/Height` 拿到布局完成前的占位值。现在显示尺寸的公式只在
   `src/mirror/direct-session.js` 的 `displayFor(css)` 一处（`connect.js` 改为接收算好的 `display`），建显示用的
   CSS 由 `mirrorInitGet` 返回的 `initialCss`（主进程 `win.getContentBounds()` **减掉那圈常驻黑框** ——
   ⚠️ 2026-10-16 起 `MIRROR_FRAME.bezel = 0`、`mirrorScreenInsets()` 恒 0 ⇒ **`initialCss` 就等于窗口内容区**，
   见 `MIRROR_FRAME` / `mirrorScreenInsets()`）给出，读不到才回落 DOM。

排查记录（2026-09-28 画面「卡住」三类根因 → 2026-09-29 **B2 已结案**）：

**判据与归因（三类，互不相同，别再混为一谈）**

| 类 | 签名 | 现状 |
| --- | --- | --- |
| **A 客户端断链** | `packets` 涨、`framesRendered` 停、`q ≤ 2`、无错误 | **未修**（我们这一侧的流/解码停摆，9-23 复现过签名） |
| **B1 系统收回** | 息屏瞬间 activity 窗口被搬回 display 0（**进程还活着**），虚拟显示上只剩 `SecondaryDisplayLauncher` | **未修**，只有手动「接回画面」入口（见 §P3）。MIUI/HyperOS 行为，**按 app 有别**（抖音收、计算器不收）；`monkey` 落点不固定，所以拉回要"拉起 + `am display move-stack`"两连 |
| **B2 停合成** | 窗口没被收、应用还在画（`gfxinfo` 涨）、客户端全健康，但虚拟显示合成静止；`cmd power wakeup` 立刻恢复 | **已修（9-29）**，机制与做法见下 |

**B2 的真机制（9-29 拆 `/system_ext/framework/miui-services.jar` + `/product/priv-app/MirrorOS4.apk`）**：
普通息屏时 PowerManagerService 给 SurfaceFlinger 发 `GOING_TO_SLEEP`，SF 就此不再驱动那块非交互显示 ——
于是画面静止，而客户端一切计数都健康。小米互联服务不受影响，是因为它在**会话建立时**调
`MirrorManager.beginSynergy()`，而那个方法只是往 `Settings.Secure` 写 `synergy_mode=1`
（HyperOS 的 `PowerManagerServiceImpl` 给它注册了 ContentObserver）。设备到 bedtime 时看见投屏登记为真，
就不走 sleep/doze，改走 `hangUpNoUpdateLocked(true)`：`mWakefulness` 进 `Hangup`（面板灭、keyguard 在，
但那一组永不进 Asleep/Doze），并给 SF 发 `DISPLAY_START_GOING_TO_HANGUP` → 合成继续。

> **10-11 补一条读数事实**（做「关屏按钮不亮」那个 bug 时量的）：`Hangup` 态下 SurfaceFlinger 报的是
> **`powerMode=On`**（不是 `Off`）—— 面板物理灭着，但 SF 还在驱动它做合成。所以**不能拿 `powerMode` 判
> `Hangup` 的屏灭**，长条那颗「关屏 / 恢复亮屏」要按 `mWakefulness` 认（见 §2 那张表「休眠提示与唤醒」行）。
> 另外两条复现要点：`Hangup` 只在 **bedtime**（`updateWakefulnessLocked`）这条路上出现，**按电源键**走的是
> `goToSleep` → `Asleep`；而 `mStayOn=true`（`stay_on_while_plugged_in=7` + 插电）会让 bedtime 压根不发生。

> **10-11 手工复现配方（adb）**：`settings put secure synergy_mode 1` —— ⚠️ 命名空间必须是 **`secure`**，
> **不是 `global`**：写错会**静默无效**（`beginSynergy()` 读的是 `Settings.Secure`），设备照样走普通 `Asleep`，
> 白等一轮。配上 `stay_on_while_plugged_in=0`，`input keyevent 224` 唤醒后静置过 `screen_off_timeout` 即进 `Hangup`。

> **10-11 再补一条读数事实（`Hangup` 态的可操作性）**：**`Hangup` 下触摸注入不会被丢弃。** 用 `input swipe`
> （与 scrcpy `injectTouch` 走的是同一条 `InputManager.injectInputEvent` 路径、同为 `shell` uid）在
> `mWakefulness=Hangup` 下注入「下拉通知栏」，随后**不唤醒**直接 `screencap`（`Hangup` 下 SF 照常合成，截图有效）
> 拿到的是**已展开的通知栏**；全程 `mWakefulness` 稳在 `Hangup`。⇒ 镜像里的点击/滑动**能送达设备 UI**。
> ⚠️ 但**注入触摸不构成唤醒路径**：同一发 `input tap` 在普通 `Asleep` 下**同样唤不醒**设备（对照组实测），
> 所以这不是 `Hangup` 特有 —— 注入事件本来就不被电源策略当作唤醒源。**设备醒不醒只认 `input keyevent 224`**
> （即 `needsRealWake` 那条分流），别指望用户点一下镜像就把手机点醒。

> 所以这扇门是「**电源策略认不认这次会话是投屏**」，与 wakelock 无关 —— 这正是当年那七条 wakelock / doze
> 白名单救法全灭的原因，别再往那一层试。旧的「统一理论」（面板熄灭后只有活跃视频会话才继续驱动）**作废**：
> 抖音当时不卡与它是不是视频无关。

**我们的做法**（`electron/mirror/miProjection.js`）：每个 MIUI/HyperOS 会话都生效（不管屏幕是谁关的），
开会话写 `synergy_mode=1`、关会话写 0（关窗口、断开设备、⌘Q 三条路都走同一个还原）。
置位要赶在设备睡下去之前 —— 顺序是这套机制的全部要点，睡着后再补没人接。
设备已经睡下去了再补写是没人接的。真机验证（9-29）：超时灭屏、按电源键锁屏、锁屏状态下才起会话，
**三种时序都不卡**。

**一条要澄清的事实（9-29 顺手读到，别重复造）**：随包那份自编 server 在 Android 13+ 建虚拟显示时**已经**带上
`TRUSTED | OWN_DISPLAY_GROUP | ALWAYS_UNLOCKED | TOUCH_FEEDBACK_DISABLED`（`NewDisplayCapture.java` 里
`Build.VERSION.SDK_INT >= API_33` 那一段，14+ 再加 `OWN_FOCUS`），也就是「不依赖 MIUI 电源策略」的那半
**早就在我们的显示上**。因此：**「不卡了」到底该记给 `synergy_mode` 还是这块本来就独立的显示，没做过单变量对照，
不要当成已证**。要钉死就把 `vdSystemDecorations`/那组 flags 与置键分别关掉再测一轮。

**头部状态栏（9-29）**：`buildMirrorOptions` 里固定 `vdSystemDecorations = false`（scrcpy
`--no-vd-system-decorations`），镜像里不显示手机那条状态栏，整块显示留给应用。要知道的副作用：那块显示上
没有状态栏、也没有 launcher 兜底 —— 探针里应用没落上那块显示时拍出来是**纯黑**（不是坏了）。

**已经穷尽并判死的救法（结论仍有效，只是当时找错了层）**
- 「亮 1 秒再息屏」实测不成立（点按无效、哈希锁死）；单次 `cmd power wakeup` 后 **约 10s 必再睡回去**（强制息屏超时，`keepActive` 挡不住）。
- 隐形防 doze 的七条全灭：`PARTIAL`/每显示 wakelock、`stayon` + 假 AC（被电源键穿透）、`system_power_button_disabled`（被 HyperOS 无视）、`deviceidle disable`（只关 deep）、root 禁 PowerKeeper（照冻）、虚拟显示 power group（本来就 Awake，合成照冻）。
- **「息屏弹醒」那套（含 90s 冷却的最小版）因此不再需要，不要重做**；持续心跳同样已被否掉两次。
- 取证手法（两条假判据各踩过一次）：`cmd window user-rotation -d <id>` 每次都会**重建虚拟显示**（SF id 变）= 自己把冻结治好；`cmd uimode night` 对计算器不是运动源。可靠的判据 = `am start -W --display <id> -n <另一个应用>` 切应用，并且**每张截图前重取 SF id、断言它没变**。

**顺带一条与裁切问题相关的**：A 类与"卡住"无关的那次误判提醒 —— `input swipe` 不带 `-d <displayId>` 会打到手机主屏，
镜像画面根本没动（见 §4.0）。

**仓库现状**：本主题历史上产生过的单 app 适配代码（`padMode.js` 配方、`kickDisplaySize`、`relayout.js` 手动重排、
`frameProbe.js` 探针、`tablet` 模式、按包豁免等）**已全部删除**，镜像链路里不存在任何针对特定包名的分支；
仅注释与测试 fixture 中保留抖音作为历史取证示例。

## 4. 验证与排查

- 图形验证：`pnpm dev` → 连接设备 → 应用列表右键「启动镜像」（自研引擎是唯一形态，**没有引擎开关**）。
- 协议验证：`pnpm mirror:spike <serial> h265 /tmp/mirror.h265 15`，用 `ffprobe` 检查裸码流。
- ⚠️ **镜像窗口那个 dev HUD 面板已于 2026-10-17 整块删除**（用户：「把开发环境的悬浮操作栏中tools按钮和功能删除掉」）—— 胶囊里那颗 `tools`、右侧那条浅色浮栏（`.mirror-hud`）、`hud` 数据、`mirror:windowHud` 撑宽链路、`statsTimer`/`fps` 计数、`audioStats` 出口全没了，见 §P3「第十轮」。下面这张「HUD 现象 → 结论」表**留作历史排查笔记**（表里那些症状今天要靠 DevTools / `ANDRIVE_MIRROR_DEVTOOLS=1` 自己看）。
- 需要镜像窗口 DevTools 时设 `ANDRIVE_MIRROR_DEVTOOLS=1`（默认不开，避免影响性能）。

| HUD 现象（历史笔记） | 结论 |
| --- | --- |
| 「解码队列」长期 >0、「解码器重置」增长 | 解码跟不上：缩小镜像窗口 / 降 `maxFps` / 码率，或换 H.264 |
| 「WebGL 不可用」… `bitmap` | WebGL 被判定为软件渲染，回落 2D |
| 「跳过绘制」增长、「已显示」约等于「已绘制」 | 同一 vsync 内合并多帧（降延迟的预期行为） |
| 「收到包」>0 但「已解码」=0 | 音频解码未推进。**先怀疑我们自己的回调**：`audio` 计数是在把包交给播放器**之前**加的，所以回调里任何一次抛错都会让"包一直在收、解码永远为 0"（2026-09-28 就有一个正式版必踩的实例：一个 dev-only 闭包在生产是 `null`，抛错被 `pumpLoop` 的 `catch { break }` 吞掉 → 音频流直接不再读取）。查 `renderer` 控制台的未处理 rejection，别只对着 `AudioDecoder` /「状态」找 |
| 「状态」= `suspended` | 自动播放策略拦了 AudioContext：确认镜像窗口 `autoplayPolicy` 设置 |

### 4.0 帧率怎么量才不会自欺（2026-09-22 踩过才写下的）

- **先确认只有一个采集会话**：`adb shell ps -A -o PID,NAME | grep -c app_process` 必须是 1。并发会话会互相抢
  手机编码器与 Wi-Fi 带宽，任何 fps 数字都不可比 —— 我就是这么把一组 A/B 结论做废的。
- **必须有受控运动源**：scrcpy 只在画面变化时出帧，静止画面下「每秒入站包数」≈ 内容动静而不是设备能力。
  用固定节奏的滑动驱动：`adb shell "while true; do input swipe <cx> <y0> <cx> <y1> 200; done"`，
  坐标按显示尺寸取百分比，这样**不同分辨率下视觉滚动速度一致**，fps 才可比。
- 顺手记两个旁证：`dumpsys display` 里 `DisplayDeviceInfo{"scrcpy"… renderFrameRate …}`（显示自己的天花板），
  以及实测码率 bytes×8/秒 —— 「设了 24M 上限」不等于「跑满 24M」，静止内容只用 6-8Mbps。

### 4.1 快捷方式双击没反应 / 打开了旧版本

`.adr` 归谁处理由 LaunchServices 决定，构建机上很容易乱：**只声明后缀**时系统按扩展名现造
一个 `dyn.xxxxx` 动态类型，每个注册过该后缀的副本都平等地是候选处理者，谁最后被扫到谁赢。
本机实测曾有 47 个 AndDrive 副本（release/beta 下每个构建一个）都声称能开 `.adr`。

- 现在打包版在 `electron-builder.json` 的 `mac.extendInfo` 里声明正式 UTI
  `com.anddrive.mirror-shortcut` + `LSHandlerRank: Owner`（dev launcher 的 Info.plist 同步），
  不再依赖 `fileAssociations`（它只能生成后缀 + `Default` 等级，`mimeType` 在 mac 上被丢弃）。
  已用真构建验证：生成的 `Info.plist` 含 `UTExportedTypeDeclarations`，注册后 dump 里能看到
  `type id: com.anddrive.mirror-shortcut / tags: .adr / conforms to: public.data`，且 claim 记录为 `rank: Owner`。
- 清历史注册：`pnpm run shortcut:fix`（先加 `--dry-run` 看计划）。默认保留**最新的那个已安装**
  副本（release/ 下的构建产物只兜底），`--keep <app 路径>` 手动指定，`--all` 连 dev launcher 一起清。
  本机实测 47 → 3（正式版 + 两个 dev launcher）。
- 取证：`lsregister -dump | grep -B12 "bindings:                   .adr"`
  （`lsregister` 全名 `/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister`）。
  正式版启动时还会顺手注销 dev launcher（含早期落在 `anddrive_next` userData 下的那份）。

## 5. 关键文件

```text
electron/mirror/
  options.js    ScrcpyConfig → scrcpy 4.0 选项、编码解析（auto 落地）、运行时偏好（纯函数，双端共用）
  control.js    DOM 语义事件 → Tango writer 入参映射（序列化在 Tango）
  session.js    窗口/记录生命周期、断开清理、异常退出通知（不做帧转发）
  audioHost.js  设备级音频会话的宿主选举：同一台设备挑最早打开的那个窗口（纯逻辑 + 单测）
  miProjection.js  HyperOS「投屏登记」：会话期间置 synergy_mode，让息屏后 SF 继续合成（纯逻辑 + 单测）
src/mirror/
  main.js       镜像页入口
  connect.js    Tango 官方 库（adb-server-node-tcp / adb-scrcpy）的唯一接入口；module 约束见上
  direct-session.js  会话建立、流泵、scrcpy 退出处理；**设备级音频会话**（`ensureAudioCompanion` / `mirror:audioHost` / `mirror:audioIdle`）也在这份里
  displayFollow.js   虚拟显示跟随窗口的请求去重/合并（纯逻辑，有单测）
  session.js    App 访问层（bootstrap / sendControl / dispose）
  App.vue       解码、渲染
  audio.js      Opus → WebCodecs 解码 → AudioContext 排程播放
  useMirrorInput.js  指针/滚轮/键盘 → 控制消息
shared/keys.js  Android 键值别名（包装 Tango android 常量，双端共用）
shared/scrcpyConfig.js  参数归一化（双端共用）
mirror.html     镜像窗口页面（vite 多页面入口；advancedChunks 分组）
```
