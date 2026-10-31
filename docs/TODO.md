# AndDrive 待办总账

> **这份文档是什么**：全仓**唯一**的待办/缺陷/优化/功能清单。它合并了原先三份文档 —— `AUDIT_2026-09.md`（2026-09-22 体检，D/O/F/G/H 编号）、`FEATURE_ROADMAP.md`（P0–P3 排期）、`CLEANUP_2026-09-28.md`（精简盘点，B/X/W 编号）。
> **原编号保留不重排**，因为 git 历史、提交信息和 `NATIVE_MIRROR.md` 里都在引用它们。
> **口径**：每条带 `file:line`，动手前自己复核；核对不上的不写进来。规模 **S** ≈ 半小时内 · **M** ≈ 半天到一天 · **L** ≈ 多天或要先决策。
> 状态 `[ ]` 未开始 · `[~]` 进行中 · `[x]` 已完成 · **结案** = 已证明不该做（见 §8）。
> 架构与刻意设计见 [`ARCHITECTURE.md`](ARCHITECTURE.md)；镜像取证与实测数据见 [`NATIVE_MIRROR.md`](NATIVE_MIRROR.md)。

## 0. 一分钟结论

1. **§1 已清空**：2026-09-28 一轮修掉 6 条真 bug（B1/B3/B4/O10/D4/D7）、删掉 1 条不要的能力（B2），条目本身已从本文移除。**剩下的全是优化 / 结构 / 功能。**
2. **画面「卡住」三类根因里，「停合成」那一类（9-28 记作 B2，与本文的 bug 编号 B2 无关）只在一半设备上结案**：MIUI/HyperOS 走 `electron/mirror/miProjection.js` 那条 `synergy_mode` → `Hangup` 门（2026-09-29，真机三种时序都不再定住）。**非 MIUI 那一半 2026-10-18 重新开着** —— 原先兜它的是 `electron/mirror/keepAwake.js`（会话期间写 `stay_on_while_plugged_in=7`，关会话还原），用户当天拍板「全部删掉，不要特殊适配」，那个模块连同 `mirrorsMainDisplay` 那条 Android 13 分流一起退了；现在 `src/mirror/sleepWatch.js` 仍轮询 `mWakefulness`，真睡下去就在窗口报「已休眠」+「继续使用」（点了才 `input keyevent 224` 点亮，**不自动弹醒**），**但不再动设备的任何电源偏好**。**客户端断链与 MIUI 收回窗口两类仍未修**，判据与已判死的救法都在 `NATIVE_MIRROR.md` §排查记录 2026-09-28~29。**自动弹醒（检测到睡就程序叫醒）仍然是不要的**：9-29 否过一次，2026-10-09 照竞品改成「用户点『继续使用』才唤醒」。**2026-10-11 修了 `Hangup` 那半个洞**：`Hangup` 面板物理灭着、但 SurfaceFlinger 照旧报 `powerMode=On`，原来的屏灭判据（只看 `powerMode`）漏了它 ⇒ 长条那颗「关屏 / 恢复亮屏」永远不亮（用户报的「手机已经是关闭屏幕，打开镜像后关闭屏幕按钮并没有打开」）。判据已拆成两个集合：`FROZEN_STATES`（弹不弹「已休眠」）与 `PANEL_OFF_STATES`（算不算屏灭，多一个 `Hangup`）；且 `Hangup` 下「恢复亮屏」改走真唤醒（实测 `setDisplayPower(Normal)` 下发后 8 秒仍是 `Hangup`）。**同日还修了收摊漏口**：scrcpy server 意外退出 / 设备断开时 `mirror:state` 的 `exit` 分支只删会话记录，把 `miProjectionRestore` 连同记录一起丢了，之后窗口 `closed` 再调 `stopMirrorSession` 已经拿不到 session ⇒ 设备的 `synergy_mode` 永远停在我们改过的值上（当时还观察到 `keepAwake` 写的 `stay_on_while_plugged_in` 停在 7，那个模块 10-18 已删）。现在 `exit` 也走 `stopMirrorSession` 那条唯一收摊入口，回归测试在 `tests/electron/mirrorSession.test.js`。**该泄漏的用户可见症状**（2026-10-11 用户报「退出镜像后手机亮度调到最低而且不灭」）：`mStayOn=true` 让超时那条路走不到 `goToSleep`，显示策略就永远停在息屏前的 `policy=DIM`（`mBrightness` 正好等于 `mScreenBrightnessDimConfig`）—— **看着像"亮度被调低了"，其实是"卡在变暗档灭不下去"**，别去翻亮度代码（全仓库没有写设备亮度的地方）。**同日还量清了 `Hangup` 态的可操作性**（原为开放项）：触摸注入**不会被丢弃** —— `Hangup` 下注入「下拉通知栏」手势、**不唤醒**直接 `screencap`（Hangup 下 SF 照常合成，截图有效）拿到的是已展开的通知栏，全程 `mWakefulness` 稳在 `Hangup`；但**注入触摸不构成唤醒路径**（同一发 `input tap` 在普通 `Asleep` 下**同样唤不醒**，非 `Hangup` 特有）⇒ 醒不醒只认 `input keyevent 224`，长条那颗「恢复亮屏」仍是对外唯一的唤醒入口。复现配方见 `NATIVE_MIRROR.md` §排查记录 2026-09-29 那段下的 10-11 补注。
3. **设置页不再有「屏幕策略」**：`keepActive` / `turnOff` / `normal` 三选连同 `setDisplayPower(false)` 那条直调于 2026-09-29 整体删除 —— **不自动关屏幕**。（2026-10-10 用户点名把「关屏使用」放回来，但那是**右侧长条上他主动按的一格**（`kind:'screen'` → `setDisplayPower`），不是启动时替他就关；那条「自动」的删除没撤销。）老存盘里残留的 `screenMode` 由 `normalizeScrcpyConfig` 静默丢弃，不需要迁移。⚠️ 口径范围要认清：这条管的是「不熄屏、不代替用户按电源键」，**设备电源偏好现在一律不碰**（2026-10-18：会话期内写 `stay_on_while_plugged_in` 的那档保活已删，见 §0.2）。
4. **轮询/定时器 15 处**（§5）。可收口的是三条"UI 想知道设备状态"的轮询，以及建了不拆的 mDNS socket。
5. **按包名/机型的 app 特殊定制在可执行代码里已经清零**（§4）。别再去找"哪里在特判抖音"。
6. **裁切症状已结案**（用户 2026-09-28：原因他已找到，不用再查；根因未入库）。§3 只剩结构债；本轮收口的「显示像素只有一个主人」与「`newDisplay` 必填、不许有默认尺寸」两条已作为**刻意设计**写进 `ARCHITECTURE.md` §4，不再出现在待办里。
7. 最划算的结构刀是拆 `electron/adb.js`（全仓最大文件，8 个职责挤在一起）；透传再导出已经删干净了，剩下的耦合只是 `tests/electron/*` 用 `await import("../../electron/adb.js")` 按主题取符号 —— 拆文件要连这些 import 一起改。

---

## 1. 真 bug（用户能感觉到）

**当前没有未修的真 bug。** 2026-09-28 这一轮修掉的六条（B1/B3/B4/O10/D4/D7）与按决策删除的一条（B2）都已从本文移除，要细节查 git 历史或提交信息。

**从这批里挑出来的、仍然开着的两件**：

- **D7 欠真机验证**：多台设备同时广播时，`_adb-tls-pairing` 与 `_adb-tls-connect` 的实例名是否真的共用同一段设备标识 —— 目前的择优逻辑是按 adb 惯例 + 测试夹具推的，**没在两台真机上验过**。要做时先修现场：两台同时开无线调试，比对 `adb mdns services` 原文。
- **D4 的残留窗口**：别名表还没建立时（冷启动直接刷列表），同一台机器的两个传输地址会分到两把锁。实际链路里连接/心跳会先填好别名，窗口极短，但**不是零**。
- ⚠️ **老用户兼容已按 2026-09-28 的决定全部删除**，代价是**升级后这些东西重来一次**（不是丢设备上的数据，只是本地缓存/偏好）：① 旧收藏里按 adb 传输地址存的那些桶**不再并入**稳定标识（`collapseLegacy` + `favorites.json.bak` 已删）→ 老用户可能看到收藏少了几条，重新星标即可；② `scrcpyConfig` 不再读 localStorage 旧参数（`stored` 标志一并删）→ 首次升级后投屏参数回到默认；③ 快照里的内联图标不再迁移成文件 → 图标重拉一轮。别当成 bug 报回来，也**别再提"加一段迁移"**（见 §8）。

---

## 2. 工程优化与文档事实

- **O1 拆 `electron/adb.js`（8 职责挤在一个文件，全仓最大）**：adb 执行与错误归一 / 输出解析 / mDNS 发现与设备名 / 健康检查与快捷方式唤起时的重连 / 应用缓存与图标 / 稳定标识别名 / 应用操作 / 设备信息 / IPC 注册（这文件自己就注册二十多个 handler）。`tests/electron/` 已按这些主题分文件，主进程按同一刀切最自然；拆的时候要把测试里的 `await import("../../electron/adb.js")` 一起改指向。**L**
- **O5 应用列表 300+ 应用时的成本**：没虚拟化（每格一套 ContextMenu/Portal，`AppList.vue:460-537`）、`patchIcons` 整数组替换（`:81-89`）→ 每 20 个图标全表重排、`sections` 过滤两遍（`:68-78`）、搜索无 debounce（`:58-62`）。顺序：debounce + `sections` 合成一遍 → 真要扛 1000 个再上虚拟化。**M**
- ⚠️ **图标有效期有两个主人**（2026-09-28 我把图标拆成文件时**自己造的**债）：主进程 `electron/adb.js` 的 `ICON_TTL_MS`（决定文件还给不给）与渲染层 `src/components/home/AppList.vue` 的 `ICON_REFRESH_MS`（决定要不要再要一批），两者都是 7 天但**没有共同来源**，改一个忘一个的后果是"每次都重拉"或"过期了还不重拉"。收成一个（渲染层只信主进程：它不给就是缺）。**S**
- **O9 对话框是手搓的 Motion div**（`AppInfoDialog.vue`）：无焦点陷阱、无 Esc、无 dialog 角色；reka-ui 已在依赖里且已用其 Dialog/ContextMenu，换过去白拿可达性（`AddDeviceDialog` 2026-09-30 已换，照它抄）。**S**
- **O11 设备信息面板无数据时是空白**（`DeviceStats.vue:116` 只有 `v-else-if="stats"`，无空态/错误态）；写着「更新于」但不会自动刷新。**S**
- **O8 可达性细节**：几处 `outline-none` 没补焦点环（`Settings.vue:146,156`、`DeviceStats.vue:93,175`、`ScrcpySessions.vue:72,96,101`）；纯图标按钮无可访问名称（`PageHeader.vue:57`、`AppList.vue:405-427`）；`<html lang="">` 是空的（`index.html:2`、`mirror.html:2`）；`prefers-reduced-motion` 只在镜像页处理（`src/mirror/App.vue` 样式里的 `@media (prefers-reduced-motion)`）。**S–M**
- **O3 两套 IPC 访问方式并存**：主窗口走 `src/api/index.js` + preload，镜像窗口裸 `window.__anddriveIpc` + `CHANNELS`（`src/mirror/direct-session.js` 的 `ipc()`）。镜像页 `nodeIntegration` 有意为之，已在 `ARCHITECTURE.md` §1 写明边界；改 IPC 时两边都要看。**记录，不改**
- **O12 没有 CI**：`.github/` 不存在。本地门已齐（`typecheck` + `lint` + `test` + `format:check` + `verify-resources`），先串成一条 `pnpm verify` 再上 Actions。**S**
- **O13 渲染层零测试**：`tests/` 只覆盖 electron 与 mirror 纯逻辑。`useFavorites` 回滚、`needsIcon`/`patchIcons` 合并、`sections` 分组、`readableError` 都是纯函数，成本极低。**S–M**
- ⚠️ **我原先那句「关闭类按钮有 取消/关闭/断开 三种 = 不一致」是错的，撤回**：核对后它们是三种职责 ——「取消」关确认框、「关闭」关信息框（`AppInfoDialog`）、「断开」是确认框里的**肯定动作**（`confirm-label="断开"`）。同屏不会出现两个都表示关掉的词，不该强行统一。
- 「多设备不得静默降级」已落地到**启动与掉线后的接管**（2026-09-30；主动重连于 2026-10-11 删除）：见 `ARCHITECTURE.md` §4 多设备那段。
- 文档引用**改用符号锚点**（`waitForMdnsService`、`COVER_*`、`TEARDOWN_TIMEOUT_MS`…）：删代码会让行号集体漂移，2026-09-28 就漂了一次，换算时还发现两处**本来就错**的范围（`options.js` 的 bounds 常量、`mirror/session.js` 的调用入口）。新写条目请沿用符号锚点。

---

## 3. 镜像几何：裁切 / 铺满 / 黑边（症状已结案，只剩结构债）

**状态**（2026-09-28 用户口径）：**裁切症状的原因他已找到，这件事不需要再查**；根因**没有记进仓库**，本文与 `NATIVE_MIRROR.md` 都只有历史取证，别再据此重开调查。本节剩下的只是**结构性债务**（已收口的两条契约：显示像素单一主人 + `newDisplay` 必填，写进 `ARCHITECTURE.md` §4「刻意设计」）。

- **几何的两个主人**（这不算错，只是两套决策靠假设对齐）：主进程定窗口 bounds —— `electron/mirror/options.js` 的 `mirrorWindowBounds`（2026-09-29 起写死 850x600，不再按设备分辨率算，所以原来那组常量 `MIRROR_WINDOW_MAX_EDGE=1000` / `MARGIN=80` / `FALLBACK_RATIO=9/19.5` / 下限 320/280 已删），调用入口 `electron/mirror/session.js` 的 `startMirrorSession`；渲染层按窗口 CSS 算显示像素（`shared/scrcpyConfig.js` 的 `computeDisplayMetrics`）。两边靠「app 会铺满显示」这个服务端假设才不打架。⚠️ 2026-10-07 起 `mirrorWindowBounds` 又按设备画面比例 fit 可用区（不再是 850x600，850x600 只剩读不到设备信息时的兜底），这一段的旧描述没跟上。⚠️ **2026-10-16 起两档两套形状**：采主屏那档照设备画面比例 fit 可用区（`mirrorWindowBounds` —— ⚠️ 同日更晚一轮把内缩归零，「浮动态再按新内缩重 fit 一次」那一步**已删**，现在就是一次 fit）；独立虚拟屏那档走 `mirrorVirtualWindowSize` —— **920 x 660 两个常量**（`MIRROR_VIRTUAL_WINDOW_WIDTH` / `MIRROR_VIRTUAL_WINDOW_HEIGHT`），**不读设备分辨率也不读 Mac 分辨率**，**不重 fit**（尺寸是用户点名的固定值，长条浮不浮都不改窗口）。这一档的形状与任何屏幕无关（那是我们自己建的 flex 显示），设备分辨率只剩「算密度」与「读不到就退 850x600」两个用途。⚠️ 早前试过的「缩 0.75 档」（`MIRROR_VIRTUAL_WINDOW_SCALE`）、「设备比例转置」（`mirrorLandscapeSize`）、「宽 920 + 高按 Mac 屏比例」**都已删除**，别照着旧记录找。见 `NATIVE_MIRROR.md` P3 那条。
- **⚠️ 内缩那两条契约已随 2026-10-16 归零，留档**（原文：2026-10-14 起内缩是「一档两值」……主进程的窗口尺寸 / 比例锁余量 / `initialCss` 与渲染层的 `.mirror-main` 判据必须用**同一个** `railFloating`，翻转时由 `mirror:railFloat` 把结论从渲染层报回主进程重设比例锁（`session.js` 的 `relockAspect`）。这是一条**跨进程的隐式契约**：以后再加「哪一档少占一截」的东西，要么也走这条上报，要么把判据整个搬到一侧 —— 两边各写一套判据就会在阈值附近自己来回跳。）—— 现在 `mirrorScreenInsets()` **恒 0**（画面 = 窗口）、`mirrorRailFloats()` **恒真**（长条改成浮在画面顶部的胶囊、不占布局），「一档两值」这件事不存在了；`mirrorRailFloats` / `railFloating` / `mirror:railFloat` / `relockAspect` 这套链路**代码仍在**（只是值恒定），哪天要恢复内缩就照原文那条契约做。
- **⚠️ 已作废**（原文：浮动态的判据输入是「窗口里那一格」，不是「画面」—— `mirrorRailFloats` 的入参、`onScreenPointerMove` 的 `inScreenArea`，两处都按 `.mirror-main` 的矩形量）：2026-10-16 起 `mirrorRailFloats` **没有入参**（恒真）、`inScreenArea` **已删除**，窗口态的触发改成挂在胶囊元素自己的 `pointerenter` / `pointerleave` 上（DOM 自己知道那个矩形，不必再算一套）。
- **浮动态顶上那一条是拿不回来的触控区**（2026-10-14 第四条）：那一档没有标题栏 ⇒ 头部那条 `.mirror-float-drag`（整窗宽 × `MIRROR_TITLEBAR.floatDragHeight`）就是**系统的拖窗区**（`-webkit-app-region: drag`，双击顶边那套行为归系统），chrome 的显形触发**不再从这条上挖**（第十七轮把那截 12px `no-drag` 触发带删了 —— 它让顶边最上 12px 拖不动），只剩"从画面里往上踏进这条"那条 `pointerout` 与胶囊命中区 ⇒ **鼠标从窗口外直接压到顶边不显形** ⇒ **手机画面最顶这么多像素收不到触控**。这是用户在三个候选形状里**明确选定的**代价（另两个候选是左上角小方块、右半条），别再当 bug 报回来。⚠️ **2026-10-17 三次加高**：第六轮「可拖拽高度再加4px」12 → 16，**第八轮「可拖拽区域再加高5px」16 → 21**（这两次三颗的纵坐标都跟着一起走 —— 当时守着硬等式 `floatLightY === floatDragHeight`），**第九轮「拖拽高度再加5px」21 → 26**（这一次三颗同时要上移 ⇒ `floatLightY` 21 → 16，**硬等式作废、三颗压进这条 10px**：探针台实测三颗只吃"按下"、不吃"移动" ⇒ 压进去不会让 hover 闪断，代价只有灯本身那一小块按下是点灯；理由与实测见 `options.js` 那段注释与 `NATIVE_MIRROR.md` P3「第九轮」），代价区随之变成 26px。⚠️ 小方块那版当天就被打回（「app 投屏后不能拖拽了」）—— 那块地方本来就盖着 AppKit 画的**三颗彩虹键**（画在网页内容**之上**、CSS 盖不住也命中不到），方块中间根本抓不到，可抓的只剩几条缝。**记录，不改**
- **胶囊可拖的落点是"一次性状态"，不进任何布局**（2026-10-16 第二轮，用户「右侧操作栏可拖动」）：`railPos`（胶囊左上角，窗口内容区坐标系）只在渲染层，走 `--rail-x/y` + 根节点 `is-rail-moved` 那条 CSS（`inset: 0 0 auto auto` → `left/top + translate`），**主进程一无所知** —— 它不占布局，窗口尺寸 / 比例锁余量 / `initialCss` 一个数都不受影响。⚠️ 三条要记住：① 默认位置（贴右上）与"按下那一刻"必须**逐像素一致**，否则按下时胶囊会跳（`--rail-x/y` 写的就是按下时量到的 `getBoundingClientRect`）；② **不持久化**（与 `railPinned` 同类），窗口 resize 时 `syncRailDock` 会重夹一次（胶囊可能已被拖到新窗口外面）；③ 纯换算在 `src/mirror/railDock.js` 的 `clampRailPos`（横纵各夹一遍、`pad = 0` —— 露到窗口外那截会被窗口裁掉）。⚠️ 顺带记一笔：窗口态 `.mirror-rail` 的宽度**必须显式 `max-content`**（基础样式那条 `width: var(--rail-w)` = 满屏那档的 86 会把命中区钉得比胶囊还窄，胶囊宽度是内容撑开的）。⚠️ **同日第三轮补两条（用户报「悬浮的操作栏按钮不能点了」）**：④ **`setPointerCapture` 只能在"挪过阈值那一拍"调，不能放 `pointerdown`** —— Chromium 会把兼容鼠标事件一起重定向到捕获元素，`click` 落到面板上、按钮全点不动（点 = 点 / 拖 = 拖，两条路必须分开）；⑤ 拖动那对 `pointermove/up/cancel` 挂 **`window`**（`attachRailDragWatch` / `detachRailDragWatch`，`onBeforeUnmount` 里摘），挂面板上时"按住往外拖"会在迈过阈值前滑出胶囊那 3px 边距 ⇒ 收不到 move、当场哑掉。⚠️ 这两条**合成事件测不出来**，验收要用 CDP `Input.dispatchMouseEvent`（`button` + `buttons` 都要带）。⚠️ **同日第四轮再补一条（用户：「悬浮按钮点击后变为白色，和背景同色了」）**：⑥ 窗口态那组 (0,4,0) 选择器会把「开着」那三颗的填色**静默压掉**（`.mirror-rail__key { background: transparent }` 压过 `.is-active { background: var(--rail-accent) }`，但 `color: #fff` 留下了 ⇒ 透明底 + 白图标 = 消失）⇒ 已在窗口态显式补回 `background`，**`:hover` 也补了**（不补则悬停又变透明）。以后在这一组里加/改任何成对表达状态的属性（`background` / `color` / `border`），都要回头确认状态规则没被压掉一半。
- **渲染层手写 letterbox**：`src/mirror/App.vue` 的 `syncCanvasBox`（min-scale + 取整 + `objectFit:'fill'`）重新实现了 CSS `object-fit: contain`；有 3 条触发路径（ResizeObserver / `sizeChanged` / `meta`）+ 「尺寸未知先拉伸、之后重贴」的两段式兜底。
- **遮罩/重排状态机约 90 行**：`src/mirror/App.vue` 的遮罩那一块（`armCover/endCover/coverForReflow/cancelCover/onFrameSizeChanged`、`reflowGate`、`aspectDiffers` 容差 0.02），只为盖住 resize 闪烁；`displayFollow.js` 的 `createReflowGate` 注释自陈是盖在早先「只看时间」的修复之上。建议收口成**只以 `reflowGate` 为单一判据**。**M**
- **未结的另一半**：`resizeDisplay` 不带 dpi，档位只在开会话时生效（中途换档就 1dp≠1CSSpx）。AndroMeld 的 resize 命令带 dpi（三个 int w/h/dpi），要跟就得**扩我们自己的协议** —— 那才能做到"窗口任意大也不掉清晰度/不漂移"。**M–L**
  - ⚠️ 2026-10-18 复核：这条的**方向要先定死再动手**。上游 `Controller.java:879` 的 `resizeDisplay(width, height)` 确实没有 dpi，但 Android `VirtualDisplay.resize(w,h,densityDpi)` 本身吃 dpi ⇒ 缺的只是传输。**更要紧的是：dpi 固定正是"拖窗口换版式"的机制本身**（实测抖音主视频层 1100px 满幅、1150px 起让宽 ⇒ ≈510–532dp 档），做成"dpi 跟随窗口"会让 dp 恒定、版式不再跟换。所以这一项现在唯一站得住的用途是**换形状那一刻重建显示**（横竖切换时把长边 dp 拉回与主屏一致，字号/档位不至于歪）——那需要一条真正的"重启会话"通道（`direct-session.js` 的 `startSession` 可重复调用，但 App.vue 侧的 decoder/renderer 复位没做过），**M**，且画面会断一次。
- 顺带的真实缺陷（正常窗口尺寸不触发）：上游 `NewDisplayCapture` 对 flex display 用 `Size.constrain(constraints, false)` **逐维裁剪**，越界时显示形状与窗口形状脱钩（5600x5600 → 比例 1.296）。这台机 h265 上限**短边 4320 / 长边 8192**，倍率 3 下窗口任一边 >~1440 CSS px 就越界。
- 未验：只有竖屏排版、没有宽布局的 app 在横形显示上会怎样；真机反馈后再决定要不要按包豁免（但注意 §4 的"仓库不留单 app 适配"）。**2026-09-29 起窗口固定 850x600（横屏），这从边角情况变成了默认形态**，优先级该往上提。

---

## 4. App / 包名特殊定制：**代码侧已清零**

- 抖音适配随 `081f110` 删干净；`NATIVE_MIRROR.md` 写明「仓库不留单 app 适配」。全仓（`src/` + `electron/` + `shared/`）**没有任何按包名 / 应用名 / 机型 / 厂商分支的可执行代码**。历史产生过的 `padMode.js`、`kickDisplaySize`、`relayout.js`、`frameProbe.js`、`tablet` 模式、按包豁免全部删除。
- 仅剩注释痕迹：`shared/scrcpyConfig.js` 的 `DISPLAY_QUALITY_TIERS` 注释（默认档位选 sharp 的理由是抖音顶部 tab 像素硬编码）、`electron/mirror/appSession.js:5-6`（引 MIUI `SecondaryDisplayLauncher` 行为）、`src/mirror/displayFollow.js:9`、测试 fixture 里的 `com.ss.android.ugc.aweme`。
- 仍在跑的**设备类别分支**（不算 app 定制，但属特殊处理，保留还是收敛需拍板）：跳过 `emulator-*` 有三处（`listConnectDevices` / `getConnectedDevice` / `resolveDeviceStableId` 附近）；`getConnectedDevice` 优先带 `:` 或 `._adb-tls-connect` 的无线 serial；设备网络信息里优先 `wlan` 网卡；设备名读 `ro.product.marketname`（小米口味）。
- **仍在跑的产物分支（2026-10-07 起）**：设置页「大屏模式」决定用哪一份随包 server（判据只在 `shared/scrcpyConfig.js` 的 `scrcpyServerResource`），默认是上游原生那份 —— 于是补丁的三个 prop `debug.anddrive.vd.isr` / `.pres` / `.rot` **默认路径已经用不到了**（产物里没有那些代码），只有开关打开才是既定接口。要 A/B 两条产物：`SPIKE_SERVER=patched pnpm mirror:spike …`。

---

## 5. 轮询 / 定时 / 调度（15 处）+ 死代码（X 组）

### 5.1 轮询与定时器

**主进程**

| 位置 | 周期 | 做什么 | 判断 |
| --- | --- | --- | --- |
| `electron/mdns.js` 的 `QUERY_INTERVAL_MS` | 1000ms | PTR 重查，且 `adb.js` 的 `ensureConnectBrowser` 起的 browser **没有 stop 路径** | **该修**：常驻 1s 组播 + UDP socket 只换一个 TXT 字段（= **D9**） |
| `electron/adb.js` 的 `waitForMdnsService` | 1000ms | 轮询 `adb mdns services`；函数末尾那句 `return new Promise(() => null)` 就是**永不 settle 的取消语义** | **该修**：改事件驱动；取消要 reject 明确的"已取消" |
| `electron/adb.js` 的 `STATS_CACHE_TTL_MS` + `getDeviceStats` | 30s TTL | 设备统计缓存，与渲染层 1s 轮询叠成两层节流 | 与设备状态推送一起收口 |
| `electron/main.js` 的 `TEARDOWN_TIMEOUT_MS` | 3s | `TEARDOWN_TIMEOUT_MS` 与 `runDeviceTeardown` 赛跑 | 保留（退出兜底） |
| `electron/main.js` 的 dev 孤儿看门狗（查 `process.ppid === 1`） | 1000ms | dev-only `ppid===1` 孤儿看门狗 | 保留（dev 专用） |
| `electron/permissions.js:113` | 2000ms | `dns-sd` 探测「假设已授权」兜底 | 保留，但文案要说明是推测 |

**渲染层**

| 位置 | 周期 | 做什么 | 判断 |
| --- | --- | --- | --- |
| `src/App.vue` 顶部的 `*_INTERVAL_MS` 两个常量 | 1s / 5s | 发现 / 心跳两个魔数（重连那个 3s×10 随功能一起删了）| 至少提成常量组；`healthLoop` 里切设备时 `continue` **不 sleep 就重查**，有 busy-spin 风险 → **该修** |
| `src/App.vue` 的 `discoverLoop` | 1s | `discoverLoop` 被 **4 个调用点**重启（`connect` / `handleConnectionLost` / `startRecovery` / `disconnect`） | 收成单入口 |
| `src/composables/useScrcpySessions.js` 的 `POLL_INTERVAL_MS` | 2000ms | 会话列表轮询 | **三条状态类轮询合成一条主进程事件推送** |
| `src/mirror/direct-session.js` 的 `watchAppStolen` | 2500ms | `watchAppStolen` → 每次设备侧 `dumpsys window \| grep -A4 \| grep -oE`（`adb.js` 的 `getAppTask`） | = **D8**：改成 focus / `visibilitychange` 时查一次；`decoder.sizeChanged` 是免费事件源 |
| `src/mirror/direct-session.js` 的 `waitForDisplayId` / `ensureAppHere` | 100ms×1500ms / 4×400ms | `waitForDisplayId`、`ensureAppHere` 重试环 | 补的是 `startSession` 从 server stdout 正则捞 displayId 的脆弱解析；服务端把 displayId 传出来就能一起删 |
| `src/mirror/App.vue` 的 `COVER_*` 常量与 `showNotice` | 420/3000/80/150/2400ms | 遮罩状态机 + 提示自消 | 见 §3，随遮罩收口一起简化 |
| `src/mirror/displayFollow.js:23,117` | 250ms | **debounce，刻意设计 + 有单测** | **别当轮询删**（理由见 `ARCHITECTURE.md` §4） |
| `src/mirror/audio.js:8-10,74-75,142` | 0.08/0.4/0.03s | 音频排程余量、队列阈值 120 | 保留 |
| `AppList.vue:35-39` | 20 / 3 / 7天 | 图标批次与并发 | 快照串行锁 + 图标落盘后，一批不再改快照；剩 O5 的渲染重排成本 |

> 顺带纠正一处误记：代码里**唯一的「90」是 `adb.js` 的 `CACHE_MAX_AGE_MS = 90 天`**（应用快照过期），不存在 90s 冷却。

### 5.2 X 组：死代码清理

**2026-10-01 一批已交付并从本节移除**（细节查提交信息）：api 透传壳（`src/api/index.js` 改名为直接绑 preload 函数，调用点不动）、`ConfirmDialog.vue` 的 `cancel`/`close` 双 emit 合成一个出口、`src/mirror/session.js` 并入 `direct-session.js`、`displayFollow.js` 的 `lastSentKey` getter（测试改断言行为）、serial/package 校验收口到 `electron/validators.js`（谓词共用、抛错/回 null 由入口自己定）、`adbExec`/`adbExecSafe` 的 args[0] 嗅探（改 `(command[], timeout?)` 显式签名）。

**仍然开着的**（要么不是零调用，要么删/改会动到行为或结构，所以不能当死码删）：

- `electron/mirror/appSession.js` 单调用方（`mirror/session.js`），但它有独立单测：内联进依赖 Electron 的文件反而测不了 → **决定不内联**。
- 目录名与版本号的漂移：缓存目录仍叫 `apps-v1`，版本常量已是 `CACHE_VERSION = 2`。**已复核不致命**（读写同一常量，不会每次启动作废），只是名字骗人。**S**

### 5.3 会话归属与跨层混淆（改动要谨慎）

- 两套「session」概念撞车：`useScrcpySessions`（主进程窗口注册表，UI 轮询）vs `direct-session.js` 的 `current`（每窗口 scrcpy 客户端）。
- 字段所有权倒挂：`electron/mirror/session.js` 的 `mirrorState` 上报把 codec / hasAudio 这些**渲染层拥有**的字段存进主进程记录；`startMirrorSession` 的复用与新起两条路径返回**不同形状**（一条带 `reused` 与快照字段，一条只带 id/serial/packageName/label/startedAt）。
- 状态双份：同文件的 `pendingInit` 同时下发原始 `config` 与主进程派生的 `prefs`，渲染层再规范化一遍（`options.js` 的 `normalizeScrcpyConfig` / `resolveNativeCodec` / `resolveRuntimePrefs`）；`turnScreenOff` 主进程决策、渲染层发控制消息执行。
- 通道命名说谎：`mirror:appTask` / `mirror:moveTask` 注册在 `adb.js` 末尾的 `ipcMain.handle` 那一段（`mirrorAppTask` / `mirrorMoveTask`）。
- 设备状态编排由渲染层定时器驱动（`direct-session.js` 的 `reclaimApp` + `watchAppStolen`）。搬回应用一律用 `am display move-stack`，**绝不 force-stop**。

---

## 6. 功能点子（按是否需要授权分组）

### 6.1 只用 adb / shell uid，不需要用户点头（性价比最高）

| # | 功能 | 可行性依据 | 规模 | 对应 |
| --- | --- | --- | --- | --- |
| F1 | 一键截图到 Mac（同时进剪贴板） | `exec-out` 通道仓库已在用，`screencap -p` 无需权限 | S | P2-3 |
| F2 | 文件互传（拖拽 push/pull + 进度） | `adb pull` 已用于导 APK；进度按字节算，别解析 pull 的 stderr | M | P2-2 |
| F3 | APK 拖拽批量安装 | 安装链路已跑通（`install -r`） | S–M | P2-1 |
| F4 | ~~镜像里的系统动作键（返回/Home/多任务/音量/电源）~~ | 2026-09-28 整套删除；**2026-10-10 部分放回**：返回 / Home / 多任务三个进操作条（`kind:'key'`；⚠️ 2026-10-16 起那条从「窗口右侧 86px」改成**画面顶部右侧的玻璃胶囊**；**2026-10-17 第十一轮再改：胶囊上只留一颗展开键，这三个连同其余开关全进它落下来的下拉**（用户：「单个 app 投屏时删除掉返回上一屏，回手机桌面，多任务卡片按钮。外面只留一个按钮，点击这个按钮会展开下拉，其他按钮都在这个下拉里」，统一下拉）），见 `NATIVE_MIRROR.md` P3），音量 / 电源仍无入口。`kind:'action'` 那层通道没恢复。原 `D2/B2` 一并关闭 | — | — |
| F5 | 应用元信息增强：标注「固定竖屏 / 不可调整」 | helper 自己拼 JSON，加字段便宜（`helper-app/.../ListMain.java` 的类注释是契约）。正好解释用户常问的"为什么这个 app 投出来中间一条" | S–M | — |
| F6 | 权限 / appops 面板 | shell uid 有这些权限；MIUI/HyperOS 可能拦，要按 OEM 分支并给失败出口 | S–M | — |
| F7 | 「把手机带到无线调试二维码页」 | helper 里的 `QrPairActivity`（manifest `:11`）**Mac 侧从来没调用过**；已连接时一条 `am start` 就够。适合放进"添加第二台设备 / 无线调试失效"两个入口 | S | P3-5 |
| F8 | logcat 面板 + 崩溃过滤 + 导出 | `adb logcat` 流式；面板关闭要杀进程（复用 `runDeviceTeardown` 钩子） | M | P2-6 |
| F9 | 音频-only / 反向转发 | **音频-only 做过又删了**（2026-10-11 当天）：音频拆成一条 `video:false/audio:true/control:false` 的独立会话、悬浮栏起停它来切「声音在电脑 / 在手机」，实测一次切换要 1.8–3.5s 才出首个音频包（还要每窗多推一次 733KB jar），不值 ⇒ 删回「音频在画面会话里 + 设置页那一项只影响下次开会话」。**2026-10-14 同一个形态又回来了，但理由完全不同**：用户报「开两个镜像声音重叠 / 关一个声音回到手机」⇒ 音频改成**设备级、每设备一条**（镜像会话恒 `audio:false`，另起一条纯音频会话由该设备最早的窗口承载、关窗时移交），见 `NATIVE_MIRROR.md` §2.1 与 §3「音频转发」那条。**反向转发（`adb reverse/forward`）仍未做** —— 那是 shell 级 | S | — |
| F10 | 存储面板 + Finder 挂载（**可写**） `[x]` | **已落地**（2026-09-29）：`shared/storageVolumes.js` 按卷建模（内部存储 / 可移动卡 / 根目录），入口是设备名后第二个图标，设备信息弹层里的存储两行随之删除。挂载 = 本地 WebDAV（`electron/webdav.js` + `devfs.js`）挂到 `~/Volumes/<设备> <卷>`，走 `mount_webdav`，**只读**；面板是**三格横排**（相机 / 内部存储 / 根目录，相机是从内部存储派生的 `DCIM` 目录、不是卷），未挂载给「挂载」，已挂载给「打开 + 取消挂载」 | — | P2-? |

**F10 当初的两条路（2026-09-29 选了 B1 并已落地；B2 仍然是唯一能拿到"原生 Finder 观感"的路，留档）**

AndroMeld 那套「挂载」不是 adb 命令，也不是 FUSE：随包 `Contents/PlugIns/AndDriveFileProvider.appex`
（bundle id `com.catchingnow.andfiles.fileproviderextension`，`NSExtensionPointIdentifier =
com.apple.fileprovider-nonui`）是个 **macOS FileProvider 扩展**，「挂载/弹出/打开」=
向 `NSFileProviderDomain` 注册/注销一个 Finder 卷。词表能对上：`mount.segment.{camera,sd_card,root}`、
`mount.control.{mount,eject}`、`mount.action.{register,refresh,remove}`、
`app_state.no_finder_mount`。所以要"抄"它，抄的是扩展，不是命令。

- **B1 本地 WebDAV + `mount_webdav`（推荐，Electron 里能做完）**：主进程用 `@yume-chan/adb` 起一个
  只监听 127.0.0.1 的 WebDAV，再 `mount_webdav` 挂到 `/Volumes/…`，弹出用 `diskutil eject`。
  不需要 appex、不需要额外安装、不需要 entitlement；顺带把 F2 文件互传的读写底座一起拿到。
  代价：Finder 侧缓存与增量得自己做对，根目录在 shell uid 下只能读到全局可读的那部分（本机实测
  `ls /` 可列、`ls /data` 拒绝），要读全得走 root。
- **B2 原生 FileProvider appex（等价于 AndroMeld）**：Finder 观感最好（原生图标、缩略图、增量），
  但要新增 Swift 扩展 target、签名 entitlement、`electron-builder` 嵌 `PlugIns/`、扩展与主进程 IPC。
  按多天算，且和现在的打包链路冲突。

**容量口径（2026-09-29 与竞品逐位对齐，别再改回去）**

采集只有一条路：helper 的 `StorageMain`（`app_process`，shell uid）→ `shared/storageVolumes.js` 建模。
内部卷的总容量**不走 StatFs**，走 `IStorageStatsManager.getTotalBytes(null, "com.android.shell")`
= 528,000,000,000；可用量走 `StatFs(path).getAvailableBytes()`；已用 = 总 − 可用 = 255.8 GB → 48%。
这三个数与竞品在同一台机器上的读数逐位相同，也和手机设置一致。

踩过的三个坑，别再踩：

1. **`df -k` / `stat -f`（= Java `StatFs`）/ `dumpsys diskstats` 三者完全一致，但都是文件系统容量**
   （这台机 512.4 GB），比设置页少 ~15.6 GB 保留区 —— 拿它当"总共"就会永远和手机设置对不上。
   显示侧另外还有一处：必须按 **1000 进制**（`src/utils/format.js` 的 `formatStorage`），
   按 1024 进制会把 512 GB 的机器显示成 477 GB。内存仍按 1024（`formatBytes`）。
2. **`StorageManager.UUID_DEFAULT` 原样送进服务会抛 `Failed to find storage device for UUID 41217664-…`**，
   传 **null** 才落到默认卷（实测 null → 528000000000）。
3. **app_process 里造不出 shell 包上下文**：`createPackageContext("com.android.shell", IGNORE_SECURITY)`
   拿到的 `getOpPackageName()` 仍是 `"android"`（竞品用 `getSystemService` + 这个上下文能过，我们不行），
   所以直接打 binder、把 `callingPackage` 显式传成 `com.android.shell`（uid 2000 与它自洽，服务侧
   `watchUid` 才不报错）。方法按名字找，不绑版本。

`VolumeInfo` 常量：TYPE_PUBLIC=0 / TYPE_PRIVATE=1 / TYPE_EMULATED=2；**内部卷 = type 2 且 id 以
`emulated` 开头**，TYPE_PRIVATE 只是它的底层挂载点，不单独列行。竞品那条**分段用量条**的数据源是
它 helper 的 `apps` 命令（逐包 `StorageStatsManager.queryStatsForPackage` 累加 app/data/cache），
不是一次调用能拿到的。

**挂载落地后的实测与边界（2026-09-29，同一台 2509FPN0BC 无线 adb）**

- 挂载 0.4s、列一层目录 0.5s、经挂载点读 2.6 MB 文件 1.3s 且**字节与 `adb exec-out cat` 完全一致**；
  一次「挂载 + 列根 + 读一个文件」总共只有 13 个 HTTP 请求（macOS 不会把它拆成海量小请求）。
- `mount_webdav` 允许普通用户挂到**任意自有目录**，所以挂载点放 `~/Volumes/`；
  `/Volumes` 建目录要管理员，别往那儿写。
- **可写**（2026-09-29）：PUT/MKCOL/DELETE/MOVE/COPY 已落地，真机验收过 —— 2.6 MB 二进制经挂载点
  写进手机后 **sha256 与本机完全一致**，改名与删除也生效。写用 `adb push`（先落本机临时文件）：
  **不能走 `adb shell "cat > 文件"`**，那条经过 pty 会改坏二进制；这版 adb 的 `push` 又不吃 stdin。
- ⚠️ **必须是 WebDAV Class 2（会答 `LOCK`）才可写**：`man 8 mount_webdav` 写明连 Class 1 服务器时
  即使没要求也会强制 `rdonly`。锁只是记账（同一路径给个 opaque token，UNLOCK 幂等回 204），
  不做并发强制。`dav` / `ms-author-via` 头**每个响应都要带**，漏一次 `mount_webdav` 就静默挂不上
  且不报错（踩过）。
- 访达自造的 `.DS_Store` / `._xxx` / `.Spotlight-V100` 一律**吞掉**（回成功但不落手机），
  所以从 Mac 往卷里 `touch .DS_Store` 会看到 EPERM —— 这是预期。
- 媒体扫描**不用我们做**：实测 `cp` 进 DCIM/Camera 的照片立刻能 `content query` 查到（Android 16
  的 FUSE 自己通知 MediaProvider），广播是多余的。
- 按卷决定可写：`/`（根目录卷）在 Android 上是只读文件系统（实测 `touch /x` → Read-only file system），
  所以 `readOnly` 挂在 adapter 上，面板那格标「只读」。
- **热路径走 adb sync 长连接**（2026-09-29）：`electron/devfs.js` 用 `@yume-chan/adb-server-node-tcp`
  建一条 per-serial 的 `Adb` 连接，列目录/取属性/读/写全跑 `adb.sync`（它自带 socket 池）。
  实测（同一台机、无线 adb）：`createAdb` 11ms（spawn 一次 adb ≈ 300ms）、895 项目录 readdir 111ms
  （shell `stat -c` 200–360ms）、RECV 2.6MB 208ms（`exec-out cat` 1.3s）。设备断开时连接随
  `onDeviceTeardown` 一起关掉。
  - ⚠️ **必须显式传 `compression: 0`（None）**：`@yume-chan/adb` 的 `chooseFormat` 在设备支持时会自动升到
    **Zstd**，而这一跳是本机 adb server、根本不过网络，压缩纯属倒贴 —— 实测写 2.6 MB 自动档 **4.4s**，
    关掉后 **433ms**。那个枚举没从包导出，值取自 AOSP `file_sync_protocol.h`（None=0/Brotli=2/Lz4=3/Zstd=4），
    改的时候别按名字去找。
  - sync 没有对应操作的（带偏移的读、`mkdir/rm/mv/cp`）也走**同一条连接上的 `exec:`**
    （`adb.subprocess.noneProtocol`，不分配 pty 所以二进制安全；但仍经设备侧 `sh -c`，参数必须自己引）。
    全文件读与元数据操作已经不再 spawn adb 进程。
- **开文件慢的两次真因（2026-09-29 实测，别再照直觉改）**：
  1. 带 Range 的读原先用 `tail -c +N`：设备侧要 350–830ms。换成
     `toybox dd if=<f> bs=1M iflag=skip_bytes,count_bytes skip=<字节> count=<字节>` 后是 100–150ms，
     **字节精确**且不用本机截断（`openDeviceFile` 第三个参数就是长度）。
  2. 访达每打开一个文件会**逐层 PROPFIND 解析路径**（实测一次开视频 12 次）。加了
     `createTtlCache`（stat 与目录清单，TTL 2s，按 serial 隔离，写操作精确失效"自身+内容+父目录清单"）：
     同样 12 次查询冷 395ms → 热 **20ms**；新建文件后立刻列父目录仍然看得见（失效路径真机验过）。
  合起来：开视频那三步（PROPFIND + 头 1MB + 尾 1MB）现在 **674ms**，其中大头是尾块 1MB 的传输本身。
- **窗大小按"访问形状"分两档，大窗在背后补**（2026-09-29 改，`planWindowFetch` + `prefetchWindow`）：
  未命中时同步只取 `max(请求长度, 256 KB)`；只有这次请求**正好接在上一窗尾部**（播放/拷贝的形状）
  才按 2 MB 档取，并立刻在背后把它补满 8 MB 大窗。
  - ⚠️ 旧规则"不管请求多小都按 2 MB 起取"是给图片夹造的祸：访达要缩略图就是每个文件读文件头
    100–230 KB，一开文件夹就是几十个文件各拉 2 MB。**同轮 A/B（2509FPN0BC 无线，24 张 12 MB 照片
    并发 6 路各读 128 KB）：旧规则墙钟 4175ms（单张平均 823ms）→ 新规则 649ms（平均 129ms）**。
  - 顺序读不能跟着缩小（实测同一串 40×64 KB：小窗档 800ms，2 MB 档 350ms）—— 所以要分两档，
    不是把下限一刀调小。
  - **别把大窗算进用户正在等的那一块**：把"顺序读就同步取 8 MB"写成这样，播放式读从 350ms
    劣化到 900ms（8 MB 的传输全算在第二个 64 KB 请求上）。补窗必须放背后。
  - ② 未命中时只取被要求的 64 KB 也太慢（整窗落地前每个分块各自往返一次）—— 这条仍然成立。
  - ① **"背后预取整窗更慢"作废，别当结论用**：那组数是带着下面 `storeWindow` 那个守卫 bug 量的
    （换偏移量的新窗被旧窗挡下，取回来的整块直接丢掉），所以它测的是"白取"而不是"预取抢链路"。
    现在后台补窗是正常路径，别再拿那条旧结论否它。
- ⚠️ **"要不要整份留在本地"必须按真被取走的字节算，不能按请求长度算**（2026-09-29 修）：
  访达对每个文件都发一条"从这个偏移一直到文件尾"的读、实际只要前几百 KB 就收手；按请求长度累计时
  相册里每张 12 MB 照片都被判定成"值得物化"，于是每张白拉一整份。现在由 `noteServed` 只累计
  窗口真正交出去的字节，流式路径（客户端本来就在整份读）根本不触发物化。
- ⚠️ **缓存条目随时可能消失，两条崩溃路径（2026-09-29 修，都是能把主进程带崩的）**：
  1. `fileCache.read` 原来直接 `createReadStream(path)`，而它是**延后开文件**的：条目正当中被
     LRU 淘汰或 `invalidatePath` 删掉，就会抛一个没人监听的 ENOENT。现在先 `await open()` 拿到
     FileHandle 再交流，打不开就返回 null（调用方正好按"本地没有"走设备侧）。
  2. 任何一路读流报错都不能没人接：`webdav.sendFile` 现在 `stream.on('error', () => res.destroy())`。
     `pipe` 不转发源头的 error，没监听就是未捕获异常（回归测试：删掉那句就红）。
- ⚠️ **别拿这台机器的绝对毫秒当结论**：无线 adb 吞吐抖得厉害，同一个"从头读 2 MB"在不同轮次
  量到 446 / 471 / 723 / 2808 ms。可信的是**同轮内的相对量**（窗内请求 0–1ms vs 窗前 100–350ms、
  40 次逐条目属性 13ms vs 冷 440ms+）。要判绝对性能得换 USB 或让用户体感定。
- 命中窗口时响应直接 `res.end(buffer)`，不要走 `stream.pipe(res)`：数据已在内存，走一遍流
  每次多 ~70ms（实测）。
- ⚠️ **`storeWindow` 的"别拿小窗盖大窗"必须同时比 `start`**（2026-09-29 修）：写成只比长度时，
  换偏移量的新窗会被旧窗挡下 —— 越过第一窗之后每个请求都重取一整块又被丢弃，且完全没症状
  （数据是对的，只是慢）。实测播放式 5MB：修前 **14.5s（0.3 MB/s）**，修后 **1.0s（4.9 MB/s）**。
  存放规则已拆成 `electron/readWindow.js` 并带回归测试（把守卫改回只比长度，测试立刻红）。
- **内容缓存 = 抄 Sideport 的物化**（`electron/fileCache.js`，2026-09-29）：第一次读某个文件时
  除了把要的那段给它，还在背后把整份拉到 `userData/file-cache/`；之后所有读（含拖进度条的随机
  seek）走本地盘。真机实测（12 MB 的 jpg）：首读 4 MB **560ms** 并触发物化，等它落地后尾段 1 MB
  **22ms**。键里带 `size + mtime`，所以手机侧改过的文件自动落到新键，不需要"检测变更"。
  上限：单文件 2 GB（`MATERIALIZE_MAX_BYTES`）、整盘 4 GB（按 atime LRU 淘汰）。
  - ⚠️ **之前记的那组"2ms / 9ms"不成立**：`fileCache.materialize` 要的 fetch 是**解析成 Buffer**，
    而 `devfs` 交上去的是 `{ stream, close }`，`sink.write` 收到对象当场抛错被 catch 吞掉 →
    物化在产品里一次都没成功过，缓存目录永远是空的。契约改动必须两边对齐（现已统一为 Buffer）。
  - ⚠️ **写入端要按需创建，清理要先等 `'close'` 再 `unlink`**：`createWriteStream` 是**延后开文件**的，
    一字节没写就 `destroy()` + `unlink()` 会删在 open 之前，实测留下永远清不掉的 `.part`（堆在缓存目录
    里就是白白占预算）。现在第一轮就在让路的话连文件都不开。
  - 让路是有代价的：258 MB 的视频按 `2MB 块 + 块间歇 800ms` 物化，实测只跑到 ~1.8 MB/s，
    整份要几分钟。这是"不和播放抢链路"换来的，不是 bug。
  物化的让路判据必须是**"这个文件最近没被读"**（`waitForFileIdle`，4 秒），不是"链路当前空闲"：
  窗内命中是 0ms，播放时链路永远看着是空的，判据写错就会让后台拷贝和播放抢同一条 8 MB/s。
  另抄两条：**同时在飞的设备操作限 6**（`MAX_CONCURRENT_DEVICE_OPS`，不限会排队堵死自己）；
  元数据操作改走 **`shell,v2,raw:`**（stdout/stderr 分开 + 真退出码，不再靠"有输出即失败"猜），
  老设备自动退回 `exec:`。
- ⚠️ **窗下限那条改完用户仍然说慢**（2026-09-29），真正的量级在下一条的"取一段要几次往返"上：
  缩略图是整份读，文件又小，固定开销比带宽先到。别只盯着窗大小。
- **图片夹真正慢的原因（2026-09-29 用挂载点实测，别再按"请求数"猜）**：`mount_webdav` 要缩略图时
  发的是**整份文件**一条 Range（实测 `bytes=0-<size-1>`，几十 KB 到 12 MB 都整份），所以每个文件
  都要走完一次传输，代价 = 文件大小 ÷ 链路速率 + **一次设备往返**。于是瓶颈落在"取一段要几次往返"上：
  - `toybox dd` 要**在设备上 spawn 进程**，100–400 KB 的小文件实测串行 **131ms/个**；同一个文件
    用 sync RECV（读够 `want` 就取消整条 RECV）只要 **45ms/个**。⚠️ `adb.sync.read(path)` 那个 API
    是**懒的**（实测 1ms 就 resolve，215MB 的文件也是），别拿它当"读完整份"。
  - 所以 `fetchBytes` 现在按偏移量分原语：**`start === 0` 一律 sync RECV**，只有从中间偏移取才 `dd`
    （RECV 不支持偏移）。并发 6 路整份读 12 张小图的 A/B：**dd 平均 26–28ms/张 → RECV 17–19ms/张**。
  - 经挂载点整份读小图（冷，无内核缓存）：**改前 104–266ms/张 → 改后 32ms/张**。
- ⚠️ **访达自己造的 `._xxx` / `.DS_Store` / `.Spotlight-V100` 这些名字，读也不要去问设备**
  （2026-09-29）：它们我们从不真写到手机上（MUTATORS 里早就吞掉写），所以答案必然是 404；
  690 项的相机夹一次打开能多跑几百次 `sync.stat`。现在 `webdav` 在进设备前直接回 404（有回归测试，
  断言"只有真文件被问过设备"）。副作用：手机上**真的**叫 `._foo` 的文件在卷里打不开（列表里还在），
  为了几百次往返换掉这个几乎不存在的形状，判定划算。
- 天花板记在这里，别去找包：**无线 adb 实测上限 ~8 MB/s**（`dd if=/dev/zero` 32MB 走 adb 4.16s），
  而手机读自己的文件是 2.4 GB/s。所以首读慢是链路，不是代码；能做的只有"少读几次"（窗口 + 物化）
  或换 USB。Sideport / AndroMeld 也没有更快，它们靠 FileProvider 让 macOS 替它们做同一件物化。
  - 写也不再落本机临时文件（sync SEND 全程流式），之前"大文件双写本机磁盘"这条缺点已消。
- 生命周期：`before-quit` 与设备断开都会先 `umount` 再关服务，否则访达上会留一个点开就报错的死卷。
  应用崩溃是留死卷的 —— 目前没有开机回收。
- **卷名能改到哪一步（2026-09-29 逐个试过）**：挂载点目录名、访达窗口标题、桌面磁盘图标都是
  `Xiaomi 17 Pro Max 相机存储`（卷的显示名改了这里就跟着改，见 `shared/storageVolumes.js` 的 label）；
  但**侧栏「位置」那一行固定显示 URL 主机名 `127.0.0.1`**，试过
  PROPFIND 的 `displayname` 与 `mount_webdav -v <name>` 都改不动它（两处仍保留：`-v` 让挂载点撞名
  带 ` 2` 后缀时卷名依旧干净，displayname 给非 webdavfs 客户端看）。换成可读主机名是唯一能改侧栏的
  路子，但要么写 `/etc/hosts`（要管理员），要么用一个不存在的 `.local` 名（实测 `mount_webdav`
  直接挂住不返回）。**要在侧栏也显示 app 名，只能走 B2 的 FileProvider 扩展** —— AndroMeld 侧栏
  那个 `AndroMeld - 2509FPN0BC` 就是这么来的。
- ⚠️ **卸载后的挂载点只允许 `rmdir`（空目录才删得掉），绝不能递归删**：`umount` 失败时目录里那些
  文件其实还在手机上，递归删等于删用户设备数据。三格同时挂载已实测（相机 15 项 / 内部 16 项 / 根 31 项）。
- **图片夹剩下的那部分开销（已知，未做）**：访达要缩略图时对每个文件都发一条
  "从这个偏移一直到文件尾"的读，而且**偏移会往回重叠**（实测一张 12 MB 照片要 3–5 条这样的读）。
  大窗只覆盖 ≤ 8 MB 的请求，所以大于 8 MB 的文件每条都单独起一次设备侧 `dd`，重叠的那截白拉一遍。
  真正的解法是**按偏移记账的稀疏物化**（把已经流过给客户端的字节顺手落进 `.part`，缺口事后再补），
  现在不做是因为最狠的那条（2 MB 下限 = 16 倍放大）已经单独改掉了，剩下的重叠只是常数倍。

### 6.2 需要 helper 变厚（helper 定位已在 2026-10-11 被用户改口：允许带常驻组件，见 G1）

| # | 功能 | 卡点 | 规模 |
| --- | --- | --- | --- |
| G1 | Mac 中文输入法直投 —— **`[~]` 进行中（2026-10-11 用户点单：照竞品抄，形状定 b2）** | 上游 `injectText` **送不了中文**（真机两组单变量实测，与设备上装哪个输入法无关）、`adb shell input text` 在 MIUI 14 直接 NPE ⇒ 只能让 helper 提供 `InputMethodService`。切换机制已实测：**`ime set` 会报成功而值没变，直写 `settings put secure default_input_method` 才有效，且能在竞品同场镜像时守住**。**Slice 1/2/3/4 已真机验收**（输入法+胶囊、归属与还原、抽象 socket 桥 + token 握手 + × 让出、真键盘打拼音上屏、合成态 `setComposingText` 同步到光标），并修掉「关不掉」= 归属只活在内存里 ⇒ 现在 `state` 查询会 `adopt()` 认领残留。剩：nack 的真人演示、用户自己再打一次中文确认、以及 **候选窗锚点**：Slice 4b 已真机两轮（收字字段绝对定位到「点画面那个点」⇒ 候选窗位置确实变了，机制成立，但**不精确**：跟的是鼠标点、不是手机真实光标）；**Slice 4c 抄竞品已真机验完并启用**（设备侧 `requestCursorUpdates(CURSOR_UPDATE_MONITOR)` → `onUpdateCursorAnchorInfo` 读 `getInsertionMarker*` **再过 `getMatrix().mapPoints()`** → 桥报 `{op:'caret'}` → 渲染层 `TRUST_DEVICE_CARET = true` 采信）：链路通、坐标正确。**关键坑**：`getInsertionMarker*` 报的是**编辑器本地坐标**，官方类摘要那句 "in the screen coordinates" 说的是过矩阵之后的结果，漏了 `getMatrix()` 会把坐标锚到画面原点附近。补上后两类编辑器都精确吻合（MIUI 原生 EditText 矩阵=纯平移=控件屏幕原点；Chromium WebView 矩阵=缩放 2.75 + Y 平移 244）。**跨应用一致性已补测**：5 个应用 / 4 类输入面（MIUI 原生 `EditText`、AOSP Settings `EditText`、Chromium 原生地址栏、Chromium `WebView` 正文）上报坐标**全部落在控件真实边界内**，且打字时 `x` 随插入点单调推进、纵向不动；三个"纯平移"编辑器若跳过 `getMatrix()` 会整体抬高 101–112px（约两个行高）⇒ **矩阵那一步每例都必需**。5 应用对照表见 `NATIVE_MIRROR.md` §G1 切片。**10-11 又修掉一个真 bug**：中文输入法**选候选的空格/回车**被当普通按键又给手机转发了一遍 ⇒ 手机上多一个空格/换行（`' '` 就在 `KEYBOARD_KEYS` 里，而 `onKeyDown` 在查到 keyCode 时就提前 `return`，绕过了"Mac 键盘在收字就别再发"那道闸）—— 已把按键归属抽成 `src/mirror/keyRouting.js`，把"输入法正在消化这个键（`isComposing` / `keyCode 229`）"排到查表**之前**，并补 14 条单测（`tests/mirror/keyRouting.test.js`）。**Slice 4d 已落地（10-11）**：用户拿竞品截图点单「可以做成竞品的样子吗」⇒ 拆图后确认「候选条 = macOS 系统候选窗（我们本来就有，4c 把位置定对即可）」+「拼音胶囊 = 竞品自己画的」两块，只补后者：新增 `src/mirror/macTextCapsule.js` + `App.vue` 的 `.mirror-mactext-capsule` 覆盖层，把正在输入的拼音（下划线 + 光标）画在 Mac 上光标那一行，macOS 候选窗自然落在它下面。**同日第二轮**：用户拿我们那版截图说「不对」= 拼音显示了两次（手机上 `setComposingText` 一遍 + 胶囊一遍）⇒ 照竞品改成**合成串只画在 Mac 上、不送手机**（桥的 `{op:'compose'}` 与设备侧实现保留为能力，未删）；顺带修掉「Esc 取消合成时胶囊挂着」（`onCompositionEnd` 现在一定补发空串）。剩：真人在真实场景里打一次字确认观感。**同日第三轮**：用户贴竞品图说「对比一下，还是有差距」⇒ 逐像素量了两张图（竞品 560×248 / 我们 816×242），差距是**结构性的**：竞品是「正文行 → 胶囊 → 候选条」**三层**，我们是「正文行（胶囊骑在上面）→ 候选条」**两层**（胶囊高/正文墨高：竞品 2.0× vs 我们 1.3×）。改法 = 把**交给 macOS 的 caret 矩形**从「正文行那一格」换成**胶囊那一格**（新增 `capsuleRect()`：纵向 `top + height`、高 `× 1.3`；字号比 `0.48`，换算回行高仍是 0.62 ⇒ 拼音没变大、变大的是胶囊壳），去掉 `translateY(-50%)`；系统候选条随之落在胶囊下面。取舍：矩形不再与手机光标那一行重合（唯一用途是给 macOS 摆候选条，4c 的锚点不受影响），dev 探针判据改成"与胶囊重合"。细节与根因见 `NATIVE_MIRROR.md` §G1 切片。**同日第四轮**：用户「拼音框不要无限长，固定宽度，而且不要超出屏幕」⇒ 胶囊改**固定宽度 + 夹在画面内**。宽度取值从竞品图量出来（胶囊外框 192×56 ⇒ 宽/高 ≈3.43；且它**不裹文字** —— 墨迹只占 108、左边距 24 / 右边距 60，右边那截是预留）⇒ 新增 `CAPSULE_WIDTH_RATIO = 3.4`；`capsuleRect(css, screenWidth)` 多返回 `width` 并把 `left` 夹进 `0 … screenWidth − width`（画面宽未知则不夹）。⚠️ 夹的是**同一个矩形**，所以字段位置与胶囊一起夹（两层同源这条不变量守住）；代价是靠近右缘打字时矩形整体左移、候选窗与手机光标错开最多一个胶囊宽。CSS：胶囊 `inline-flex → flex` + `overflow: hidden`，文字段 `flex: 0 1 auto; min-width: 0; direction: rtl`（装不下时从**头部**裁、保住光标那端），光标段 `flex: none`。⚠️ 未真机验证 | M–L |
| G2 | 通知同步到 Mac + 回复 + 验证码复制 | adb 走不到，需真 `NotificationListenerService` + 用户手动开一次开关。可以不做弹权限，但要做"一键跳到那个开关" | M–L |
| G3 | 剪贴板双向同步 —— **2026-10-11 重启**（用户定：**双向 + 复制即同步 + 文本/图片/文件**） | ⚠️ 原先记的"已放弃"理由**已失效**（见 §8 那条的更正）：**文本这一档根本不需要 helper** —— 上游 scrcpy 自带双向（`ScrcpyOptions3_2.clipboardAutosync` → `client.clipboard` 是一条 `ReadableStream<string>`；反向 `controller.setClipboard({sequence, paste, content})` 带 ACK_CLIPBOARD），server 以 **shell uid** 读剪贴板，天然绕开当年"要前台焦点"那个死结。**图片**：输入法是设备上天然的免焦点剪贴板读者，所以也只需要 G1 那条通道，不需要常驻进程。**文件**：剪贴板里只有 `content://` URI，字节必须走仓库已有的文件链路（`StorageMain` / WebDAV / `exec-out`），**别把文件塞进剪贴板协议** —— 这一条与"手机文件拖到 Mac"是同一根主干。要新增的只有 Mac 侧：轮询 `clipboard` 的 `changeCount`（Electron 没有 pasteboard 事件）+ 双向的**断循环**（内容指纹 + 来源标记，否则 A→B→A 无限回环）。第一步判定实测：开 `clipboardAutosync` 后在真机复制一段文字，看 `client.clipboard` 推不推（**没跑过，别当已知**） | S（文本）+ M（图片/断循环） |

### 6.3 差异化（AndroMeld 没有的）

- **H1 专注投屏**：镜像开着时自动静音 Mac 通知（DND API）+ 设备侧免打扰，结束自动恢复。对"投屏看视频/演示"是实打实的体验差。
- **H2 菜单栏常驻会话**：把当前会话放进 macOS 菜单栏（`Tray`），一键聚焦/关闭/接回（接回逻辑已有）。和已做好的 ⌘Q 语义（`electron/menu.js`）是一套。
- **H3 「工作台」预设**：多块镜像的窗口位置/尺寸/应用存成布局一键恢复（`mirrorWindowBounds` 已算好初始尺寸，缺持久化与恢复）。
- **H4 Presenter 模式**：只推画面、Mac 侧当遥控器（翻页/音量/播放暂停原本要走 F4 动作键，**F4 已删** → 这条得改为直接给 Tango `injectKeyCode` 注入具体键值，不再恢复 `kind:'action'` 那层），配合已有的全屏启动 —— 手机当演示笔。
- **H5 软键盘策略**：`displayImePolicy` 我们现在完全忽略（`options.js` 未映射）。加开关避免"投屏时手机弹键盘占半屏"。
- **H6 使用时长本地统计**：`dumpsys usagestats` shell 可读，首页给"今天最常用"，并给 MRU 排序（P1-4）提供真实数据源。
- **H7 镜像画面标注/截图卡片**：截一帧连应用名+时间戳存成卡片（截图见 F1，图标能力已在 `iconImage.js`），做"今天在手机上看过的东西"留痕。

---

## 7. 路线图剩余项（原 P0–P3，已完成的不再列）

| # | 项 | 状态与备注 |
| --- | --- | --- |
| P0-3 | 操作进行态与进度反馈 | Helper 安装/升级分阶段、图标补取 `已完成/总数`、禁用重复触发并暴露取消重试 |
| P0-4 | 设置持久化 | ~~上次设备~~（已做：`lastDeviceStableId`，见 `ARCHITECTURE.md` §4）、scrcpy 默认参数（已做）；剩 **窗口几何**（自动重连开关随该功能于 2026-10-11 一起删除，不再是待办） |
| P0-5 | 列表刷新与失败重试 | 刷新入口、图标批次指数退避（当前失败只记录）、区分「无应用」与「读取失败」空态 |
| P0-6 | 测试与 CI | = O12 + O13 |
| P1-1 | 搜索/排序 | 拼音首字母搜索、名称/安装时间排序、MRU（依赖 P1-4）。注意现状**根本没有 MRU**（`ARCHITECTURE.md` §3） |
| P1-4 | MRU 跨会话持久化 | 按设备记录最近启动 + 上限淘汰 + 损坏降级为空；数据源可用 H6 |
| P2-4 | 快捷键与命令面板 | ⌘K 面板、⌘R 刷新、⌘, 设置、Esc 关闭 |
| P2-5 | 分组、标签与隐藏 | 自定义分组/标签/隐藏/显示名，本地持久化 |
| P3-1 | 多设备支持 | **部分完成**：显式切换下拉已上线（`PageHeader.vue` + `adb:releaseDevice`，只切活动设备、保留 transport）；冷启动与自动重连都不再静默挑**没记过的**设备（`pickAdoptableDevice` / `getConnectedDevice` / `watchNewConnectedDevices`，见 `ARCHITECTURE.md` §4；多台时唯一的例外是上次接管过的那台，见 P3-2）；切换设备不再关掉已开着的镜像（`adb:releaseDevice` 的 `keepMirror`）。**待决策**：「多台同时投屏」要不要正式做；动手前先补 §1 那条 **D7 的真机验证**（多台同时广播的命名） |
| P3-2 | 免扫码重连的真机验证 | 功能已上线（记忆上次设备 + 接管，`ARCHITECTURE.md` §4），**验证还欠着**：重启手机、关掉再开无线调试（端口会换）、以及 adb server 自己那条自动连的链路靠不靠得住 —— 现场见过 `adb mdns services` 回空表而 `adb-…+_adb-tls-connect._tcp` 那条 transport 仍在。若自动连不可靠再谈桌面侧主动 `adb connect`（**别**照 AirSync 加手机侧上报通道，已评估不做） |
| P3-3 | 自动更新与提示 | 自签名 + 非公证，`electron-updater` 需适配；建议先做"更新提示 + 手动安装" |
| P3-4 | 深色模式与 i18n | 深色已上线（`src/styles/index.css` 双主题 token + `composables/useTheme.js`，设置页「深色模式」开关，2026-09-30）；剩**文案抽离**（i18n） |
| P3-5 | 新手引导与帮助 | 首次启动分步引导（开无线调试 → 扫码 → 浏览/启动）；F7 是它的廉价前半 |
| 镜像 P0 | **默认路径换产物与换尺寸口径后的真机账**（2026-10-07） | 默认产物 = 上游原生；`new_display` = 窗口画面区的**物理像素**（CSS × DPR）+ `scaleDisplayDpi` 按主屏长边算的密度，**并带 `flex_display`**（与大屏模式一样跟随窗口）。动因是用户反馈「弹幕字体很小」：原默认（主屏 2340 行）被等比塞进 820 CSS 高的窗口 = 0.7×，按 px 写死的控件跟着缩。**设备侧已实测两条**：`SPIKE_FLEX=1 SPIKE_DISPLAY=756x1640/308` → 显示 756x1640、密度 308（长边 852dp ≈ 主屏 851dp）、出帧正常；对照 `SPIKE_DISPLAY=756x1640`（不给密度）→ Android 退成**基准密度 160** ⇒ 长边 1640dp、应用被当成超大屏 —— 这就是密度必须我们自己算的证据（上游只在非 flex 那条路做 `scaleDpi`）。**还没在 UI 上验的**：弹幕实际观感（应约 1/0.7 ≈ 1.4 倍）、拖窗口跟随后长边 dp 漂移好不好受（`resizeDisplay` 不带 dpi）、固定竖屏应用的铺满仍只在**大屏模式**里。A/B 产物用 `SPIKE_SERVER=patched pnpm mirror:spike …` |
| 镜像 P1 | ~~全屏启动的真机观感~~ → **全屏那一屏的形态已落地**（2026-10-10，用户拿 AndroMeld 的截图点单「抄过来」） | 10-07 那条「打开它到底生不生效」同时验完了：CDP 起会话 + `screencapture` 量的，1920x1080 下画面矩形 `x=714 w=492`（中线正落在屏幕正中）、上下各留 12px。排法三条记在 [`ARCHITECTURE.md`](ARCHITECTURE.md) 镜像窗口外观那节新增的子项里。**剩下的已知后果只作用于 14+ 那块虚拟显示**：默认模式的显示尺寸跟着窗口，全屏窗口是横的（外接屏实测 `3840x2104`、密度 722、长边仍 851dp）⇒ 固定竖屏的应用在横形显示上走 size-compat；采主屏那档没这件事（画面比例就是手机那块屏的，全屏只是把它放大到顶天立地）。默认值**仍是关**（10-07 试过默认开，用户当天收回）  **2026-10-11 收尾**：为救「全屏里那三颗红绿灯」试过 `fullscreenable:false` + `maximize()` 的 zoom 撑满（三颗确实常驻，代价是菜单栏与 Dock 仍占一条、ESC 不再退出），用户一句「**我要的是全屏，不是放大按钮**」⇒ 已回退成真全屏：红绿灯随系统（顶边才浮出），并且明确不许我们自绘三颗。四条救法实测像素扫描命中数全 0，**别再往这个方向试**，缘由见 [`ARCHITECTURE.md`](ARCHITECTURE.md)「全屏里那三颗红绿灯」。 |
| 镜像 P1 | 指针习惯 | 右键→返回、中键→主屏（操作栏已删，鼠标侧手势是主要入口）；多指/捏合（`pointerId` 现在固定 0） || 镜像 P2 | 截图保存、会话列表增强（重开/置顶）、窗口尺寸记忆、断线自动重连（复用 `adb.js` 重连逻辑） | |
| 镜像 P3 | AV1 验证并移出回落名单、控制错误可见性（现仅 `console.warn`）、消费 `client.output` 把 scrcpy 报错并入异常退出提示、设备侧旋转剩余观感（`--no-vd-system-decorations` 或把启动应用放服务端侧） | |

**里程碑**：M1 = P0 全（反馈已交；心跳重连于 2026-10-11 按用户口径整块删除，剩进度/持久化/CI）；M2 = P1 全；M3 = P2 全；M4 = P3 全（多设备与自动更新不确定性最高）。
**风险**：OEM ROM 差异（保持解析容错、留原始 stderr）、自签名分发限制（更新走手动）、scrcpy 进程泄漏（会话集中管理 + 退出统一 teardown）、多设备并发写缓存（已按稳定标识隔离 + 原子写，可复用）。

---

## 8. 已结案 / 明确不做（避免反复讨论）

- **抖音直播「上下裁」= 镜像侧无解**：裁切发生在抖音内部（播放器 cover 稳态），与显示几何、虚拟性、ISR 无关。必要且充分变量是 `ro.build.characteristics` 含 tablet；改 prop 必须配 `pm clear` 重注册。品牌分发已逆向（小米/Redmi 看 characteristics+isMiui、vivo 看 `FtDeviceInfo`、OPPO 看 feature、其他品牌看 characteristics &&（`screenLayout≥large` 或 xdpi 对角线 ≥7.0″），结果缓存 Keva）；折叠屏走 `FoldIdentifyUtils` **完全不读 characteristics**。非 root 判死（`ro.*`/`persist.sys.*` 是 `system_prop`，adb shell uid 2000 写不动）。唯一出路是换信源（平板 AVD / 真平板 / 折叠机，均已实测同一条 AndDrive 链路版式天然正常）。取证链全文见 `NATIVE_MIRROR.md` §2026-09-27~28。
- **系统动作键那套能力曾整体删除（2026-09-28，B2/D2/F4 结案）**：返回 / Home / 多任务 / 音量 / 电源、旋转、通知栏、以及 `kind:'action'` 消息通道。⚠️ **2026-10-10 用户点名放回一部分**：返回 / Home / 多任务三个进操作条（走 `kind:'key'` → `injectKeyCode`，不是恢复 `kind:'action'` 那层；⚠️ 2026-10-16 起那条是**画面顶部右侧的玻璃胶囊**，不再是窗口右侧的长条；**2026-10-17 第十一轮起胶囊上只剩一颗展开键，这几颗全在它落下来的下拉里**），同一晚又点名要「关屏使用」（走 `kind:'screen'` → `setDisplayPower`）。**音量 / 电源 / 旋转 / 通知栏仍然没有入口，`kind:'action'` 通道也没恢复** —— 别把这次当成「那套回来了」。删除范围：`electron/mirror/control.js` 的 `TAP_ACTIONS` + `applyAction` + `case 'action'`（连带 `KEY_CODES` 再导出）、`shared/keys.js` 里只为它服务的五个键值别名（home / appSwitch / power / volumeUp / volumeDown）。（当时还在的「启动后息屏」走的是另一支直调 Tango `setDisplayPower(false)`，2026-09-29 随屏幕策略一起删除。）回归测试已改成断言 `kind:'action'` 现在抛「未知控制消息」。若将来要做鼠标手势（NATIVE_MIRROR §P1 那条仍然开放），直接给 `controller.injectKeyCode` 传官方键值，不要恢复这层抽象。
- **黑边的变量不是比例，是 Android 的 600dp 大屏门槛**（`smallestWidth ≥ 600dp` 时系统忽略 app 方向锁并 letterbox）。比例吸附、600dp dpi 下限、`tablet` 模式、`MAX_DISPLAY_PIXELS` 都已试过并删除。
- **模糊遮罩挡不住重排闪烁**（透明度低于 ~95% 就看得见），现方案是不透明遮罩 + 等关键帧。
- **`force-stop` 不是"把应用接回来"**：会冷启。正确做法 `am display move-stack`（真机验证 pid 不变）。「重新启动」按钮当天加了又删 —— 和"接回"并排会误点。
- **剪贴板同步 G3：当年"已放弃"的理由作废**（2026-10-11 更正，条目本体已移回 §6.2 并重启）。两件事分开看：① 仍然成立的 —— 当年那句"服务端写完同进程回读拿到 `null`"**不足以下"ROM 挡剪贴板"的结论**（分不清"读被挡"与"写没落地"，曾据此断言过并被驳回），也别去动 appop（`READ_CLIPBOARD` 本来就 allow）；② 已经失效的 —— 由①推出的"这条做不了、要靠 helper 出借前台焦点的 `ReadClipboardActivity`"**不必成立**：上游 scrcpy 的 clipboard 通道由 server 以 shell uid 读写，压根不需要前台焦点，而且**双向都是现成的**。教训记在这里：判据分不清两种解释时，别拿它去否掉整条功能。
- **采集别人的虚拟显示可以，resize 与销毁不行**（`VirtualDisplay` 与创建它的进程绑死）。多窗口共览一块显示需要一个常驻持有者，这一档暂不做。
- **不要用 `audioDup`**：它是 `playback` 源那一支的 `ROUTE_FLAG_LOOP_BACK_RENDER`（会**同时**让手机出声），与"投屏时手机静音"的要求相反；我们用的是默认 `output` 源（`REMOTE_SUBMIX` 直采），`audio_dup` 对它本来就是空操作。2026-10-11 的「声音在手机」那一档（不建采集会话）已删，更用不到它（见 `NATIVE_MIRROR.md` §3「音频转发」）。
- **音频是设备级的，不是窗口级的**（2026-10-14 实测钉死，再往这条路上想之前先看）：Android 只有一条 `AUDIO_DEVICE_OUT_REMOTE_SUBMIX`，同一台设备**同时只能有一条采集** —— 两条并存拿到的是同一份混音（各播一遍 = 声音重叠），而释放任意一条会让 AudioPolicy 拆掉那条输出、剩下那条从此静音。而且**释放不是瞬时的**：真机稳定 **1.24~1.30s**（三轮 1283/1241/1298ms），所以「旧采集还在拆、新采集已经起来」这个交叠必须显式避开（线上判据 = 起会话前问一句 `mirror:audioIdle`，主进程轮询 `dumpsys media.audio_policy`）。⇒ 别再设计「每个窗口各自一条音频」或「按窗口切音频」这类东西，机制上不存在。
- **`wm size` / `wm density` 改物理屏、compat 强制平板那套** —— 已删，别再碰；真横屏走「大屏模式」那份补丁产物（`VirtualDisplayConfig.setIgnoreActivitySizeRestrictions`），**默认路径没有这个效果**（2026-10-07 改：默认产物 = 上游原生、显示 = 主屏尺寸与密度）。唯一还挂着的一条未验路子：那排抖音 tab 也可能是按**物理屏 density**（恒 480）算而非真写死，若是，临时抬 `wm density` 能两全 —— 但设备有锁屏密码，测不了。
- **不做老用户兼容（2026-09-28 决定，迁移代码已全删）**：收藏的传输地址桶、`scrcpyConfig` 的 localStorage 旧参数、快照里的内联图标迁移、`stored` 标志 —— 一律不再写"升级一次"的适配，代价见 §1 那条。**默认别再提议加迁移**；真要发布时靠一次性手动清缓存解决。（别名表 `device-aliases.json` 不是兼容代码，是运行时必需，留着。）
- **非目标**：Windows/Linux、账号与云同步、遥测/崩溃上报（若引入必须 opt-in 且可离线）、删除设备端配对记录（断开只移 transport）、把 helper 改成常驻后台/监听端口的服务。（2026-10-11 因 G1 一度挂起，**当天已解除**：用户拍板走 b2 —— 输入法自己当客户端连 `adb forward` 的本地 socket，不需要设备端常驻进程，这条非目标原样有效。）
- **待决策**：自动更新方案、拼音搜索是否引依赖（建议预生成索引）、录屏是否带音频（建议先做无音频）。

---

## 9. 建议动手顺序

> 批次编号不重排：第 1 批（D1/D3/D5/D6/D10/O0/O2 + README 纠偏）已于 2026-09-22 交付并从本表移除；第 2 批（零风险清理）已于 2026-10-01 交付，范围见 §5.2 交付记录。

| 批次 | 内容 | 为什么这么排 |
| --- | --- | --- |
| **第 3 批：卡住问题剩下的三类** | 「停合成」那类只有 MIUI 那条 `synergy_mode` 门结了案（10-18 删了 keepAwake，非 MIUI 那一半重新开着，见 §0.2）；加上**客户端断链**与**MIUI 息屏收回窗口**，共三类待拍板：修，还是归档为已知限制 | 这是你点名的"最严重问题"的后两格；收回那类目前只有手动「接回画面」入口 |
| **第 4 批：链路收口** | §5.1 三条状态轮询合成一条事件推送、mDNS browser 补 stop（D9）、D8 改事件驱动 | 第 4 批开始要动 UI/链路，需要小设计 |
| **第 5 批：结构与几何** | O1 拆 `adb.js`、§3 遮罩收口与 letterbox 换成 CSS、§5.3 会话归属合并 | 拆分与几何都要一次做透 |
| **并行可插队** | F1 截图、F7 二维码页、O12 一条 CI、O9 对话框换 reka-ui | 便宜且用户可感 |

---

## 10. 口径与「已经确认不是问题」

- 本文所有 `file:line` 由并行探查主进程 / 渲染层 / 文档三路后**逐条复核**；复核不上的（包括一些被夸大的性能说法）没写进来。
- **安全边界已处理好**：包名进设备 shell 前有正则+长度校验（统一谓词在 `electron/validators.js`，各入口自己决定抛错/回 null），`moveAppTaskToDisplay` 只接受校验过的整数；serial 走 `execFile` 参数数组而非拼 shell；dev launcher 脚本路径经 `shellQuote`（`shortcut.js:144`）；osascript 只接 argv（`iconImage.js:81`）；`.adr` 内容经 `URLSearchParams` 编解码并在读取时重新校验（`shortcutCore.js:67-93`）。
- **§5.2 原先列的「空 catch」已盘点（2026-10-01）**：`adb.js`、`iconImage.js`、`favorites.js`、`direct-session.js` 的每一处都有明确语义（返回值代答「没有」、或注释说明为什么可以吞），不是静默吞异常，不改。
- **并发与原子性已有守卫**：稳定标识解析有 in-flight 去重、缓存写 tmp+rename 原子、发现循环令牌化。**2026-09-28 补上第四、五、六道**：应用缓存的读-改-写按设备文件串行（`mutateAppCache`）；图标改成每包一个文件，一批只写自己的 png，不再参与快照的合并（图标批次之间已无共享可变状态）；`deleteAppCache` 走同一把锁（清除不会与在途写入互相覆盖）。注意锁守的是「同一台设备的多个批次」，不是「多台设备」。
- **反馈链路**：P0-1（`useNotifications` + 列表/图标/Helper 失败提示）与 P0-2（心跳）确实交付了（同批的退避重连 2026-10-11 删了：「断了就不管了」）。仍漏的死角只剩 `src/composables/useScrcpyPreferences.js` 里保存参数那条 `.catch(() => {})` 把失败吞干净了。⚠️ 配对弹窗那次的**根因仍在**：主进程 `waitForMdnsService` 不返回、被取代时返回永不 settle 的 Promise（= **D9**），弹窗侧只是自卫；真修要按 §5.1 改事件驱动。
- **当前基线**：`adbExec` / `adbExecSafe` 每次调用都带超时（默认 15s、connect/pair 45s、安装卸载拉文件 5min），超时统一报「设备无响应」，`getDeviceState` 把超时归为 `offline`；`CHANNELS` 是唯一通道来源并有唯一性单测守着。**2026-09-28 复跑**：`typecheck` 通过、`test` **209 passed / 1 skipped / 21 文件**（净变化：动作键用例 -2、D4 串行 +1、D7 命名与择优 +7、图标落盘与冷启动 +5、删重复的 `scrcpy.test.js` 套件 -4、删老兼容 -6、`deleteAppCache` 补锁 +1、`newDisplay` 必填与 `formatNewDisplay` +2、启动参数带图标的新套件 +3）、`oxlint` 0 错、`eslint` 0 错（原体检里的 **O0「lint 门是红的」确已修掉**，故不再列为待办）。
- ⚠️ **`pnpm format:check` 现在是红的（56 个文件），与本轮改动无关**：拿未被触碰的 HEAD 版 `src/App.vue` 单独跑 `oxfmt --check` 同样报错 —— 是 `oxfmt` 升版（0.67 → 0.70，见 `9e3bfca`）后想重排全仓。**但它就是 O12 上 CI 的第一颗雷**：要么先单独跑一次 `pnpm format` 生成一个巨型重排提交（推荐单独一刀，别混在功能改动里），要么 CI 先不挂 `format:check`。
