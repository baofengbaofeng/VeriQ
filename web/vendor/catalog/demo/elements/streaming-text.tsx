/** @jsxImportSource ../../locale */
"use client";

import { chineseSample } from "../../locale/localize";

import { useMemo } from "react";
import {
  StreamingText,
  type Segment,
} from "../../assistant/elements/streaming-text";
import { useWordStream } from "../hooks/use-demo";

const english: Segment[] = [
  { text: "Here is what changed in the latest release: the composer now" },
  { text: "restores drafts per thread, tool calls stream partial arguments" },
  { text: "through" },
  { text: "useAuiState", mono: true },
  { text: "selectors, and reasoning traces collapse on their own the moment" },
  { text: "a reply starts streaming." },
];

const chinese: Segment[] = [
  {text:"最新 版本 包含 以下 变化： 输入框 会 按 会话 恢复 草稿，"},
  {text:"工具 调用 通过"},
  {text:"useAuiState",mono:true},
  {text:"选择器 逐步 传输 部分 参数， 回复 开始 输出 时 推理 记录 自动 折叠。"},
];

export function streamSegments() {
  return chineseSample() ? chinese : english;
}

export function StreamingTextDemo() {
  const segments = streamSegments();
  const text = useMemo(
    () => segments.map((segment) => segment.text).join(" "),
    [segments],
  );
  const { count, streaming } = useWordStream(text, {
    interval: 88,
  });

  return (
    <StreamingText segments={segments} count={count} streaming={streaming} />
  );
}
