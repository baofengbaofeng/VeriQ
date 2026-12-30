//! Newline-delimited MCP stdio server. Credentials come only from the process environment.
//! The client can propose work, inspect a decision and apply an approved operation. The employee makes
//! the decision in a separate Web session. A valid protocol exchange alone grants no authority to change
//! a manual test or create a defect.
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::MySqlPool;
use tokio::io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

/// Accept one request envelope per input record. Keep the identifier as JSON until its allowed wire type
/// is checked so a string ID is returned verbatim and never confused with a numeric ID.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    jsonrpc: String,
    /// A missing or null identifier suppresses dispatch and output for this envelope.
    id: Option<Value>,
    method: String,
    /// Methods such as ping need no parameters. Tool calls still require a complete invocation object
    /// when dispatch reaches that branch.
    #[serde(default)]
    params: Value,
}
/// Separate the RPC wrapper from operation-specific input. The domain layer validates arguments against
/// the named tool and the current grant on every invocation.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Tool {
    name: String,
    arguments: Value,
}

/// Advertise a fixed tool set with no decision method. Proposals identify an exact manual-test revision.
/// Approval queries and application refer to the resulting proposal ID, keeping the reviewed content on
/// the server.
fn tools() -> Value {
    let id = json!({"type":"string","format":"uuid"});
    // Both follow-up operations need only the original proposal identifier. Neither accepts a
    // replacement title or a caller-supplied approval state.
    let schema = json!({"type":"object","properties":{"id":id},"required":["id"],"additionalProperties":false});
    json!({"tools":[
        {"name":"propose","description":"Request Web approval to open a defect for an exact failed manual test \
                revision.",
         "inputSchema":{"type":"object","properties":{"manualId":id,"expectedRevision":{"type":"integer","minimum":1},
         "title": {"type":"string","minLength":1,"maxLength":200}
             },
             "required": ["manualId","expectedRevision","title"],
             "additionalProperties": false
         }
        },
        {"name":"approval","description":"Read this grant's proposal and approval status.","inputSchema":schema},
        {"name":"apply","description":"Apply an approved proposal once and return the defect \
                receipt.","inputSchema":schema}
    ]})
}
/// Report a protocol error using a fixed message and the validated correlation ID when available.
/// Unparseable frames have no trustworthy identifier and receive a JSON null ID.
fn failure(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

/// Dispatch a single bounded input record. Return None for a notification even if its method normally
/// performs work. A protocol error is encoded separately from a tool that ran and returned a domain
/// failure.
async fn handle(pool: &MySqlPool, token: &str, line: &[u8]) -> Option<Value> {
    // Distinguish a malformed JSON document from a valid document with the wrong request shape. Neither
    // error should expose the submitted line or a deserializer diagnostic.
    let request: Request = match serde_json::from_slice(line) {
        Ok(r) => r,
        Err(e) if e.is_data() => return Some(failure(&Value::Null, -32600, "Invalid request")),
        Err(_) => return Some(failure(&Value::Null, -32700, "Parse error")),
    };
    // Discard notifications before selecting the method. This also prevents a tool invocation without a
    // correlation ID from causing an unacknowledged mutation.
    let id = request.id?;
    if request.jsonrpc != "2.0" || !(id.is_string() || id.is_i64()) {
        return Some(failure(&Value::Null, -32600, "Invalid request"));
    }
    let result = match request.method.as_str() {
        "initialize" => {
            json!({"protocolVersion":"2025-06-18","capabilities":{"tools":{"listChanged":false}},
            "serverInfo":{"name":"veriq-mcp","version":env!("CARGO_PKG_VERSION")}})
        }
        "ping" => json!({}),
        "tools/list" => tools(),
        "tools/call" => {
            // An invalid call envelope is an RPC parameter error. Once the wrapper is valid, the
            // operation name and business arguments are handled together by the grant-aware dispatcher.
            let Ok(tool) = serde_json::from_value::<Tool>(request.params) else {
                return Some(failure(&id, -32602, "Invalid tool parameters"));
            };
            // Keep tool failures in the MCP content envelope so the caller can distinguish a rejected
            // operation from a broken connection. Return the stable domain code without database or
            // credential details.
            let (text, failed) =
                match veriq_intelligence::mcp(pool, token, &tool.name, tool.arguments).await {
                    Ok(value) => (value.to_string(), false),
                    Err(e) => (e.code.to_owned(), true),
                };
            json!({"content":[{"type":"text","text":text}],"isError":failed})
        }
        _ => return Some(failure(&id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

// Reserve stdout for machine-readable frames. An unrecoverable stream or setup error ends the process
// with a fixed diagnostic instead of appending free text to the protocol.
#[tokio::main]
async fn main() -> std::process::ExitCode {
    veriq_telemetry::init();
    if serve().await.is_err() {
        tracing::error!(target:"veriq", event="mcp.failed");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

/// Use one installation database and one process-supplied grant for the lifetime of this stdio
/// connection. Serial request handling provides backpressure and preserves response order without a
/// second job queue.
async fn serve() -> anyhow::Result<()> {
    let token = std::env::var("VERIQ_MCP_TOKEN")?;
    use std::time::Duration;
    // The stdio loop handles one tool request at a time.
    // The lazy pool permits initialization and tool discovery without opening a database connection.
    // Its successful construction does not establish that the grant is valid or that the database is
    // reachable.
    let pool = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(3))
        .idle_timeout(Duration::from_secs(60))
        .max_lifetime(Duration::from_secs(900))
        // Apply the same UTC clock and isolation policy on every replacement connection. Bound lock
        // waits so contention cannot indefinitely block all later requests on the stdio stream.
        .after_connect(|conn, _| {
            Box::pin(async move {
                sqlx::query("SET time_zone='+00:00',innodb_lock_wait_timeout=3")
                    .execute(&mut *conn)
                    .await?;
                sqlx::query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED")
                    .execute(conn)
                    .await?;
                Ok(())
            })
        })
        .connect_lazy(&std::env::var("VERIQ_DATABASE_URL")?)
        .map_err(|_| anyhow::anyhow!("Invalid installation database configuration"))?;
    let mut input = io::BufReader::new(io::stdin());
    let mut output = io::stdout();
    loop {
        let mut line = Vec::new();
        // Read at most one byte beyond the accepted frame size, counting the newline when present. This
        // detects an oversized unterminated record before buffering the rest of the input.
        let size = (&mut input)
            .take(65537)
            .read_until(b'\n', &mut line)
            .await?;
        if size == 0 {
            break;
        }
        // End the stream on overflow. Continuing with the unread tail could interpret the remainder of
        // this oversized record as a new request.
        if size > 65536 {
            anyhow::bail!("MCP frame too large");
        }
        if let Some(frame) = handle(&pool, &token, &line).await {
            output.write_all(format!("{frame}\n").as_bytes()).await?;
            // A client can wait for this reply before sending its next line. Flush each completed frame
            // so that protocol progress never depends on filling the output buffer.
            output.flush().await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    /// Exercise discovery, notification handling and an unavailable decision method using a lazy pool.
    /// None should require a database round trip to decide the protocol-level behavior.
    async fn protocol_is_bounded_to_reviewable_tools() {
        let pool = MySqlPool::connect_lazy("mysql://localhost/unused").unwrap();
        let response = handle(
            &pool,
            "",
            br#"{"jsonrpc":"2.0","id":42,"method":"tools/list"}"#,
        )
        .await
        .unwrap();
        assert_eq!(response["id"], 42);
        assert_eq!(response["result"]["tools"].as_array().unwrap().len(), 3);
        assert!(!response.to_string().contains("decide"));
        assert!(
            handle(
                &pool,
                "",
                br#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#
            )
            .await
            .is_none()
        );
        let invalid=handle(&pool,"",
            br#"{"jsonrpc":"2.0","id":"abc","method":"tools/call","params":{"name":"decide","arguments":{}}}"#
        ).await
            .unwrap();
        assert_eq!(invalid["result"]["isError"], true);
    }
}
