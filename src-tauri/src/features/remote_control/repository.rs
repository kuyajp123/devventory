use super::protocol::PhoneKey;
use sqlx::{FromRow, SqlitePool};
use uuid::Uuid;

#[derive(Debug, Clone, FromRow)]
pub(crate) struct PairedPhone {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) public_key: String,
    pub(crate) paired_at: i64,
}
#[derive(Debug, Clone)]
pub(crate) struct RemoteControlRepository {
    pool: SqlitePool,
}
impl RemoteControlRepository {
    pub(crate) fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }
    pub(crate) async fn phones(
        &self,
        workspace_id: Uuid,
        device_id: Uuid,
    ) -> Result<Vec<PairedPhone>, sqlx::Error> {
        sqlx::query_as("SELECT id,name,public_key,paired_at FROM remote_control_phones WHERE workspace_id=? AND device_id=? AND removed=0 ORDER BY paired_at,id")
            .bind(workspace_id.to_string())
            .bind(device_id.to_string())
            .fetch_all(&self.pool)
            .await
    }
    pub(crate) async fn phone(
        &self,
        workspace_id: Uuid,
        device_id: Uuid,
        id: Uuid,
    ) -> Result<Option<PairedPhone>, sqlx::Error> {
        sqlx::query_as("SELECT id,name,public_key,paired_at FROM remote_control_phones WHERE workspace_id=? AND device_id=? AND id=? AND removed=0")
            .bind(workspace_id.to_string())
            .bind(device_id.to_string())
            .bind(id.to_string())
            .fetch_optional(&self.pool)
            .await
    }
    pub(crate) async fn save_phone(
        &self,
        workspace_id: Uuid,
        device_id: Uuid,
        phone: &PhoneKey,
    ) -> Result<(), sqlx::Error> {
        sqlx::query("INSERT INTO remote_control_phones(id,workspace_id,device_id,name,public_key) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,device_id=excluded.device_id,name=excluded.name,public_key=excluded.public_key,paired_at=excluded.paired_at,removed=0")
            .bind(phone.phone_id.to_string())
            .bind(workspace_id.to_string())
            .bind(device_id.to_string())
            .bind(&phone.phone_name)
            .bind(&phone.public_key)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
    pub(crate) async fn remove_phone(&self, id: Uuid) -> Result<(), sqlx::Error> {
        sqlx::query("UPDATE remote_control_phones SET removed=1 WHERE id=?")
            .bind(id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(())
    }
    pub(crate) async fn removed_phones(
        &self,
        workspace_id: Uuid,
        device_id: Uuid,
    ) -> Result<Vec<String>, sqlx::Error> {
        sqlx::query_scalar("SELECT id FROM remote_control_phones WHERE workspace_id=? AND device_id=? AND removed=1")
            .bind(workspace_id.to_string())
            .bind(device_id.to_string())
            .fetch_all(&self.pool)
            .await
    }
    pub(crate) async fn forget_removed_phone(&self, id: &str) -> Result<(), sqlx::Error> {
        sqlx::query("DELETE FROM remote_control_phones WHERE id=? AND removed=1")
            .bind(id)
            .execute(&self.pool)
            .await?;
        Ok(())
    }
    /// Returns false when the request was used before.
    pub(crate) async fn use_request(&self, id: Uuid) -> Result<bool, sqlx::Error> {
        let result = sqlx::query("INSERT OR IGNORE INTO remote_control_requests(id) VALUES (?)")
            .bind(id.to_string())
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() == 1)
    }
}
