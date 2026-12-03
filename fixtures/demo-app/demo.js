// This page only renders the real employees returned by the server-side query into a persistent table; the save success
// notice and the independent read-back after refresh use different anchors, so client-side optimistic state is never
// mistaken for evidence of a database commit.
// The namespace or public fixture code is passed in through controlled case navigation, and the browser never receives
// the fixture cleanup token. Element content is written through textContent, so business names are never executed as
// HTML or script. This page keeps the existing name, save, and result anchors so current browser fixtures can keep
// calling it.
const params = new URL(location.href).searchParams;
const owner = params.has("namespace")
    ? { namespace: params.get("namespace") }
    : { code: params.get("code") };
const status = document.querySelector("[veriq-id=result]");
const form = document.querySelector("form");
const button = document.querySelector("button");

// List refresh always re-requests the ordinary business interface and uses the response identifier as a stable row key,
// so reordering and page refreshes never change which row corresponds to which employee, and records are never located
// by visual position. Error responses are left to the caller to display as fixed messages; response bodies or
// authentication material must never be spliced into page diagnostics.
// A manual open without a bound fixture issues no unowned business query, and the table stays blank for the user to
// configure. This is not an automatic retry loop; after a network failure it never issues another business write.
async function refresh() {
    if (!Object.values(owner)[0]) return;
    const response = await fetch(`/employees?${new URLSearchParams(owner)}`);
    if (!response.ok) throw new Error("Employee query failed");
    const data = await response.json();
    const body = document.querySelector("tbody");
    body.replaceChildren();
    for (const employee of data.items) {
        const row = document.createElement("tr");
        row.setAttribute("veriq-id", "employee.row");
        row.dataset.recordKey = employee.id;
        const cell = document.createElement("td");
        cell.setAttribute("veriq-id", "employee.name");
        cell.textContent = employee.name;
        row.append(cell);
        body.append(row);
    }
}

// The button is disabled during submission so a human double-click cannot produce two business writes, but the
// interface still does not promise exactly-once business requests; an unknown network result must be queried first,
// and repeated clicks must not paper over an unknown write state.
// finally restores interactivity and keeps a fixed diagnostic on failure, without echoing the token, Cookie, or raw
// response headers.
// The save notice only means the write interface accepted the request; only the independent list query and a later full
// page refresh are used for persistence assertions.
// The native form supports both the keyboard Enter key and button activation and does not depend on mouse-only events.
form.addEventListener("submit", async (event) => {
    event.preventDefault();
    button.disabled = true;
    try {
        const response = await fetch("/employees", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ...owner, name: form.elements.name.value }),
        });
        const result = await response.json();
        status.textContent = result.status || result.code;
        if (response.ok) await refresh();
    } catch {
        status.textContent = "Request failed; query before retrying";
    } finally {
        button.disabled = false;
    }
});
refresh().catch(() => {
    status.textContent = "Employee query failed";
});
