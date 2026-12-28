/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";
import { MobileComposer } from "../../assistant/elements/mobile-composer";
import { sampleText } from "../../locale/localize";
import { useLocalAttachment } from "./local-attachment";

const ACTIONS = ["Summarize", "Explain code", "Write tests", "Find a bug"];

export function MobileComposerDemo() {
  const [value, setValue] = useState("");
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const attachment = useLocalAttachment();

  return (
    <MobileComposer
      value={value}
      keyboardOpen={keyboardOpen}
      running={false}
      actions={ACTIONS}
      onValueChange={setValue}
      onAction={(action) => setValue(sampleText(action))}
      attachments={attachment.chip}
      onAttach={attachment.add}
      onFocus={() => setKeyboardOpen(true)}
      onSend={() => {
        attachment.clear();
        setValue("");
        setKeyboardOpen(false);
      }}
    />
  );
}
