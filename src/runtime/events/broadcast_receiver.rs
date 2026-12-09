use serde::Deserialize;
use serde_json::json;
use worker::{
    DurableObject, Env, Error, Method, Request, Response, Result, State, WebSocket,
    WebSocketIncomingMessage, WebSocketPair, console_error, durable_object, web_sys,
};

#[derive(Deserialize)]
struct BroadcastRecipients {
    except: Option<String>,
}

#[durable_object(websocket)]
pub struct LaravelBroadcastChannel {
    state: State,
    presence_event: Option<String>,
}

impl LaravelBroadcastChannel {
    fn open_sockets(&self) -> impl Iterator<Item = WebSocket> {
        self.state
            .get_websockets()
            .into_iter()
            .filter(|ws| ws.as_ref().ready_state() == web_sys::WebSocket::OPEN)
    }

    fn presence(&self, leaving: Option<&WebSocket>) {
        let Some(event) = &self.presence_event else {
            return;
        };
        let sockets: Vec<_> = self
            .open_sockets()
            .filter(|ws| Some(ws) != leaving)
            .collect();
        let frame = json!({"event": event, "payload": {"count": sockets.len()}}).to_string();
        for socket in sockets {
            // A peer may disconnect during fan-out.
            let _ = socket.send_with_str(&frame);
        }
    }
}

impl DurableObject for LaravelBroadcastChannel {
    fn new(state: State, env: Env) -> Self {
        Self {
            state,
            presence_event: env
                .var("BROADCAST_PRESENCE_EVENT")
                .ok()
                .map(|event| event.to_string()),
        }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        if req.method() == Method::Post && req.path() == "/broadcast" {
            let frame = req.text().await?;
            let recipients: BroadcastRecipients = serde_json::from_str(&frame)?;
            for socket in self.open_sockets() {
                if recipients.except.is_some()
                    && socket.deserialize_attachment::<String>()? == recipients.except
                {
                    continue;
                }
                let _ = socket.send_with_str(&frame);
            }
            return Ok(Response::empty()?.with_status(204));
        }
        if req.method() != Method::Get
            || !req
                .headers()
                .get("Upgrade")?
                .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
        {
            return Response::error("Expected WebSocket", 426);
        }
        let pair = WebSocketPair::new()?;
        self.state.accept_web_socket(&pair.server);
        if let Some(id) = req.headers().get(crate::websocket::SOCKET_ID)? {
            pair.server.serialize_attachment(id)?;
        }
        self.presence(None);
        Response::from_websocket(pair.client)
    }

    async fn websocket_message(&self, _: WebSocket, _: WebSocketIncomingMessage) -> Result<()> {
        Ok(())
    }

    async fn websocket_close(
        &self,
        socket: WebSocket,
        code: usize,
        reason: String,
        _: bool,
    ) -> Result<()> {
        if socket.as_ref().ready_state() == web_sys::WebSocket::CLOSING && code != 1006 {
            if (1000..5000).contains(&code) && !matches!(code, 1004 | 1005 | 1015) {
                socket.close(Some(code as u16), Some(reason))?;
            } else {
                socket.close(None, None::<&str>)?;
            }
        }
        self.presence(Some(&socket));
        Ok(())
    }

    async fn websocket_error(&self, _: WebSocket, error: Error) -> Result<()> {
        console_error!("WebSocket error: {}", error);
        Ok(())
    }
}
