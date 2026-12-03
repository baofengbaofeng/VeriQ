package dev.veriq.example;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.UUID;
import javax.servlet.FilterChain;
import javax.servlet.ServletException;
import javax.servlet.http.HttpServletRequest;
import javax.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

/**
 * This filter separates the ordinary business, fixture-service, and maintenance identities, and generates a fresh
 * requestId and the configured build SHA for every actual request.
 * Any token is used only for constant-time comparison and is never written to logs or response bodies.
 * This is the controlled example's normal Bearer authentication and provides no test backdoor that skips business
 * permissions.
 * After the identity is established, the controller still validates the role against the operation requirements; UI
 * hiding cannot replace service authorization.
 * Read-only static resources and build information may be accessed without authentication, but all data endpoints
 * still require authentication.
 */
@Component
public class IdentityFilter extends OncePerRequestFilter {
    private final Map<String, String> tokens = new LinkedHashMap<>();
    private final String buildSha;

    /**
     * At startup, requires three sufficiently long and mutually distinct external tokens; missing or duplicate tokens
     * refuse startup, and no hard-coded demo password is generated. The build version is explicitly injected by the
     * deployer of the tested application and restricted to safe response-header characters.
     */
    public IdentityFilter() {
        tokens.put("editor", required("VERIQ_DEMO_BUSINESS_TOKEN"));
        tokens.put("fixture-service", required("VERIQ_DEMO_FIXTURE_TOKEN"));
        tokens.put("maintenance", required("VERIQ_DEMO_MAINTENANCE_TOKEN"));
        if (tokens.values().stream().distinct().count() != 3) throw new
            IllegalStateException("Use three distinct tokens");
        String configured = System.getenv("VERIQ_DEMO_BUILD_SHA");
        buildSha = configured == null ? "development" : configured;
        if (!buildSha.matches("[A-Za-z0-9._-]{1,160}")) throw new IllegalStateException("Invalid build SHA");
    }

    private static String required(String name) {
        String value = System.getenv(name);
        if (value == null || value.length() < 24 || value.contains("\r") || value.contains("\n")) throw new
            IllegalStateException("Configure three strong fixture example tokens");
        return value;
    }

    /**
     * All paths carry fixed no-cache response headers, and authentication failures emit only a stable error code;
     * redirects, form parameters, and cookies do not participate in the Bearer decision, preventing a fixture identity
     * from being incorrectly downgraded to another existing business session.
     */
    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
        throws ServletException, IOException {
        response.setHeader("X-Request-Id", UUID.randomUUID().toString());
        response.setHeader("X-Build-Sha", buildSha);
        response.setHeader("Cache-Control", "no-store");
        response.setHeader("X-Content-Type-Options", "nosniff");
        String path = request.getRequestURI();
        if (path.equals("/") || path.equals("/demo.js") || path.equals("/build-info") || path.equals("/openapi.json")) {
            chain.doFilter(request, response);
            return;
        }
        String header = request.getHeader("Authorization");
        if (header != null && header.startsWith("Bearer ")) {
            byte[] supplied = header.substring(7).getBytes(StandardCharsets.UTF_8);
            for (Map.Entry<String, String> token : tokens.entrySet()) {
                if (MessageDigest.isEqual(supplied, token.getValue().getBytes(StandardCharsets.UTF_8))) {
                    request.setAttribute("veriqIdentity", token.getKey());
                    chain.doFilter(request, response);
                    return;
                }
            }
        }
        response.setStatus(401);
        response.setContentType("application/json");
        response.getWriter().write("{\"code\":\"UNAUTHORIZED\"}");
    }
}
