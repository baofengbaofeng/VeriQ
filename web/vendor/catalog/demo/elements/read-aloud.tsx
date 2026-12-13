/** @jsxImportSource ../../locale */
"use client";

import { chineseSample } from "../../locale/localize";

import { useEffect, useState } from "react";
import { ReadAloud } from "../../assistant/elements/read-aloud";

const TEXT =
  "The converter dropped parts with no text, so the guard now keeps them and the suite passes again.";
const english = TEXT.split(" ");
const chinese = "转换器 丢弃了 没有 文字 的 片段， 现在 新增 的 检查 会 保留 这些 片段， 整套 测试 又能 通过 了。".split(" ");

export function narration() {
  return chineseSample() ? chinese : english;
}
const RATES = [1, 1.25, 1.5, 2] as const;

export function ReadAloudDemo() {
  const words=narration();
  const [spokenIndex, setSpokenIndex] = useState(0);
  const [playing, setPlaying] = useState(true);
  const [rateIndex, setRateIndex] = useState(0);
  const rate = RATES[rateIndex] ?? 1;

  useEffect(() => {
    if (!playing) return;
    const id = setInterval(() => {
      setSpokenIndex((current) => (current >= words.length ? 0 : current + 1));
    }, 260 / rate);
    return () => clearInterval(id);
  }, [playing, rate, words]);

  const totalSeconds = Math.round((words.length * 260) / rate / 1000);
  const elapsedSeconds = Math.round((spokenIndex * 260) / rate / 1000);

  return (
    <ReadAloud
      words={words}
      spokenIndex={spokenIndex}
      playing={playing}
      rate={rate}
      elapsed={`0:${String(elapsedSeconds).padStart(2, "0")}`}
      duration={`0:${String(totalSeconds).padStart(2, "0")}`}
      onToggle={() => setPlaying((current) => !current)}
      onRateChange={() => setRateIndex((i) => (i + 1) % RATES.length)}
    />
  );
}
