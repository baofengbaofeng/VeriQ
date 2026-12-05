import { pageQueryString, type CollectionQuery } from "../../lib/page-query";
/**
 * AI feature adapters: manage Providers, preview context, start generations, and review/cancel under a Workspace.
 * Connection tests must fail closed when there are no model credentials.
 * Cloud uses the /workspaces/{id}/ai prefix; generation results are never auto-published to resource drafts.
 */

import type { PlatformComponents } from "@veriq/contracts";
import { request } from "../../transport/api";
type S = PlatformComponents["schemas"];
/**
 * ProviderDTO: a summary of the model endpoint, budget, and unit-price configuration; keys are held only by the
 * server and the frontend sees only redacted fields. Monthly budget fields are denominated in US dollars, and keys
 * are never sent to the frontend. save/test go through AiAdapter; once disabled, no new generation may start.
 */
export type Provider = S["ProviderDTO"];
/**
 * GenerationDTO: state, budget reservation, and diagnostics for one generation; history pagination and details
 * share this shape. Cancellation releases any unconsumed budget reservation. Review/cancel write back to the same
 * DTO; the UI must not write output directly into the Resource publish path.
 */
export type Generation = S["GenerationDTO"];
export type GenerationUsage = S["GenerationUsageEnvelope"]["data"];
export type GenerationUsagePeriod = S["GenerationUsagePeriod"];
/**
 * Request body for starting a preview or generation: target resource version, prompt, and privacy-filtered context
 * references. The request body must not carry raw Trace or screenshot bytes. preview returns AiContextDTO;
 * generate creates a persistent Generation and occupies monthly budget.
 */
export type GenerationRequest = S["GenerationRequest"];
/**
 * Interface shared by the AI page and the desktop host: providers/save/test/preview/generate/history/review/cancel.
 * resource() resolves metadata for the selected resource; key reads and writes are not exposed in this interface.
 */
export interface AiAdapter {
    resource(id: string, signal?: AbortSignal): Promise<S["ResourceDTO"]>;
    provider(id: string, signal?: AbortSignal): Promise<Provider>;
    providers(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/ai/providers">,
        signal?: AbortSignal,
    ): Promise<S["ProviderDTOPageEnvelope"]["data"]>;
    save(data: S["ProviderWrite"], id?: string, signal?: AbortSignal): Promise<Provider>;
    remove(id: string, signal?: AbortSignal): Promise<unknown>;
    test(id: string, requestId: string, signal?: AbortSignal): Promise<Generation>;
    preview(data: GenerationRequest, signal?: AbortSignal): Promise<S["AiContextDTO"]>;
    generate(data: GenerationRequest, signal?: AbortSignal): Promise<Generation>;
    history(
        options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/ai/generations">,
        signal?: AbortSignal,
    ): Promise<S["GenerationDTOPageEnvelope"]["data"]>;
    usage?(
        options: CollectionQuery<"/api/v1/workspaces/{workspaceId}/ai/generations/usage">,
        signal?: AbortSignal,
    ): Promise<GenerationUsage>;
    get(id: string, signal?: AbortSignal): Promise<Generation>;
    review(id: string, data: S["GenerationReview"], signal?: AbortSignal): Promise<Generation>;
    cancel(id: string, signal?: AbortSignal): Promise<Generation>;
}
/**
 * HTTP implementation: all paths embed the workspaceId fixed at construction, preventing cross-space reads or
 * writes of Providers or Generations. Both connection-tests and generations use POST; deleting a Provider uses
 * DELETE.
 */
export class CloudAiAdapter implements AiAdapter {
    constructor(readonly workspaceId: string) {}
    resource = (id: string, signal?: AbortSignal) =>
        request<S["ResourceDTO"]>("/workspaces/" + this.workspaceId + "/resources/" + id, "GET", undefined, signal);
    private base = () => "/workspaces/" + this.workspaceId + "/ai";
    provider = (id: string, signal?: AbortSignal) =>
        request<Provider>(this.base() + "/providers/" + encodeURIComponent(id), "GET", undefined, signal);
    providers = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/ai/providers">, signal?: AbortSignal) =>
        request<S["ProviderDTOPageEnvelope"]["data"]>(
            this.base() + "/providers" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    save = (data: S["ProviderWrite"], id?: string, signal?: AbortSignal) =>
        request<Provider>(this.base() + "/providers" + (id ? "/" + id : ""), id ? "PUT" : "POST", data, signal);
    remove = (id: string, signal?: AbortSignal) =>
        request(this.base() + "/providers/" + id, "DELETE", undefined, signal);
    test = (id: string, requestId: string, signal?: AbortSignal) =>
        request<Generation>(this.base() + "/providers/" + id + "/connection-tests", "POST", { requestId }, signal);
    preview = (data: GenerationRequest, signal?: AbortSignal) =>
        request<S["AiContextDTO"]>(this.base() + "/context", "POST", data, signal);
    generate = (data: GenerationRequest, signal?: AbortSignal) =>
        request<Generation>(this.base() + "/generations", "POST", data, signal);
    history = (options?: CollectionQuery<"/api/v1/workspaces/{workspaceId}/ai/generations">, signal?: AbortSignal) =>
        request<S["GenerationDTOPageEnvelope"]["data"]>(
            this.base() + "/generations" + pageQueryString(options),
            "GET",
            undefined,
            signal,
        );
    get = (id: string, signal?: AbortSignal) =>
        request<Generation>(this.base() + "/generations/" + id, "GET", undefined, signal);
    usage: NonNullable<AiAdapter["usage"]> = (options, signal) =>
        request<GenerationUsage>(
            this.base() + "/generations/usage" + pageQueryString({ ...options, page: undefined, size: undefined }),
            "GET",
            undefined,
            signal,
        );
    review = (id: string, data: S["GenerationReview"], signal?: AbortSignal) =>
        request<Generation>(this.base() + "/generations/" + id + "/review", "POST", data, signal);
    cancel = (id: string, signal?: AbortSignal) =>
        request<Generation>(this.base() + "/generations/" + id + "/cancel", "POST", undefined, signal);
}
/**
 * Adapts the desktop's trusted typed bridge to AiAdapter; the renderer does not read keys or issue arbitrary IPC.
 * Bridge errors propagate unchanged to Notice. Methods delegate one-to-one to the bridge, letting AiWorkspaceView
 * switch between Web/Desktop.
 */
export class LocalAiAdapter implements AiAdapter {
    constructor(private readonly bridge: AiAdapter) {}
    resource: AiAdapter["resource"] = (...args) => this.bridge.resource(...args);
    provider: AiAdapter["provider"] = (...args) => this.bridge.provider(...args);
    providers: AiAdapter["providers"] = (...args) => this.bridge.providers(...args);
    save: AiAdapter["save"] = (...args) => this.bridge.save(...args);
    remove: AiAdapter["remove"] = (...args) => this.bridge.remove(...args);
    test: AiAdapter["test"] = (...args) => this.bridge.test(...args);
    preview: AiAdapter["preview"] = (...args) => this.bridge.preview(...args);
    generate: AiAdapter["generate"] = (...args) => this.bridge.generate(...args);
    history: AiAdapter["history"] = (...args) => this.bridge.history(...args);
    get: AiAdapter["get"] = (...args) => this.bridge.get(...args);
    review: AiAdapter["review"] = (...args) => this.bridge.review(...args);
    cancel: AiAdapter["cancel"] = (...args) => this.bridge.cancel(...args);
}
