package database

// pushStatements adds notifications for devices where Raven is closed. A subscription
// belongs to one sign-in and goes with it. The server's own key signs what it sends; it is
// made on first use and opens nothing by itself.
func pushStatements() []string {
	return []string{
		`CREATE TABLE IF NOT EXISTS push_server_key (
			id INTEGER PRIMARY KEY CHECK (id = 1),
			private_key TEXT NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE TABLE IF NOT EXISTS push_subscriptions (
			session_id TEXT PRIMARY KEY REFERENCES auth_sessions(id) ON DELETE CASCADE,
			user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			endpoint TEXT NOT NULL UNIQUE,
			p256dh TEXT NOT NULL,
			auth TEXT NOT NULL,
			knocks BOOLEAN NOT NULL,
			messages BOOLEAN NOT NULL,
			message_text BOOLEAN NOT NULL,
			events BOOLEAN NOT NULL,
			created_at TEXT NOT NULL
		)`,
		`CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id)`,
	}
}
