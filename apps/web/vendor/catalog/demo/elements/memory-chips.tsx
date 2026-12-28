/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";

import {
  MemoryChips,
  type MemoryChip,
} from "../../assistant/elements/memory-chips";
import { useStoryPhases } from "../hooks/use-demo";

const CHIPS: readonly MemoryChip[] = [
  { id: "1", text: "Prefers TypeScript", change: "existing" },
  { id: "2", text: "Works in a pnpm monorepo", change: "existing" },
  { id: "3", text: "Ships with changesets", change: "added" },
  { id: "4", text: "Reviews before merging", change: "added" },
];

const PHASES = [1400, 900, 0] as const;

export function MemoryChipsDemo() {
  const { phase } = useStoryPhases(PHASES);

  const [forgotten, setForgotten] = useState<string[]>([]);
  const chips = CHIPS.slice(0, 2 + phase).filter(
    (chip) => !forgotten.includes(chip.id),
  );

  return (
    <MemoryChips
      chips={chips}
      onForget={(id) => setForgotten((ids) => [...ids, id])}
    />
  );
}
