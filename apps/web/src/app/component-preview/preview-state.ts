import { createContext, useContext } from "react";

export type PreviewState =
    | `sample-${number}`
    | "normal"
    | "loading"
    | "empty"
    | "error"
    | "disabled"
    | "invalid"
    | "readOnly"
    | "single"
    | "changed"
    | "busy";
export const SampleState = createContext<{ state: PreviewState; reset: () => void }>({
    state: "normal",
    reset: () => {},
});
export const useSampleState = () => useContext(SampleState);
