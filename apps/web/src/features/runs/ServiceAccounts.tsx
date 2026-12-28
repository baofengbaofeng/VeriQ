import icons from "../../styles/admin-icons.svg?no-inline";
import { TokenIssueDialog } from "./TokenIssueDialog";
import { useTokenPlanNames } from "./plan-queries";
import { addIcon } from "./PlanChoices";
import { UuidText } from "@veriq/ui";
import { Spinner } from "../../components/Spinner";
import { useTableTimestamp } from "../../i18n/display-time-zone";
import { StatusTag } from "../../components/StatusTag";
import { TableActionCell, TableActionHeader } from "../../components/TableActions";
import { DialogActions } from "@veriq/ui";
import type { Workspace } from "../workspaces/adapters";
import { pageQueryString, type PageQuery } from "../../lib/page-query";
import { useCollectionPage, useSelectedOptions } from "../../components/collection-page";
import { tx, useAppLocale } from "../../i18n/locale";
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { PlatformComponents } from "@veriq/contracts";
import { request } from "../../transport/api";
import { runtimeApi, serviceMetadataExport } from "../runtimes/adapters";
import { IconButton, Button } from "../../components/Button";
import { FormDialog } from "../../components/FormDialog";
import { ErrorState, requestErrorMessage } from "../../components/ErrorState";
import { OneTimeTokenField } from "../../components/OneTimeTokenField";
import { PagedSearchCombobox, usePagedOptions } from "../../components/PagedSearchCombobox";
import { ConfirmDialog } from "../../i18n/locale-ui";
import { SettingsPanel } from "../../components/SettingsTabs";
import { Field } from "../../components/Field";
import { nonBlankTextPattern } from "../../components/inline-form-validation";
import { TableViewport, Table, TableStateCell, DataTable, TableBody } from "../../components/table-view";
import { useAction } from "../../components/ui";
import { TableFilters } from "../../components/TableFilters";
import { Tooltip } from "../../components/Tooltip";

type S = PlatformComponents["schemas"];
export type ServiceTab = "accounts" | "tokens";
const TOKEN_PURPOSES = ["EXECUTION", "MAINTENANCE", "RUNTIME_ENROLLMENT"] as const;
const TOKEN_STATUSES = ["ISSUED", "CONSUMED", "REVOKED"] as const;
const accountStatusLabel = (row: S["ServiceAccountDTO"]) => tx(row.disabled ? "Disabled" : "Enabled");
const accountFields = (row: S["ServiceAccountDTO"]) => [row.name, accountStatusLabel(row)];

function AccountStatus({ account }: { account: S["ServiceAccountDTO"] }) {
    return <StatusTag tone={account.disabled ? "neutral" : "success"}>{accountStatusLabel(account)}</StatusTag>;
}

function TokenReference({ id, label }: { id: string; label: string }) {
    return (
        <Tooltip content={<code>{id}</code>}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the full identifier is available on focus. */}
            <span tabIndex={0}>
                <UuidText withTooltip={false}>{label}</UuidText>
            </span>
        </Tooltip>
    );
}

/**
 * Service identity management keeps one-time issued values only in this component's memory; dismissing the display,
 * switching accounts, or unmounting clears them, and the pagination cache holds only account and token metadata.
 * Issuance separates execution plans from short-lived device enrollment,
 * preventing mixed use of purposes.
 */
export function ServiceAccounts({
    canIssueExecution,
    workspace: scope,
    signal,
    executionOnly = false,
    tab,
    activate,
    prefix,
}: {
    workspace: Workspace;
    signal: AbortSignal;
    executionOnly?: boolean;
    canIssueExecution: boolean;
    tab: "plans" | ServiceTab;
    activate: (tab: "tokens") => void;
    prefix: string;
}) {
    const workspace = scope.id;
    const metadata = serviceMetadataExport(scope, executionOnly ? "agent" : "plans", signal);
    const formatDate = useTableTimestamp();
    const { language } = useAppLocale();
    const base = `/workspaces/${workspace}/service-accounts`,
        cache = useQueryClient();
    const { busy, error, submit, run } = useAction();
    const [createOpen, setCreateOpen] = useState(false);
    const [issueOpen, setIssueOpen] = useState(false);
    const issueTokenTrigger = useRef<HTMLButtonElement>(null);
    const tokenToolbar = useRef<HTMLFieldSetElement>(null);
    const [tokenFilter, setTokenFilter] = useState("");
    const [tokenStatusFilter, setTokenStatusFilter] = useState("");
    const [accountStatus, setAccountStatus] = useState("");
    const [selectedAccount, setAccount] = useState(""),
        [name, setName] = useState(""),
        [delivery, setDelivery] = useState<{ id: string; secret: string; visible: boolean }>();
    const cancelCreation = () => {
        setName("");
        setCreateOpen(false);
    };
    const disabled = accountStatus ? accountStatus === "disabled" : undefined;
    const accounts = useCollectionPage({
        authorizeExport: metadata.authorizeExport,
        sorting: {
            table: "serviceAccounts",
            fields: { disabled: tx("Status"), createdAt: tx("Service account created at") },
        },
        queryKey: ["workspace", workspace, "service-accounts", disabled],
        queryFn: ({ pageParam, signal: q }) =>
            runtimeApi.accounts(workspace, { ...pageParam, disabled }, AbortSignal.any([signal, q])),
        enabled: tab === "accounts",
    });
    const accountRows = accounts.isSuccess ? accounts.data.items : [];
    const accountSource = {
        queryKey: ["workspace", workspace, "token-account-options", executionOnly],
        read: (params: PageQuery, q: AbortSignal) =>
            runtimeApi.accounts(workspace, { ...params, disabled: executionOnly ? false : undefined }, q),
        rowId: (row: S["ServiceAccountDTO"]) => row.id,
        signal,
        enabled: tab === "tokens",
    };
    // Share the first page with the picker, keeping the default account independent of its search results.
    const tokenAccounts = usePagedOptions(accountSource);
    const account = selectedAccount || tokenAccounts.rows[0]?.id || "";
    const accountRead = async (id: string, q: AbortSignal) =>
        (await runtimeApi.accounts(workspace, { id, size: 1 }, q)).items[0];
    const accountOptions = useSelectedOptions(
        ["workspace", workspace, "account"],
        [account],
        [...tokenAccounts.rows, ...accountRows],
        (row) => row.id,
        (id, q) => accountRead(id, AbortSignal.any([signal, q])),
    );
    const tokenQueryPurpose = executionOnly ? "EXECUTION" : tokenFilter;
    const accountsLabel = tx(executionOnly ? "CI service accounts tab" : "Service accounts");
    const tokensLabel = tx(executionOnly ? "Plan tokens" : "Service tokens");
    const currentAccount = accountOptions.find((row) => row.id === account);
    const selectedFields = currentAccount && accountFields(currentAccount);
    const canManageSelected = !!currentAccount && !currentAccount.disabled;
    const tokenAccountId = `${prefix}-token-account`;
    const tokens = useCollectionPage({
        authorizeExport: metadata.authorizeExport,
        sorting: {
            table: "serviceTokens",
            fields: { purpose: tx("Token purpose"), expiresAt: tx("Token expiry"), createdAt: tx("Created") },
        },
        queryKey: ["workspace", workspace, "service-tokens", account, tokenQueryPurpose, tokenStatusFilter],
        queryFn: ({ pageParam, signal: qs }) =>
            request<S["ServiceTokenPage"]>(
                base +
                    "/" +
                    account +
                    "/tokens" +
                    pageQueryString({ ...pageParam, purpose: tokenQueryPurpose, status: tokenStatusFilter }),
                "GET",
                undefined,
                AbortSignal.any([signal, qs]),
            ),
        enabled: !!account && tab === "tokens",
    });
    const formatCount = new Intl.NumberFormat(language);
    const addedColumns = [
        {
            label: tx("Active token count"),
            className: "vq-table-center vq-table-compact",
            value: (row: S["ServiceAccountDTO"]) =>
                row.activeTokenCount === undefined ? undefined : formatCount.format(row.activeTokenCount),
        },
        {
            label: tx("Owned registered device count"),
            className: "vq-table-center vq-table-compact",
            value: (row: S["ServiceAccountDTO"]) =>
                row.registeredDeviceCount === undefined ? undefined : formatCount.format(row.registeredDeviceCount),
        },
        {
            label: tx("Service account creator"),
            value: (row: S["ServiceAccountDTO"]) =>
                row.createdBy?.kind === "SYSTEM" ? tx("Service account created by system") : row.createdBy?.displayName,
        },
        {
            label: tx("Service account created at"),
            className: "vq-table-compact",
            value: (row: S["ServiceAccountDTO"]) => row.createdAt && formatDate(row.createdAt),
            dateTime: (row: S["ServiceAccountDTO"]) => row.createdAt,
        },
        {
            label: tx("Last token issued at"),
            className: "vq-table-compact",
            value: (row: S["ServiceAccountDTO"]) => row.lastIssuedAt && formatDate(row.lastIssuedAt),
            dateTime: (row: S["ServiceAccountDTO"]) => row.lastIssuedAt,
        },
    ];
    const accountColumns = [
        { label: tx("Service account name"), value: (row: S["ServiceAccountDTO"]) => row.name },
        ...(executionOnly ? [] : addedColumns),
        {
            label: tx("Status"),
            className: "vq-table-center vq-table-compact",
            value: accountStatusLabel,
        },
    ];
    // Search and download share the token metadata projection already displayed by the UI; the secret delivered
    // once at issuance never enters the table data.
    const tokenPurpose = ({ purpose }: S["ServiceTokenMetadata"]) => tx(`Token purpose: ${purpose}`);
    const tokenOperations = ({ purpose, operations }: S["ServiceTokenMetadata"]) =>
        operations
            .map((operation) => (purpose === "EXECUTION" ? tx(`Token scope: ${operation}`) : operation))
            .join(", ");
    const tokenStatus = ({ revoked, consumed }: S["ServiceTokenMetadata"]) =>
        [
            revoked && tx("Token state: revoked"),
            consumed && tx("Token state: consumed"),
            !revoked && !consumed && tx("Token state: issued"),
        ]
            .filter(Boolean)
            .join(" · ");
    const visibleTokens = tokens.isSuccess ? tokens.data.items : undefined;
    const tokenPlanNames = useTokenPlanNames(workspace, visibleTokens, signal, tab === "tokens");
    const tokenView = {
        ...tokens.view,
        rows: visibleTokens ?? [],
        filteredCount: tokens.isError ? 0 : tokens.view.filteredCount,
        pageCount: tokens.isError ? tokens.view.page : tokens.view.pageCount,
    };
    const refreshAccounts = async () => {
        await Promise.all(
            ["service-accounts", "token-account-options", "account"].map((scope) =>
                cache.invalidateQueries({ queryKey: ["workspace", workspace, scope] }, { throwOnError: true }),
            ),
        );
    };
    const tokenActions = canManageSelected && (
        <>
            <Button
                ref={issueTokenTrigger}
                size="regular"
                disabled={busy}
                onClick={() => {
                    setDelivery(undefined);
                    setIssueOpen(true);
                }}
            >
                {addIcon}
                {tx("签发令牌 / Issue token")}
            </Button>
            <ConfirmDialog
                title="Disable this service account?"
                trigger={
                    <Button tone="danger" disabled={busy}>
                        {tx("禁用账号 / Disable account")}
                    </Button>
                }
                confirmClassName="vq-btn-danger"
                confirmAfterClose
                onConfirm={(button) =>
                    button &&
                    void act(
                        async (complete) => {
                            await request(base + "/" + account + "/disable", "POST", {}, signal);
                            if (!signal.aborted) {
                                setAccount("");
                                complete("Service account disabled; its devices can no longer authenticate.", () =>
                                    tokenToolbar.current?.focus({ preventScroll: true }),
                                );
                            }
                            await refreshAccounts();
                        },
                        { waitingFrom: button, signal },
                    )
                }
            >
                {tx("Devices under this account will no longer authenticate.")}
            </ConfirmDialog>
        </>
    );
    const act = (action: Parameters<typeof submit>[0], options?: Parameters<typeof submit>[1]) => {
        setDelivery(undefined);
        return submit(action, options);
    };
    const revokeToken = (id: string, waitingFrom: HTMLElement) =>
        act(
            async (complete) => {
                await request(`${base}/${account}/tokens/${id}/revoke`, "POST", {}, signal);
                complete("Service token revoked.");
                await tokens.refetch();
            },
            { waitingFrom, signal },
        );
    const createAccountAction = (
        <Button size="regular" disabled={busy} onClick={() => setCreateOpen(true)}>
            {addIcon}
            {tx("创建账号 / Create account")}
        </Button>
    );
    return (
        <section
            className="vq-plan-section vq-plan-identities"
            aria-label={accountsLabel}
            hidden={tab === "plans"}
            tabIndex={-1}
        >
            {error && (
                <div className="vq-plan-identity-actions">
                    <p role="alert">{tx("Service account refresh failed")}</p>
                    <Button
                        type="button"
                        tone="secondary"
                        onClick={(event) => {
                            event.currentTarget.closest("section")?.focus();
                            void run(async () => {
                                await refreshAccounts();
                                if (tab === "tokens" && account && !signal.aborted) await tokens.refetch();
                            });
                        }}
                    >
                        {tx("Refresh")}
                    </Button>
                </div>
            )}
            <FormDialog
                open={createOpen}
                onOpenChange={setCreateOpen}
                title={tx("创建账号 / Create account")}
                description={tx("Create a service account for issuing execution plan tokens.")}
                busy={busy}
            >
                <form
                    className="vq-plan-section"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void act(
                            async (complete) => {
                                const created = await request<S["ServiceAccountDTO"]>(base, "POST", { name }, signal);
                                if (!signal.aborted) {
                                    setAccount(created.id);
                                    setName("");
                                    complete("Service account created.", () => {
                                        if (!signal.aborted) setCreateOpen(false);
                                    });
                                }
                                await cache.invalidateQueries(
                                    { queryKey: ["workspace", workspace, "service-accounts"] },
                                    { throwOnError: true },
                                );
                            },
                            { waitingFrom: (e.nativeEvent as SubmitEvent).submitter, signal, dismissible: false },
                        );
                    }}
                >
                    <Field
                        label={tx("Service account name")}
                        hint={tx("Name the service that will use this account.")}
                        required
                    >
                        <input
                            required
                            pattern={nonBlankTextPattern(160)}
                            maxLength={160}
                            value={name}
                            onChange={(e) => setName(e.target.value)}
                        />
                    </Field>
                    <DialogActions>
                        <Button size="regular" tone="secondary" disabled={busy} onClick={cancelCreation}>
                            {tx("Cancel")}
                        </Button>
                        <Button size="regular" type="submit" disabled={busy}>
                            {tx("创建账号 / Create account")}
                        </Button>
                    </DialogActions>
                </form>
            </FormDialog>
            <SettingsPanel tab="accounts" selected={tab} prefix={prefix}>
                <DataTable
                    actions={createAccountAction}
                    label={accountsLabel}
                    view={{
                        ...accounts.view,
                        rows: accountRows,
                        filteredCount: accounts.isError ? 0 : accounts.view.filteredCount,
                        pageCount: accounts.isError ? accounts.view.page : accounts.view.pageCount,
                    }}
                    searchLabel={tx("Search service accounts")}
                    busy={busy || accounts.isFetching}
                    exportAllowed={accounts.isSuccess && metadata.allowed}
                    beforeDownload={
                        <TableFilters
                            filters={[
                                {
                                    label: tx("Status"),
                                    value: accountStatus,
                                    onChange: setAccountStatus,
                                    choices: [
                                        ["", tx("Table show all")],
                                        ["enabled", tx("Enabled")],
                                        ["disabled", tx("Disabled")],
                                    ],
                                },
                            ]}
                            onReset={() => {
                                setAccountStatus("");
                                accounts.view.setSearch("");
                            }}
                        />
                    }
                    exportColumns={accountColumns}
                >
                    <TableViewport>
                        <Table className="vq-service-account-table" aria-label={accountsLabel}>
                            <thead>
                                <tr>
                                    {accountColumns.map(({ label, className }) => (
                                        <th scope="col" key={label} className={className}>
                                            {label}
                                        </th>
                                    ))}
                                    <TableActionHeader scope="col" />
                                </tr>
                            </thead>
                            <TableBody
                                columns={accountColumns.length + 1}
                                loading={accounts.isFetching && !accountRows.length}
                                loadingLabel={tx("Loading service accounts…")}
                            >
                                {!accountRows.length && (
                                    <tr>
                                        <TableStateCell colSpan={accountColumns.length + 1}>
                                            {accounts.error ? (
                                                error ? (
                                                    // After a write, use the Refresh action above.
                                                    <span>{requestErrorMessage(accounts.error)}</span>
                                                ) : (
                                                    <ErrorState
                                                        error={accounts.error}
                                                        retry={() => void accounts.refetch()}
                                                    />
                                                )
                                            ) : (
                                                tx(
                                                    accounts.view.search || accountStatus
                                                        ? "No matching service accounts."
                                                        : "No service accounts yet.",
                                                )
                                            )}
                                        </TableStateCell>
                                    </tr>
                                )}
                                {accountRows.map((row) => (
                                    <tr key={row.id}>
                                        <th scope="row">{row.name}</th>
                                        {!executionOnly &&
                                            addedColumns.map(({ label, value, dateTime, className }) => {
                                                const instant = dateTime?.(row);
                                                return (
                                                    <td key={label} className={className}>
                                                        {instant ? (
                                                            <time dateTime={instant}>{value(row)}</time>
                                                        ) : (
                                                            value(row)
                                                        )}
                                                    </td>
                                                );
                                            })}
                                        <td>
                                            <AccountStatus account={row} />
                                        </td>
                                        <TableActionCell>
                                            <IconButton
                                                tone="secondary"
                                                aria-label={tx(
                                                    executionOnly ? "Manage plan tokens" : "Manage service tokens",
                                                )}
                                                tooltip={tx(
                                                    executionOnly ? "Manage plan tokens" : "Manage service tokens",
                                                )}
                                                disabled={busy || (executionOnly && row.disabled)}
                                                onClick={() => {
                                                    setAccount(row.id);
                                                    setDelivery(undefined);
                                                    activate("tokens");
                                                    requestAnimationFrame(() => {
                                                        if (!signal.aborted)
                                                            document
                                                                .getElementById(tokenAccountId)
                                                                ?.focus({ preventScroll: true });
                                                    });
                                                }}
                                            >
                                                <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24">
                                                    <use href={`${icons}#settings`} />
                                                </svg>
                                            </IconButton>
                                        </TableActionCell>
                                    </tr>
                                ))}
                            </TableBody>
                        </Table>
                    </TableViewport>
                </DataTable>
            </SettingsPanel>
            <SettingsPanel tab="tokens" selected={tab} prefix={prefix} className="vq-plan-token-layout">
                <fieldset className="vq-plan-token-toolbar" ref={tokenToolbar} tabIndex={-1} aria-label={tokensLabel}>
                    {account ? (
                        <PagedSearchCombobox
                            {...accountSource}
                            id={tokenAccountId}
                            value={account}
                            disabled={busy}
                            toggleLabel={tx("Service account")}
                            placeholder={tx("Search service accounts")}
                            loadingLabel={tx("Loading service accounts…")}
                            columnHeaders={[tx("账号名称 / Account name"), tx("Status")]}
                            rowColumns={accountFields}
                            renderColumn={(row, column) => (column === 1 ? <AccountStatus account={row} /> : null)}
                            selectionSummary={([primary]) => ({
                                primary,
                                badge: currentAccount && <AccountStatus account={currentAccount} />,
                            })}
                            fallbackLabel={selectedFields?.join(" ") ?? ""}
                            fallbackColumns={selectedFields}
                            emptyLabel={tx("No matching service accounts.")}
                            singleLineOptions
                            portal
                            minPopupWidth={340}
                            onChange={(id) => {
                                if (busy || id === account) return;
                                setAccount(id);
                                setDelivery(undefined);
                            }}
                        />
                    ) : tokenAccounts.error ? (
                        <div role="alert">
                            <p>{tx(tokenAccounts.error.message)}</p>
                            <Button
                                tone="secondary"
                                onClick={() => {
                                    tokenToolbar.current?.focus({ preventScroll: true });
                                    tokenAccounts.retry();
                                }}
                            >
                                {tx("Retry")}
                            </Button>
                        </div>
                    ) : tokenAccounts.busy ? (
                        <Spinner label={tx("Loading service accounts…")} size="compact" />
                    ) : (
                        <p>{tx("No service accounts yet.")}</p>
                    )}
                    {tokenActions && <div className="vq-plan-identity-actions">{tokenActions}</div>}
                </fieldset>
                {currentAccount && (
                    <>
                        {canManageSelected && (
                            <TokenIssueDialog
                                key={account}
                                workspace={workspace}
                                account={account}
                                signal={signal}
                                executionOnly={executionOnly}
                                canIssueExecution={canIssueExecution}
                                open={issueOpen}
                                setIssueOpen={setIssueOpen}
                                issueTokenTrigger={issueTokenTrigger}
                                refetch={tokens.refetch}
                                setDelivery={setDelivery}
                            />
                        )}
                        {delivery?.visible && (
                            <FormDialog
                                open={true}
                                onOpenChange={(open) => {
                                    if (!open) setDelivery(undefined);
                                }}
                                title={tx("One-time token")}
                                description={tx("仅显示一次，请保存到 CI 秘密变量。 / Shown once; save in CI secrets.")}
                            >
                                <section className="vq-token-delivery" aria-label={tx("One-time token")}>
                                    <OneTimeTokenField
                                        token={delivery.secret}
                                        label={tx("One-time token")}
                                        hideLabel
                                        copyLabel={tx("Copy service token")}
                                        copiedLabel={tx("Service token copied")}
                                        copyError={tx("Could not copy the service token.")}
                                    />
                                    <DialogActions>
                                        <Button tone="secondary" onClick={() => setDelivery(undefined)}>
                                            {tx("关闭令牌 / Dismiss token")}
                                        </Button>
                                    </DialogActions>
                                </section>
                            </FormDialog>
                        )}
                        <DataTable
                            label={tokensLabel}
                            view={tokenView}
                            searchLabel={tx("Search service tokens")}
                            busy={busy || tokens.isFetching || tokens.isError}
                            exportAllowed={tokens.isSuccess && metadata.allowed}
                            beforeDownload={
                                <TableFilters
                                    filters={[
                                        ...(!executionOnly
                                            ? [
                                                  {
                                                      label: tx("Token purpose"),
                                                      value: tokenFilter,
                                                      choices: [
                                                          ["", tx("Table show all")] as const,
                                                          ...TOKEN_PURPOSES.map(
                                                              (value) =>
                                                                  [value, tx(`Token purpose: ${value}`)] as const,
                                                          ),
                                                      ],
                                                      onChange: setTokenFilter,
                                                  },
                                              ]
                                            : []),
                                        {
                                            label: tx("Status"),
                                            value: tokenStatusFilter,
                                            choices: [
                                                ["", tx("Table show all")],
                                                ...TOKEN_STATUSES.map(
                                                    (value) =>
                                                        [value, tx(`Token state: ${value.toLowerCase()}`)] as const,
                                                ),
                                            ],
                                            onChange: setTokenStatusFilter,
                                        },
                                    ]}
                                    onReset={() => {
                                        setTokenFilter("");
                                        setTokenStatusFilter("");
                                        tokenView.setSearch("");
                                    }}
                                />
                            }
                            exportColumns={[
                                { label: tx("Token ID"), value: ({ id }) => id },
                                { label: tx("Token purpose"), value: tokenPurpose },
                                { label: tx("Token expiry"), value: ({ expiresAt }) => formatDate(expiresAt) },
                                { label: tx("操作 / Operations"), value: tokenOperations },
                                {
                                    label: tx("授权计划 / Allowed plans"),
                                    value: ({ planIds }) => planIds.join(", "),
                                },
                                { label: tx("Status"), value: tokenStatus },
                            ]}
                        >
                            <TableViewport as="section" aria-label={tokensLabel} tabIndex={0}>
                                <Table className="vq-plan-table vq-token-table" aria-label={tokensLabel}>
                                    <thead>
                                        <tr>
                                            <th scope="col">{tx("Token ID")}</th>
                                            <th scope="col" className="vq-table-compact">
                                                {tx("Token purpose")}
                                            </th>
                                            <th scope="col" className="vq-table-compact">
                                                {tx("Token expiry")}
                                            </th>
                                            <th scope="col">{tx("操作 / Operations")}</th>
                                            <th scope="col">{tx("授权计划 / Allowed plans")}</th>
                                            <th scope="col" className="vq-table-center vq-table-compact">
                                                {tx("Status")}
                                            </th>
                                            <TableActionHeader scope="col" />
                                        </tr>
                                    </thead>
                                    <TableBody
                                        columns={7}
                                        loading={tokens.isFetching && !tokenView.rows.length}
                                        loadingLabel={tx("Loading tokens…")}
                                    >
                                        {!tokenView.rows.length && (
                                            <tr>
                                                <TableStateCell colSpan={7}>
                                                    {tokens.error ? (
                                                        <ErrorState
                                                            error={tokens.error}
                                                            retry={() => void tokens.refetch()}
                                                        />
                                                    ) : (
                                                        tx(
                                                            tokenView.search || tokenFilter || tokenStatusFilter
                                                                ? "No matching service tokens."
                                                                : "No tokens issued for this account.",
                                                        )
                                                    )}
                                                </TableStateCell>
                                            </tr>
                                        )}
                                        {tokenView.rows.map((token) => (
                                            <tr key={token.id}>
                                                <th scope="row" data-vq-identifier>
                                                    <TokenReference
                                                        id={token.id}
                                                        label={tx("Token reference", {
                                                            reference: token.id,
                                                        })}
                                                    />
                                                </th>
                                                <td>{tokenPurpose(token)}</td>
                                                <td>
                                                    <time dateTime={token.expiresAt}>
                                                        {formatDate(token.expiresAt)}
                                                    </time>
                                                </td>
                                                <td>{tokenOperations(token)}</td>
                                                <td>
                                                    {token.planIds.map((id) => (
                                                        <div key={id}>
                                                            <TokenReference
                                                                id={id}
                                                                label={
                                                                    tokenPlanNames?.get(id) ??
                                                                    tx("Plan reference", {
                                                                        reference: id,
                                                                    })
                                                                }
                                                            />
                                                        </div>
                                                    ))}
                                                </td>
                                                <td>
                                                    <StatusTag
                                                        tone={
                                                            token.revoked
                                                                ? "danger"
                                                                : token.consumed
                                                                  ? "neutral"
                                                                  : "success"
                                                        }
                                                    >
                                                        {tokenStatus(token)}
                                                    </StatusTag>
                                                </td>
                                                <TableActionCell>
                                                    {!token.revoked && (
                                                        <ConfirmDialog
                                                            title="Revoke this service token?"
                                                            confirmClassName="vq-btn-danger"
                                                            confirmAfterClose
                                                            onConfirm={(button) =>
                                                                button && void revokeToken(token.id, button)
                                                            }
                                                            trigger={
                                                                <IconButton
                                                                    tone="danger"
                                                                    aria-label={tx("吊销 / Revoke")}
                                                                    tooltip={tx("吊销 / Revoke")}
                                                                    disabled={busy}
                                                                >
                                                                    <svg aria-hidden="true" width="16" height="16">
                                                                        <use href={`${icons}#revoke`} />
                                                                    </svg>
                                                                </IconButton>
                                                            }
                                                        >
                                                            {tx("New requests using this token will be rejected.")}
                                                        </ConfirmDialog>
                                                    )}
                                                </TableActionCell>
                                            </tr>
                                        ))}
                                    </TableBody>
                                </Table>
                            </TableViewport>
                        </DataTable>
                    </>
                )}
            </SettingsPanel>
        </section>
    );
}
