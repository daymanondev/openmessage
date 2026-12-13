package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
	"slices"
	"testing"
)

const inboxFirstSeenChecksum = "8ca1e07db055bfc255e7cc8c277b9196603cd19ad41f485082bf10c4ec2f405a"

func inboxFirstSeenMigration(t *testing.T) int {
	t.Helper()
	for i, migration := range embeddedMigrations {
		if migration.name == "inbox_first_seen" {
			return i
		}
	}
	t.Fatal("embedded migrations have no inbox_first_seen")
	return -1
}

// TestInboxFirstSeenMigrationAppliesToBlankAndExistingDatabase verifies
// migration 0014 creates inbox_first_seen, backfills pre-existing
// google.protobuf payloads with their earliest receipt timestamp, and tracks
// new inserts via its AFTER INSERT trigger while keeping separate inbox rows.
func TestInboxFirstSeenMigrationAppliesToBlankAndExistingDatabase(t *testing.T) {
	position := inboxFirstSeenMigration(t)
	if got := embeddedMigrations[position].checksumSHA256; got != inboxFirstSeenChecksum {
		t.Fatalf("inbox_first_seen checksum = %s, want pinned %s", got, inboxFirstSeenChecksum)
	}

	t.Run("blank", func(t *testing.T) {
		store := openRepositoryTestStore(t)
		assertInboxFirstSeenSchema(t, store.db, position)
	})

	t.Run("existing store with pre-migration google frames", func(t *testing.T) {
		ctx := context.Background()
		path := filepath.Join(t.TempDir(), "store.sqlite3")
		database, err := sql.Open("sqlite", storeDSN(path))
		if err != nil {
			t.Fatalf("sql.Open(): %v", err)
		}
		if err := enableWAL(ctx, database); err != nil {
			_ = database.Close()
			t.Fatalf("enableWAL(): %v", err)
		}
		if err := runMigrations(ctx, database, embeddedMigrations[:position]); err != nil {
			_ = database.Close()
			t.Fatalf("runMigrations(before 0014): %v", err)
		}
		seedMessageAccount(t, &Store{db: database}, "google-primary", "google_messages")
		mustExec(t, database, `
			INSERT INTO inbox (
				inbox_id, account_id, generation, dedupe_key, codec, codec_version, received_at_ms, payload
			) VALUES
				('old-1', 'google-primary', 1, 'conv:1', 'google.protobuf', 1, 1000, X'7B2276223A317D'),
				('old-2', 'google-primary', 1, '', 'google.protobuf', 1, 5000, X'7B2276223A317D'),
				('other-codec', 'google-primary', 1, 'sig:1', 'signal.jsonrpc', 1, 2000, X'616263')
		`)
		ledgerBefore := readLedgerRows(t, database)
		if err := database.Close(); err != nil {
			t.Fatalf("close pre-migration database: %v", err)
		}

		store, err := Open(path)
		if err != nil {
			t.Fatalf("Open(): %v", err)
		}
		t.Cleanup(func() {
			if err := store.Close(); err != nil {
				t.Errorf("Close(): %v", err)
			}
		})
		ledgerAfter := readLedgerRows(t, store.db)
		if len(ledgerAfter) != len(embeddedMigrations) {
			t.Fatalf("migrated ledger rows = %d, want %d", len(ledgerAfter), len(embeddedMigrations))
		}
		if !slices.Equal(ledgerAfter[:position], ledgerBefore) {
			t.Fatalf("earlier ledger rows changed")
		}
		assertInboxFirstSeenSchema(t, store.db, position)

		// Append a delayed duplicate after upgrade with an empty dedupe key.
		clock := newMessageTestClock(9000)
		repo, err := NewMessageRepository(store, clock.Now)
		if err != nil {
			t.Fatalf("NewMessageRepository(): %v", err)
		}
		if _, err := repo.AppendInbox(ctx, InboxRecord{
			InboxID:      "new-dup",
			AccountID:    "google-primary",
			Generation:   2,
			Codec:        "google.protobuf",
			CodecVersion: 1,
			Payload:      []byte(`{"v":1}`),
		}); err != nil {
			t.Fatalf("AppendInbox(new-dup): %v", err)
		}

		records, err := store.ListInboxByCodecWithFirstSeenSince(ctx, "google.protobuf", 4000)
		if err != nil {
			t.Fatalf("ListInboxByCodecWithFirstSeenSince(): %v", err)
		}
		if len(records) != 2 {
			t.Fatalf("in-window records = %d, want 2 separate live rows (old-2 and new-dup)", len(records))
		}
		for _, rec := range records {
			if rec.FirstSeenAtMS != 1000 {
				t.Fatalf("record %s FirstSeenAtMS = %d, want backfilled earliest 1000", rec.InboxID, rec.FirstSeenAtMS)
			}
		}
	})
}

func assertInboxFirstSeenSchema(t *testing.T, db *sql.DB, position int) {
	t.Helper()
	assertPragmaInt(t, db, "user_version", len(embeddedMigrations))
	ledger := readLedgerRow(t, db, position+1)
	if ledger.name != "inbox_first_seen" {
		t.Fatalf("migration %04d name = %q, want inbox_first_seen", position+1, ledger.name)
	}
	if ledger.checksum != inboxFirstSeenChecksum {
		t.Fatalf("migration %04d checksum = %q, want %q", position+1, ledger.checksum, inboxFirstSeenChecksum)
	}
	var strict int
	if err := db.QueryRow(`
		SELECT strict
		FROM pragma_table_list
		WHERE schema = 'main' AND name = 'inbox_first_seen'
	`).Scan(&strict); err != nil {
		t.Fatalf("read inbox_first_seen STRICT flag: %v", err)
	}
	if strict != 1 {
		t.Fatalf("inbox_first_seen strict = %d, want 1", strict)
	}
	var triggerName string
	if err := db.QueryRow(`
		SELECT name
		FROM sqlite_schema
		WHERE type = 'trigger' AND name = 'inbox_first_seen_ai'
	`).Scan(&triggerName); err != nil {
		t.Fatalf("read inbox_first_seen_ai trigger: %v", err)
	}
}
