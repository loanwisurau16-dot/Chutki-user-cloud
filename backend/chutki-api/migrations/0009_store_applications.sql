-- Additive Store Partner application queue. Existing production data is untouched.
CREATE TABLE IF NOT EXISTS store_applications (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL COLLATE NOCASE, phone TEXT NOT NULL,
 cuisine TEXT NOT NULL DEFAULT '', address TEXT NOT NULL, upi_id TEXT NOT NULL DEFAULT '',
 latitude REAL NOT NULL, longitude REAL NOT NULL, password_hash TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING','APPROVED','REJECTED')),
 reviewed_by TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_applications_pending_email ON store_applications(email) WHERE status='PENDING';
CREATE INDEX IF NOT EXISTS idx_store_applications_status_created ON store_applications(status,created_at);
