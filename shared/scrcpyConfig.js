// scrcpy 参数归一化（主进程与渲染层共用，纯函数不依赖 Electron）。

/** 默认投屏参数。渲染层可覆盖，字段经 normalizeScrcpyConfig 校验后才会进入命令行。 */
export const DEFAULT_SCRCPY_CONFIG = Object.freeze({
  /** 码率跟着画质档位走（设置页里两者是同一个下拉），默认清晰档 = 32M。 */
  bitRate: "32M",
  maxFps: 60,
  /** 视频编码：auto = 按「设备能编 + 本机 WebCodecs 能解」自动挑（见 pickAutoCodec）。 */
  videoCodec: "auto",
  /**
   * **要不要把设备声音转到电脑**：`true`（默认）= 转到电脑（投屏期间手机不出声）；
   * `false` = 声音留在设备上，电脑这边听不到。
   *
   * 只有「下次开会话」这一档生效，**运行时不可切**：设备静音是 scrcpy 建会话时定的路由
   * （`REMOTE_SUBMIX` 直采），控制协议里没有音频路由消息，改它只能整条会话重来。
   * 归一化只认显式 `false`（老存盘/缺省都是「转到电脑」）。
   */
  audio: true,
  alwaysOnTop: false,
  fullscreen: false,
  /** 画质档位：见 DISPLAY_QUALITY_TIERS。默认 sharp = 与老版本一致（倍率 3）。 */
  quality: "sharp",
  /**
   * 「大屏模式」：选随包用哪一份 scrcpy server，并连带决定虚拟显示的尺寸口径。
   * - `false`（默认）= **上游 5.0.1 原生产物**，`new_display` 传空串（上游语义：主屏尺寸 + 主屏密度，
   *   见 `Options.parseNewDisplay`），画质档位只换码率、不再换算显示像素。
   * - `true` = 随包 `scrcpy/patched/scrcpy-server`（带 `debug.anddrive.vd.*` 三个开关，走
   *   `VirtualDisplayConfig.setIgnoreActivitySizeRestrictions`），并按「窗口 CSS × 档位倍率」
   *   开显示 —— 固定竖屏的应用在横屏逻辑尺寸上能铺满（代价：产物是自编的，Android 16 的隐藏 API）。
   */
  largeScreenDisplay: false,
  /**
   * 上次用过的那台设备的**稳定标识**，不是 adb serial：无线调试的 serial 是
   * `adb-<serialno>-<随机>._adb-tls-connect._tcp`，每次开无线调试那个随机串都换，
   * 存下来下次必然对不上（同一台机器在列表里的 stableId 才跨重启稳定）。
   */
  lastDeviceStableId: "",
});

/** 虚拟显示基准密度：1dp = 1px（实际下发 dpi = 该值 × 档位倍率）。 */
export const DISPLAY_BASE_DPI = 160;

/**
 * 画质档位 = 虚拟显示的像素倍率：显示像素 = 窗口 CSS × 倍率，dpi = `160 × 倍率`，
 * 于是**任何档位都保持 1dp = 1 CSS px**（布局松紧与倍率无关），换档只换两件事：
 * 画面的清晰度，以及编码/传输的负载。
 *
 * 实测（测试机 Redmi 2509FPN0BC / HyperOS、h265、60fps 上限、码率上限 24M；每一档都是
 * 「设备上只有这一个采集会话 + 打开系统设置列表 + 匀速来回滑动」后按秒统计入站包）：
 *
 * | 档位 | 800x1600 CSS 窗口的显示 | 稳态帧率 | 稳态码率 |
 * | --- | --- | --- | --- |
 * | compat 1.5x | 1200x2400（2.9MP） | 60 | ~5Mbps |
 * | native 2x | 1600x3200（5.1MP） | 60 | ~5.2Mbps |
 * | sharp 3x | 2400x4800（11.5MP） | 60 | **~27Mbps，吃满并越过 24M 上限** |
 *
 * 两点值得记住：
 * - **像素多少不影响这台机器的帧率**（1.3MP 与 11.5MP 都稳 60fps）—— 别拿"防掉帧"当降档
 *   的理由。我一度就是这么写的，那组数字出自被并发会话污染的测量，已作废。
 * - 真实差别是**带宽**：3 档比 2 档多花约 4 倍流量，还经常顶穿设定码率。Wi-Fi 环境差时
 *   优先降档；单纯压码率上限会让编码器丢帧。
 *
 * `sharp` 是历史默认（倍率 3），保留它是因为窗口里那排按 px 写死的控件（抖音顶部 tab 最
 * 明显）在高倍率下相对更小 —— 那是观感选择，不是清晰度选择（超过 2x 已是过采样）。
 */
export const DISPLAY_QUALITY_TIERS = Object.freeze({
  compat: 1.5,
  native: 2,
  sharp: 3,
});

/**
 * 画质档位 → 该档的码率上限。设置页把这两项并成**一个下拉**：上表实测每档的稳态码率
 * 差着 5 倍（~5 / ~5.2 / ~27Mbps），两者本来就一一对应，拆成两个选择器只会让人配错
 * （3 档配 8M 会糊，1.5 档配 32M 白占带宽）。
 *
 * sharp 给 32M 而非 24M：实测 ~27Mbps 已越过 24M 上限，24M 装不下这一档（默认值随之为 32M）。
 *
 * **存盘仍是 `quality` + `bitRate` 两个字段**（结构零迁移）：老配置里两者对不上这张表时，
 * 设置页补一项标灰的「自定义」照实显示，不静默改用户的值 —— 同 `planCodecList` 对
 * 越界编码的处理。唯一例外是改版前的出厂组合 `sharp + 24M`，由 `normalizeScrcpyConfig`
 * 升级到 `sharp + 32M`（否则老用户打开设置页全看到「自定义」）。
 */
export const DISPLAY_QUALITY_BIT_RATES = Object.freeze({
  compat: "8M",
  native: "16M",
  sharp: "32M",
});

/** 老注释与调用点里的「倍率」= 默认档位的倍率。 */
export const DISPLAY_PIXEL_SCALE = DISPLAY_QUALITY_TIERS.sharp;

/**
 * 照上游的算法给一块新显示算密度：`主屏密度 × 新长边 / 主屏长边`
 * （`NewDisplayCapture.scaleDpi`，长边 = `Size.getMax()` = max(w,h)）。
 * 上游只在**非 flex** 且缺密度时自己做这一步；我们开 `flex_display` 让显示跟着窗口，
 * 就必须自己算 —— 于是「跟着窗口缩放」和「长边 dp 数与主屏一致」能同时成立：
 * 1 个显示像素正好落在 1 个屏幕物理像素上，按 px 写死的控件（抖音弹幕那类）不被整帧压小，
 * 版式的 dp 数又不随我们的窗口形状漂移。
 * @param {{ width: number, height: number }} mainSize 设备主屏分辨率
 * @param {number} mainDpi 设备主屏密度
 * @param {{ width: number, height: number }} size 要开的显示尺寸
 * @returns {number | null} 输入不可信时返回 null（调用方退成不给尺寸，不猜数字）
 */
export function scaleDisplayDpi(mainSize, mainDpi, size) {
  const [mw, mh] = [Number(mainSize?.width) || 0, Number(mainSize?.height) || 0];
  const [sw, sh] = [Number(size?.width) || 0, Number(size?.height) || 0];
  if (!(mw > 0) || !(mh > 0) || !(sw > 0) || !(sh > 0) || !(mainDpi > 0)) return null;
  return Math.round((mainDpi * Math.max(sw, sh)) / Math.max(mw, mh));
}

/**
 * 显示像素尺寸 → 应用实际看到的 **dp**（`px × 160 / dpi`）。
 *
 * 为什么单独一个出处：Android 上的"大屏版式"全都由 dp 决定，不是像素 —— 抖音那类按
 * 「可用宽度 dp」分档的框架（2026-10-18 实测：Mi 10 上虚拟显示 1100px@346dpi 仍单列、
 * 1150px 起出侧栏、1200px 并排两列，即 ≈510–530dp 那一档）只有换算成 dp 才看得懂、才可比。
 * 我们这边 `resizeDisplay` 不带 dpi ⇒ 拖窗口时 **dpi 固定、px 变 ⇒ dp 跟着变**，
 * 所以"版式跟着窗口换"与"清晰度跟着窗口涨"是同一个机制的两面；要判断当下处在哪个档就读这里。
 * @param {{ width?: number, height?: number } | null | undefined} size 显示像素尺寸
 * @param {number | null | undefined} dpi 建显示那一刻定死的密度
 * @returns {{ width: number, height: number } | null} 缺数回 null（不编一个 0 出来当读数）
 */
export function pxToDp(size, dpi) {
  const width = Number(size?.width);
  const height = Number(size?.height);
  const density = Number(dpi);
  if (!(width > 0) || !(height > 0) || !(density > 0)) return null;
  return {
    width: Math.round((width * DISPLAY_BASE_DPI) / density),
    height: Math.round((height * DISPLAY_BASE_DPI) / density),
  };
}

/**
 * 窗口尺寸 → 虚拟显示的像素尺寸与密度：`窗口 CSS × 档位倍率`，dpi = `160 × 档位倍率`，
 * 于是 1dp = 1 CSS px，画面比例恒等于窗口比例（contain 下不会出现黑边）。
 *
 * 档位在整个会话内保持不变（取自开会话时的 config）：scrcpy 的 `resizeDisplay` **只带
 * 宽高、不带 dpi**，而 dpi 在建显示时定死，中途换档会让 1dp ≠ 1 CSS px。对照 AndroMeld：
 * 它的 resize 命令带三个 int（w/h/dpi），所以没有这个约束 —— 要跟上得扩我们自己的协议。
 * @param {number} cssWidth
 * @param {number} cssHeight
 * @param {keyof typeof DISPLAY_QUALITY_TIERS} [quality]
 * @returns {{ width: number, height: number, dpi: number, scale: number }}
 */
export function computeDisplayMetrics(cssWidth, cssHeight, quality) {
  const scale = DISPLAY_QUALITY_TIERS[quality] ?? DISPLAY_PIXEL_SCALE;
  const width = Math.max(1, Math.round(cssWidth) || 1);
  const height = Math.max(1, Math.round(cssHeight) || 1);
  return {
    width: Math.max(2, Math.round(width * scale)),
    height: Math.max(2, Math.round(height * scale)),
    dpi: Math.round(DISPLAY_BASE_DPI * scale),
    scale,
  };
}

/**
 * 已知视频编码目录 —— 手机 `media_codecs.xml` 可能报出来的那些，全写在这里。
 * `protocol: true` = 随包 server 的 `VideoCodec` 枚举里有这一项（有 4 字节 id，客户端认得出来）。
 * 换设备不用动这张表：设备有什么靠探测，这张表只回答「有这个东西的话，我们带不带得动」。
 */
export const VIDEO_CODEC_CATALOG = Object.freeze([
  { mime: "video/avc", name: "h264", label: "H.264", protocol: true },
  { mime: "video/hevc", name: "h265", label: "H.265", protocol: true },
  { mime: "video/av01", name: "av1", label: "AV1", protocol: true },
  { mime: "video/x-vnd.on2.vp8", name: "vp8", label: "VP8", protocol: true },
  { mime: "video/x-vnd.on2.vp9", name: "vp9", label: "VP9", protocol: true },
  // 设备上真实存在，但投屏协议里没有对应位置（要支持得改 server 枚举 + 自己写解封装 + Mac 侧得有解码器）。
  { mime: "video/3gpp", name: "h263", label: "H.263", protocol: false },
  { mime: "video/mp4v-es", name: "mp4v", label: "MPEG-4", protocol: false },
  { mime: "video/apv", name: "apv", label: "APV", protocol: false },
  { mime: "video/dolby-vision", name: "dovi", label: "Dolby Vision", protocol: false },
  { mime: "video/x-mvhevc", name: "mvhevc", label: "MV-HEVC", protocol: false },
]);

const BY_MIME = new Map(VIDEO_CODEC_CATALOG.map((entry) => [entry.mime, entry]));
const BY_NAME = new Map(VIDEO_CODEC_CATALOG.map((entry) => [entry.name, entry]));

/** 协议认得的那些才可能进命令行与下拉；`auto` 排最前。 */
export const VIDEO_CODEC_CHOICES = Object.freeze([
  "auto",
  ...VIDEO_CODEC_CATALOG.filter((entry) => entry.protocol).map((entry) => entry.name),
]);

/** 展示名。目录外的 mime（新 ROM 冒出来的）退化成它自己的后缀，至少能读。 */
export function codecLabel(nameOrMime) {
  const raw = String(nameOrMime ?? "");
  return BY_NAME.get(raw)?.label ?? BY_MIME.get(raw)?.label ?? raw.replace(/^video\//, "");
}

/**
 * 随包 `resources/scrcpy/scrcpy-server` 的版本号。
 * server 在 `Options.parse` 的第一个参数上比对客户端声明的版本，**不等就直接退出**
 * （`The server version (X) does not match the client (Y)` → 表现为白屏），所以这一处
 * 必须与 5.0.1 树里烤进 `BuildConfig.VERSION_NAME` 的那份逐字相同。
 * 换随包产物时只改这里：`src/mirror/connect.js` 与 `scripts/mirror-spike.mjs` 都读它。
 */
export const SCRCPY_SERVER_VERSION = "5.0.1";

/**
 * 设备上「有哪些视频编码器」的探测命令（adb shell 里跑）。
 * 字符类必须含 `.` 与 `-`：VP8/VP9 的 mime 是 `video/x-vnd.on2.vp8` 这种厂商命名，
 * 只写 `[a-z0-9]` 会在点号处截断成 `video/x`，那两种编码就永远探不到（踩过）。
 */
export const VIDEO_ENCODER_PROBE_CMD =
  "grep -rhiE 'encoder' /vendor/etc/media_codecs*.xml /apex/com.android.media.swcodec/etc/media_codecs.xml 2>/dev/null | grep -oE 'video/[a-z0-9._-]+' | sort -u";

/**
 * 从 `media_codecs*.xml` 的 encoder 行里解析设备能编哪些视频。
 * 启发式：只认「这一行是 encoder 且声明了该 mime」，多 SKU 配置取并集 ——
 * 可能把没用上的那个 SKU 的编码器也算进来（宁可多报，别漏报）。
 * @param {string} text
 * @returns {{usable: Record<string, boolean>, mimes: Array<{mime: string, name: string | null, label: string, protocol: boolean}>}}
 */
export function parseEncoderMimes(text) {
  const list = String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("video/"));
  const usable = {};
  for (const entry of VIDEO_CODEC_CATALOG) {
    if (entry.protocol) usable[entry.name] = false;
  }
  const mimes = [];
  for (const mime of new Set(list)) {
    const entry = BY_MIME.get(mime);
    if (entry) {
      if (entry.protocol) usable[entry.name] = true;
      mimes.push({ mime, name: entry.name, label: entry.label, protocol: entry.protocol });
    } else {
      mimes.push({ mime, name: null, label: mime.replace(/^video\//, ""), protocol: false });
    }
  }
  return { usable, mimes };
}

/** 自动挑选的优先序。AV1 不参与自动：本机解码还没验证过。 */
const AUTO_ORDER = Object.freeze(["h265", "h264"]);
const VIDEO_CODECS = new Set(VIDEO_CODEC_CHOICES);


/**
 * 「这一编码两头都行吗」。`caps.device` / `caps.local` 为 null = 还不知道，
 * 未知就当通过（宁可让设备端去拒，也不要在没探测到的时候拦掉用户）。
 * @param {string} codec @param {{device?: Record<string, boolean> | null, local?: Record<string, boolean> | null}} caps
 */
export function isCodecUsable(codec, caps = {}) {
  const { device = null, local = null } = caps ?? {};
  return (device == null || device[codec] === true) && (local == null || local[codec] === true);
}

/** 自动挑选：H.265 优先，退到 H.264。 */
export function pickAutoCodec(caps = {}) {
  return AUTO_ORDER.find((codec) => isCodecUsable(codec, caps)) ?? "h264";
}

/**
 * 把设置里的编码（可能是 `auto`）解析成实际下发给 scrcpy 的那一个。
 * @param {unknown} requested @param {{device?: Record<string, boolean> | null, local?: Record<string, boolean> | null}} caps
 * @returns {{ codec: string, downgraded: boolean }}
 */
export function resolveVideoCodec(requested, caps = {}) {
  const codec = String(requested ?? "auto");
  if (codec === "auto") return { codec: pickAutoCodec(caps), downgraded: false };
  if (isCodecUsable(codec, caps)) return { codec, downgraded: false };
  return { codec: pickAutoCodec(caps), downgraded: true };
}
const QUALITIES = new Set(Object.keys(DISPLAY_QUALITY_TIERS));
const BIT_RATE_RE = /^\d{1,4}[KMG]?$/;
/** 改版前（画质档位还没带码率时）的出厂码率，见 `normalizeScrcpyConfig` 的升级说明。 */
const LEGACY_DEFAULT_BIT_RATE = "24M";

/**
 * 编码下拉该列什么。纯函数，UI 只负责渲染。
 *
 * `options` = `auto` + 「协议认得 ∩ 设备能编 ∩ 本机能解」；`current` 落在能力之外时补一项并标灰，
 * 否则下拉会对着空选项，看不出自己以前选过什么。某一头整表没探到（null）时不下判断 ——
 * 探测失败不该被说成「不支持」。
 * @param {{device?: Record<string, boolean> | null, local?: Record<string, boolean> | null, current?: string | null}} input
 * @returns {{options: Array<{value: string, label: string, disabled: boolean}>, auto: string}}
 */
export function planCodecList({ device = null, local = null, current = null } = {}) {
  const caps = { device, local };
  const usable = VIDEO_CODEC_CATALOG.filter((entry) => entry.protocol && isCodecUsable(entry.name, caps));
  const options = [{ value: "auto", label: `自动（当前选 ${codecLabel(pickAutoCodec(caps))}）`, disabled: false }];
  for (const entry of usable) options.push({ value: entry.name, label: entry.label, disabled: false });

  if (current && current !== "auto" && !usable.some((entry) => entry.name === current)) {
    const entry = VIDEO_CODEC_CATALOG.find((item) => item.name === current);
    const marks = [];
    if (!entry?.protocol) marks.push("服务端不支持");
    if (device && device[current] === false) marks.push("设备不支持");
    if (local && local[current] === false) marks.push("本机不能解");
    options.push({
      value: current,
      label: `${codecLabel(current)}${marks.length ? `（${marks.join("、")}）` : ""}`,
      disabled: true,
    });
  }

  return { options, auto: pickAutoCodec(caps) };
}

/**
 * 「大屏模式」用的是哪一份随包 server 产物（相对 resources 目录的路径）。
 * 判据只有这一个函数：主进程拼路径、脚本对账都读它，别再在第二处各比一次开关。
 * 传入的 config 应当已经过 `normalizeScrcpyConfig`（主进程缓存的就是归一化后的那份）。
 * @param {{ largeScreenDisplay?: boolean }} config
 * @returns {'scrcpy/scrcpy-server'|'scrcpy/patched/scrcpy-server'}
 */
export function scrcpyServerResource(config) {
  return config?.largeScreenDisplay === true
    ? "scrcpy/patched/scrcpy-server"
    : "scrcpy/scrcpy-server";
}

/**
 * 归一化投屏参数：非法值静默回落到默认值，避免把任意字符串带进命令行。
 * 已废弃的字段（`engine`、`tablet` 那类历史存盘键）在这里被**静默丢弃** ——
 * 老用户的配置文件因此无需迁移，下次保存就干净了。
 *
 * 唯一一处**主动改值**：改版前的出厂组合 `sharp + 24M` 升级成新的出厂组合
 * `sharp + 32M`（见 `DISPLAY_QUALITY_BIT_RATES`）。存盘里分不清「出厂值」和
 * 「用户选的 24M」—— 而 24M 本来就是下拉里的默认项，按出厂值处理；否则每个老用户
 * 打开新设置页看到的都会是标灰的「自定义」。其他不匹配预设的组合一律原样保留。
 * @param {unknown} input
 * @returns {typeof DEFAULT_SCRCPY_CONFIG}
 */
export function normalizeScrcpyConfig(input) {
  const raw = input && typeof input === "object" ? input : {};
  const maxFps = Number.isInteger(raw.maxFps)
    ? Math.min(240, Math.max(1, raw.maxFps))
    : DEFAULT_SCRCPY_CONFIG.maxFps;
  const quality = QUALITIES.has(raw.quality) ? raw.quality : DEFAULT_SCRCPY_CONFIG.quality;
  const storedBitRate =
    typeof raw.bitRate === "string" && BIT_RATE_RE.test(raw.bitRate.trim())
      ? raw.bitRate.trim()
      : DEFAULT_SCRCPY_CONFIG.bitRate;
  return {
    bitRate:
      quality === DEFAULT_SCRCPY_CONFIG.quality && storedBitRate === LEGACY_DEFAULT_BIT_RATE
        ? DEFAULT_SCRCPY_CONFIG.bitRate
        : storedBitRate,
    maxFps,
    videoCodec: VIDEO_CODECS.has(raw.videoCodec)
      ? raw.videoCodec
      : DEFAULT_SCRCPY_CONFIG.videoCodec,
    // 默认「声音转到电脑」，所以只认显式的 false（老存盘/缺省不该把声音丢回手机）。
    audio: raw.audio !== false,
    quality,
    alwaysOnTop: raw.alwaysOnTop === true,
    fullscreen: raw.fullscreen === true,
    largeScreenDisplay: raw.largeScreenDisplay === true,
    lastDeviceStableId:
      typeof raw.lastDeviceStableId === "string" ? raw.lastDeviceStableId.trim().slice(0, 128) : "",
  };
}
