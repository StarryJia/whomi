import type { Database } from 'better-sqlite3'

export function clearUnreferencedAccounts(db: Database) {
  // 导出账号可以不发言。保留其他会话的成员、来源账号和用户确认的别名映射。
  db.exec(`DELETE FROM accounts
    WHERE NOT EXISTS (SELECT 1 FROM memberships WHERE account_id=accounts.id)
      AND NOT EXISTS (SELECT 1 FROM account_aliases WHERE account_id=accounts.id)
      AND NOT EXISTS (SELECT 1 FROM source_conversations
        WHERE platform=accounts.platform AND owner_key=accounts.stable_account_key)`)
}

export function clearLegacyImportData(db: Database) {
  db.exec(`UPDATE import_jobs SET metadata=json_remove(metadata,'$.discovery','$.candidates')
    WHERE phase IN ('completed','partially_completed','failed','cancelled')
      AND (json_type(metadata,'$.discovery') IS NOT NULL OR json_type(metadata,'$.candidates') IS NOT NULL)`)
  clearUnreferencedAccounts(db)
}
