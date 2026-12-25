export function fileSize(bytes: number) {
    return `${Number((bytes / 1024).toFixed(3))} KB`;
}
