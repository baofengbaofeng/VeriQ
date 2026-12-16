/** @jsxImportSource ../../locale */
"use client";

import { sampleText } from "../../locale/localize";

import { useState } from "react";
import { EditMessage } from "../../assistant/elements/edit-message";

const ORIGINAL = "Explain how the composer keeps its draft.";

export function EditMessageDemo() {
  const [value, setValue] = useState(() => sampleText(ORIGINAL));
  const [editing, setEditing] = useState(true);

  return (
    <EditMessage
      value={value}
      discardedReplies={3}
      editing={editing}
      onValueChange={setValue}
      onStartEdit={() => setEditing(true)}
      onCancel={() => {
        setValue(sampleText(ORIGINAL));
        setEditing(false);
      }}
      onSave={() => setEditing(false)}
    />
  );
}
