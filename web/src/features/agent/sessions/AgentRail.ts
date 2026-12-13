import { createContext } from "react";

/**
 * A persistent desktop destination for the same private session picker and follow-ups.
 */
export const AgentRail = createContext<HTMLElement | null>(null);
