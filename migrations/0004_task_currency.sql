-- Each task bills in its own currency (the rate is in this currency).
ALTER TABLE tasks ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD';
