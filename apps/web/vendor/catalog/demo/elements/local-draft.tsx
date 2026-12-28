/** @jsxImportSource ../../locale */
"use client";

import {
  Composer,
  ComposerBar,
  ComposerInput,
} from "../../assistant/elements/composer";
import { sampleText } from "../../locale/localize";

// A sample can hand off its own text to an editor without opening a host conversation.
export function LocalDraft({
  text = "",
  close,
}: {
  text?: string;
  close: () => void;
}) {
  return (
    <Composer>
      <ComposerBar>
        <ComposerInput
          autoFocus
          aria-label="Message"
          placeholder="Ask anything"
          defaultValue={sampleText(text)}
          onKeyDown={(event) => {
            if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            close();
          }}
        />
      </ComposerBar>
    </Composer>
  );
}
