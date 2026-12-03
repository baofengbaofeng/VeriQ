/**
 * The Linux key helper handles only the thirty-two-byte random material of a fixed product profile,
 * and the private SecretService instance rejects every interactive prompt. Parent-input death
 * monitoring is established before calling the system library, avoiding a library call that might
 * wait forever after the parent crashes.
 */
#define _GNU_SOURCE
#include <libsecret/secret.h>
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

typedef struct { SecretService parent; gboolean prompt_refused; } VeriqService;
typedef struct { SecretServiceClass parent; } VeriqServiceClass;
G_DEFINE_TYPE(VeriqService, veriq_service, SECRET_TYPE_SERVICE)

/**
 * The private instance overrides synchronous and asynchronous prompt entries and returns a fixed
 * locked error, never calling the default Prompt implementation. This operation changes only the
 * client type held by this process; it does not unlock the collection, generate a user interface, or
 * modify system-service or other-application behavior.
 */
static GVariant *deny_prompt_sync(SecretService *service, SecretPrompt *prompt,
        GCancellable *cancel, const GVariantType *type, GError **error) {
    (void)prompt; (void)cancel; (void)type;
    ((VeriqService *)service)->prompt_refused = TRUE;
    g_set_error_literal(error, SECRET_ERROR, SECRET_ERROR_IS_LOCKED, "VAULT_PROMPT_REFUSED");
    return NULL;
}
static void deny_prompt_async(SecretService *service, SecretPrompt *prompt,
        const GVariantType *type, GCancellable *cancel, GAsyncReadyCallback callback, gpointer data) {
    (void)prompt; (void)type;
    ((VeriqService *)service)->prompt_refused = TRUE;
    GTask *task = g_task_new(service, cancel, callback, data);
    g_task_return_new_error(task, SECRET_ERROR, SECRET_ERROR_IS_LOCKED, "VAULT_PROMPT_REFUSED");
    g_object_unref(task);
}
static GVariant *deny_prompt_finish(SecretService *service, GAsyncResult *result, GError **error) {
    (void)service;
    return g_task_propagate_pointer(G_TASK(result), error);
}
static void veriq_service_class_init(VeriqServiceClass *klass) {
    SecretServiceClass *parent = SECRET_SERVICE_CLASS(klass);
    parent->prompt_sync = deny_prompt_sync;
    parent->prompt_async = deny_prompt_async;
    parent->prompt_finish = deny_prompt_finish;
}
static void veriq_service_init(VeriqService *service) { service->prompt_refused = FALSE; }

static const SecretSchema schema = {
    .name = "org.veriq.RuntimeVault1", .flags = SECRET_SCHEMA_NONE,
    .attributes = {{"product", SECRET_SCHEMA_ATTRIBUTE_STRING},
        {"profile", SECRET_SCHEMA_ATTRIBUTE_STRING}, {"version", SECRET_SCHEMA_ATTRIBUTE_STRING}, {NULL, 0}}
};

/**
 * After the request frame is read, an independent thread keeps monitoring parent input, and a normal
 * parent must keep this control pipe open until the helper exits. Any extra byte or EOF ends this
 * process; it does not kill other processes by name and does not rely on the library the main thread
 * is waiting in being cancelled promptly.
 */
static void *watch_parent(void *unused) {
    (void)unused;
    char byte;
    for (;;) {
        ssize_t count = read(STDIN_FILENO, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        _exit(125);
    }
    return NULL;
}

static gboolean uuid(const char *value) {
    if (strlen(value) != 36) return FALSE;
    for (size_t i = 0; i < 36; i++) {
        if (i == 8 || i == 13 || i == 18 || i == 23) { if (value[i] != '-') return FALSE; }
        else if (!(value[i] >= '0' && value[i] <= '9') && !(value[i] >= 'a' && value[i] <= 'f') &&
            !(value[i] >= 'A' && value[i] <= 'F')) return FALSE;
    }
    return TRUE;
}
static gchar *encode_key(const guchar *key) {
    gchar *encoded = g_base64_encode(key, 32);
    for (size_t i = 0; i < 43; i++) {
        if (encoded[i] == '+') encoded[i] = '-';
        if (encoded[i] == '/') encoded[i] = '_';
    }
    encoded[43] = '\0';
    return encoded;
}
static guchar *decode_key(const char *text) {
    if (strlen(text) != 43) return NULL;
    gchar encoded[45];
    for (size_t i = 0; i < 43; i++) {
        char c = text[i];
        if (!g_ascii_isalnum(c) && c != '-' && c != '_') return NULL;
        encoded[i] = c == '-' ? '+' : c == '_' ? '/' : c;
    }
    encoded[43] = '='; encoded[44] = '\0';
    gsize length = 0;
    guchar *key = g_base64_decode(encoded, &length);
    gchar *canonical = length == 32 ? encode_key(key) : NULL;
    gboolean valid = canonical && strcmp(canonical, text) == 0;
    g_free(canonical);
    if (!valid) { g_free(key); return NULL; }
    return key;
}

/**
 * Errors are classified only by structural domain and code; locking and an explicit missing service
 * are not collapsed into a missing entry, and all other system errors also emit no raw text. An
 * unknown failure after modification starts retains uncertainty, preventing the upper layer from
 * reading a network disconnection error as an established rollback.
 */
static const char *error_status(GError *error, gboolean mutation) {
    if (error && g_error_matches(error, SECRET_ERROR, SECRET_ERROR_IS_LOCKED)) return "locked";
    if (mutation) return "mutation-unconfirmed";
    if (error && (error->domain == G_IO_ERROR ||
        g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_SERVICE_UNKNOWN) ||
        g_error_matches(error, G_DBUS_ERROR, G_DBUS_ERROR_NAME_HAS_NO_OWNER) ||
        g_error_matches(error, SECRET_ERROR, SECRET_ERROR_NO_SUCH_OBJECT))) return "unavailable";
    return "failed";
}

/**
 * The GNOME keyring return protocol labels a stored binary secret as text/plain, and the label does
 * not mean text decoding is required. Only these two known labels are tolerated, and the raw payload
 * must still be exactly thirty-two bytes; truncation, encoding conversion, or treating another format
 * as a valid key is forbidden.
 */
static gboolean read_key(SecretItem *item, guchar key[32], GError **error) {
    if (!secret_item_load_secret_sync(item, NULL, error)) return FALSE;
    SecretValue *value = secret_item_get_secret(item);
    if (!value) return FALSE;
    gsize size = 0;
    const gchar *bytes = secret_value_get(value, &size);
    const gchar *content_type = secret_value_get_content_type(value);
    gboolean valid = bytes && size == 32 && content_type &&
        (strcmp(content_type, "application/octet-stream") == 0 || strcmp(content_type, "text/plain") == 0);
    if (valid) memcpy(key, bytes, 32);
    secret_value_unref(value);
    return valid;
}

/**
 * The main operation searches only under fixed product attributes for the exact profile and key
 * version, rejects duplicate entries, and forbids a different key from overwriting a used version.
 * Search-then-create is not a cross-client atomic compare-and-swap, so the caller must still hold the
 * profile lock, unique version, and recovery log.
 */
static const char *operate(char **parts, guchar *input, gchar **output) {
    const char *status = "failed";
    GError *error = NULL;
    GList *items = NULL;
    GHashTable *attributes = NULL;
    SecretCollection *collection = NULL;
    SecretService *service = NULL;
    const char *address = g_getenv("DBUS_SESSION_BUS_ADDRESS");
    /*
     * Use only the explicit local session bus; when the session is missing, forbid the library from
     * guessing and starting an external dbus-launch or executing another address transport program.
     * Actual desktop and test contexts must both provide a real address, and this failure is not
     * converted to a file backend.
     */
    if (!address || !g_str_has_prefix(address, "unix:") || strchr(address, ';')) return "unavailable";
    service = secret_service_open_sync(veriq_service_get_type(), "org.freedesktop.secrets",
        SECRET_SERVICE_OPEN_SESSION, NULL, &error);
    if (!service) { status = error_status(error, FALSE); goto cleanup; }
    collection = secret_collection_for_alias_sync(service, SECRET_COLLECTION_DEFAULT,
        SECRET_COLLECTION_NONE, NULL, &error);
    if (!collection) { status = error ? error_status(error, FALSE) : "unavailable"; goto cleanup; }
#ifdef VERIQ_VAULT_TEST_DRIVER
    /*
     * The independently gated test program triggers the real locking and prompt path only on the
     * test-owned default collection, reusing the same prompt-rejecting instance. These commands are
     * not compiled into the official helper and cannot be added to the installation inventory or
     * used as a general production system interface.
     */
    if (strcmp(parts[1], "lock") == 0 || strcmp(parts[1], "prompt") == 0) {
        GList *objects = g_list_append(NULL, collection), *changed = NULL;
        if (strcmp(parts[1], "lock") == 0) {
            gint count = secret_service_lock_sync(service, objects, NULL, &changed, &error);
            status = count == 1 && !error ? "ok" : error_status(error, FALSE);
        } else {
            (void)secret_service_unlock_sync(service, objects, NULL, &changed, &error);
            status = ((VeriqService *)service)->prompt_refused ? "prompt-denied" : "failed";
        }
        g_list_free_full(changed, g_object_unref);
        g_list_free(objects);
        goto cleanup;
    }
#endif
    if (secret_collection_get_locked(collection)) { status = "locked"; goto cleanup; }
    if (strcmp(parts[1], "probe") == 0) { status = "ready"; goto cleanup; }
    attributes = secret_attributes_build(&schema, "product", "veriq-runtime-v1",
        "profile", parts[2], "version", parts[3], NULL);
    items = secret_service_search_sync(service, &schema, attributes, SECRET_SEARCH_ALL, NULL, &error);
    if (error) { status = error_status(error, FALSE); goto cleanup; }
    if (g_list_length(items) > 1) goto cleanup;
    SecretItem *item = items ? SECRET_ITEM(items->data) : NULL;
    if (item && secret_item_get_locked(item)) { status = "locked"; goto cleanup; }
#ifdef VERIQ_VAULT_TEST_DRIVER
    /**
     * The standalone test driver reports only the actually read byte count and fixed type
     * classification, and on failure only a bounded error-domain category and numeric code. It emits
     * no secret, attribute value, arbitrary MIME text, or system error message, and this diagnostic
     * operation is not compiled into the official helper.
     */
    if (strcmp(parts[1], "shape") == 0) {
        if (!item) { status = "missing"; goto cleanup; }
        if (!secret_item_load_secret_sync(item, NULL, &error)) {
            const char *domain = !error ? "none" : error->domain == SECRET_ERROR ? "secret" :
                error->domain == G_IO_ERROR ? "gio" : error->domain == G_DBUS_ERROR ? "dbus" : "other";
            *output = g_strdup_printf("%s %d", domain, error ? error->code : 0);
            status = "key-shape-error"; goto cleanup;
        }
        SecretValue *value = secret_item_get_secret(item);
        if (!value) { status = "failed"; goto cleanup; }
        gsize size = 0;
        (void)secret_value_get(value, &size);
        const gchar *content_type = secret_value_get_content_type(value);
        const char *kind = !content_type ? "missing" :
            strcmp(content_type, "application/octet-stream") == 0 ? "octet-stream" :
            strcmp(content_type, "text/plain") == 0 ? "text-plain" : "other";
        *output = g_strdup_printf("%" G_GSIZE_FORMAT " %s", size, kind);
        secret_value_unref(value);
        status = "key-shape"; goto cleanup;
    }
#endif
    if (strcmp(parts[1], "get") == 0) {
        guchar existing[32];
        if (!item) { status = "missing"; goto cleanup; }
        if (!read_key(item, existing, &error)) { status = error_status(error, FALSE); goto cleanup; }
        *output = encode_key(existing); status = "ok";
    } else if (strcmp(parts[1], "delete") == 0) {
        if (!item) { status = "missing"; goto cleanup; }
        status = secret_item_delete_sync(item, NULL, &error) ? "ok" : error_status(error, TRUE);
    } else {
        gboolean recover_existing = item != NULL;
#ifdef VERIQ_VAULT_TEST_DRIVER
        if (strcmp(parts[1], "duplicate") == 0) recover_existing = FALSE;
#endif
        if (recover_existing) {
            guchar existing[32];
            if (!read_key(item, existing, &error)) { status = error_status(error, FALSE); goto cleanup; }
            status = memcmp(existing, input, 32) == 0 ? "ok" : "failed";
            goto cleanup;
        }
        SecretValue *value = secret_value_new((const gchar *)input, 32, "application/octet-stream");
        SecretItem *created = secret_item_create_sync(collection, &schema, attributes,
            "VeriQ Runtime profile key", value, SECRET_ITEM_CREATE_NONE, NULL, &error);
        status = created ? "ok" : error_status(error, TRUE);
        if (created) g_object_unref(created);
        secret_value_unref(value);
    }
cleanup:
    g_clear_error(&error);
    g_list_free_full(items, g_object_unref);
    if (attributes) g_hash_table_unref(attributes);
    if (collection) g_object_unref(collection);
    if (service) g_object_unref(service);
    return status;
}

/**
 * The entry establishes the Linux parent-death signal and reads one bounded ASCII request before
 * any system library access; the key travels only through an anonymous pipe and never appears in
 * arguments. The response is at most one fixed status line, and a format error neither enters a
 * service operation nor exposes library errors or prompt content.
 */
int main(int argc, char **argv) {
    (void)argv;
    if (argc != 1) return 2;
    pid_t parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != parent) return 2;
    char frame[513]; size_t size = 0;
    for (;;) {
        char byte; ssize_t count = read(STDIN_FILENO, &byte, 1);
        if (count < 0 && errno == EINTR) continue;
        if (count != 1 || size >= 512 || byte == '\0' || (byte != '\n' && (byte < 32 || byte > 126))) return 2;
        if (byte == '\n') break;
        frame[size++] = byte;
    }
    frame[size] = '\0';
    char **parts = g_strsplit(frame, " ", -1);
    guint count = g_strv_length(parts);
    gboolean probe = count == 2 && strcmp(parts[1], "probe") == 0;
#ifdef VERIQ_VAULT_TEST_DRIVER
    probe = probe || (count == 2 && (strcmp(parts[1], "lock") == 0 || strcmp(parts[1], "prompt") == 0));
#endif
    gboolean get_delete = count == 4 && (strcmp(parts[1], "get") == 0 || strcmp(parts[1], "delete") == 0);
#ifdef VERIQ_VAULT_TEST_DRIVER
    get_delete = get_delete || (count == 4 && strcmp(parts[1], "shape") == 0);
#endif
    gboolean set = count == 5 && strcmp(parts[1], "set") == 0;
#ifdef VERIQ_VAULT_TEST_DRIVER
    set = set || (count == 5 && strcmp(parts[1], "duplicate") == 0);
#endif
    guchar *input = set ? decode_key(parts[4]) : NULL;
    if (count == 0 || strcmp(parts[0], "V1") != 0 || !(probe || get_delete || set) ||
        (!probe && (!uuid(parts[2]) || !uuid(parts[3]))) || (set && !input)) {
        g_free(input); g_strfreev(parts); return 2;
    }
    pthread_t watcher;
    if (pthread_create(&watcher, NULL, watch_parent, NULL) != 0) { g_free(input); g_strfreev(parts); return 2; }
    pthread_detach(watcher);
    gchar *output = NULL;
    const char *status = operate(parts, input, &output);
    int result = output ? printf("V1 %s %s\n", status, output) : printf("V1 %s\n", status);
    g_free(output); g_free(input); g_strfreev(parts);
    return result < 0 || fflush(stdout) != 0 ? 2 : 0;
}
