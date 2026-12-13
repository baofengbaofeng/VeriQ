/** @jsxImportSource ../../../locale */
"use client";

import { chineseSample } from "../../../locale/localize";

import { ReadAloud } from "../../../assistant/elements/read-aloud";
import { defineStates } from "./types";

const noop = () => {};

import { narration } from "../read-aloud";
const controls = {onToggle:noop,onRateChange:noop};

const longChinese="部署 失败， 因为 消息 转换器 丢弃了 没有 文字 的 片段。 输出 为空 的 工具 结果 在 到达 渲染器 之前 就 被 移除， 导致 会话 只 显示 一个 空白 气泡， 快照 测试 也 没有 通过。 我 添加了 一项 检查 来 保留 空 片段， 并 编写了 新 测试 覆盖 工具 结果 为空 的 情况。 现在 主分支 上 的 全部 测试 已 再次 通过。 最新 的 灰度 版本 已 包含 这项 修复， 稳定版 将 于 明天 上午 发布。".split(" ");
const LONG_WORDS =
  "The deploy failed because the message converter dropped parts that had no text. Tool results with an empty output were removed before the renderer saw them, so the thread showed a blank bubble and the snapshot tests failed. I added a guard that keeps empty parts, covered the tool result case in a new test, and the full suite passes again on main. The fix is in the latest canary, and the stable release goes out tomorrow morning.".split(
    " ",
  );

export const states = defineStates([
  { key: "default", label: "Default" },
  {
    key: "ready",
    label: "Not started",
    note: "Playback has not started, so the first word is cued and the bar is empty.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={narration()}
        spokenIndex={0}
        playing={false}
        rate={1}
        elapsed="0:00"
        duration="0:05"
      />
    ),
  },
  {
    key: "playing",
    label: "Playing",
    note: "Midway through, with the current word lit.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={narration()}
        spokenIndex={9}
        playing
        rate={1}
        elapsed="0:02"
        duration="0:05"
      />
    ),
  },
  {
    key: "paused",
    label: "Paused",
    note: "Paused partway, holding the spoken word and position.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={narration()}
        spokenIndex={12}
        playing={false}
        rate={1}
        elapsed="0:03"
        duration="0:05"
      />
    ),
  },
  {
    key: "fast",
    label: "Double speed",
    note: "Playing at 2x, which halves the duration.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={narration()}
        spokenIndex={6}
        playing
        rate={2}
        elapsed="0:01"
        duration="0:02"
      />
    ),
  },
  {
    key: "success",
    label: "Finished",
    note: "Every word has been read and the bar is full.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={narration()}
        spokenIndex={narration().length}
        playing={false}
        rate={1}
        elapsed="0:05"
        duration="0:05"
      />
    ),
  },
  {
    key: "long-content",
    label: "Long answer",
    note: "A long answer wraps over many lines while the current word stays lit.",
    Component: () => (
      <ReadAloud
        {...controls}
        words={chineseSample()?longChinese:LONG_WORDS}
        spokenIndex={31}
        playing
        rate={1.25}
        elapsed="0:07"
        duration="0:16"
      />
    ),
  },
]);
