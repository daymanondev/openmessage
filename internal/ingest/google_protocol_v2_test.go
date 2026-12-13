package ingest

import (
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"

	"github.com/maxghenis/openmessage/internal/storage/sqlite"
)

const (
	protocolSMS     = gmproto.ConversationType_SMS
	protocolRCS     = gmproto.ConversationType_RCS
	protocolUnknown = gmproto.ConversationType_UNKNOWN_CONVERSATION_TYPE
)

// protocolSnapshot is the phone's view of direct thread "200" with one peer.
func protocolSnapshot(kind gmproto.ConversationType, lastMessageMS int64, peer string) *gmproto.Conversation {
	conversation := hwtConversation("200", "Thread 200", false, peer)
	conversation.Type = kind
	conversation.LastMessageTimestamp = lastMessageMS * 1000
	return conversation
}

func assertThreadProtocol(t *testing.T, h *hwtHarness, step, wantProtocol string, wantTS int64) {
	t.Helper()
	h.pump(t)
	protocol, ts := sqlite.ParseConversationDisplayProtocol(h.conversation(t, "200").MetadataJSON)
	if protocol != wantProtocol || ts != wantTS {
		t.Fatalf("%s: protocol = (%q, %d), want (%q, %d)", step, protocol, ts, wantProtocol, wantTS)
	}
}

func TestGoogleLiveSnapshotSetsProtocolAndWinsTie(t *testing.T) {
	h := newHWTHarness(t, false)

	h.liveConversation(t, protocolSnapshot(protocolSMS, 5000, hwtKarl))
	assertThreadProtocol(t, h, "first live snapshot", "Text", 5000)

	h.liveConversation(t, protocolSnapshot(protocolRCS, 5000, hwtKarl))
	assertThreadProtocol(t, h, "switch at the same timestamp", "RCS", 5000)

	// Byte-identical to the first snapshot, so the inbox treats it as a replay.
	h.liveConversation(t, protocolSnapshot(protocolSMS, 5000, hwtKarl))
	assertThreadProtocol(t, h, "switch back at the same timestamp", "Text", 5000)

	h.liveConversation(t, protocolSnapshot(protocolRCS, 4000, hwtKarl))
	assertThreadProtocol(t, h, "older live snapshot", "Text", 5000)
}

func TestGoogleListingFillsBlankOrOlderProtocolAndLosesTie(t *testing.T) {
	h := newHWTHarness(t, false)

	h.liveConversation(t, protocolSnapshot(protocolUnknown, 5000, hwtKarl))
	assertThreadProtocol(t, h, "live snapshot without a protocol", "", 0)

	h.historyConversation(t, protocolSnapshot(protocolSMS, 5000, hwtKarl))
	assertThreadProtocol(t, h, "listing fills a blank protocol", "Text", 5000)

	h.historyConversation(t, protocolSnapshot(protocolRCS, 5000, hwtKarl))
	assertThreadProtocol(t, h, "listing at the same timestamp", "Text", 5000)

	h.historyConversation(t, protocolSnapshot(protocolRCS, 6000, hwtKarl))
	assertThreadProtocol(t, h, "newer listing", "RCS", 6000)
}

func TestGoogleListingWithOtherOrNoPeopleKeepsProtocol(t *testing.T) {
	for name, peer := range map[string]string{
		"different person": hwtBea,
		"no usable number": "+",
	} {
		t.Run(name, func(t *testing.T) {
			h := newHWTHarness(t, false)
			h.liveConversation(t, protocolSnapshot(protocolSMS, 5000, hwtKarl))
			assertThreadProtocol(t, h, "live snapshot", "Text", 5000)

			h.historyConversation(t, protocolSnapshot(protocolRCS, 6000, peer))
			assertThreadProtocol(t, h, "newer listing", "Text", 5000)
		})
	}
}
