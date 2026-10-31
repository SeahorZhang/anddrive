#!/usr/bin/env node
// 显示宽度 ↔ 应用版式 的档位探针（不动仓库里任何运行代码，只推 server + 读 dumpsys）。
//
// 它回答一个具体的问题：**把虚拟显示的宽度喂到多少，那个 app 自己换版式**。
// 用法：
//   node scripts/display-breakpoint-probe.mjs <serial> <包名> [宽,宽,宽] [dpi]
// 例（2026-10-18 就是这么量到抖音 ≈510–530dp 那一档的）：
//   node scripts/display-breakpoint-probe.mjs fb637d72 com.ss.android.ugc.aweme 900,1100,1200,1400 346
//
// ⚠️ 三条现场教训（都是这台 Mi 10 上踩过来的，别再试第四条路）：
//   1. `uiautomator dump` **不能用**：它只抓默认屏，且视频页永不 idle（`could not get idle state`）。
//   2. `dumpsys activity top` 也不能用：同样只给默认屏的视图树。
//   3. 必须 `am start --display <id>` **跳过 splash**，否则读数读的是开屏页那一层。
// 可用通道只有 SurfaceFlinger 的层：视频容器是 `SurfaceView[...]`，它下一行的 `crop=[l,t,r,b]`
// 就是容器矩形 ⇒「同屏有几个并排的视频层」「每个占屏宽多少」都是可数的。
import { execFileSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { AdbServerNodeJsClient } from "@yume-chan/adb-server-node-tcp";
import { AdbScrcpyClient, AdbScrcpyOptions4_1 } from "@yume-chan/adb-scrcpy";
import { DefaultServerPath } from "@yume-chan/scrcpy";
import { ReadableStream } from "@yume-chan/stream-extra";
import { pxToDp, scrcpyServerResource, SCRCPY_SERVER_VERSION } from "../shared/scrcpyConfig.js";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const adbBin = path.join(root, "resources/adb/mac/adb");
const [, , serial, packageName, widthsArg = "900,1100,1200,1400", dpiText = "346"] = process.argv;
if (!serial || !packageName) {
  console.error("用法: node scripts/display-breakpoint-probe.mjs <serial> <包名> [宽,宽,宽] [dpi]");
  process.exit(1);
}
const widths = widthsArg.split(",").map((w) => Number(w));
const dpi = Number(dpiText);
if (widths.some((w) => !(w > 0)) || !(dpi > 0)) {
  console.error("宽度序列与 dpi 都必须是正数");
  process.exit(1);
}
// 高度取一个够大的值：这一列只改宽度，版式变化就必须是宽度造成的，不能混进高度的影响。
const height = 1600;

const shell = (command) => {
  try {
    // dumpsys SurfaceFlinger 能到几 MB，默认 1MB 的 maxBuffer 会 ENOBUFS（症状=读数莫名其妙是空的）
    return execFileSync(adbBin, ["-s", serial, "shell", command], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    return String(error?.stdout ?? error?.message ?? "");
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

execFileSync(adbBin, ["start-server"]);
const adb = await new AdbServerNodeJsClient().createAdb({ serial });
const serverPath = path.join(root, "resources", scrcpyServerResource({ largeScreenDisplay: false }));
await AdbScrcpyClient.pushServer(adb, ReadableStream.from(createReadStream(serverPath)), DefaultServerPath);

/**
 * task 可能已经活在别的显示上（上一次会话销毁后 MIUI 不一定收走），这时
 * `am start --display` 只会回「delivered to currently running top-most instance」而**不换屏**
 * ⇒ 先 `am display move-stack`（无缝，进程不重启，实测 pid 不变），搬不动才说明它真没起。
 * @returns {boolean} 找到并搬了
 */
function moveTaskHere() {
  const line = shell(`dumpsys activity activities | grep -m1 "Task{.*${packageName}"`).trim();
  const id = /#(\d+)/.exec(line)?.[1];
  if (!id) return false;
  shell(`am display move-stack ${id} ${displayId}`);
  return true;
}

/**
 * 扫 SF 的层表：层名行与它的 `crop=` 行相邻，所以记住"最近一个属于这个包的层名"，
 * 遇到下一条 `crop=[l,t,r,b]` 就配对（一次 dumpsys 就够，不用 `--list` 再逐个查）。
 */
function readLayers() {
  const lines = shell("dumpsys SurfaceFlinger").split("\n");
  const layers = [];
  let awemeLines = 0;
  let pending = null;
  for (const line of lines) {
    // ⚠️ 层名行与它的 `crop=` 行是**两行**，`crop=` 那行不含包名 ⇒ 这里绝不能先 continue 掉
    // （踩过：那样读出来永远是 0 层，而 SF 里明明有 37 行属于这个包）。
    if (line.includes(packageName)) awemeLines += 1;
    if (line.includes(packageName) && /SurfaceView\[/.test(line)) pending = "视频层";
    else if (line.includes(packageName) && /#\d+/.test(line)) pending = pending ?? "窗口层";
    const crop = /crop=\[\s*(-?\d+),\s*(-?\d+),\s*(-?\d+),\s*(-?\d+)\]/.exec(line);
    if (!crop || !pending) continue;
    const width = Number(crop[3]) - Number(crop[1]);
    const layerHeight = Number(crop[4]) - Number(crop[2]);
    if (width > 0 && layerHeight > 0) layers.push({ kind: pending, width, height: layerHeight });
    pending = null;
  }
  const seen = new Set();
  const unique = layers.filter((item) => !seen.has(`${item.kind}${item.width}x${item.height}`) && seen.add(`${item.kind}${item.width}x${item.height}`));
  const videos = unique.filter((item) => item.kind === "视频层");
  return { unique, videos, awemeLines };
}

let displayId = null;
const client = await AdbScrcpyClient.start(
  adb,
  DefaultServerPath,
  new AdbScrcpyOptions4_1(
    {
      video: true,
      audio: false,
      control: true,
      sendStreamMeta: true,
      videoCodec: "h264",
      videoBitRate: 8_000_000,
      maxFps: 30,
      newDisplay: `${widths[0]}x${height}/${dpi}`,
      flexDisplay: true,
      scid: ((randomBytes(4).readUInt32BE(0) & 0x7fffffff) >>> 0).toString(16).padStart(8, "0"),
    },
    { version: SCRCPY_SERVER_VERSION },
  ),
);
const outputReader = client.output.getReader();
void (async () => {
  for (;;) {
    const { done, value } = await outputReader.read();
    if (done) break;
    const matched = /\(id=(\d+)\)/.exec(String(value));
    if (matched) displayId = Number(matched[1]);
  }
})();
const video = await client.videoStream;
// 包读干净就行：帧本身不是这条探针的读数，别让它的背压把会话拖停。
void (async () => {
  const reader = video.stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
})().catch(() => {});
for (let i = 0; i < 40 && displayId === null; i += 1) await sleep(100);
if (displayId === null) {
  console.error("没拿到虚拟显示 id（`new_display` 没生效？先确认没在采主屏）");
  await client.close();
  process.exit(1);
}

// 先用控制消息把 app 拉到**这块显示**上（不然它落在别的显示或根本没 task，SF 里读不到它的层），
// 再直接 `am start --display` 拉主活动 —— 少了这一步会一直停在开屏页，读到的是 splash 那一层。
await client.controller?.startApp(packageName);
const focusMain = () => shell(`am start --display ${displayId} -n ${packageName}/.main.MainActivity`);
console.log(`显示 id=${displayId}  序列=${widths.join(",")}px @${dpi}dpi（高固定 ${height}）`);
await sleep(12000); // 开屏页 → 首页要等一拍，抢跑读到的是 splash

const rows = [];
for (const width of widths) {
  await client.controller?.resizeDisplay({ width, height });
  await sleep(2500);
  focusMain();
  await sleep(6500);
  let reading = readLayers();
  if (!reading.unique.length && moveTaskHere()) {
    await sleep(4000);
    reading = readLayers();
  }
  const { unique, videos, awemeLines } = reading;
  const dp = pxToDp({ width, height }, dpi);
  // 判据 = **主视频层（最高的那一层）的占宽比**，不是层数也不是最大宽度：
  // 首页同屏除了主视频还有一层满宽的小卡片区，用"最大/数层数"都会把「侧栏出现了」读成没变。
  // 实测（抖音 40.7.0 / Mi 10）：900 与 1100 时主视频层占宽 1.00；1150 起它缩到 880（0.77）
  // ⇒ 断点在 1100–1150px @346dpi，即 **510–532dp**。满幅 ≥0.95，否则就是让宽。
  const main = videos.reduce((m, v) => (v.height > (m?.height ?? 0) ? v : m), null);
  const widestRatio = main ? main.width / width : 0;
  const verdict = !videos.length ? "没读到视频层" : widestRatio >= 0.95 ? "满幅单列" : `让宽（侧栏/分栏，主视频层占宽 ${widestRatio.toFixed(2)}）`;
  const line =
    `${String(width).padStart(5)}px = ${String(dp?.width).padStart(4)}dp  ${verdict}  ` +
    `主视频层=${main ? `${main.width}x${main.height}` : "无"}  全部视频层=${videos.map((v) => `${v.width}x${v.height}`).join(" , ") || "无"}  ` +
    `层数=${videos.length}  ` +
    `全部层=${unique.length ? unique.map((x) => `${x.kind}:${x.width}x${x.height}`).join(",") : `0（SF 里含包名的行=${awemeLines}）`}`;
  console.log(line);
  rows.push({ width, dpWidth: dp?.width, columns: videos.length, layers: unique });
}

const out = path.join(tmpdir(), `display-breakpoint-${Date.now()}.json`);
createWriteStream(out).end(JSON.stringify(rows, null, 2));
console.log(`原始读数 → ${out}（列数=并排视频层数，用来对比下一轮）`);
await client.close();
process.exit(0);
