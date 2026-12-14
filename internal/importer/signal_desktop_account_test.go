package importer

import (
	"path/filepath"
	"strconv"
	"testing"

	"github.com/maxghenis/openmessage/internal/db"
)

// A sent message stored for one Signal account keeps its own text and ID when
// a later import from another account's Signal Desktop has an outgoing
// message in the same conversation at the same sent time. The same account,
// or an unknown one, still merges into the stored row as before.
func TestSignalDesktopImportAdoptsASentMessageOnlyFromTheSameAccount(t *testing.T) {
	canonID := "signal:" + strconv.FormatInt(desktopReactionSentAt, 10)
	for _, tc := range []struct {
		name         string
		storedSender string
		myAddress    string
		wantAdopted  bool
	}{
		{name: "another account", storedSender: "+15550002222", myAddress: desktopReactionAccount, wantAdopted: false},
		{name: "same account, other formatting", storedSender: "+1 (555) 000-1111", myAddress: desktopReactionAccount, wantAdopted: true},
		{name: "unknown importing account", storedSender: "+15550002222", myAddress: "", wantAdopted: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store, err := db.New(filepath.Join(t.TempDir(), "messages.db"))
			if err != nil {
				t.Fatalf("db.New: %v", err)
			}
			defer store.Close()
			if err := store.UpsertMessage(&db.Message{
				MessageID: canonID, ConversationID: desktopReactionConversation,
				SenderName: "Me", SenderNumber: tc.storedSender, Body: "stored send",
				TimestampMS: desktopReactionSentAt, Status: "sent", IsFromMe: true,
				SourcePlatform: "signal", SourceID: strconv.FormatInt(desktopReactionSentAt, 10),
			}); err != nil {
				t.Fatalf("seed the stored send: %v", err)
			}
			supportDir := stubSignalDesktopExport(t, signalDesktopExport{
				Conversations: []signalDesktopConversationRow{{
					ID: "priv-peer", Type: "private", ProfileFullName: "Peer", E164: desktopReactionPeer, ActiveAt: desktopReactionReceivedAt,
				}},
				Messages: []signalDesktopMessageRow{{
					ID: "outgoing", ConversationID: "priv-peer", Type: "outgoing", Body: "desktop body",
					SentAt: desktopReactionSentAt, ReceivedAt: desktopReactionSentAt,
				}},
			})
			result, err := (&SignalDesktop{
				SupportDir: supportDir, MyName: "Me", MyAddress: tc.myAddress, SinceMS: -1,
			}).ImportFromDB(store)
			if err != nil || len(result.Errors) != 0 {
				t.Fatalf("ImportFromDB = %+v, %v", result, err)
			}

			stored, err := store.GetMessageByID(canonID)
			if err != nil || stored == nil {
				t.Fatalf("GetMessageByID(%q) = %v, %v", canonID, stored, err)
			}
			rows, err := store.GetMessagesByConversationAtTimestamp(desktopReactionConversation, desktopReactionSentAt, 10)
			if err != nil {
				t.Fatalf("GetMessagesByConversationAtTimestamp(): %v", err)
			}
			if tc.wantAdopted {
				if stored.Body != "desktop body" || len(rows) != 1 {
					t.Fatalf("stored = %q, %d rows at the sent time; want the Desktop body merged into %s alone", stored.Body, len(rows), canonID)
				}
				return
			}
			if stored.Body != "stored send" || stored.SenderNumber != tc.storedSender {
				t.Fatalf("stored = %q from %q; want the other account's send left as it was", stored.Body, stored.SenderNumber)
			}
			if len(rows) != 2 {
				t.Fatalf("%d rows at the sent time; want the stored send and the Desktop message as separate rows", len(rows))
			}
			for _, row := range rows {
				if row.MessageID != canonID && row.Body != "desktop body" {
					t.Fatalf("unexpected row %s with body %q", row.MessageID, row.Body)
				}
			}
		})
	}
}
