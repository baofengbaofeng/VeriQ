package dev.veriq.example;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Set;
import javax.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

/**
 * The Java integration endpoints follow the same fixture request envelope as the Node.js example; inputs restrict
 * fields and types item by item, and employee reads and writes accept only the ordinary editor identity, so
 * fixture-service permissions cannot be used to impersonate an employee and complete normal business assertions.
 * Pages and scripts reuse the static source under fixtures/demo-app instead of copying another UI.
 * The root directory is bound through explicit environment configuration, only fixed file names are read, and request
 * file paths are never accepted.
 * The controlled example provides no interface for arbitrary SQL, script execution, or calls to a customer production
 * system.
 */
@RestController
public class FixtureController {
    private final FixtureStore store;
    private final ObjectMapper mapper;
    private final Path webRoot;

    /**
     * Binds the business store and static source location as deployment dependencies; the pure HTTP API remains usable
     * when no page root is configured, and browser flows should explicitly provide the repository demo-app absolute
     * path or a controlled static proxy.
     */
    public FixtureController(FixtureStore store, ObjectMapper mapper) {
        this.store = store;
        this.mapper = mapper;
        String configured = System.getenv("VERIQ_JAVA_WEB_ROOT");
        this.webRoot = configured == null ? null : Paths.get(configured).toAbsolutePath();
    }

    private static void require(HttpServletRequest request, String identity) {
        if (!identity.equals(request.getAttribute("veriqIdentity"))) throw new ResponseStatusException(HttpStatus
            .FORBIDDEN, "FORBIDDEN");
    }

    private static void fields(ObjectNode input, String... allowed) {
        Set<String> names = new HashSet<>(Arrays.asList(allowed));
        Iterator<String> actual = input.fieldNames();
        while (actual.hasNext()) if (!names.contains(actual.next())) invalid();
    }

    private static String text(JsonNode input, String field) {
        JsonNode value = input.get(field);
        if (value == null || !value.isTextual() || value.asText().isEmpty() || value.asText().length() > 1000)
            invalid();
        return value.asText();
    }

    private static void invalid() { throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "INVALID_REQUEST"); }

    private static void envelope(ObjectNode input) {
        String workspace = text(input, "workspaceId");
        String execution = text(input, "caseExecutionId");
        text(input, "namespace");
        JsonNode attempt = input.get("attemptNo");
        if (attempt == null || !attempt.isIntegralNumber() || !attempt.canConvertToInt() || (attempt.asInt() != 1 &&
            attempt.asInt() != 2)) invalid();
        if (!text(input, "idempotencyKey").equals(workspace + ":" + execution + ":" + attempt.asInt())) invalid();
    }

    /**
     * Preparation is allowed only for the separate fixture-service identity, and the complete envelope and explicit
     * input schema are checked before any storage change; the integer TTL does not accept booleans or decimals, and
     * different input under the same key is returned as a conflict by the store.
     */
    @PostMapping("/prepare")
    public ObjectNode prepare(HttpServletRequest request, @RequestBody ObjectNode input) {
        require(request, "fixture-service");
        fields(input, "workspaceId", "caseExecutionId", "attemptNo", "namespace", "idempotencyKey", "input",
            "ttlSeconds");
        envelope(input);
        if (!input.path("input").isObject()) invalid();
        fields((ObjectNode) input.get("input"), "name");
        text(input.get("input"), "name");
        JsonNode ttl = input.get("ttlSeconds");
        if (ttl == null || !ttl.isIntegralNumber() || !ttl.canConvertToInt() || ttl.asInt() < 1 || ttl.asInt() >
            604800) invalid();
        return store.prepare(input);
    }

    /**
     * Query may only use the fixture-service identity to read preparation state by the original idempotency key, and
     * the returned scope is limited by a fixed DTO; business roles cannot use it to obtain cleanup capability for other
     * test namespaces or raw credential material.
     */
    @GetMapping("/query")
    public ObjectNode query(HttpServletRequest request, @RequestParam String idempotencyKey) {
        require(request, "fixture-service");
        return store.query(idempotencyKey);
    }

    /**
     * Cleanup accepts the same POST or DELETE JSON envelope as the SDK, and the token may be absent for restricted
     * service compensation after a lost prepare response; if a wrong token is explicitly provided it must be rejected,
     * and wrong material is not ignored just because the caller has the service identity.
     */
    @RequestMapping(value="/cleanup", method={RequestMethod.POST, RequestMethod.DELETE})
    public ObjectNode cleanup(HttpServletRequest request, @RequestBody ObjectNode input) {
        require(request, "fixture-service");
        fields(input, "workspaceId", "caseExecutionId", "attemptNo", "namespace", "idempotencyKey", "cleanupToken");
        envelope(input);
        if (input.has("cleanupToken")) text(input, "cleanupToken");
        return store.cleanup(input);
    }

    /**
     * An ordinary write validates the business name and selects a unique owner; code and namespace cannot be provided
     * or missing at the same time. The permission check uses the business editor rather than the high-privilege service
     * identity used to prepare fixtures.
     */
    @PostMapping("/employees")
    public ObjectNode create(HttpServletRequest request, @RequestBody ObjectNode input) {
        require(request, "editor");
        fields(input, "name", "namespace", "code");
        if (text(input, "name").length() > 160 || input.has("namespace") == input.has("code")) invalid();
        text(input, input.has("namespace") ? "namespace" : "code");
        return store.create(input);
    }

    /**
     * The employee query is entirely read-only, and the response returns the real records from the database snapshot
     * rather than a client cache of the write interface; this lets the post-refresh UI and GET assertion confirm
     * persistence independently without mistaking an optimistic notice for success evidence.
     */
    @GetMapping("/employees")
    public ObjectNode employees(HttpServletRequest request, @RequestParam(required=false) String namespace,
        @RequestParam(required=false) String code) {
        require(request, "editor");
        if ((namespace == null) == (code == null)) invalid();
        return store.employees(namespace, code);
    }

    /**
     * Identity probing returns the role identifier actually resolved by the filter, and the SDK checks it item by item
     * against the set of identities allowed by the release environment; the return value contains no authentication
     * token or Cookie, so it is safe for identity matching checks.
     */
    @GetMapping("/me")
    public ObjectNode identity(HttpServletRequest request) {
        return mapper.createObjectNode().put("id", (String) request.getAttribute("veriqIdentity"));
    }

    /**
     * The restricted maintenance endpoint may be called only by the external maintenance identity; the batch size is
     * one to one hundred with no internal timers, and callers continue based on hasMore. Cleaning ordinary employee
     * business data must not substitute for fixture TTL compensation.
     */
    @PostMapping("/maintenance")
    public ObjectNode maintenance(HttpServletRequest request, @RequestBody ObjectNode input) {
        require(request, "maintenance");
        fields(input, "limit");
        JsonNode limit = input.get("limit");
        if (limit != null && (!limit.isIntegralNumber() || !limit.canConvertToInt() || limit.asInt() < 1 || limit
            .asInt() > 100)) invalid();
        return store.maintenance(limit == null ? 100 : limit.asInt());
    }

    /**
     * The build version comes from the same deployment environment configuration, letting the Run's frozen SHA be
     * compared with the actual service under test; the development default explicitly means no official build is
     * bound, and it must not be used to claim the customer application version has been accepted.
     */
    @GetMapping("/build-info")
    public ObjectNode build() {
        String sha = System.getenv("VERIQ_DEMO_BUILD_SHA");
        return mapper.createObjectNode().put("buildSha", sha == null ? "development" : sha);
    }

    private String asset(String name) throws IOException {
        if (webRoot == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Configure VERIQ_JAVA_WEB_ROOT");
        return Files.readString(webRoot.resolve(name));
    }

    /**
     * The page reads only the fixed index.html in the explicitly configured shared static root and accepts no arbitrary
     * path parameters; it reuses the Node.js example UI's source so one directory and DSL can cover both backend HTTP
     * implementations.
     */
    @GetMapping(value="/", produces="text/html;charset=UTF-8")
    public String page() throws IOException { return asset("index.html"); }

    /**
     * The script is served from the same static source root with the correct media type, and the authentication flow
     * relies on the SDK's normal business Bearer injection; the page embeds no secret and never reads platform control
     * service cookies or cleanup tokens.
     */
    @GetMapping(value="/demo.js", produces="application/javascript;charset=UTF-8")
    public String script() throws IOException { return asset("demo.js"); }

    /**
     * OpenAPI is packaged with the actual endpoints of this Java example in the independent jar, removing Node.js-only
     * session sign-in capability while keeping the exact fixture envelope; consumers should pin this contract rather
     * than guess interface fields or success states.
     */
    @GetMapping(value="/openapi.json", produces="application/json;charset=UTF-8")
    public String openapi() throws IOException {
        try (java.io.InputStream source = getClass().getResourceAsStream("/openapi.json")) {
            if (source == null) throw new IOException("OpenAPI resource is missing");
            return new String(source.readAllBytes(), java.nio.charset.StandardCharsets.UTF_8);
        }
    }
}
