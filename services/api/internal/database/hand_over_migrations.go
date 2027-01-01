package database

// handOverStatements adds files that pass through the server without being stored. Such a
// file is a chat attachment of kind "file" and source "handover". It has no variants and
// no object key: this row says how it is cut up and whether it can still be had, and its
// bytes are never written anywhere. docs/chat.md explains the model.
//
// The SQL text is part of the migration's checksum and must not change.
func handOverStatements() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS chat_hand_overs (
 attachment_id TEXT PRIMARY KEY REFERENCES chat_attachments(id) ON DELETE CASCADE,
 uploader_id TEXT NOT NULL,
 chunk_bytes BIGINT NOT NULL,
 state TEXT NOT NULL,
 created_at TEXT NOT NULL, active_at TEXT NOT NULL
 )`,
		`CREATE INDEX IF NOT EXISTS idx_chat_hand_overs_state ON chat_hand_overs(state, active_at)`,
		`CREATE INDEX IF NOT EXISTS idx_chat_hand_overs_uploader ON chat_hand_overs(uploader_id, state)`,
	}
}
