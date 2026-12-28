/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";

import { StoppedRun } from "../../assistant/elements/stopped-run";
import { useWordStream } from "../hooks/use-demo";

const TEXT =
  "The composer reads the draft from the per-thread slot, so switching threads mid-edit no longer";

export function StoppedRunDemo() {
  const { words, count } = useWordStream(TEXT, { interval: 90 });
  const [decision, setDecision] = useState<"continue" | "discard">();
  if (decision) {
    return (
      <p
        role="status"
        className="text-foreground/80 text-[13.5px] leading-relaxed"
      >
        {decision === "discard"
          ? "Response discarded"
          : `${TEXT} clears what you typed.`}
      </p>
    );
  }

  return (
    <StoppedRun
      words={words.slice(0, count)}
      reason="stopped by you"
      onContinue={() => setDecision("continue")}
      onDiscard={() => setDecision("discard")}
    />
  );
}
