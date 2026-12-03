import { createContext, useContext } from "react";

const SheetDismissal = createContext<() => void>(() => {});

/**
 * The host provides the drawer close callback through context and receives the trust marker of the interaction; the
 * display component only calls the callback to report a close operation.
 */
export const SheetDismissalProvider = SheetDismissal.Provider;
export const useSheetDismissal = () => useContext(SheetDismissal);
