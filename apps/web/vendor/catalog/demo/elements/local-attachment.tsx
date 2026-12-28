/** @jsxImportSource ../../locale */
"use client";

import { useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { ComposerAttachmentChip } from "../../assistant/elements/composer";

// One synthetic attachment per draft. No picker, upload, or host conversation.
const sample = { name: "sample.txt", meta: "1 KB", state: "done" } as const;

export function useLocalAttachment(onAdd?: () => void) {
  const [attached, setAttached] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const chip = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (attached) chip.current?.querySelector("button")?.focus();
    else trigger.current?.focus();
  }, [attached]);

  function add(event: MouseEvent<HTMLButtonElement>) {
    trigger.current = event.currentTarget;
    onAdd?.();
    setAttached(true);
  }

  function clear() {
    // Sending the message should leave focus in the composer.
    trigger.current = null;
    setAttached(false);
  }

  return {
    add: attached ? undefined : add,
    clear,
    chip: attached && (
      <div className="flex" ref={chip}>
        <ComposerAttachmentChip
          attachment={sample}
          onRemove={() => setAttached(false)}
        />
      </div>
    ),
  };
}
