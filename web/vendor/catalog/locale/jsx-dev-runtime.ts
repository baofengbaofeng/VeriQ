import * as ReactRuntime from "react/jsx-dev-runtime";
import { localized } from "./localize";
export { Fragment, type JSX } from "react/jsx-dev-runtime";
export const jsxDEV: typeof ReactRuntime.jsxDEV = (type, props, ...args) =>
    ReactRuntime.jsxDEV(type, localized(type, props), ...args);
