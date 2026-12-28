/** @jsxImportSource ../../locale */
"use client";

import { LocalDraft } from "./local-draft";

import { useState } from "react";
import { LauncherBubble } from "../../assistant/elements/launcher-bubble";
import { useStoryPhases } from "../hooks/use-demo";

const PROMPTS = [
  "How do I add a thread list?",
  "What changed in 0.14?",
  "Show me an external store example",
];

const PHASES = [1200, 0] as const;

export function LauncherBubbleDemo() {
  const { phase, takeOver } = useStoryPhases(PHASES);
  const [override, setOverride] = useState<boolean | null>(null);
  const open = override ?? phase >= 1;
  const [draft, setDraft] = useState<string>();
  if (draft !== undefined) {
    return <LocalDraft text={draft} close={() => setDraft(undefined)} />;
  }

  return (
    <LauncherBubble
      open={open}
      unread={2}
      greeting="Need a hand with assistant-ui?"
      prompts={PROMPTS}
      onPick={setDraft}
      onStart={() => setDraft("")}
      onToggle={() => {
        takeOver();
        setOverride(!open);
      }}
    />
  );
}
