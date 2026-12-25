use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, Read, Write},
    path::PathBuf,
    sync::mpsc::{self, Receiver},
    thread,
};

pub const MAX: usize = 1 << 20;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
pub enum Command {
    Prepare {
        attempt_id: String,
        device_id: String,
        nonce: String,
        fence: u64,
        dir: PathBuf,
        script: String,
        data: Value,
    },
    Start {
        editor_secret: Option<Value>,
        location_version: Option<u8>,
        budget_ms: u64,
        deadline_boot_ms: Option<u64>,
    },
    Renew {
        budget_ms: u64,
        deadline_boot_ms: Option<u64>,
    },
    DatasetResult {
        id: uuid::Uuid,
        result: Value,
    },
    Cancel {},
}

pub fn commands() -> Receiver<Command> {
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        loop {
            let mut line = Vec::new();
            if input
                .by_ref()
                .take(MAX as u64)
                .read_until(b'\n', &mut line)
                .is_err()
                || line.last() != Some(&b'\n')
            {
                break;
            }
            let Ok(cmd) = serde_json::from_slice(&line) else {
                break;
            };
            if tx.send(cmd).is_err() {
                break;
            }
        }
    });
    rx
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    pub v: u8,
    pub seq: u64,
    pub attempt: String,
    pub binding: String,
    pub event: Event,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
pub enum Event {
    DatasetRequest {
        id: uuid::Uuid,
        version: uuid::Uuid,
        parameters: Value,
        #[serde(default, rename = "filePart")]
        file_part: Option<u32>,
    },
    Ready {
        pid: u32,
        engine: String,
    },
    StepStarted {},
    CaseResult {
        result: veriq_worker_contract::CaseResult,
    },
    StepFinished {
        outcome: Outcome,
    },
    Artifact {
        name: String,
    },
    ArtifactMissing {
        name: String,
    },
    Completed {
        outcome: Outcome,
    },
    Error {
        code: ErrorCode,
    },
    CancelAck {},
}

#[derive(Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Outcome {
    Passed,
    Failed,
    Error,
    Cancelled,
    Incomplete,
}

#[derive(Deserialize, serde::Serialize, Debug, Copy, Clone)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    EngineUnavailable,
    BrowserCrash,
    ScriptError,
    EngineMismatch,
}

pub fn send(
    output: &mut impl Write,
    seq: u64,
    attempt: &str,
    binding: &str,
    command: Value,
) -> Result<()> {
    let bytes = serde_json::to_vec(
        &json!({"v":1,"attempt":attempt,"binding":binding,"seq":seq,"command":command}),
    )?;
    ensure!(bytes.len() <= MAX, "command too large");
    output.write_all(&(bytes.len() as u32).to_be_bytes())?;
    output.write_all(&bytes)?;
    Ok(())
}

fn read(input: &mut impl Read) -> Result<Frame> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!((1..=MAX).contains(&length), "invalid frame length");
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn events(mut input: impl Read + Send + 'static) -> Receiver<Frame> {
    let (tx, rx) = mpsc::sync_channel(4);
    thread::spawn(move || {
        while let Ok(frame) = read(&mut input) {
            if tx.send(frame).is_err() {
                break;
            }
        }
    });
    rx
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reject_malformed_frames_and_unknown_fields() {
        for length in [0u32, MAX as u32 + 1, u32::MAX] {
            assert!(read(&mut &length.to_be_bytes()[..]).is_err());
        }
        for command in [
            r#"{"type":"CANCEL","x":0}"#,
            r#"{"type":"START","budget_ms":-1}"#,
        ] {
            assert!(serde_json::from_str::<Command>(command).is_err());
        }
        for frame in [vec![0, 0, 0, 1, 255], vec![0, 0, 0, 3, 123, 125]] {
            assert!(read(&mut frame.as_slice()).is_err());
        }
    }
}
