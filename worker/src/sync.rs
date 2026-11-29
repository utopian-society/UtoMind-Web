use std::collections::HashSet;

use serde::Deserialize;
use utomind_worker_core::{WorkspaceChange, auth};
use worker::{
    Date, DateInit, DurableObject, Env, Headers, Method, Request, RequestInit, Response, Result,
    ScheduledTime, State, WebSocket, WebSocketIncomingMessage, WebSocketPair, durable_object,
    wasm_bindgen,
};

pub const PATH: &str = "/api/workspace/sync";
const SESSION_ENDED: u16 = 4001;
const SESSION_HEADER: &str = "X-UtoMind-Sync-Session";
const EXPIRY_HEADER: &str = "X-UtoMind-Sync-Expires";

pub async fn connect(request: &Request, env: &Env, now: u64) -> Result<Response> {
    if !auth::same_origin(request)? {
        return empty(403);
    }
    let session = match auth::authenticate_owner(request, env, now).await {
        Ok(Some(session)) => session,
        Ok(None) => return empty(401),
        Err(_) => return empty(503),
    };
    if request.method() != Method::Get
        || !request
            .headers()
            .get("Upgrade")?
            .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
    {
        return empty(426);
    }

    // Start a new internal request. The cookie, Origin and any client-supplied headers stay here.
    let headers = Headers::new();
    headers.set("Upgrade", "websocket")?;
    headers.set(SESSION_HEADER, &session.id)?;
    headers.set(EXPIRY_HEADER, &session.expires_at.to_string())?;
    let request = Request::new_with_init(
        "https://sync.internal/subscribe",
        RequestInit::new().with_headers(headers),
    )?;
    match dispatch(env, request).await {
        Ok(response) => Ok(response),
        Err(_) => empty(503),
    }
}

pub async fn notify(env: &Env, change: WorkspaceChange) -> Result<()> {
    let request = Request::new_with_init(
        "https://sync.internal/change",
        RequestInit::new()
            .with_method(Method::Post)
            .with_body(Some(serde_json::to_string(&change)?.into())),
    )?;
    dispatch(env, request).await?;
    Ok(())
}

pub async fn revoke(env: &Env, session: auth::OwnerSession) -> Result<()> {
    let headers = Headers::new();
    headers.set(SESSION_HEADER, &session.id)?;
    let request = Request::new_with_init(
        "https://sync.internal/revoke",
        RequestInit::new()
            .with_method(Method::Post)
            .with_headers(headers),
    )?;
    dispatch(env, request).await?;
    Ok(())
}

async fn dispatch(env: &Env, request: Request) -> Result<Response> {
    env.durable_object("WORKSPACE_SYNC")?
        .get_by_name("owner")?
        .fetch_with_request(request)
        .await
}

fn empty(status: u16) -> Result<Response> {
    let mut response = Response::empty()?.with_status(status);
    response.headers_mut().set("Cache-Control", "no-store")?;
    Ok(response)
}

fn close_session(socket: &WebSocket) {
    let _ = socket.close(Some(SESSION_ENDED), Some("Session ended"));
}

#[derive(Deserialize)]
struct ActiveSession {
    id: String,
}

#[durable_object]
pub struct WorkspaceSync {
    state: State,
    env: Env,
}

impl WorkspaceSync {
    async fn active_sessions(&self, ids: &HashSet<&str>) -> Result<HashSet<String>> {
        let ids = serde_json::to_string(ids)?;
        let now = Date::now().as_millis();
        let result = self
            .env
            .d1("DB")?
            .prepare(
                "SELECT id FROM owner_sessions WHERE id IN (SELECT value FROM json_each(?1))
             AND revoked_at IS NULL AND expires_at > ?2",
            )
            .bind(&[ids.into(), (now as f64).into()])?
            .all()
            .await?;
        Ok(result
            .results::<ActiveSession>()?
            .into_iter()
            .map(|session| session.id)
            .collect())
    }

    fn live_sockets(&self) -> Vec<(WebSocket, auth::OwnerSession)> {
        let now = Date::now().as_millis();
        self.state
            .get_websockets()
            .into_iter()
            .filter_map(|socket| {
                if let Ok(Some(session)) = socket.deserialize_attachment::<auth::OwnerSession>()
                    && session.expires_at > now
                {
                    return Some((socket, session));
                }
                close_session(&socket);
                None
            })
            .collect()
    }

    async fn subscribe(&self, request: &Request) -> Result<Response> {
        let Some(id) = request.headers().get(SESSION_HEADER)? else {
            return empty(401);
        };
        let Some(expires_at) = request
            .headers()
            .get(EXPIRY_HEADER)?
            .and_then(|value| value.parse::<u64>().ok())
        else {
            return empty(401);
        };
        let session = auth::OwnerSession { id, expires_at };
        let pair = WebSocketPair::new()?;
        self.state.accept_web_socket(&pair.server);
        if pair.server.serialize_attachment(&session).is_err() {
            close_session(&pair.server);
            return empty(503);
        }

        // Register before the D1 recheck so a concurrent logout can always find this socket.
        match self
            .active_sessions(&HashSet::from([session.id.as_str()]))
            .await
        {
            Ok(ids) if ids.contains(&session.id) => (),
            result => {
                close_session(&pair.server);
                return empty(if result.is_ok() { 401 } else { 503 });
            }
        }
        if self.ensure_expiry_alarm(expires_at).await.is_err() {
            close_session(&pair.server);
            return empty(503);
        }
        Response::from_websocket(pair.client)
    }

    async fn ensure_expiry_alarm(&self, expires_at: u64) -> Result<()> {
        let storage = self.state.storage();
        if storage
            .get_alarm()
            .await?
            .is_none_or(|alarm| alarm as u64 > expires_at)
        {
            storage.set_alarm(expiry_alarm(expires_at)).await?;
        }
        Ok(())
    }

    async fn broadcast(&self, change: WorkspaceChange) -> Result<()> {
        let sockets = self.live_sockets();
        if sockets.is_empty() {
            return Ok(());
        }
        // D1 is also the backstop if the logout callback could not reach this object.
        let ids = sockets
            .iter()
            .map(|(_, session)| session.id.as_str())
            .collect();
        let active = self.active_sessions(&ids).await?;
        let message = serde_json::to_string(&change)?;
        let now = Date::now().as_millis();
        for (socket, session) in sockets {
            if session.expires_at <= now || !active.contains(&session.id) {
                close_session(&socket);
            } else {
                let _ = socket.send_with_str(&message);
            }
        }
        Ok(())
    }
}

fn expiry_alarm(expires_at: u64) -> ScheduledTime {
    ScheduledTime::new(Date::new(DateInit::Millis(expires_at)).into())
}

impl DurableObject for WorkspaceSync {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut request: Request) -> Result<Response> {
        match (request.method(), request.path().as_str()) {
            (Method::Get, "/subscribe") => return self.subscribe(&request).await,
            (Method::Post, "/change") => self.broadcast(request.json().await?).await?,
            (Method::Post, "/revoke") => {
                let Some(id) = request.headers().get(SESSION_HEADER)? else {
                    return empty(400);
                };
                for (socket, session) in self.live_sockets() {
                    if session.id == id {
                        close_session(&socket);
                    }
                }
            }
            _ => return empty(404),
        }
        empty(204)
    }

    async fn alarm(&self) -> Result<Response> {
        let next_expiry = self
            .live_sockets()
            .into_iter()
            .map(|(_, session)| session.expires_at)
            .min();
        if let Some(expires_at) = next_expiry {
            self.state
                .storage()
                .set_alarm(expiry_alarm(expires_at))
                .await?;
        }
        empty(204)
    }

    async fn websocket_message(
        &self,
        socket: WebSocket,
        _: WebSocketIncomingMessage,
    ) -> Result<()> {
        // This socket only delivers committed invalidations. The browser never sends an edit here.
        let _ = socket.close(Some(1008), Some("Read-only socket"));
        Ok(())
    }

    async fn websocket_close(&self, _: WebSocket, _: usize, _: String, _: bool) -> Result<()> {
        Ok(())
    }

    async fn websocket_error(&self, socket: WebSocket, _: worker::Error) -> Result<()> {
        let _ = socket.close(Some(1011), Some("Connection ended"));
        Ok(())
    }
}
