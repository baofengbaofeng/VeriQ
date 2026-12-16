/** @jsxImportSource ../../locale */
import asset1741 from "../../assets/stockbroker.png";
import asset1707 from "../../assets/inconvo.png";
import asset1673 from "../../assets/open-canvas.png";
import asset1639 from "../../assets/helicone.png";
import asset1605 from "../../assets/coreviz.png";
"use client";

import {
  ImageGallery,
  type GalleryImage,
} from "../../assistant/elements/image-gallery";

const IMAGES: readonly GalleryImage[] = [
  {
    id: "inconvo",
    src: asset1707,
    alt: "Inconvo answering a question from a database",
    caption: "Build AI agents that answer questions from your databases.",
    source: { label: "Inconvo", url: "https://inconvo.com/" },
  },
  {
    id: "helicone",
    src: asset1639,
    alt: "Helicone's observability dashboard",
    caption: "Open-source LLM observability and gateway platform.",
    source: { label: "Helicone", url: "https://www.helicone.ai/" },
  },
  {
    id: "open-canvas",
    src: asset1673,
    alt: "Open Canvas editing a document beside its chat",
    caption: "Open-source collaborative writing interface with AI.",
    source: { label: "Open Canvas", url: "https://opencanvas.langchain.com/" },
  },
  {
    id: "stockbroker",
    src: asset1741,
    alt: "LangGraph Stockbroker confirming a trade",
    caption: "AI assistant for researching public company financials.",
    source: {
      label: "LangGraph Stockbroker",
      url: "https://assistant-ui-stockbroker.vercel.app/",
    },
  },
  {
    id: "coreviz",
    src: asset1605,
    alt: "CoreViz searching a photo library",
    caption: "Search and analyze photos and videos with natural language.",
    source: { label: "CoreViz", url: "https://coreviz.io/" },
  },
];

export function ImageGalleryDemo() {
  return <ImageGallery images={IMAGES} maxVisible={3} />;
}
