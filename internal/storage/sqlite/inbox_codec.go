package sqlite

import (
	"context"
	"database/sql"
	"fmt"
)

// InboxRecordWithFirstSeen pairs an inbox row with the earliest timestamp at
// which its exact payload was first observed for that account and codec.
type InboxRecordWithFirstSeen struct {
	InboxRecord
	FirstSeenAtMS int64
}

// ListInboxByCodecSince returns every frame of codec received at or after
// sinceMS, processed or not, in receipt order. Projection only stamps
// processed_at_ms and never deletes a payload, so the inbox is the durable
// record of what each transport delivered, including details the projected
// tables drop, such as whether a Google message travelled as SMS or RCS.
func (s *Store) ListInboxByCodecSince(
	ctx context.Context,
	codec string,
	sinceMS int64,
) ([]InboxRecord, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT `+inboxColumns+`
		FROM inbox
		WHERE codec = ? AND received_at_ms >= ?
		ORDER BY received_at_ms, inbox_id
	`, codec, sinceMS)
	if err != nil {
		return nil, fmt.Errorf("list %s inbox records since %d: %w", codec, sinceMS, err)
	}
	records, err := collectRows(rows, scanInboxRecord)
	if err != nil {
		return nil, fmt.Errorf("list %s inbox records since %d: %w", codec, sinceMS, err)
	}
	return records, nil
}

// ListInboxByCodecWithFirstSeenSince returns every frame of codec received at
// or after sinceMS together with the durable first-seen timestamp for its
// payload, so windowed callers can drop delayed duplicates whose original
// arrived before sinceMS.
func (s *Store) ListInboxByCodecWithFirstSeenSince(
	ctx context.Context,
	codec string,
	sinceMS int64,
) ([]InboxRecordWithFirstSeen, error) {
	rows, err := s.db.QueryContext(ctx, `
		SELECT
			i.inbox_id,
			i.account_id,
			i.generation,
			i.dedupe_key,
			i.codec,
			i.codec_version,
			i.received_at_ms,
			i.payload,
			i.processed_at_ms,
			COALESCE(fs.first_seen_at_ms, i.received_at_ms) AS first_seen_at_ms
		FROM inbox AS i
		LEFT JOIN inbox_first_seen AS fs
		  ON fs.account_id = i.account_id
		 AND fs.codec = i.codec
		 AND fs.codec_version = i.codec_version
		 AND fs.payload = i.payload
		WHERE i.codec = ? AND i.received_at_ms >= ?
		ORDER BY i.received_at_ms, i.inbox_id
	`, codec, sinceMS)
	if err != nil {
		return nil, fmt.Errorf("list %s inbox records with first-seen since %d: %w", codec, sinceMS, err)
	}
	records, err := collectRows(rows, scanInboxRecordWithFirstSeen)
	if err != nil {
		return nil, fmt.Errorf("list %s inbox records with first-seen since %d: %w", codec, sinceMS, err)
	}
	return records, nil
}

func scanInboxRecordWithFirstSeen(rows rowScanner) (InboxRecordWithFirstSeen, error) {
	var record InboxRecordWithFirstSeen
	var processedAtMS sql.NullInt64
	if err := rows.Scan(
		&record.InboxID,
		&record.AccountID,
		&record.Generation,
		&record.DedupeKey,
		&record.Codec,
		&record.CodecVersion,
		&record.ReceivedAtMS,
		&record.Payload,
		&processedAtMS,
		&record.FirstSeenAtMS,
	); err != nil {
		return InboxRecordWithFirstSeen{}, err
	}
	if processedAtMS.Valid {
		record.ProcessedAtMS = &processedAtMS.Int64
	}
	return record, nil
}
