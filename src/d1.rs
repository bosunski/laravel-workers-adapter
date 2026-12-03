use std::time::Duration;

use laravel::{
    Error, Result,
    session::{Identity, SessionStore, Write},
};
use worker::{D1Database, send::SendFuture, wasm_bindgen::JsValue};

/// Laravel session payloads in a single D1 database. Apply the bundled migration before serving requests.
#[derive(Debug)]
pub struct D1SessionStore {
    database: D1Database,
}

impl D1SessionStore {
    pub fn new(database: D1Database) -> Self {
        Self { database }
    }
}

impl SessionStore for D1SessionStore {
    async fn read(&self, id: &str, lifetime: Duration) -> Result<Option<String>> {
        SendFuture::new(async {
            self.database
                .prepare(
                    "SELECT payload FROM laravel_worker_sessions
                     WHERE id = ?1
                       AND last_activity > CAST(unixepoch('subsec') * 1000 AS INTEGER) - CAST(?2 AS INTEGER)",
                )
                .bind(&[JsValue::from(id), milliseconds(lifetime)])?
                .first(Some("payload"))
                .await
        })
        .await
        .map_err(database_error)
    }

    async fn write(
        &self,
        id: &str,
        payload: String,
        lifetime: Duration,
        identity: &Identity,
        write: Write,
    ) -> Result<()> {
        let user_id = identity.user_id().map(serde_json::Value::to_string);
        SendFuture::new(async {
            let values = [
                JsValue::from(id),
                JsValue::from_str(&payload),
                user_id.as_deref().map_or(JsValue::NULL, JsValue::from_str),
            ];
            let update = match write {
                Write::New => self
                    .database
                    .prepare(
                        "INSERT INTO laravel_worker_sessions (id, payload, user_id, last_activity)
                         VALUES (?1, ?2, ?3, CAST(unixepoch('subsec') * 1000 AS INTEGER))
                         ON CONFLICT(id) DO UPDATE SET
                             payload = excluded.payload,
                             user_id = excluded.user_id,
                             last_activity = excluded.last_activity",
                    )
                    .bind(&values)?,
                Write::Existing => {
                    let [id, payload, user_id] = values;
                    self.database
                        .prepare(
                            "UPDATE laravel_worker_sessions
                             SET payload = ?2,
                                 user_id = ?3,
                                 last_activity = CAST(unixepoch('subsec') * 1000 AS INTEGER)
                             WHERE id = ?1
                               AND last_activity > CAST(unixepoch('subsec') * 1000 AS INTEGER) - CAST(?4 AS INTEGER)",
                        )
                        .bind(&[id, payload, user_id, milliseconds(lifetime)])?
                }
            };
            update.run().await?;
            Ok(())
        })
        .await
        .map_err(database_error)
    }

    async fn destroy(&self, id: &str) -> Result<()> {
        SendFuture::new(async {
            self.database
                .prepare("DELETE FROM laravel_worker_sessions WHERE id = ?1")
                .bind(&[JsValue::from(id)])?
                .run()
                .await?;
            Ok(())
        })
        .await
        .map_err(database_error)
    }

    async fn destroy_others(&self, user_id: &serde_json::Value, except: &str) -> Result<()> {
        SendFuture::new(async {
            self.database
                .prepare("DELETE FROM laravel_worker_sessions WHERE user_id = ?1 AND id != ?2")
                .bind(&[JsValue::from(user_id.to_string()), JsValue::from(except)])?
                .run()
                .await?;
            Ok(())
        })
        .await
        .map_err(database_error)
    }

    async fn collect_garbage(&self, lifetime: Duration) -> Result<()> {
        SendFuture::new(async {
            self.database
                .prepare(
                    "DELETE FROM laravel_worker_sessions
                     WHERE last_activity <= CAST(unixepoch('subsec') * 1000 AS INTEGER) - CAST(?1 AS INTEGER)",
                )
                .bind(&[milliseconds(lifetime)])?
                .run()
                .await?;
            Ok(())
        })
        .await
        .map_err(database_error)
    }
}

fn milliseconds(duration: Duration) -> JsValue {
    // Bind as decimal text so large supported durations do not pass through a JavaScript double.
    let milliseconds = duration.as_millis().min(i64::MAX as u128);
    JsValue::from(milliseconds.to_string())
}

fn database_error(error: worker::Error) -> Error {
    Error::msg(format!("D1 session storage failed: {error}"))
}
