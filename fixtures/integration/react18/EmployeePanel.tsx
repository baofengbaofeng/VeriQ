import { useState, type FormEvent } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import DOMPurify from "dompurify";
import { VeriqButton } from "./VeriqButton";

/**
 * Persisted records contain only public business identifiers and display names; test row keys use the server id, never
 * the array position, the name, or any authentication token. React key and DOM recordKey are both set but serve
 * different purposes.
 */
export interface Employee {
    id: string;
    name: string;
}

async function employees(code: string, signal: AbortSignal): Promise<Employee[]> {
    // The query uses the current normal application session and never accepts a high-privilege fixture token from
    // component props; AbortSignal is passed to fetch so a request can be cancelled when the old data scope unmounts,
    // preventing stale responses from overwriting a new business scope. The query key also includes code, isolating the
    // cache of each independent fixture so it never shares records from a previous test round. Failures throw only a
    // fixed diagnostic; raw request headers, business responses, and session cookies never enter exception text.
    // Example results come from a real HTTP GET, and the page never disguises mutation parameters as persisted data.
    const response = await fetch(`/employees?${new URLSearchParams({ code })}`, { signal });
    if (!response.ok) throw new Error("Employee query failed");
    const body: { items: Employee[] } = await response.json();
    return body.items;
}

/**
 * This integration component receives a public fixture code and ordinary rich-text description, with
 * QueryClientProvider and i18nextProvider supplied by the application; code only associates controlled data and
 * contains no cleanup token, and all network requests use the normal business session.
 * The example file integrates with an existing Vite 6 / Tailwind 3 project and creates no second frontend package or
 * lock file.
 * descriptionHtml is untrusted display content and stays inside a fixed business anchor after sanitization.
 * The language and time zone of the actual test environment are fixed by the release environment; the component never
 * secretly changes global settings.
 */
export function EmployeePanel({
    code,
    descriptionHtml,
}: {
    code: string;
    descriptionHtml: string;
}) {
    const { t } = useTranslation();
    const cache = useQueryClient();
    const [name, setName] = useState("");
    const list = useQuery({
        queryKey: ["employee", code],
        queryFn: ({ signal }) => employees(code, signal),
    });
    const save = useMutation({
        retry: false,
        mutationFn: async () => {
            const response = await fetch("/employees", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ code, name }),
            });
            if (!response.ok) throw new Error("Employee save failed");
            return response.json() as Promise<{ id: string; status: string }>;
        },
        onSuccess: async () => {
            // After a successful save, wait for a real GET scoped to the current fixture to update the table; no
            // optimistic row that has not yet been read is inserted early. The success notice only expresses the write
            // interface result; persistence acceptance must still refresh and check the server record.
            // The mutation disables automatic retries, keeping the result unknown when the connection drops rather than
            // resubmitting the business side effect.
            // invalidateQueries uses an exact key, so other background fixture queries cannot pose as this business
            // request.
            // A network observer should still match method, path, and code and must not judge a save complete merely
            // because a GET appeared.
            await cache.invalidateQueries({ queryKey: ["employee", code], exact: true });
        },
    });
    const submit = (event: FormEvent) => {
        event.preventDefault();
        save.mutate();
    };
    const safeHtml = DOMPurify.sanitize(descriptionHtml, {
        ALLOWED_TAGS: ["p", "strong", "em", "ul", "li", "a"],
        ALLOWED_ATTR: ["href"],
        ALLOW_DATA_ATTR: false,
    });
    return (
        <main veriq-id="employee.page">
            <div
                veriq-id="employee.description"
                dangerouslySetInnerHTML={{ __html: safeHtml }}
            />
            <form veriq-id="employee.form" onSubmit={submit}>
                <label htmlFor="employee-name">{t("employee.name")}</label>
                <input
                    id="employee-name"
                    veriq-id="name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                    maxLength={160}
                />
                <VeriqButton type="submit" veriq-id="save" disabled={save.isPending}>
                    {t("employee.save")}
                </VeriqButton>
            </form>
            <p role="status" veriq-id="result">
                {save.isPending
                    ? t("employee.saving")
                    : save.isError
                      ? t("employee.saveError")
                      : save.isSuccess
                        ? t("employee.saved")
                        : ""}
            </p>
            {list.isPending && <p veriq-id="employee.loading">{t("employee.loading")}</p>}
            {list.isError && (
                <p role="alert" veriq-id="employee.queryError">
                    {t("employee.queryError")}
                </p>
            )}
            <table veriq-id="employee.table" aria-busy={list.isFetching}>
                <caption>{t("employee.persisted")}</caption>
                <tbody>
                    {list.data?.map((employee) => (
                        <tr
                            key={employee.id}
                            veriq-id="employee.row"
                            data-record-key={employee.id}
                        >
                            <td veriq-id="employee.name">{employee.name}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
            <Dialog.Root>
                <Dialog.Trigger asChild>
                    <VeriqButton veriq-id="employee.help">{t("employee.help")}</VeriqButton>
                </Dialog.Trigger>
                <Dialog.Portal>
                    <Dialog.Overlay className="fixed inset-0 bg-black/40" />
                    <Dialog.Content
                        veriq-id="employee.dialog"
                        className="fixed left-1/4 top-1/4 rounded bg-white p-4"
                    >
                        <Dialog.Title>{t("employee.help")}</Dialog.Title>
                        <Dialog.Description>{t("employee.helpDescription")}</Dialog.Description>
                        <Dialog.Close asChild>
                            <VeriqButton veriq-id="employee.dialog.close">
                                {t("common.close")}
                            </VeriqButton>
                        </Dialog.Close>
                    </Dialog.Content>
                </Dialog.Portal>
            </Dialog.Root>
        </main>
    );
}
