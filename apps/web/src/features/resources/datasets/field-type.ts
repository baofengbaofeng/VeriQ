/**
 * Format dataset type names for display while keeping their JSON values unchanged.
 */
export function datasetTypeLabel(type: string) {
    return type.charAt(0).toUpperCase() + type.slice(1);
}
