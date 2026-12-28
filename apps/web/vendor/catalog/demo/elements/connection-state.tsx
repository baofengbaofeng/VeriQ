/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";

import {
  ConnectionState,
  type ConnectionPhase,
} from "../../assistant/elements/connection-state";
import { useStoryPhases } from "../hooks/use-demo";

const PHASES = [1600, 2400, 0] as const;
const SEQUENCE: readonly ConnectionPhase[] = [
  "dropped",
  "reconnecting",
  "resumed",
];

export function ConnectionStateDemo() {
  const { phase } = useStoryPhases(PHASES);
  const [retried, setRetried] = useState(false);
  const current = retried
    ? "resumed"
    : SEQUENCE[Math.min(phase, SEQUENCE.length - 1)]!;

  return (
    <ConnectionState
      phase={current}
      attempt={2}
      resumedTokens={184}
      onRetry={() => setRetried(true)}
    />
  );
}
