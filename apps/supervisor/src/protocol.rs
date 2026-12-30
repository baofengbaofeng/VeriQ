//! The Agent writes newline-delimited commands on stdin. The Worker uses a separate binary channel with
//! a length prefix in each direction. Keep the two decoders independent so an unterminated Agent message
//! cannot become a Worker command.
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{BufRead, Read, Write},
    path::PathBuf,
    sync::mpsc::{self, Receiver},
    thread,
};

/// Bound one control record before decoding it. The Agent limit includes the newline while the binary
/// Worker limit applies to the JSON body after its four-byte prefix.
pub const MAX: usize = 1 << 20;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
/// Operations accepted from the supervising Agent. Deserialization checks the wire shape. The attempt
/// loop also checks command order, grant lifetime and the correlation ID of a pending lookup.
pub enum Command {
    /// Bind the device, lease fence and nonce before allocating the attempt directory. Preparation can
    /// launch a waiting process but carries no permission to start the test.
    Prepare {
        attempt_id: String,
        device_id: String,
        nonce: String,
        fence: u64,
        dir: PathBuf,
        script: String,
        data: Value,
    },
    /// Provide the initial execution window after READY. Managed cases receive their protected input at
    /// this point so preparation does not need to write the secret into the workspace.
    Start {
        editor_secret: Option<Value>,
        location_version: Option<u8>,
        budget_ms: u64,
        deadline_boot_ms: Option<u64>,
    },
    /// Replace the remaining execution window using the local boot clock. An optional absolute deadline
    /// can shorten the relative allowance to account for time spent in transit.
    Renew {
        budget_ms: u64,
        deadline_boot_ms: Option<u64>,
    },
    /// Return one reply to the Worker that issued the matching dataset or file request. The same slot
    /// cannot have two outstanding correlations.
    DatasetResult {
        id: uuid::Uuid,
        /// The Agent supplies a version-scoped response for the waiting Worker. Forward it over the
        /// bound channel without adding dataset contents to the local event journal.
        result: Value,
    },
    /// Close the attempt even if execution has yet to start. A running Worker may acknowledge
    /// cancellation before the supervisor has finished draining its processes.
    Cancel {},
}

/// Keep blocking stdin reads off the deadline loop. A small synchronous queue bounds buffered commands.
/// On malformed input the reader drops its sender so the supervisor can detect loss of control.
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
                // Require an explicit delimiter even on the last record. A short read after a writer
                // crash and a line exceeding the budget must both end the stream without dispatch.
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
/// A Worker envelope belongs to one attempt and one freshly generated channel binding. Sequence numbers
/// advance independently of the commands in the reverse direction.
pub struct Frame {
    pub v: u8,
    pub seq: u64,
    pub attempt: String,
    pub binding: String,
    pub event: Event,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(tag = "type", rename_all = "SCREAMING_SNAKE_CASE", deny_unknown_fields)]
/// Worker observations in wire form. The supervisor validates each transition against the accepted
/// handshake and step state. It constructs the final stop proof independently of these observations.
pub enum Event {
    /// Ask the Agent to resolve a version for a managed step. A file part selects the bounded
    /// file-transfer path and may carry no dataset parameters.
    DatasetRequest {
        id: uuid::Uuid,
        version: uuid::Uuid,
        parameters: Value,
        #[serde(default, rename = "filePart")]
        file_part: Option<u32>,
    },
    /// Announce the engine and Worker PID. A guest reports its namespace-local PID, which may differ
    /// from the host process used for containment.
    Ready {
        pid: u32,
        /// Must match the installed native engine contract before the Agent can receive READY. A valid
        /// PID alone says nothing about protocol compatibility.
        engine: String,
    },
    /// Signal that the Worker is entering the step. On macOS the browser exit watch must be established
    /// before allowing test code to proceed.
    StepStarted {},
    /// Supply a bounded business result before the end of a managed step. The optional source-location
    /// mapping may be dropped to fit the durable event budget.
    CaseResult {
        result: veriq_worker_contract::CaseResult,
    },
    /// Set the observed outcome once. A managed step normally reports its business result first, but
    /// execution can also stop with an error before that report exists.
    StepFinished {
        /// An observed failure takes precedence over a subsequent cancellation or a broken control
        /// channel during shutdown.
        outcome: Outcome,
    },
    /// Nominate an evidence slot for the terminal manifest. The supervisor reopens the corresponding
    /// file and calculates the digest locally.
    Artifact {
        /// Use a single predefined filename. A pathname supplied by the Worker cannot select a different
        /// directory for metadata collection.
        name: String,
    },
    /// Explain an absent evidence slot without claiming that a file is available for the final manifest.
    ArtifactMissing {
        /// The missing slot must be recognized and cannot refer to evidence already announced as
        /// present.
        name: String,
    },
    /// Confirm an already observed business outcome. Completion cannot certify that processes have
    /// stopped or that the evidence directory is stable.
    Completed {
        /// Only a pass or failure can complete through this event. Other terminal reasons are determined
        /// by the error, deadline and cancellation paths.
        outcome: Outcome,
    },
    /// End protocol execution with a stable reason that the Agent can surface without exposing the
    /// original exception.
    Error {
        /// Map the wire variant to a fixed terminal reason. An unknown variant invalidates the frame
        /// before it reaches the attempt state machine.
        code: ErrorCode,
    },
    /// Indicate that the Worker received a cancellation request. Descendants can still be alive until
    /// the supervisor has drained the containment scope.
    CancelAck {},
}

#[derive(Deserialize, serde::Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
/// Keep failed business assertions distinct from execution errors, cancellation and interrupted
/// supervision. An observed failure can survive a later transport interruption.
pub enum Outcome {
    Passed,
    Failed,
    Error,
    Cancelled,
    Incomplete,
}

#[derive(Deserialize, serde::Serialize, Debug, Copy, Clone)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
/// Only these fixed Worker failures can become terminal reason codes. Raw exceptions and script messages
/// are outside the control protocol.
pub enum ErrorCode {
    EngineUnavailable,
    BrowserCrash,
    ScriptError,
    EngineMismatch,
}

/// Serialize a complete command and check its byte length before writing the prefix. After a partial
/// write the stream may be misaligned, so callers must treat transmission failure as terminal.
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

/// Read exactly one nonempty event frame. The guest transport consumes its own zero-length artifact
/// markers before forwarding events to this layer.
fn read(input: &mut impl Read) -> Result<Frame> {
    let mut length = [0u8; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    ensure!((1..=MAX).contains(&length), "invalid frame length");
    let mut bytes = vec![0; length];
    input.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

/// Decode Worker events on a separate thread so a blocked read cannot suspend lease checks. A truncated
/// or malformed frame closes the queue instead of scanning for a new frame inside its payload.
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
