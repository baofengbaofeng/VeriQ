/** @jsxImportSource ../../locale */
"use client";

import { useEffect, useRef, useState } from "react";
import { sampleText } from "../../locale/localize";
import { FeedbackDialogDemo } from "./feedback-dialog";
import {
  MessageActions,
  type Reaction,
} from "../../assistant/elements/message-actions";
import { useCopyToClipboard } from "../../hooks/use-copy-to-clipboard";

export function MessageActionsDemo() {
  const reply = sampleText("Reports are ready for all three workspaces.");
  const { isCopied, copyFailed, copyToClipboard } = useCopyToClipboard({
    copiedDuration: 1400,
  });
  const [more, setMore] = useState(false);
  const moreButton = useRef<HTMLButtonElement | null>(null);
  const [reaction, setReaction] = useState<Reaction>(null);
  const [regenerating, setRegenerating] = useState(false);

  useEffect(() => {
    if (!regenerating) return undefined;
    const id = setTimeout(() => setRegenerating(false), 900);
    return () => clearTimeout(id);
  }, [regenerating]);

  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !more || event.nativeEvent.isComposing)
          return;
        event.stopPropagation();
        setMore(false);
        moreButton.current?.focus();
      }}
    >
      <p>{reply}</p>
      <MessageActions
        copied={isCopied}
        reaction={reaction}
        regenerating={regenerating}
        onCopy={() => copyToClipboard(reply)}
        onReactionChange={setReaction}
        onRegenerate={() => setRegenerating(true)}
        moreOpen={more}
        onMore={(event) => {
          moreButton.current = event.currentTarget;
          setMore((open) => !open);
        }}
      />
      {copyFailed && <p role="alert">Could not copy. Try again</p>}
      {more && <FeedbackDialogDemo />}
    </div>
  );
}
