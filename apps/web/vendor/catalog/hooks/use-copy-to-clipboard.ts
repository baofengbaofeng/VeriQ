"use client";

import { useEffect, useRef, useState } from "react";

export type UseCopyToClipboardOptions = {
  copiedDuration?: number;
};

export const useCopyToClipboard = ({
  copiedDuration = 3000,
}: UseCopyToClipboardOptions = {}) => {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current += 1;
      clearTimeout(timer.current);
    },
    [],
  );

  const copyToClipboard = async (value: string) => {
    if (!value) return;
    // Only the latest attempt in this example may update the button or its status.
    const attempt = ++generation.current;
    clearTimeout(timer.current);
    setState("idle");
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      if (attempt === generation.current) setState("failed");
      return;
    }
    if (attempt !== generation.current) return;
    setState("copied");
    timer.current = setTimeout(() => setState("idle"), copiedDuration);
  };

  return {
    isCopied: state === "copied",
    copyFailed: state === "failed",
    copyToClipboard,
  };
};
