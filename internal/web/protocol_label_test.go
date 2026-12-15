package web

import (
	"net/http"
	"testing"

	"github.com/maxghenis/openmessage/internal/db"
)

// The page shows the label that comes with the newest messages, so an open
// conversation that the list leaves out still follows a switch.
func TestMessagesComeWithTheConversationsLabel(t *testing.T) {
	ts := newTestServer(t)
	for _, c := range []*db.Conversation{{ConversationID: "c1", Name: "Ann"}, {ConversationID: "group/c2=", Name: "Team", IsGroup: true, DisplayProtocol: "RCS"}} {
		if err := ts.store.UpsertConversation(c); err != nil {
			t.Fatal(err)
		}
	}
	expect := func(path, want string) {
		t.Helper()
		resp, err := http.Get(ts.server.URL + "/api/conversations/" + path + "/messages?limit=1")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		if got, ok := resp.Header["X-Display-Protocol"]; resp.StatusCode != http.StatusOK || !ok || got[0] != want {
			t.Fatalf("%s: status %d, label %q; want %q", path, resp.StatusCode, got, want)
		}
	}
	expect("c1", "")
	expect("group%2Fc2%3D", "RCS")
	for i, step := range []struct{ status, want string }{
		{"TOMBSTONE_PROTOCOL_SWITCH_TO_RCS", "RCS"},
		{"INCOMING_COMPLETE", "RCS"},
		{"TOMBSTONE_PROTOCOL_SWITCH_TO_TEXT", "Text"},
	} {
		if err := ts.store.UpsertMessage(&db.Message{MessageID: step.status, ConversationID: "c1", Body: "Notice", TimestampMS: int64(1000 + i), Status: step.status}); err != nil {
			t.Fatal(err)
		}
		expect("c1", step.want)
	}
	expect("group%2Fc2%3D", "RCS")

	resp, err := http.Get(ts.server.URL + "/api/conversations/missing/messages?limit=1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if _, ok := resp.Header["X-Display-Protocol"]; resp.StatusCode != http.StatusOK || ok {
		t.Fatalf("a conversation that isn't stored: status %d, label %q", resp.StatusCode, resp.Header["X-Display-Protocol"])
	}
}
