# MEMORY.md —— AndDrive 项目长期笔记

（只留"下次还会用到"的铁律与唯一出处；实测读数与过程在 `docs/NATIVE_MIRROR.md`、`docs/TODO.md`，日期流水在 `YYYY-MM-DD.md`。）

## 铁律（别退回）

- **收摊唯一入口**：`electron/mirror/session.js` 的 `stopMirrorSession(id)`（还原 synergy / keepAwake / macKeyboard、关窗、goHome）。别在别处 `sessions.delete()` —— 还原函数挂在会话记录上，删了就调不到，设备的 `synergy_mode` / `stay_on_while_plugged_in` / 默认输入法会永远留在改过的值上。重复调用安全。它在窗口 `closed` 处理器里被调 ⇒ 那一刻窗口已销毁，**别在这里挂 `once("closed")` 等关窗**（要么 `isDestroyed()` 早退当场做，要么挂 `close`）。
- **镜像页 CSS 是独立产物**：`mirror.html` 与主窗口共用 `styles/index.css`，但 Tailwind v4 只发被用到的令牌 ⇒ `dist/assets/mirror-*.css` 里没有 `:root` / `--color-*`，写 `var(--color-*)` = 透明（构建/单测全绿也发现不了）。规矩：镜像页 chrome 不跟主题走（面板底色写死 `#fbfbfb`），色值写在组件里，要复用就声明局部变量。⚠️ **别手写 `-webkit-backdrop-filter`**：lightningcss 把它与标准 `backdrop-filter` 当同一属性的重复声明，留前缀版删标准版，而 Electron 44 / Chromium 138 不认前缀版 ⇒ 玻璃质感全失效；**只写标准属性**。⚠️ 别用 `-h` 结尾的 CSS 变量名（lightningcss minify 会让整份 CSS 报 `Unexpected end of input`，只有 `vite build` 会炸，如 `--rail-capsule-height`）。验证：`npx vite build` 后 grep `dist/assets/mirror-*.css` 的 `--color-*` 定义/引用与 `backdrop-filter`。
- **几何/时长唯一出处**：`electron/mirror/options.js` 的 `MIRROR_FRAME` / `MIRROR_RAIL` / `MIRROR_TITLEBAR` / `MIRROR_SCREEN_RADIUS`(=28) / `MIRROR_TRAFFIC_LIGHT_SIZE`(=14)，经 `windowStyle` 注入 CSS 变量。窗口里只剩画面：`MIRROR_FRAME.bezel=0`、`mirrorScreenInsets()` 恒 `{0,0,0,0}`、`mirrorRailFloats()` 恒 true（两档形态退场，所有窗口都是浮动态：无标题栏、三颗常驻 `(floatLightX=20, floatLightY=16)`、顶边 `floatDragHeight=26` 是头部拖拽/悬停带，三颗压进它 10px）。`railFloating` 状态 / `mirror:railFloat` 链保留（值恒定）。窗口形状两档：采主屏走 `mirrorWindowBounds`（只 fit 一次）；独立虚拟屏走 `MIRROR_VIRTUAL_WINDOW_WIDTH/HEIGHT = 920x660` 固定值（不读设备/Mac 分辨率、不重 fit）。`MIRROR_SCREEN_RADIUS` 同时是几何：改它要验 `floatLightX/Y` 不在切掉的圆角区（判据用定义式：左上角到 `(r,r)` 距离 ≤ r 即被啃；别用"x 或 y ≥ r"捷径，r=28/x=20 时已失效）。`tests/electron/mirrorOptions.test.js` 钉着。
- **操作条 `.mirror-rail` = 画面顶部右侧横向玻璃胶囊**（不占布局、宽度随内容、圆角 20、可拖）。与三颗中线对齐：`mirrorRailTop()` = `floatLightY + 7 - height/2` = 9px（中心 23px）。玻璃只有浮在画面上才成立。触发挂两块 DOM：① 头部 `.mirror-float-drag`（整窗宽 × 26px）② 胶囊命中区 `.mirror-rail`（胶囊 + `hitPad` 外扩），都走元素自己的 `pointerenter/leave`；窗口态 `onScreenPointerMove` 直接 return。命中区必须自己 `no-drag` 且必须是定位元素。光标停在头部条上不自动收。⚠️ 窗口态那组选择器 (0,4,0) 起步，会静默压掉状态规则一半（如 `background: transparent` 压掉 `.is-active` 的 background 却压不掉 `color:#fff` ⇒ 开着那三颗在玻璃上消失）；动 background/color/border 要回头确认状态规则没被压掉一半。**三颗显隐 = `railShown`**（`App.vue` 的 `syncWindowButtons()`），收起延 `MIRROR_RAIL.fadeOutMs`(260ms)，`buttonsShown` 让开窗第一拍直接报收；红点（关闭）平时看不见。⚠️ 头部拖窗是自己做的：`-webkit-app-region: drag` 是事件黑洞（只发一条 `pointerout`、之后无 `pointermove`、滑出窗口无事件），同一条带既要 hover 又要拖只能二选一 ⇒ 改 `no-drag` + `onFloatDragDown/Move/Up` + `window.moveTo()`（实测生效跟手），代价丢了系统双击顶边缩放/跨屏拖（记在 `docs/TODO.md` §3）；别想再压一层 `pointer-events:none` 的 drag 层（照样赢）。
- **胶囊可拖**：`railPos`（胶囊左上角，窗口内容区坐标）⇒ `--rail-x/y` + 根 `is-rail-moved`，CSS 换 `left/top + translate`（translate 退一圈 `hitPad`）。**阈值拖动**（`RAIL_DRAG_THRESHOLD=4`）：按按钮不动 = 点击，挪过 4px = 拖整条，拖起来那一拍才写 `railPos` + `@click.capture` 守卫吃掉拖完那下 click；双击回默认位；`syncRailDock` 在 resize 时重夹；纯换算 `railDock.js` 的 `clampRailPos`（pad=0）。不持久化、不改窗口尺寸/画面矩形（不会白发 `resizeDisplay`）。⚠️ 窗口态 `.mirror-rail` 必须显式 `width: max-content`（基础 `width: var(--rail-w)`=86 会把命中区钉窄）。⚠️ 气泡 `railTipSide`：窗口态 bottom/8，满屏两档 left/12。⚠️ `TooltipProvider` 必须带 `disable-hoverable-content`（否则 reka 把气泡矩形算进过渡区，指针滑到气泡上 ⇒ 长条收了气泡还挂着）；`pointer-events:none` 不管用。⚠️ **别在 `pointerdown` 里 `setPointerCapture`**（Chromium 会把兼容鼠标事件一起重定向 ⇒ 按钮收不到 click；只在真拖起来那拍捕获）。拖动监听 `pointermove/up/cancel` 挂 `window`（`attachRailDragWatch`/`detachRailDragWatch`，unmount 成对摘）。
- **dev 的 `tools` 按钮与整套 HUD 已删（2026-10-17）**：胶囊现在 6 颗：关屏使用 / 一直显示悬浮栏 / 使用 Mac 键盘 →（分隔线）→ 返回 / 桌面 / 多任务。`mirrorContentExtraSize()` 不再接受参数，余量恒 `{0,0}`。别照旧记录找 HUD。
- **三颗彩虹键只吃"按下"不吃"移动"**：AppKit NSButton 处理 mouseDown ⇒ 灯上按下 DOM 收不到 `pointerdown`；`mouseMoved` 照常进 DOM ⇒ 从头部滑到三颗只发 `pointermove` 不发 `pointerleave` ⇒ 三颗压进拖拽带不会让 hover 闪断。别再用 `floatLightY === floatDragHeight` 那条旧等式。
- **三颗开关（关屏/常驻/Mac 键盘）不跨会话保存**（10-11 点单当天撤销），别再当需求捡回来；「关屏使用」那颗永远不该进 `prefs`。
- **声音是设备级一条会话**：镜像会话恒 `audio:false`（`buildMirrorOptions`），另起纯音频会话（`buildAudioOnlyOptions`，jar 独立路径 `AUDIO_SERVER_PATH`）由该设备最早打开的镜像窗口承载（`audioHost.js` 的 `pickAudioHost`），关窗时移交（`mirror:audioHost`，等旧窗 `closed` 后发）。同一设备并发两条 REMOTE_SUBMIX 采集会互相破坏 ⇒ 同时只能一条；起新采集前等设备侧拆干净（`mirror:audioIdle` 轮询 `dumpsys media.audio_policy | grep -c 'Devices: {AUDIO_DEVICE_OUT_REMOTE_SUBMIX'`，`Devices: {` 前缀不能省，释放 ~1.3s）。每条会话自己推 jar（server 启动即 `unlinkSelf()`）；音频-only 必须 `sendDeviceMeta:false`；采不到音频服务端把流标 `disabled`（不抛错）。没有运行时切换。设备投屏期间不出声是建会话时定的（`audio_source=output` → REMOTE_SUBMIX），控制协议无音频路由消息，**不会因升 scrcpy 改变**。
- **电源/屏灭判据**：`electron/adb.js` 的 `getPowerState` 一次 adb 取 `mWakefulness`（`dumpsys power`）+ SurfaceFlinger `powerMode`。`Hangup` 下 `powerMode` 报 `On` ⇒ 不能拿它判 Hangup 的屏灭。`sleepWatch.js`：`FROZEN_STATES={Asleep,Dozing}` 与 `PANEL_OFF_STATES=FROZEN+Hangup` 语义不同别合并。把屏弄亮：设备非 `Awake` 必须 `input keyevent 224`。
- **"插电不休眠"泄漏**：退出镜像后手机最暗且不灭 = 卡在 `DIM` 档（不是亮度被调低，全仓库不写设备亮度）。查 `adb shell settings get global stay_on_while_plugged_in`（停 7 可能是残留），修 = `put 0`（先确认不是设备原值）。

## 全屏画面为什么"放不到最大"

- 全屏那一屏画面框严格等于视频流比例（`--screen-ratio` 由 `syncCanvasBox()` 量解码尺寸），canvas contain，不裁不拉；显示器比流"矮胖"时按宽铺满、上下留浅薄荷 `#d1e4e4`。
- 手机里播放器的 letterbox 照播。采主屏那档（包名为空，不读 Android 版本；13 及以下特殊适配已整条删除）不能重排/resize；虚拟显示 + flexDisplay 那档全屏时由 `displayFollow` 发 `resizeDisplay` 重排成显示器形状 ⇒ 铺满无留白。

## 真机验收怎么跑

- 一律 `env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS <cmd>`。要给 Electron 加参数走生产包：`npx electron . --no-sandbox --remote-debugging-port=9333`（9222 常被 Chrome 占）。
- 驱动 = CDP + 生产 IPC：`curl 127.0.0.1:9333/json/list` → `Runtime.evaluate` 调 `window.electronAPI.mirror.*`；关窗用渲染层 `window.close()`。`startMirrorSession` 会复用同 serial+packageName 会话 ⇒ 开第二窗换包名。收摊：删临时脚本、把用户 `pnpm dev` 起回来。Node 内置 `WebSocket` 够用，脚本末尾 `process.exit(0)`；`start` 别用 `awaitPromise`（轮询 `window.__startResult`）。
- 验真实输入语义用 CDP `Input.dispatchMouseEvent`（`mouseMoved` → `mousePressed` → `mouseReleased`，拖拽中间插 `mouseMoved{buttons:1}`）；合成 `PointerEvent` 测不出捕获语义（假绿）。读 computed style 要分两次 evaluate。
- 截屏验 AppKit 画的东西（三颗、窗口圆角）：先 `mirror.focus(id)`（不聚焦三颗是灰色空心圈），读渲染层 `screenX/screenY/innerWidth/innerHeight` 得矩形，`screencapture -x -R "L,T,W,H" out.png`（单位点，dpr=2 是 2 倍像素）。
- 动真光标用 Quartz `CGEventPost`（`pyobjc-framework-Quartz` 进托管 venv）；窗口非 key 收不到 `mouseMoved`；合成双击要设 `kCGMouseEventClickState=2`。`-webkit-app-region` 行为用 `/tmp` 最小探针台（`nodeIntegration:true`）比真机快。
- 扫可见元素扫 `document.body`（portal/Teleport 在窗外），并沿祖先链查 `opacity`；CDP `mouseMoved` 单发逼不出 reka 气泡，要连续几条。
- 收摊前别 `kill`：先走 `mirror.stopAll()`、复查设备 `synergy_mode` 回 0 再关实例。

## 设备

- **Mi 10（`umi`，serial `fb637d72`）**：Android 13 / SDK 33 / 1080×2340 / density 440。
- **`af3d7abd`** = model 2509FPN0BC / Android 17 / SDK 37。音频判据：采集数 `dumpsys media.audio_policy | grep -c 'Devices: {AUDIO_DEVICE_OUT_REMOTE_SUBMIX'`；在实时收看 `dumpsys media.audio_flinger` 里 REMOTE_SUBMIX 输入线程 `Frames read` 增量；进程 `ps -A -o ARGS | grep 'scrcpy.Server'`。

## scrcpy 升级流程（2026-12-26 升到 5.2）

- 两份产物：`resources/scrcpy/scrcpy-server` = 上游官方 release 资产（dex 里 `anddrive` 0 次）；`resources/scrcpy/patched/scrcpy-server` = 自编补丁（带 `debug.anddrive.vd.isr/.pres/.rot` 与 `VirtualDisplayConfig.setIgnoreActivitySizeRestrictions`，仅「大屏模式」开关用）。`shared/scrcpyConfig.js` 的 `SCRCPY_SERVER_VERSION` 必须与两份 dex 烤的版本一致（`pnpm verify-resources` 对账）。客户端仍用 Tango `AdbScrcpyOptions4_1`（版本号只做等值校验，5.2 的 `Options.java` 只新增 `vd_desktop_mode`/`vd_name` 可选键，协议 `control/` 未变）。
- 补丁只碰 `video/NewDisplayCapture.java` 与 `wrappers/DisplayManager.java`，原文留档在 `~/code/scrcpy-<ver>-patched/anddrive-patch/`；上游改了这两个文件就要把 prop 开关重放上去（5.2 起 `startNew` 有 `contentModeSwitch` 分支与 `vdName`，调用用 `vdName`）。
- 构建环境（本机默认没有）：JDK 21 + Android SDK cmdline-tools，`sdkmanager "platforms;android-37.2" "build-tools;37.0.0"`；`cd ~/code/scrcpy-5.2-patched/server && mkdir -p /tmp/vd-build && JAVA_HOME=... ANDROID_HOME=... ANDROID_PLATFORM=37.2 ANDROID_BUILD_TOOLS=37.0.0 BUILD_DIR=/tmp/vd-build ./build_without_gradle.sh`。
- 产物核对：`unzip -p ... classes.dex | strings | grep -E 'The server version|anddrive'`。改完跑 `pnpm verify-resources` / `lint` / `typecheck` / `test` / `npx vite build`。

## 工程约定

- 纯换算/判据抽成可测模块（`src/mirror/*.js` + `tests/mirror/*.test.js`），组件里只绑样式。
- 改完必跑 `pnpm lint` / `pnpm typecheck` / `pnpm test` / `npx vite build`。
- 改动同步 `docs/NATIVE_MIRROR.md`（按 Slice 编号累加"第 N 轮"）与 `docs/TODO.md` §6.2。
