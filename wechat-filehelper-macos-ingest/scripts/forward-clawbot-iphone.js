import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { ensureVisionHelperBinary, recognizeTextFromImage } from "./lib/ocr.js";
import { mapOcrRectCenterToScreenPoint } from "./lib/ui.js";

const exec = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const mirrorApp = "/System/Applications/iPhone Mirroring.app";
const helperSource = path.join(here, "lib", "iphone-mirror-window.swift");
const helperBinary = path.resolve(here, "../local/runtime/iphone-mirror-window");

const normalized = (value) => String(value).normalize("NFKC").replace(/\s+/g, "").toLowerCase();
const inX = (rect, ratio, image) => (rect.x + rect.width / 2) / image.width > ratio;
const below = (rect, edge, image) => (rect.y + rect.height / 2) / image.height > edge;

function label(image, text, region = () => true) {
  const matches = image.lines.filter((line) => normalized(line.text) === normalized(text) &&
    line.confidence >= 0.5 && region(line));
  return matches.length === 1 ? matches[0] : null;
}

function hasText(image, fragment, region = () => true) {
  return image.lines.some((line) => line.confidence >= 0.5 &&
    normalized(line.text).includes(normalized(fragment)) && region(line));
}

// Only match known WeChat screens. Never confuse the nearby QQ/phone-app rows with ClawBot.
export function inspectShareScreen(image, title) {
  const lower = (line) => below(line, 0.5, image);
  const upper = (line) => !below(line, 0.42, image);
  const recipient = label(image, "微信 ClawBot", lower);
  const heading = label(image, "发送给", lower);
  const send = label(image, "发送", (line) => lower(line) && inX(line, 0.55, image));
  const cancel = label(image, "取消", (line) => lower(line) && !inX(line, 0.49, image));
  const card = recipient && send && image.lines.find((line) =>
    line.confidence >= 0.5 && line.y > recipient.y && line.y < send.y &&
    normalized(line.text).startsWith("[链接]"));
  if (heading && recipient && heading.y < recipient.y && card && cancel && send &&
      Math.abs(cancel.y - send.y) < image.height * 0.03) {
    return { stage: "confirmation", rect: send, card };
  }

  const clawBot = label(image, "微信 ClawBot", lower);
  if (clawBot && label(image, "转到其他应用", lower) &&
      label(image, "选择手机中的应用", lower)) {
    return { stage: "clawbot", rect: clawBot };
  }

  const otherApps = label(image, "转到其他应用", (line) => lower(line) ||
    (below(line, 0.32, image) && inX(line, 0.68, image)));
  if (otherApps && label(image, "选择聊天", upper) && inX(otherApps, 0.68, image)) {
    return { stage: "other-apps", rect: otherApps };
  }

  const friends = label(image, "转发给朋友", (line) => lower(line) && !inX(line, 0.33, image));
  if (friends && label(image, "取消", lower) && label(image, "转发给", lower)) {
    // The label sits immediately under its icon in the portrait WeChat share menu.
    return { stage: "friends", rect: { ...friends, y: friends.y - image.height * 0.044 } };
  }

  const portrait = image.height / image.width > 1.7 && image.height / image.width < 2.45;
  const article = hasText(image, "原创", upper) ||
    (hasText(image, "听全文") && hasText(image, "AI摘要"));
  if (portrait && article && (!title || hasText(image, title, upper))) {
    // The icon has no OCR label. This is the bottom share button on WeChat's portrait reader.
    return { stage: "article", rect: { x: image.width * 0.673, y: image.height * 0.912, width: 0, height: 0 } };
  }
  return null;
}

function parseArgs(args) {
  let send = false;
  let title;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--send") {
      send = true;
    } else if (args[index] === "--title" && args[index + 1] && !args[index + 1].startsWith("--")) {
      title = args[++index].trim();
      if (title.length < 4) throw new Error("请提供至少四个字的文章标题片段。");
    } else {
      throw new Error("用法 node scripts/forward-clawbot-iphone.js [--title 标题片段] [--send]");
    }
  }
  return { send, title };
}

async function withMirror(run) {
  const binary = await ensureVisionHelperBinary({ sourcePath: helperSource, binaryPath: helperBinary });
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "clawbot-forward-"));
  try {
    await exec("/usr/bin/open", ["-a", mirrorApp], { timeout: 6_000 });
    const imagePath = path.join(scratch, "window.png");
    const readFrame = async () => {
      const { stdout } = await exec(binary, ["window"], { timeout: 5_000 });
      const window = JSON.parse(stdout);
      await exec("/usr/sbin/screencapture", ["-x", "-o", "-l", String(window.id), imagePath], { timeout: 8_000 });
      const image = await recognizeTextFromImage(imagePath);
      const scaleX = image.width / window.width;
      const scaleY = image.height / window.height;
      if (!(scaleX > 0) || !(scaleY > 0) || Math.abs(scaleX / scaleY - 1) > 0.04) {
        throw new Error("镜像截图与窗口尺寸不符，已停止。");
      }
      return { window, image };
    };
    const click = async (frame, rect) => {
      const point = mapOcrRectCenterToScreenPoint(frame.window, rect, frame.image);
      await exec(binary, ["click", JSON.stringify(frame.window), String(point.x), String(point.y)], { timeout: 5_000 });
    };
    return await run({ readFrame, click });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

const next = new Map([["article", "friends"], ["friends", "other-apps"], ["other-apps", "clawbot"]]);
const stageNames = new Map([["article", "文章分享"], ["friends", "转发给朋友"], ["other-apps", "转到其他应用"]]);

async function waitForScreen(readFrame, stage) {
  for (let attempt = 0; attempt < 5; attempt++) {
    await pause(200);
    const frame = await readFrame();
    const match = inspectShareScreen(frame.image);
    if (match?.stage === stage) return { frame, match };
  }
  throw new Error("点按后未看见预期的微信页面，已停止。");
}

export async function forwardToClawBot({ readFrame, click }, { send = false, title } = {}) {
  let frame = await readFrame();
  let match = inspectShareScreen(frame.image, title);
  if (!match || (title && !["article", "confirmation"].includes(match.stage))) {
    throw new Error("请从匹配的微信文章页或发送确认框开始。");
  }

  while (next.has(match.stage)) {
    const expected = next.get(match.stage);
    console.log("点按 " + stageNames.get(match.stage));
    await click(frame, match.rect);
    ({ frame, match } = await waitForScreen(readFrame, expected));
  }

  if (match.stage === "clawbot") {
    console.log("已核对「转到其他应用」里的「微信 ClawBot」。");
    if (!send) return { reached: "clawbot", sendPressed: false };
    await click(frame, match.rect);
    ({ frame, match } = await waitForScreen(readFrame, "confirmation"));
  }

  if (title && !normalized(match.card.text).includes(normalized(title))) {
    throw new Error("确认框里的文章标题不匹配，已停止。");
  }
  console.log("已核对发送确认框里的「微信 ClawBot」与原文章链接卡片。");
  if (!send) return { reached: "confirmation", sendPressed: false };

  // Do not retry the final click. Delivery is checked through the existing Clippings receipt.
  await click(frame, match.rect);
  return { reached: "confirmation", sendPressed: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--help") {
      console.log("用法 node scripts/forward-clawbot-iphone.js [--title 标题片段] [--send]");
      console.log("iPhone 锁屏并在 Mac 附近。默认只走到微信 ClawBot 选项，加 --send 才核对并点确认框里的「发送」。");
    } else {
      const options = parseArgs(args);
      const result = await withMirror((driver) => forwardToClawBot(driver, options));
      console.log(result.sendPressed ? "已点击「发送」。请核对现有 Clippings 的实收回执。" : "试跑已停在微信 ClawBot 的发送路径。");
    }
  } catch (error) {
    console.error(error.stderr?.trim() || error.message);
    process.exitCode = 1;
  }
}
