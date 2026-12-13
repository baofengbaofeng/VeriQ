import * as ReactRuntime from "react/jsx-runtime";
import { localized } from "./localize";
export { Fragment, type JSX } from "react/jsx-runtime";

export const jsx: typeof ReactRuntime.jsx = (type, props, key) => ReactRuntime.jsx(type, localized(type, props), key);
export const jsxs: typeof ReactRuntime.jsxs = (type, props, key) =>
    ReactRuntime.jsxs(type, localized(type, props), key);
