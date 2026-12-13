-- Durable first-seen timestamps for inbox payloads so windowed reads (such as
-- the 42-day SMS-path check) can recognize delayed duplicate snapshots whose
-- original arrived before the window cutoff while keeping separate live rows
-- for ordered projection.
CREATE TABLE inbox_first_seen (
    account_id       TEXT NOT NULL,
    codec            TEXT NOT NULL CHECK (trim(codec) <> ''),
    codec_version    INTEGER NOT NULL CHECK (codec_version >= 0),
    payload          BLOB NOT NULL,
    first_seen_at_ms INTEGER NOT NULL CHECK (first_seen_at_ms > 0),
    PRIMARY KEY (account_id, codec, codec_version, payload),
    FOREIGN KEY (account_id)
        REFERENCES accounts(account_id) ON DELETE CASCADE
) STRICT;

INSERT INTO inbox_first_seen (
    account_id,
    codec,
    codec_version,
    payload,
    first_seen_at_ms
)
SELECT
    account_id,
    codec,
    codec_version,
    payload,
    MIN(received_at_ms)
FROM inbox
WHERE codec = 'google.protobuf'
GROUP BY account_id, codec, codec_version, payload;

CREATE TRIGGER inbox_first_seen_ai
AFTER INSERT ON inbox
WHEN NEW.codec = 'google.protobuf'
BEGIN
    INSERT INTO inbox_first_seen (
        account_id,
        codec,
        codec_version,
        payload,
        first_seen_at_ms
    ) VALUES (
        NEW.account_id,
        NEW.codec,
        NEW.codec_version,
        NEW.payload,
        NEW.received_at_ms
    )
    ON CONFLICT(account_id, codec, codec_version, payload) DO UPDATE SET
        first_seen_at_ms = MIN(inbox_first_seen.first_seen_at_ms, excluded.first_seen_at_ms);
END;
