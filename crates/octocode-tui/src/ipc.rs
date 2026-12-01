use crate::protocol::{OutgoingCommand, WireMessage};
use anyhow::Result;
use std::path::PathBuf;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
    sync::mpsc,
};

pub struct IpcClient {
    pub rx: mpsc::UnboundedReceiver<WireMessage>,
    pub tx: mpsc::UnboundedSender<OutgoingCommand>,
}

impl IpcClient {
    pub async fn connect_unix(socket_path: PathBuf) -> Result<Self> {
        let stream = UnixStream::connect(&socket_path).await?;
        let (read_half, mut write_half) = stream.into_split();

        let (in_tx, in_rx) = mpsc::unbounded_channel::<WireMessage>();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingCommand>();

        tokio::spawn(async move {
            let mut lines = BufReader::new(read_half).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                if line.trim().is_empty() {
                    continue;
                }
                if let Ok(msg) = serde_json::from_str::<WireMessage>(&line)
                    && in_tx.send(msg).is_err()
                {
                    break;
                }
            }
        });

        tokio::spawn(async move {
            while let Some(cmd) = out_rx.recv().await {
                if let Ok(mut json) = serde_json::to_string(&cmd) {
                    json.push('\n');
                    if write_half.write_all(json.as_bytes()).await.is_err() {
                        break;
                    }
                    let _ = write_half.flush().await;
                }
            }
        });

        Ok(Self {
            rx: in_rx,
            tx: out_tx,
        })
    }
}
