/** @jsxImportSource ../../../locale */
"use client";

import {
  StreamingText,

} from "../../../assistant/elements/streaming-text";
import { defineStates } from "./types";

import {streamSegments} from "../streaming-text";

export const states = defineStates([
  { key: "default", label: "Default" },
  {
    key: "streaming",
    label: "Streaming",
    note: "Halfway through the reply, with the newest words still in blue.",
    Component: () => <StreamingText segments={streamSegments()} count={17} streaming />,
  },
  {
    key: "success",
    label: "Complete",
    note: "The stream ended, so every word has settled and the caret is gone.",
    Component: () => (
      <StreamingText segments={streamSegments()} count={Infinity} streaming={false} />
    ),
  },
]);
