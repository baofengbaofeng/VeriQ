/**
 * The execution environment page provides environment version management through the shared resource editor; run
 * plans can reference published versions, and authentication and credentials are managed in workspace settings.
 */

import { ResourcePage } from "../ResourcePage";
/**
 * Fixes the resource kind and keeps a separate mount point for environment routes, so switching to other resource
 * pages does not reuse the previous kind's filter and edit state.
 */
export function EnvironmentPage() {
    return <ResourcePage fixedKind="ENVIRONMENT" />;
}
