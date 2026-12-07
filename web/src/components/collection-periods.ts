export const collectionPeriods = [
    ["ALL", "All"],
    ["12M", "12 months"],
    ["30D", "30 days"],
    ["7D", "7 days"],
    ["24H", "24 hours"],
] as const;

export type CollectionPeriod = (typeof collectionPeriods)[number][0];
