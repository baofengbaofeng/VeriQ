/** @jsxImportSource ../../locale */
import asset884 from "../../assets/icon.svg";
import asset850 from "../../assets/open-canvas.png";
import asset825 from "../../assets/ai-sdk.png";
"use client";

import { LinkPreview } from "../../assistant/elements/link-preview";

export function LinkPreviewDemo() {
  return (
    <LinkPreview
      href="https://github.com/langchain-ai/open-canvas"
      title="Open Canvas"
      description="OSS implementation of ChatGPT's Canvas."
      image={asset850}
      imageAlt="Open Canvas editing a document beside its chat"
      siteName="GitHub"
    />
  );
}

export function LinkPreviewCompactDemo() {
  return (
    <LinkPreview
      href="https://www.assistant-ui.com/examples/ai-sdk"
      title="AI SDK"
      description="Chat persistence with AI SDK."
      image={asset825}
      imageAlt="The AI SDK example chat"
      siteName="assistant-ui"
      favicon={asset884}
      layout="compact"
    />
  );
}
