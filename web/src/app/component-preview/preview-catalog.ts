import { createElement, type ComponentType } from "react";
import {
    AvatarExample,
    ButtonExample,
    IconButtonExample,
    SelectExample,
    SourceDiffExample,
    SourceEditorExample,
    StatusExample,
    TabsExample,
    TooltipExample,
} from "./ControlExamples";
import { ActionExample, ConfirmationExample, DrawerExample, FeedbackExample, FormExample } from "./OverlayExamples";
import { DetailsTableExample, ExampleCombobox, SearchableTableExample, SimpleTableExample } from "./TableExamples";
import { AnalyticsExample } from "./AnalyticsExample";
import { PageLoading } from "../../components/PageLoading";
import { Spinner } from "../../components/Spinner";
import { tx } from "../../i18n/locale";
import type { PreviewCopy } from "./copy";

export type PreviewExample = {
    id: `VQ-C${number}`;
    label: PreviewCopy;
    Demo: ComponentType<{ active: boolean; source: string; setSource: (source: string) => void }>;
};

type TabEntry = { id: string; label: PreviewCopy; icon?: string; sidebarLabel?: PreviewCopy };
export type PreviewLeaf = TabEntry & { examples: readonly PreviewExample[] };
type PrimaryTab = PreviewLeaf | (TabEntry & { children: readonly PreviewLeaf[] });
type PreviewGroup = { id: string; tabs: readonly PrimaryTab[] };

const dialogTab: PreviewLeaf = {
    id: "dialogs",
    label: "dialogs",
    sidebarLabel: "dialogs",
    icon: "preview-dialog",
    examples: [
        { id: "VQ-C001", label: "feedback", Demo: FeedbackExample },
        { id: "VQ-C002", label: "action", Demo: ActionExample },
        { id: "VQ-C003", label: "form", Demo: FormExample },
    ],
};

const overlays: PreviewGroup = {
    id: "overlays",
    tabs: [
        dialogTab,
        {
            id: "confirmation",
            label: "confirmation",
            icon: "preview-confirmation",
            examples: [{ id: "VQ-C004", label: "confirmation", Demo: ConfirmationExample }],
        },
        {
            id: "drawers",
            label: "drawers",
            sidebarLabel: "drawers",
            icon: "preview-drawer",
            examples: [{ id: "VQ-C005", label: "drawerTitle", Demo: DrawerExample }],
        },
        {
            id: "tables",
            label: "tables",
            sidebarLabel: "tables",
            icon: "preview-table",
            children: [
                {
                    id: "simple-table",
                    label: "simpleTable",
                    examples: [{ id: "VQ-C006", label: "simpleTable", Demo: SimpleTableExample }],
                },
                {
                    id: "details-table",
                    label: "detailTable",
                    examples: [{ id: "VQ-C007", label: "detailTable", Demo: DetailsTableExample }],
                },
                {
                    id: "searchable-table",
                    label: "dataTable",
                    examples: [{ id: "VQ-C008", label: "dataTable", Demo: SearchableTableExample }],
                },
            ],
        },
    ],
};

/**
 * Component numbers are permanent references. Keep each number when moving, relabeling, or translating its example.
 */
export const previewGroups: readonly PreviewGroup[] = [
    overlays,
    {
        id: "charts",
        tabs: [
            {
                id: "analytics",
                label: "analyticsChart",
                sidebarLabel: "analyticsChart",
                icon: "execution",
                examples: [{ id: "VQ-C019", label: "analyticsChart", Demo: AnalyticsExample }],
            },
        ],
    },
    {
        id: "statuses",
        tabs: [
            {
                id: "status-labels",
                label: "status-labels",
                sidebarLabel: "status-labels",
                icon: "preview-tag",
                examples: [{ id: "VQ-C009", label: "status-labels", Demo: StatusExample }],
            },
            {
                id: "page-loading",
                label: "pageLoading",
                icon: "preview-tag",
                examples: [
                    { id: "VQ-C020", label: "pageLoading", Demo: () => createElement(PageLoading) },
                    {
                        id: "VQ-C021",
                        label: "spinner",
                        Demo: () => createElement(Spinner, { label: tx("Operation in progress") }),
                    },
                ],
            },
        ],
    },
    {
        id: "actions",
        tabs: [
            {
                id: "buttons",
                label: "buttons",
                sidebarLabel: "buttons",
                icon: "preview-button",
                examples: [{ id: "VQ-C010", label: "buttons", Demo: ButtonExample }],
            },
            {
                id: "icon-button",
                label: "icon",
                icon: "preview-icon-button",
                examples: [{ id: "VQ-C011", label: "icon", Demo: IconButtonExample }],
            },
        ],
    },
    {
        id: "form-controls",
        tabs: [
            {
                id: "controls",
                label: "selectionControls",
                sidebarLabel: "controls",
                icon: "preview-form",
                examples: [
                    { id: "VQ-C012", label: "selectControl", Demo: SelectExample },
                    { id: "VQ-C013", label: "combobox", Demo: ExampleCombobox },
                ],
            },
            {
                id: "tab-controls",
                label: "tabControls",
                icon: "preview-tabs",
                examples: [{ id: "VQ-C014", label: "tabControls", Demo: TabsExample }],
            },
            {
                id: "accessories",
                label: "accessories",
                icon: "account",
                examples: [
                    { id: "VQ-C015", label: "avatar", Demo: AvatarExample },
                    { id: "VQ-C016", label: "help", Demo: TooltipExample },
                ],
            },
        ],
    },
    {
        id: "source",
        tabs: [
            {
                id: "source-editor",
                label: "source-editor",
                sidebarLabel: "source-editor",
                icon: "preview-source",
                examples: [{ id: "VQ-C017", label: "source-editor", Demo: SourceEditorExample }],
            },
            {
                id: "source-diff",
                label: "compareSource",
                icon: "code-check",
                examples: [{ id: "VQ-C018", label: "compareSource", Demo: SourceDiffExample }],
            },
        ],
    },
];

export const previewSidebar = previewGroups.flatMap(({ tabs }) => tabs.filter(({ sidebarLabel }) => sidebarLabel));

export function getPreviewSelection(hash: string) {
    const fragment = hash.slice(1);
    for (const group of previewGroups) {
        for (const primary of group.tabs) {
            const leaves = "children" in primary ? primary.children : [primary];
            const leaf =
                fragment === primary.id
                    ? leaves[0]
                    : leaves.find((item) => item.id === fragment || item.examples.some(({ id }) => id === fragment));
            if (leaf) {
                const sidebar = primary.sidebarLabel ? primary.id : group.tabs[0].id;
                return { group: group.id, primary: primary.id, leaf: leaf.id, sidebar, fragment };
            }
        }
    }
    return { group: overlays.id, primary: dialogTab.id, leaf: dialogTab.id, sidebar: dialogTab.id, fragment };
}
