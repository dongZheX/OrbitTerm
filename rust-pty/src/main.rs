//! `jupyterlab-pty-rs` — High-performance Rust PTY sidecar daemon for JupyterLab.

mod coalescer;
mod ringbuf;
mod session;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use bytes::{BufMut, Bytes, BytesMut};
use ringbuf::strip_ansi;
use serde::{Deserialize, Serialize};
use session::{PtySession, SessionInfo, SpawnRequest, OP_DATA, OP_EXIT, OP_REPLAY, OP_RESIZE};
use std::collections::HashMap;
use std::io::Write;
use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use tokio::io::AsyncReadExt;

#[derive(Clone)]
struct AppState {
    token: Arc<String>,
    sessions: Arc<RwLock<HashMap<String, Arc<PtySession>>>>,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

#[derive(Deserialize)]
struct CreateSessionBody {
    id: Option<String>,
    shell: Option<String>,
    cwd: Option<String>,
    rows: Option<u16>,
    cols: Option<u16>,
    env: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct HistoryQuery {
    max_bytes: Option<usize>,
    plain: Option<u8>,
}

#[derive(Serialize)]
struct HistoryResponse {
    id: String,
    content: String,
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

async fn auth_middleware(
    State(state): State<AppState>,
    headers: HeaderMap,
    request: Request,
    next: Next,
) -> Response {
    if state.token.is_empty() {
        return next.run(request).await;
    }
    let provided = headers
        .get("x-pty-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !constant_time_eq(provided.as_bytes(), state.token.as_bytes()) {
        return (StatusCode::UNAUTHORIZED, "Unauthorized").into_response();
    }
    next.run(request).await
}

async fn list_sessions(State(state): State<AppState>) -> Json<Vec<SessionInfo>> {
    let list: Vec<SessionInfo> = {
        let guard = state.sessions.read().unwrap();
        guard.values().map(|s| s.info()).collect()
    };
    Json(list)
}

async fn create_session(
    State(state): State<AppState>,
    Json(body): Json<CreateSessionBody>,
) -> Result<(StatusCode, Json<SessionInfo>), (StatusCode, String)> {
    let id = body.id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| {
        let guard = state.sessions.read().unwrap();
        loop {
            let cand = state
                .next_id
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                .to_string();
            if !guard.contains_key(&cand) {
                break cand;
            }
        }
    });
    {
        let existing_info = {
            let guard = state.sessions.read().unwrap();
            guard.get(&id).map(|s| s.info())
        };
        if let Some(info) = existing_info {
            if info.alive {
                return Ok((StatusCode::OK, Json(info)));
            }
            // Reap dead session before spawning a fresh one under the same explicit ID.
            state.sessions.write().unwrap().remove(&id);
        }
    }
    let session = PtySession::spawn(SpawnRequest {
        id: id.clone(),
        shell: body.shell,
        cwd: body.cwd,
        rows: body.rows.unwrap_or(24),
        cols: body.cols.unwrap_or(80),
        env: body.env.unwrap_or_default(),
    })
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e))?;

    let info = session.info();
    state.sessions.write().unwrap().insert(id, session);
    Ok((StatusCode::CREATED, Json(info)))
}

async fn delete_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> StatusCode {
    let removed = state.sessions.write().unwrap().remove(&id);
    if let Some(sess) = removed {
        sess.terminate();
        StatusCode::NO_CONTENT
    } else {
        StatusCode::NOT_FOUND
    }
}

async fn get_history(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<HistoryResponse>, StatusCode> {
    let sess = {
        let guard = state.sessions.read().unwrap();
        guard.get(&id).cloned()
    }
    .ok_or(StatusCode::NOT_FOUND)?;

    let raw = sess.history(query.max_bytes);
    let mut text = String::from_utf8_lossy(&raw).into_owned();
    if query.plain.unwrap_or(0) == 1 {
        text = strip_ansi(&text).replace("\r\n", "\n").replace('\r', "\n");
    }
    Ok(Json(HistoryResponse { id, content: text }))
}

async fn ws_upgrade(
    State(state): State<AppState>,
    Path(id): Path<String>,
    ws: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    let sess = {
        let guard = state.sessions.read().unwrap();
        guard.get(&id).cloned()
    }
    .ok_or(StatusCode::NOT_FOUND)?;

    Ok(ws.on_upgrade(move |socket| handle_ws(socket, sess)))
}

async fn handle_ws(mut socket: WebSocket, sess: Arc<PtySession>) {
    let (client_id, replay, mut rx, exit_code) = sess.subscribe();

    if !replay.is_empty() {
        let mut frame = BytesMut::with_capacity(1 + replay.len());
        frame.put_u8(OP_REPLAY);
        frame.extend_from_slice(&replay);
        if socket
            .send(Message::Binary(frame.freeze()))
            .await
            .is_err()
        {
            sess.unsubscribe(client_id);
            return;
        }
    }

    if let Some(code) = exit_code {
        let mut frame = BytesMut::with_capacity(5);
        frame.put_u8(OP_EXIT);
        frame.put_i32(code);
        let _ = socket.send(Message::Binary(frame.freeze())).await;
    }

    loop {
        tokio::select! {
            biased;
            maybe_out = rx.recv() => {
                match maybe_out {
                    Some(pkt) => {
                        if socket.send(Message::Binary(pkt)).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            maybe_in = socket.recv() => {
                match maybe_in {
                    Some(Ok(Message::Binary(data))) => {
                        if data.is_empty() {
                            continue;
                        }
                        match data[0] {
                            OP_DATA => {
                                if data.len() > 1 {
                                    sess.write_stdin(Bytes::copy_from_slice(&data[1..])).await;
                                }
                            }
                            OP_RESIZE if data.len() >= 5 => {
                                let rows = u16::from_be_bytes([data[1], data[2]]);
                                let cols = u16::from_be_bytes([data[3], data[4]]);
                                sess.resize(rows, cols);
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Ping(p))) => {
                        let _ = socket.send(Message::Pong(p)).await;
                    }
                    Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                    _ => {}
                }
            }
        }
    }

    sess.unsubscribe(client_id);
}

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("JLAB_PTY_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let token = std::env::var("JLAB_PTY_TOKEN").unwrap_or_default();

    let state = AppState {
        token: Arc::new(token),
        sessions: Arc::new(RwLock::new(HashMap::new())),
        next_id: Arc::new(std::sync::atomic::AtomicU64::new(1)),
    };

    let app = Router::new()
        .route("/sessions", get(list_sessions).post(create_session))
        .route("/sessions/{id}", delete(delete_session))
        .route("/sessions/{id}/history", get(get_history))
        .route("/ws/{id}", get(ws_upgrade))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth_middleware,
        ))
        .with_state(state.clone());

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("failed to bind jupyterlab-pty-rs listener");
    let bound_port = listener.local_addr().unwrap().port();

    // Parent-death watchdog: terminate all PTY process groups when piped stdin hits EOF.
    let watchdog_sessions = Arc::clone(&state.sessions);
    if std::env::var("JLAB_PTY_WATCH_STDIN").as_deref() == Ok("1") {
        tokio::spawn(async move {
            let mut stdin = tokio::io::stdin();
            let mut buf = [0u8; 64];
            loop {
                match stdin.read(&mut buf).await {
                    Ok(0) | Err(_) => {
                        let all: Vec<Arc<PtySession>> = watchdog_sessions
                            .read()
                            .unwrap()
                            .values()
                            .cloned()
                            .collect();
                        for s in all {
                            s.terminate();
                        }
                        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                        std::process::exit(0);
                    }
                    Ok(_) => {}
                }
            }
        });
    }

    // Print JSON handshake so JupyterLab learns our ephemeral port immediately.
    let handshake = serde_json::json!({
        "port": bound_port,
        "pid": std::process::id(),
    });
    println!("{handshake}");
    let _ = std::io::stdout().flush();

    axum::serve(listener, app)
        .await
        .expect("jupyterlab-pty-rs server error");
}
