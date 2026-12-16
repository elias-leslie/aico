package lease

import "testing"

func TestBuiltInChatReadsLocalMailWithoutTerminal(t *testing.T) {
	sandbox(t)
	const id = "aabbccdd"
	fake.OpenChats = map[string]bool{id: true}
	sender := agent(sidA, "")
	opts, err := sender.Route(SendOpts{To: id, Text: "please review"})
	if err != nil || opts.Host != "" || opts.To != id {
		t.Fatalf("chat lookup: %+v %v", opts, err)
	}
	row, _, err := sender.Send(opts)
	if err != nil {
		t.Fatal(err)
	}
	if line, err := sender.Wake(id, sender.ID.AgentID, false); line != "" || err != nil || len(fake.Deliveries) != 0 {
		t.Fatalf("chat should read on the next turn: %q %v", line, err)
	}
	t.Setenv("AICO_WIDGET_ID", id)
	if New(testConfig(), nil).LocalWidget() != "" {
		t.Fatal("another shell claimed the chat")
	}
	t.Setenv("AICO_AGENT_SLUG", "aico-agent")
	if agent(sidB, "").LocalWidget() != "" {
		t.Fatal("another agent claimed the chat")
	}
	chat := New(testConfig(), nil)
	chat.BindSession()
	if pending := chat.PendingIDs(); len(pending) != 1 || pending[0] != row["id"] || sender.Surfaced(row) {
		t.Fatalf("chat pending: %v", pending)
	}
	if _, err := chat.Route(SendOpts{To: "1234abcd@peer", Text: "remote", Project: "project"}); err == nil {
		t.Fatal("a private chat cannot act as a fleet window")
	}
	if _, err := chat.Ack(str(row["id"]), "yes", "received"); err != nil {
		t.Fatal(err)
	}
	delete(fake.OpenChats, id)
	if _, err := sender.SendTarget(id); err == nil || New(testConfig(), nil).LocalWidget() != "" {
		t.Fatal("an ended chat still receives mail")
	}
}
