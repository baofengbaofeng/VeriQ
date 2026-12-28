/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";
import { useCopyToClipboard } from "../../hooks/use-copy-to-clipboard";
import { sampleText } from "../../locale/localize";

import {
  CanvasSplit,
  CanvasSplitBody,
  CanvasSplitDocument,
  CanvasSplitHeader,
  CanvasSplitLine,
  CanvasSplitMessage,
  CanvasSplitThread,
} from "../../assistant/elements/canvas-split";
import { useStoryPhases } from "../hooks/use-demo";

const MESSAGES = [
  {
    id: "u1",
    speaker: "user" as const,
    text: "Draft the migration note for 0.14",
  },
  {
    id: "a1",
    speaker: "assistant" as const,
    text: "Opened it in the canvas. Editing now.",
  },
];

const LINES: readonly { text: string; heading?: boolean }[] = [
  { text: "Migrating to 0.14", heading: true },
  {
    text: "The composer now owns its draft, so `useState` in the parent is no longer read.",
  },
  {
    text: "Replace the local draft with `useDraft(threadId)` and drop the hydrate effect.",
  },
  {
    text: "Threads that switch mid-edit keep their own draft instead of inheriting the last one.",
  },
];

const PHASES = [900, 900, 900, 900, 0] as const;

export function CanvasSplitDemo() {
  const { phase, takeOver } = useStoryPhases(PHASES);
  const [closed, setClosed] = useState(false);
  const { copyToClipboard, isCopied, copyFailed } = useCopyToClipboard();
  const visible = Math.min(phase, LINES.length);

  const thread = (
    <CanvasSplitThread className={closed ? "flex-1" : undefined}>
      {MESSAGES.map((message) => (
        <CanvasSplitMessage key={message.id} speaker={message.speaker}>
          {message.text}
        </CanvasSplitMessage>
      ))}
    </CanvasSplitThread>
  );

  if (closed) return <CanvasSplit>{thread}</CanvasSplit>;

  return (
    <CanvasSplit>
      {thread}
      <CanvasSplitDocument>
        <CanvasSplitHeader
          title="migration-0.14.md"
          version={3}
          saved={visible >= LINES.length}
          copied={isCopied}
          onCopy={
            visible
              ? () => {
                  const content = LINES.slice(0, visible).map((line) =>
                    sampleText(line.text),
                  );
                  copyToClipboard(content.join("\n\n"));
                }
              : undefined
          }
          onClose={() => {
            takeOver();
            setClosed(true);
          }}
        />
        {copyFailed && (
          <p role="alert" className="px-4">Could not copy. Try again</p>
        )}
        <CanvasSplitBody writing={visible < LINES.length}>
          {LINES.slice(0, visible).map((line) => (
            <CanvasSplitLine
              key={line.text}
              {...(line.heading ? { heading: true } : {})}
            >
              {line.text}
            </CanvasSplitLine>
          ))}
        </CanvasSplitBody>
      </CanvasSplitDocument>
    </CanvasSplit>
  );
}
