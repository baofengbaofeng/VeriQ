/** @jsxImportSource ../../locale */
"use client";

import {
  type ComponentProps,
  useLayoutEffect,
  useEffect,
  useRef,
  useState,
} from "react";
import { ArrowDownIcon } from "lucide-react";
import { cn } from "cn";
import { field, floating, paper } from "./surfaces";

export interface ScrollAnchorMessage {
  role: "user" | "assistant";
  text: string;
}

const INITIAL_COUNT = 3;
const APPEND_MS = 1300;

export function ScrollAnchor({
  messages,
  paused = false,
  onSettled,
  className,
  ...props
}: Omit<
  ComponentProps<"div">,
  "children" | "messages" | "paused" | "onSettled"
> & {
  messages: ScrollAnchorMessage[];
  paused?: boolean;
  onSettled?: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(paused ? messages.length : INITIAL_COUNT);
  const [pinned, setPinned] = useState(true);
  const [seenCount, setSeenCount] = useState(INITIAL_COUNT);

  useEffect(() => {
    if (paused || count >= messages.length) return;
    const id = setTimeout(() => setCount(count + 1), APPEND_MS);
    return () => clearTimeout(id);
  }, [count, messages.length, paused]);

  useEffect(() => {
    if (count >= messages.length && pinned) onSettled?.();
  }, [count, pinned, messages.length, onSettled]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (viewport && pinned) viewport.scrollTop = viewport.scrollHeight;
  }, [count, pinned]);

  function jump() {
    const viewport = viewportRef.current;
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
    setPinned(true);
    setSeenCount(count);
  }

  const newCount = pinned ? 0 : count - seenCount;

  return (
    <div
      data-slot="scroll-anchor"
      className={cn(
        paper,
        "relative h-64 w-full max-w-sm overflow-hidden rounded-2xl",
        className,
      )}
      {...props}
    >
      <div
        ref={viewportRef}
        role="region"
        aria-label="Conversation history"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
            return;
          if (event.key !== "Home" && event.key !== "End") return;
          event.preventDefault();
          const viewport = event.currentTarget;
          viewport.scrollTop = event.key === "End" ? viewport.scrollHeight : 0;
        }}
        onScroll={(event) => {
          const viewport = event.currentTarget;
          const atEnd =
            viewport.scrollHeight -
              viewport.scrollTop -
              viewport.clientHeight <=
            1;
          if (atEnd || pinned) setSeenCount(count);
          setPinned(atEnd);
        }}
        className="flex h-full flex-col gap-2.5 overflow-y-auto p-4"
      >
        {messages.slice(0, count).map((message, i) => (
          <div
            key={i}
            className={cn(
              "fade-in slide-in-from-bottom-1 animate-in max-w-[85%] text-xs leading-relaxed duration-300 motion-reduce:animate-none",
              message.role === "user"
                ? cn(field, "self-end rounded-2xl px-3 py-1.5")
                : "text-muted-foreground self-start",
            )}
          >
            {message.text}
          </div>
        ))}
      </div>
      <div
        aria-hidden
        className="from-background dark:from-popover pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-b to-transparent"
      />
      {!pinned && newCount > 0 && (
        <button
          type="button"
          onClick={jump}
          className={cn(
            floating,
            "fade-in slide-in-from-bottom-2 animate-in absolute inset-x-0 bottom-3 mx-auto flex w-fit items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs transition-transform duration-200 hover:-translate-y-px",
          )}
        >
          <ArrowDownIcon className="size-3 opacity-60" />
          <span>{`${newCount} new ${newCount === 1 ? "message" : "messages"}`}</span>
        </button>
      )}
    </div>
  );
}
