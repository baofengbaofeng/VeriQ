//! Newline-delimited MCP stdio server. Credentials come only from the process environment.
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::MySqlPool;
use tokio::io::{self, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    jsonrpc: String,
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Tool {
    name: String,
    arguments: Value,
}

fn tools() -> Value {
    let id = json!({"type":"string","format":"uuid"});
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
fn failure(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

async fn handle(pool: &MySqlPool, token: &str, line: &[u8]) -> Option<Value> {
    let request: Request = match serde_json::from_slice(line) {
        Ok(r) => r,
        Err(e) if e.is_data() => return Some(failure(&Value::Null, -32600, "Invalid request")),
        Err(_) => return Some(failure(&Value::Null, -32700, "Parse error")),
    };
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
            let Ok(tool) = serde_json::from_value::<Tool>(request.params) else {
                return Some(failure(&id, -32602, "Invalid tool parameters"));
            };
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

#[tokio::main]
async fn main() -> std::process::ExitCode {
    veriq_telemetry::init();
    if serve().await.is_err() {
        tracing::error!(target:"veriq", event="mcp.failed");
        return std::process::ExitCode::FAILURE;
    }
    std::process::ExitCode::SUCCESS
}

async fn serve() -> anyhow::Result<()> {
    let token = std::env::var("VERIQ_MCP_TOKEN")?;
    use std::time::Duration;
    // The stdio loop handles one tool request at a time.
    let pool = sqlx::mysql::MySqlPoolOptions::new()
        .max_connections(1)
        .acquire_timeout(Duration::from_secs(3))
        .idle_timeout(Duration::from_secs(60))
        .max_lifetime(Duration::from_secs(900))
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
        let size = (&mut input)
            .take(65537)
            .read_until(b'\n', &mut line)
            .await?;
        if size == 0 {
            break;
        }
        if size > 65536 {
            anyhow::bail!("MCP frame too large");
        }
        if let Some(frame) = handle(&pool, &token, &line).await {
            output.write_all(format!("{frame}\n").as_bytes()).await?;
            output.flush().await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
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
