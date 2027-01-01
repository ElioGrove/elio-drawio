CREATE INDEX IF NOT EXISTS drawio_password_sessions_expires ON drawio_password_sessions(expires);
CREATE INDEX IF NOT EXISTS drawio_password_attempts_window ON drawio_password_attempts(window);
