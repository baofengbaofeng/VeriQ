/** @jsxImportSource ../../../locale */
import asset3172 from "../../../assets/stockbroker.png";
import asset3135 from "../../../assets/inconvo.png";
import asset3098 from "../../../assets/open-canvas.png";
import asset3061 from "../../../assets/helicone.png";
import asset3024 from "../../../assets/komodo.png";
import asset2987 from "../../../assets/portal.png";
import asset2944 from "../../../assets/coreviz.png";
"use client";

import {
  ImageGallery,
  type GalleryImage,
} from "../../../assistant/elements/image-gallery";
import { defineStates } from "./types";

const IMAGES: readonly GalleryImage[] = [
  {
    id: "inconvo",
    src: asset3135,
    alt: "Inconvo answering a question from a database",
    caption: "Build AI agents that answer questions from your databases.",
    source: { label: "Inconvo", url: "https://inconvo.com/" },
  },
  {
    id: "helicone",
    src: asset3061,
    alt: "Helicone's observability dashboard",
    caption: "Open-source LLM observability and gateway platform.",
    source: { label: "Helicone", url: "https://www.helicone.ai/" },
  },
  {
    id: "open-canvas",
    src: asset3098,
    alt: "Open Canvas editing a document beside its chat",
    caption: "Open-source collaborative writing interface with AI.",
    source: { label: "Open Canvas", url: "https://opencanvas.langchain.com/" },
  },
  {
    id: "stockbroker",
    src: asset3172,
    alt: "LangGraph Stockbroker confirming a trade",
    caption: "AI assistant for researching public company financials.",
    source: {
      label: "LangGraph Stockbroker",
      url: "https://assistant-ui-stockbroker.vercel.app/",
    },
  },
  {
    id: "coreviz",
    src: asset2944,
    alt: "CoreViz searching a photo library",
    caption: "Search and analyze photos and videos with natural language.",
    source: { label: "CoreViz", url: "https://coreviz.io/" },
  },
  {
    id: "komodo",
    src: asset3024,
    alt: "Komodo's assistant inside a health data workspace",
    caption: "Healthcare insights from a chat interface.",
    source: { label: "Komodo Health", url: "https://www.komodohealth.com/" },
  },
  {
    id: "portal",
    src: asset2987,
    alt: "Portal's agent workspace",
    caption: "An agent workspace built on assistant-ui.",
    source: { label: "Portal" },
  },
];

export const states = defineStates([
  { key: "default", label: "Default" },
  {
    key: "single",
    label: "Single image",
    note: "Only one image came back, so the grid holds a single tile.",
    Component: () => <ImageGallery images={IMAGES.slice(0, 1)} />,
  },
  {
    key: "full-grid",
    label: "Full grid",
    note: "Six images fill the grid with no overflow tile.",
    Component: () => <ImageGallery images={IMAGES.slice(0, 6)} />,
  },
  {
    key: "error",
    label: "Broken image",
    note: "An image that fails to load shows a placeholder in its tile.",
    Component: () => (
      <ImageGallery
        images={[
          IMAGES[0]!,
          {
            id: "removed",
            src: "data:application/octet-stream,missing",
            alt: "A product screenshot that was taken down",
            caption: "This image is no longer available.",
          },
          IMAGES[2]!,
        ]}
      />
    ),
  },
]);
