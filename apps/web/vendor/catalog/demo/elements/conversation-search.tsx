/** @jsxImportSource ../../locale */
"use client";

import { sampleText } from "../../locale/localize";

import { useState } from "react";
import {
  ConversationSearch,
  type SearchHit,
} from "../../assistant/elements/conversation-search";

const HITS: readonly SearchHit[] = [
  {
    id: "1",
    before: "The composer reads the ",
    match: "draft",
    after: " from a per-thread slot.",
    position: 12,
  },
  {
    id: "2",
    before: "Clearing the ",
    match: "draft",
    after: " on switch fixes it at the source.",
    position: 46,
  },
  {
    id: "3",
    before: "Add a regression test for ",
    match: "draft",
    after: " restore.",
    position: 78,
  },
];

// Locate text inside the three fixed excerpts in the current sample language.
function findMatches(query: string) {
  const needle = query.trim().toLowerCase();
  const matches: SearchHit[] = [];
  if (!needle) return matches;
  for (const hit of HITS) {
    const text = [hit.before, hit.match, hit.after].map(sampleText).join("");
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    matches.push({
      ...hit,
      before: text.slice(0, index),
      match: text.slice(index, index + needle.length),
      after: text.slice(index + needle.length),
    });
  }
  return matches;
}

export function ConversationSearchDemo() {
  const [activeIndex, setActiveIndex] = useState(0);
  const [query, setQuery] = useState(() => sampleText("draft"));
  const matches = findMatches(query);

  return (
    <ConversationSearch
      query={query}
      hits={matches}
      activeIndex={activeIndex}
      onQueryChange={(next) => {
        setActiveIndex(0);
        setQuery(next);
      }}
      onStep={(delta) => {
        if (matches.length < 2) return;
        setActiveIndex(
          (current) => (current + delta + matches.length) % matches.length,
        );
      }}
    />
  );
}
