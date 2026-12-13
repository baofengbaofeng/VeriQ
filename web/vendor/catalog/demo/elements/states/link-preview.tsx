/** @jsxImportSource ../../../locale */
import asset1703 from "../../../assets/icon.svg";
import asset1664 from "../../../assets/open-canvas.png";
"use client";

import { LinkPreview } from "../../../assistant/elements/link-preview";
import { defineStates } from "./types";

export const states = defineStates([
  { key: "default", label: "Default" },
  {
    key: "no-image",
    label: "No image",
    note: "The page has no preview image, so the card shows text only.",
    Component: () => (
      <LinkPreview
        href="https://www.assistant-ui.com/docs/runtimes/custom/external-store"
        title="ExternalStoreRuntime"
        description="Bring your own state management for messages and threads."
        siteName="assistant-ui"
        favicon={asset1703}
      />
    ),
  },
  {
    key: "url-only",
    label: "URL only",
    note: "Nothing could be unfurled, so the host stands in for the title.",
    Component: () => (
      <LinkPreview href="https://docs.python.org/3/library/asyncio-task.html" />
    ),
  },
  {
    key: "long-content",
    label: "Long text",
    note: "A long title and description clamp to two lines each.",
    Component: () => (
      <LinkPreview
        href="https://github.com/langchain-ai/open-canvas"
        title="Open Canvas: an open source web application for collaborating with agents to better write documents, inspired by OpenAI's Canvas"
        description="Open Canvas lets you write documents and code side by side with an agent, keeps memory across sessions, starts from existing content, and supports custom quick actions and reflections that persist between conversations."
        image={asset1664}
        imageAlt="Open Canvas editing a document beside its chat"
        siteName="GitHub"
      />
    ),
  },
]);
