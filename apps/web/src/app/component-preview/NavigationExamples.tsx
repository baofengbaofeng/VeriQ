import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Link } from "react-router-dom";
import { NavigationGroup } from "../../components/NavigationGroup";
import { NavigationIcon } from "../../components/NavigationIcon";
import { useId, useState } from "react";
import { Button, Tooltip } from "../../components";
import { Breadcrumb } from "../../components/Breadcrumb";
import { SettingsPanel, SettingsTabHeader, SettingsTabList } from "../../components/SettingsTabs";
import { usePreviewCopy } from "./copy";
import { useSampleState } from "./preview-state";

export function BreadcrumbExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return (
        <Breadcrumb
            label={t("breadcrumb")}
            items={
                state === "single"
                    ? [{ label: t("title") }]
                    : [
                          { label: t("title"), to: "#dialogs" },
                          { label: t("navigationGroup"), to: "#navigation" },
                          { label: t("breadcrumb") },
                      ]
            }
        />
    );
}

export function TabsExample({
    variant = "line",
}: {
    variant?: "line" | "default" | "icons" | "grid" | "actions" | "scroll";
}) {
    const t = usePreviewCopy();
    const id = useId();
    const [tab, setTab] = useState("overview");
    const items =
        variant === "scroll"
            ? (["overview", "details", "sampleEnvironment", "sampleArtifact", "status", "diagnostics"] as const)
            : (["overview", "details"] as const);
    const tabs = items.map((key, index) => {
        const text = t(key);
        if (variant === "grid")
            return {
                id: key,
                label: (
                    <Tooltip content={text}>
                        <span>{text}</span>
                    </Tooltip>
                ),
                icon: "key",
            };
        if (variant === "icons" || variant === "scroll")
            return { id: key, label: text, icon: index ? "table" : "home" };
        return { id: key, label: text };
    });
    const list = (
        <SettingsTabList
            tabs={tabs}
            selected={tab}
            activate={setTab}
            prefix={id}
            label={t("tabs")}
            variant={variant === "icons" ? "icons" : variant === "actions" ? "default" : variant}
        />
    );
    return (
        <>
            {variant === "actions" ? (
                <SettingsTabHeader
                    actions={
                        <Button
                            disabled={tab === "overview"}
                            tone="secondary"
                            onClick={(event) => {
                                event.currentTarget.ownerDocument.getElementById(`${id}-overview-tab`)?.focus();
                                setTab("overview");
                            }}
                        >
                            {t("resetTab")}
                        </Button>
                    }
                >
                    {list}
                </SettingsTabHeader>
            ) : (
                list
            )}
            {items.map((key) => (
                <SettingsPanel key={key} prefix={id} tab={key} selected={tab}>
                    {t(key === "overview" ? "aboutOverview" : key === "details" ? "aboutDetails" : key)}
                </SettingsPanel>
            ))}
        </>
    );
}

export function SidebarExample() {
    const t = usePreviewCopy();
    const [open, setOpen] = useState(true);
    return (
        <nav className="vq-nav" aria-label={t("sidebarGroup")}>
            <NavigationGroup
                label={t("navigationGroup")}
                icon="menu"
                current
                open={open}
                onToggle={() => setOpen(!open)}
            >
                <Link className="vq-nav-sub" to="#VQ-C047">
                    <NavigationIcon name="home" />
                    <span>{t("breadcrumb")}</span>
                </Link>
                <Link className="vq-nav-sub" to="#VQ-C014">
                    <NavigationIcon name="preview-tabs" />
                    <span>{t("tabControls")}</span>
                </Link>
            </NavigationGroup>
        </nav>
    );
}

export function MenuExample() {
    const t = usePreviewCopy();
    const { state } = useSampleState();
    return (
        <div>
            <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                    <Button tone="secondary" disabled={state === "disabled"}>
                        {t("dropdown")}
                    </Button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                    <DropdownMenu.Content className="vq-dropdown" align="start" sideOffset={4}>
                        {(["overview", "details"] as const).map((item) => (
                            <DropdownMenu.Item key={item} className="vq-dropdown-item">
                                {t(item)}
                            </DropdownMenu.Item>
                        ))}
                    </DropdownMenu.Content>
                </DropdownMenu.Portal>
            </DropdownMenu.Root>
        </div>
    );
}
