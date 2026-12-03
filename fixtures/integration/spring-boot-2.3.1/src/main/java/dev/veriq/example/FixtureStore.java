package dev.veriq.example;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ObjectNode;
import java.io.IOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.PosixFilePermission;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;
import javax.annotation.PreDestroy;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

/**
 * This controlled Java example uses a single-process lock and private atomic JSON snapshot to store fixture ownership
 * and closed tombstones; all business writes and cleanup check state within the same synchronized critical section, so
 * a late commit after cleanup cannot resurrect a record.
 * The data set is very small; the whole-file snapshot demonstrates the protocol and is not a high-concurrency
 * production database.
 * The file lock refuses a second process opening the same store, preventing multiple processes from each writing an old
 * snapshot.
 * Production integration should implement the same boundary with database transactions and row locks, not by copying
 * this storage adapter.
 */
@Component
public class FixtureStore {
    private final ObjectMapper mapper;
    private final Path file;
    private final FileChannel lockChannel;
    private final FileLock lock;
    private ObjectNode state;

    /**
     * Accepts only a preconfigured private POSIX directory and an ordinary storage file, rejecting symbolic links and
     * group or other-user permissions; initialization touches no default home-directory file, and the path must be
     * explicitly injected by the operator.
     */
    public FixtureStore(ObjectMapper mapper) throws IOException {
        this.mapper = mapper;
        String configured = System.getenv("VERIQ_JAVA_DATABASE");
        if (configured == null || configured.isEmpty()) throw new
            IllegalStateException("Configure VERIQ_JAVA_DATABASE");
        this.file = Paths.get(configured).toAbsolutePath();
        requirePrivate(file.getParent(), true);
        Path lockPath = file.resolveSibling(file.getFileName() + ".lock");
        if (Files.exists(lockPath, LinkOption.NOFOLLOW_LINKS)) requirePrivate(lockPath, false);
        this.lockChannel = FileChannel.open(lockPath, StandardOpenOption.CREATE, StandardOpenOption.WRITE,
            LinkOption.NOFOLLOW_LINKS);
        Files.setPosixFilePermissions(lockPath, privatePermissions());
        this.lock = lockChannel.tryLock();
        if (lock == null) throw new IllegalStateException("Fixture store is already open");
        if (Files.exists(file, LinkOption.NOFOLLOW_LINKS)) {
            requirePrivate(file, false);
            this.state = (ObjectNode) mapper.readTree(Files.readAllBytes(file));
            if (!state.path("fixtures").isObject() || !state.path("employees").isObject()) throw new
                IOException("Invalid fixture store");
        } else {
            this.state = mapper.createObjectNode();
            state.putObject("fixtures");
            state.putObject("employees");
        }
    }

    private static Set<PosixFilePermission> privatePermissions() {
        Set<PosixFilePermission> result = new HashSet<>();
        result.add(PosixFilePermission.OWNER_READ);
        result.add(PosixFilePermission.OWNER_WRITE);
        return result;
    }

    private static void requirePrivate(Path path, boolean directory) throws IOException {
        if (Files.isSymbolicLink(path) || (directory ? !Files.isDirectory(path) : !Files.isRegularFile(path))) throw
            new IOException("Expected private storage");
        for (PosixFilePermission permission : Files.getPosixFilePermissions(path)) {
            if (permission.name().startsWith("GROUP_") || permission.name().startsWith("OTHERS_")) throw new
                IOException("Storage permissions must be private");
        }
    }

    private synchronized ObjectNode mutate(Function<ObjectNode, ObjectNode> operation) {
        // Complete the business validation on a copy and write the atomic snapshot first; update the in-memory facts
        // only after the replacement succeeds. A failure keeps the old state, so a failed response never lets later
        // queries read data that has not been persisted or see a closed state. The entire critical section covers both
        // the namespace check and the employee insertion, so cleanup and writes cannot interleave across different
        // transaction windows.
        ObjectNode next = state.deepCopy();
        ObjectNode result = operation.apply(next);
        Path temporary = null;
        try {
            temporary = Files.createTempFile(file.getParent(), "veriq-fixture-", ".json");
            Files.setPosixFilePermissions(temporary, privatePermissions());
            byte[] data = mapper.writeValueAsBytes(next);
            Files.write(temporary, data);
            try (FileChannel channel = FileChannel.open(temporary, StandardOpenOption.WRITE)) { channel.force(true); }
            Files.move(temporary, file, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
            state = next;
            return result;
        } catch (IOException error) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Fixture persistence failed");
        } finally {
            if (temporary != null) {
                try { Files.deleteIfExists(temporary); }
                catch (IOException error) { throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE,
                    "Fixture temporary cleanup failed"); }
            }
        }
    }

    private ObjectNode context(JsonNode row) {
        ObjectNode result = mapper.createObjectNode();
        result.set("fixtureId", row.get("fixtureId"));
        result.set("namespace", row.get("namespace"));
        result.set("cleanupToken", row.get("cleanupToken"));
        result.set("variables", row.get("variables"));
        return result;
    }

    /**
     * The same idempotency key must be bound to the full JSON parameters; identical parameters only replay the original
     * preparation result and do not extend the TTL. A namespace that is closed, expired, or occupied by another key
     * refuses re-preparation, preventing an old request from resurrecting test data.
     */
    public ObjectNode prepare(ObjectNode input) {
        return mutate(next -> {
            ObjectNode fixtures = (ObjectNode) next.get("fixtures");
            String key = input.path("idempotencyKey").asText();
            JsonNode existing = fixtures.get(key);
            if (existing != null) {
                if (!existing.path("request").equals(input) || !existing.path("state").asText().equals("OPEN") ||
                    existing.path("expires").asLong() <= System.currentTimeMillis()) conflict();
                return context(existing);
            }
            fixtures.elements().forEachRemaining(row -> {
                if (row.path("namespace").equals(input.get("namespace"))) conflict();
            });
            ObjectNode row = fixtures.putObject(key);
            row.put("fixtureId", UUID.randomUUID().toString());
            row.set("namespace", input.get("namespace"));
            row.set("request", input.deepCopy());
            row.put("state", "OPEN");
            row.put("expires", System.currentTimeMillis() + input.path("ttlSeconds").asLong() * 1000);
            row.put("cleanupToken", UUID.randomUUID().toString() + UUID.randomUUID());
            row.putObject("variables").put("code", "employee-" + row.path("fixtureId").asText());
            return context(row);
        });
    }

    private static void conflict() { throw new ResponseStatusException(HttpStatus.CONFLICT,
        "NAMESPACE_CLOSED_OR_CONFLICT"); }

    /**
     * The query returns only the fixture identifier, namespace, and state, so whether creation happened can be
     * confirmed even when the prepare response was lost; ordinary queries never return the cleanup token or business
     * authentication material, and real recovery can replay prepare with the same parameters to obtain the full result.
     */
    public synchronized ObjectNode query(String key) {
        JsonNode row = state.path("fixtures").get(key);
        if (row == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Fixture not found");
        ObjectNode result = mapper.createObjectNode();
        for (String field : new String[] {"fixtureId", "namespace", "state"}) result.set(field, row.get(field));
        return result;
    }

    private ObjectNode close(ObjectNode next, String key, String namespace, String token) {
        ObjectNode fixtures = (ObjectNode) next.get("fixtures");
        ObjectNode row = (ObjectNode) fixtures.get(key);
        if (row != null && !row.path("namespace").asText().equals(namespace)) conflict();
        if (row != null && token != null && !java.security.MessageDigest.isEqual(token.getBytes(java.nio.charset
            .StandardCharsets.UTF_8), row.path("cleanupToken").asText().getBytes(java.nio.charset.StandardCharsets
            .UTF_8))) throw new ResponseStatusException(HttpStatus.FORBIDDEN, "Cleanup denied");
        boolean closed = row == null || row.path("state").asText().equals("CLOSED");
        if (row == null) {
            fixtures.elements().forEachRemaining(other -> {
                if (other.path("namespace").asText().equals(namespace)) conflict();
            });
            row = fixtures.putObject(key);
            row.put("namespace", namespace);
            row.put("fixtureId", UUID.randomUUID().toString());
            row.put("cleanupToken", "");
        }
        row.put("state", "CLOSED");
        ObjectNode employees = (ObjectNode) next.get("employees");
        ArrayList<String> remove = new ArrayList<>();
        employees.fields().forEachRemaining(entry -> {
            if (entry.getValue().path("namespace").asText().equals(namespace)) remove.add(entry.getKey());
        });
        employees.remove(remove);
        return mapper.createObjectNode().put("status", closed ? "ALREADY_CLEANED" : "CLEANED");
    }

    /**
     * Cleanup must be bound to the original idempotency key and exact namespace, allowing a service identity to
     * compensate without a token when the prepare response was not received; the tombstone blocks late prepare, the
     * synchronized write checks block late business commits, and repeated cleanup remains safe.
     */
    public ObjectNode cleanup(ObjectNode input) {
        return mutate(next -> close(next, input.path("idempotencyKey").asText(), input.path("namespace").asText(),
            input.has("cleanupToken") ? input.path("cleanupToken").asText() : null));
    }

    private String namespace(ObjectNode next, String code) {
        java.util.Iterator<JsonNode> rows = next.path("fixtures").elements();
        while (rows.hasNext()) {
            JsonNode row = rows.next();
            if (row.path("variables").path("code").asText().equals(code)) return row.path("namespace").asText();
        }
        throw new ResponseStatusException(HttpStatus.NOT_FOUND, "Fixture code not found");
    }

    /**
     * An ordinary editor business write is committed only while the current fixture is still open and unexpired, and
     * the state check and real employee insertion share the persistence lock; fixture-service has no right to perform
     * writes through this method in place of the ordinary business role.
     */
    public ObjectNode create(ObjectNode input) {
        return mutate(next -> {
            String namespace = input.has("namespace") ? input.path("namespace").asText() : namespace(next, input
                .path("code").asText());
            boolean open = false;
            java.util.Iterator<JsonNode> rows = next.path("fixtures").elements();
            while (rows.hasNext()) {
                JsonNode row = rows.next();
                if (row.path("namespace").asText().equals(namespace) && row.path("state").asText().equals("OPEN") &&
                    row.path("expires").asLong() > System.currentTimeMillis()) open = true;
            }
            if (!open) conflict();
            String id = UUID.randomUUID().toString();
            ((ObjectNode) next.get("employees")).putObject(id).put("id", id).put("namespace", namespace).set("name",
                input.get("name"));
            return mapper.createObjectNode().put("id", id).put("status", "CREATED");
        });
    }

    /**
     * The persisted query reads only employees currently owned and returns stable id and name, without creating or
     * repairing business objects; when a write result is unknown, clients should call this interface first instead of
     * blindly resubmitting the same business write.
     */
    public synchronized ObjectNode employees(String namespace, String code) {
        String selected = namespace != null ? namespace : namespace(state, code);
        ObjectNode result = mapper.createObjectNode();
        com.fasterxml.jackson.databind.node.ArrayNode items = result.putArray("items");
        state.path("employees").elements().forEachRemaining(row -> {
            if (row.path("namespace").asText().equals(selected)) {
                ObjectNode item = ((ObjectNode) row).deepCopy();
                item.remove("namespace");
                items.add(item);
            }
        });
        return result;
    }

    /**
     * External maintenance scans only a bounded number of expired open fixtures and reuses the same cleanup critical
     * section; there is no internal Cron, the hasMore response tells external scheduling to keep calling, and
     * unexpired or other-owned data is never bulk-deleted.
     */
    public ObjectNode maintenance(int limit) {
        return mutate(next -> {
            ArrayList<String> keys = new ArrayList<>();
            next.path("fixtures").fields().forEachRemaining(entry -> {
                JsonNode row = entry.getValue();
                if (row.path("state").asText().equals("OPEN") && row.path("expires").asLong() <= System
                    .currentTimeMillis()) keys.add(entry.getKey());
            });
            int processed = Math.min(limit, keys.size());
            for (String key : keys.subList(0, processed)) close(next, key, next.path("fixtures").path(key)
                .path("namespace").asText(), null);
            return mapper.createObjectNode().put("processed", processed).put("hasMore", keys.size() > limit);
        });
    }

    /**
     * When the container stops, it releases only the storage file lock and channel held by this example and does not
     * delete the store or close tombstones; after restart it can still refuse replay of old idempotency keys, and
     * external TTL maintenance continues to process previously opened namespaces.
     */
    @PreDestroy
    public void close() throws IOException {
        lock.release();
        lockChannel.close();
    }
}
