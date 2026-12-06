import assert from "node:assert/strict";
import test from "node:test";

import { forwardToClawBot, inspectShareScreen } from "../scripts/forward-clawbot-iphone.js";

const line = (text, x, y) => ({ text, x, y, width: 90, height: 12, confidence: 1 });
const frame = (...lines) => ({ window: { id: 1 }, image: { width: 360, height: 800, lines } });
const article = frame(line("别再盲目抽卡了", 28, 164), line("原创", 28, 223));
const menu = frame(line("转发给", 26, 410), line("转发给朋友", 24, 589), line("取消", 153, 733));
const chats = frame(line("选择聊天", 145, 69), line("转到其他应用", 258, 345));
const targets = frame(line("转到其他应用", 125, 473), line("微信 ClawBot", 90, 541),
  line("选择手机中的应用", 90, 696));
const confirmation = frame(line("发送给", 28, 462), line("微信 ClawBot", 85, 514),
  line("[链接] 别再盲目抽卡了", 42, 558), line("取消", 76, 681), line("发送", 225, 681));


test("requires the native other-apps panel before treating ClawBot as the target", () => {
  const wrong = frame(line("选择聊天", 145, 69), line("微信 ClawBot", 90, 541),
    line("转到其他应用", 258, 345));
  assert.equal(inspectShareScreen(wrong.image).stage, "other-apps");
  const lookalike = frame(line("转到其他应用", 125, 473), line("微信 ClawBot 帮助", 90, 542),
    line("选择手机中的应用", 90, 696));
  assert.equal(inspectShareScreen(lookalike.image), null);
});

test("an expected title cannot be substituted with a different article", async () => {
  await assert.rejects(forwardToClawBot({
    readFrame: async () => article,
    click: async () => assert.fail("must not click"),
  }, { send: true, title: "另一篇文章" }), /匹配的微信文章/);
});

test("dry run stops at the verified target and send clicks it only once", async () => {
  for (const send of [false, true]) {
    const pages = [article, menu, chats, targets, confirmation];
    const clicked = [];
    const result = await forwardToClawBot({
      readFrame: async () => pages.shift(),
      click: async (current) => clicked.push(inspectShareScreen(current.image).stage),
    }, { send, title: "别再盲目抽卡" });
    assert.deepEqual(clicked, send ? ["article", "friends", "other-apps", "clawbot", "confirmation"] :
      ["article", "friends", "other-apps"]);
    assert.deepEqual(result, { reached: send ? "confirmation" : "clawbot", sendPressed: send });
  }
});

test("refuses both a changed recipient and a mismatched title at the final confirmation", async () => {
  for (const attempt of [
    frame(line("发送给", 28, 462), line("另一个用户", 85, 514),
      line("[链接] 别再盲目抽卡了", 42, 558), line("取消", 76, 681), line("发送", 225, 681)),
    frame(line("发送给", 28, 462), line("微信 ClawBot", 85, 514),
      line("[链接] 另一篇文章", 42, 558), line("取消", 76, 681), line("发送", 225, 681)),
  ]) {
    await assert.rejects(forwardToClawBot({
      readFrame: async () => attempt,
      click: async () => assert.fail("must not click"),
    }, { send: true, title: "别再盲目抽卡" }), /匹配|不匹配/);
  }
});
