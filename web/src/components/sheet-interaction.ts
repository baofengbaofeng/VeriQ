import { createContext, useContext } from "react";

const SheetDismissal = createContext<() => void>(() => {});

/**
 * 宿主通过上下文提供抽屉关闭回调并接收交互的信任标记，展示组件只调用回调即可上报关闭操作。
 */
export const SheetDismissalProvider = SheetDismissal.Provider;
export const useSheetDismissal = () => useContext(SheetDismissal);
