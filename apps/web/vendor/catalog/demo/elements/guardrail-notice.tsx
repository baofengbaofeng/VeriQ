/** @jsxImportSource ../../locale */
"use client";

import { useState } from "react";
import { LocalDraft } from "./local-draft";

import { GuardrailNotice } from "../../assistant/elements/guardrail-notice";

const ALTERNATIVES = [
  "Explain how rate limiting defends against this",
  "Review my own service for the same weakness",
];

export function GuardrailNoticeDemo() {
  const [choice, setChoice] = useState<string>();
  if (choice)
    return <LocalDraft text={choice} close={() => setChoice(undefined)} />;

  return (
    <GuardrailNotice
      title="I can't help with that"
      explanation="This asks for a working attack against infrastructure you don't own. I can help with the defensive side of the same problem."
      policy="policy"
      alternatives={ALTERNATIVES}
      onPick={setChoice}
    />
  );
}
