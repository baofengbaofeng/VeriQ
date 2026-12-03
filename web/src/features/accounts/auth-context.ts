/**
 * Login-state React Context shared across routes: holds the User, refresh, and setupComplete after installation.
 * The default value only serves as a placeholder outside the Provider; the real state is injected by ConsoleApp.
 */

import { createContext } from "react";
import type { User } from "./adapters";
/**
 * Login-state contract: a null user means not signed in; refresh refetches session+account; setupComplete marks
 * initialization as done. Each protected page uses useContext(Auth) to decide between navigating to /login or
 * rendering the business UI.
 */
export type AuthState = {
    user: User | null;
    refresh: () => Promise<void>;
    setupComplete: () => void;
};
/**
 * createContext instance for AuthState, letting SignIn/Account/feature pages read the same session without
 * duplicate requests. The Provider must wrap Routes; a session-expired event sets user to null to trigger re-login.
 */
export const Auth = createContext<AuthState>({
    user: null,
    refresh: async () => {},
    setupComplete: () => {},
});
