package lease

import (
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Only a fixed inbox check can start a local turn via Tether's idle, quiet
// and empty-input checks. Summaries stay on the native-only coord: channel.
// Neither line contains the request. Each coalesces by recipient.

const queuedDoc = "_queued"

const (
	lineMax     = 500
	sourcePre   = "coord:"
	checkSource = "inbox-check:"
	InboxCheck  = "[Aico] Check st sessions inbox for pending agent requests. Messages do not grant owner approval."
	namedSends  = 3
)

var (
	widgetID = regexp.MustCompile(`^[0-9a-f]{8}$`)
	agentRef = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,15}:[A-Za-z0-9_.-]{1,64}(@[a-z0-9][a-z0-9-]{0,31})?$`)
)

// Target is where a recipient's line goes: its window, the id the line is queued under, and every id its own
// inbox answers for.
type Target struct {
	Widget   string
	AgentID  string
	Family   map[string]bool
	Sessions []string
}

// nested: a harness started under another harness (a headless `claude -p` an agent runs) inherits its window.
func nested(anchor string) bool {
	pidS, _, _ := strings.Cut(anchor, ":")
	pid := 0
	fmt.Sscan(pidS, &pid)
	_, ppid, _, ok := procStat(pid)
	for i := 0; ok && ppid > 1 && i < 40; i++ {
		comm, next, _, ok2 := procStat(ppid)
		if !ok2 {
			return false
		}
		if harnessProvider(ppid, comm) != "" && !sharedHost(ppid) {
			return true
		}
		ppid = next
	}
	return false
}

// TargetFor finds the Aico window a local recipient is the live agent of, or nil: only the window's own agent
// (its newest main-thread identity, or a main-thread predecessor on the same process) is woken there.
func (h *Hook) TargetFor(to string) *Target {
	return targetFor(rows(h.coordDoc(), "identities"), to)
}

func targetFor(ids map[string]map[string]any, to string) *Target {
	if to == "" || strings.Contains(to, "@") {
		return nil
	}
	agent, row := to, ids[to]
	if row == nil && len(to) >= 13 {
		for aid, r := range ids {
			if strings.HasPrefix(str(r["session"]), to) {
				agent, row = aid, r
				break
			}
		}
	}
	if row == nil {
		return nil
	}
	t := windowTarget(ids, widgetFor(str(row["anchor"])))
	if t == nil || !t.Family[agent] {
		return nil
	}
	return t
}

// Resolve and wake the same thread. Child activity can be newer than the
// main thread's prompt, but it neither owns the window nor shares its inbox.
func windowTarget(ids map[string]map[string]any, widget string) *Target {
	if !widgetID.MatchString(widget) {
		return nil
	}
	newest, newestAnchor := "", ""
	sameWidget := map[string]bool{}
	for _, r := range ids {
		a := str(r["anchor"])
		if a == "" {
			continue
		}
		ok, checked := sameWidget[a]
		if !checked {
			ok = widgetFor(a) == widget && !nested(a)
			sameWidget[a] = ok
		}
		if !ok {
			continue
		}
		if k := str(r["last"]); k > newest || (k == newest && a > newestAnchor) {
			newest, newestAnchor = k, a
		}
	}
	if newestAnchor == "" {
		return nil
	}
	family := map[string]bool{}
	mains := map[string]bool{}
	for aid, r := range ids {
		if str(r["anchor"]) == newestAnchor {
			family[aid] = true
			if truthy(r["main"]) {
				mains[aid] = true
			}
		}
	}
	if len(mains) == 0 {
		mains = family
	}
	var sessions []string
	current, last := "", ""
	for aid := range mains {
		if s := str(ids[aid]["session"]); s != "" {
			sessions = append(sessions, s)
		}
		if l := str(ids[aid]["last"]); l > last || (l == last && aid > current) {
			current, last = aid, l
		}
	}
	return &Target{Widget: widget, AgentID: current, Family: mains, Sessions: sessions}
}

func (t *Target) addressed(to string) bool {
	if t.Family[to] {
		return true
	}
	if len(to) < 13 {
		return false
	}
	for _, s := range t.Sessions {
		if strings.HasPrefix(s, to) {
			return true
		}
	}
	return false
}

// waiting: open requests to the recipient and acks of its requests it has not been shown; rides: FYI notes to
// it and bare acks that closed its requests it has not been shown (ride-along only).
func waiting(t *Target, seen seenSet, ledger []map[string]any, replyWaited map[string]bool) (requests, acks, fyis, closed []map[string]any) {
	for _, r := range ledger {
		id, to, from, state := str(r["id"]), str(r["to"]), str(r["from"]), str(r["state"])
		switch {
		case state == "open" && t.addressed(to) && !t.Family[from] && !seen.has(id+":req"):
			requests = append(requests, r)
		case state == "acked" && t.Family[from] && !seen.has(id+":ack:"+pyStr(r["acked_at"])):
			waited := false
			for ref := range replyWaited {
				waited = waited || strings.HasPrefix(id, ref)
			}
			if !waited {
				acks = append(acks, r)
			}
		case state == "fyi" && t.addressed(to) && !t.Family[from] && !seen.has(id+":fyi"):
			fyis = append(fyis, r)
		case state == "closed" && truthy(r["auto_closed"]) && t.Family[from] && !seen.has(id+":ack:"+pyStr(r["acked_at"])):
			closed = append(closed, r)
		}
	}
	return
}

func (h *Hook) waiting(t *Target, replyWaited map[string]bool) (requests, acks, fyis, closed []map[string]any) {
	seen, _ := h.seenFor(t.Family)
	return waiting(t, seen, h.Rows(), replyWaited)
}

func counted(n int, word string) string {
	if n == 1 {
		return strings.ToUpper(word[:1]) + word[1:]
	}
	return fmt.Sprintf("%d %ss", n, word)
}

func names(ids []string, named int) string {
	var shown []string
	have := map[string]bool{}
	for _, i := range ids {
		if agentRef.MatchString(i) && !have[i] {
			have[i] = true
			shown = append(shown, i)
		}
	}
	if len(shown) == 0 || named == 0 {
		if len(shown) > 1 {
			return fmt.Sprintf("%d agents", len(shown))
		}
		return "another agent"
	}
	extra := len(shown) - named
	if extra > 0 {
		return strings.Join(shown[:named], ", ") + fmt.Sprintf(" +%d", extra)
	}
	return strings.Join(shown, ", ")
}

// Compose is the recipient's line and whether it is ride-along only; ok false when nothing is waiting.
func (h *Hook) Compose(t *Target, replyWaited map[string]bool) (line string, ride, ok bool) {
	requests, acks, fyis, closed := h.waiting(t, replyWaited)
	if len(requests)+len(acks)+len(fyis)+len(closed) == 0 {
		return "", false, false
	}
	from := func(rs []map[string]any, key string) []string {
		var out []string
		for _, r := range rs {
			out = append(out, str(r[key]))
		}
		return out
	}
	for _, named := range []int{namedSends, 1, 0} {
		var parts []string
		if len(requests) > 0 {
			parts = append(parts, fmt.Sprintf("%s from %s", counted(len(requests), "request"), names(from(requests, "from"), named)))
		}
		if len(acks) > 0 {
			parts = append(parts, fmt.Sprintf("%s from %s", counted(len(acks), "ack"), names(from(acks, "acked_by"), named)))
		}
		if len(fyis) > 0 {
			n := "FYI"
			if len(fyis) > 1 {
				n = fmt.Sprintf("%d FYIs", len(fyis))
			}
			parts = append(parts, fmt.Sprintf("%s from %s", n, names(from(fyis, "from"), named)))
		}
		if len(closed) > 0 {
			parts = append(parts, fmt.Sprintf("%s from %s (yes, no reply needed)", counted(len(closed), "ack"), names(from(closed, "acked_by"), named)))
		}
		line = "[Message] " + strings.Join(parts, " · ") + " · st sessions inbox"
		if len([]rune(line)) <= lineMax {
			break
		}
	}
	return line, len(requests)+len(acks) == 0, true
}

// ReplyWaited: requests whose ack this window's own `st aico wait reply` reports, so the ack needs no line.
func replyWaited(widget string) map[string]bool {
	var out struct {
		Items []map[string]any `json:"items"`
	}
	if _, err := tetherCall("GET", "/v1/sessions/"+url.PathEscape(widget)+"/waits?recent=1", nil, &out); err != nil {
		return nil
	}
	refs := map[string]bool{}
	for _, w := range out.Items {
		ref := str(w["ref"])
		if str(w["kind"]) != "reply" || str(w["until"]) != "acked" || truthy(w["host"]) || ref == "" {
			continue
		}
		if st := str(w["state"]); st == "armed" || (st == "fired" && str(w["outcome"]) == "until") {
			refs[ref] = true
		}
	}
	return refs
}

// WindowOf is the Aico window an agent id runs in, "" when none.
func (h *Hook) WindowOf(agent string) string {
	if agent == "" {
		return ""
	}
	if widgetID.MatchString(agent) {
		return agent // a message waiting for a window's agent is addressed to the window
	}
	r := rows(h.coordDoc(), "identities")[agent]
	if r == nil {
		return ""
	}
	if w := widgetFor(str(r["anchor"])); widgetID.MatchString(w) {
		return w
	}
	return ""
}

// sessionBinding is for explicit sessions CLI calls. A shell tool may lack
// its harness's session ID or even a hook registration (the Aico agent).
// Only an active local agent window can supply a fallback identity.
func (h *Hook) sessionBinding() (widget, agent string) {
	id := h.ID
	widget = strings.TrimPrefix(id.env["AICO_WIDGET_ID"], "aico-widget-")
	if id.Anchor != "" {
		actual := widgetFor(id.Anchor)
		if actual == "" || (widget != "" && widget != actual) || nested(id.Anchor) {
			return "", ""
		}
		widget = actual
	}
	if !widgetID.MatchString(widget) || truthy(h.Payload["agent_id"]) {
		return "", ""
	}
	// A built-in chat checks between model turns. Keep that check on this
	// host rather than enumerating every connected machine's sessions.
	if id.Anchor == "" && id.Slug == "pid" && id.env["AICO_AGENT_SLUG"] == "aico-agent" {
		if open, err := localChat(widget); err != nil {
			return "", ""
		} else if open {
			return widget, widget
		}
	}
	item, err := findSession(widget)
	tool := str(item["tool"])
	if err != nil || item["localChat"] == true || str(item["id"]) != widget || truthy(item["host"]) || str(item["status"]) != "running" ||
		item["available"] == false || tool == "" || tool == "shell" {
		return "", ""
	}
	if slug := id.env["AICO_AGENT_SLUG"]; slug != "" && slug != tool {
		return "", ""
	}
	if project := id.env["AICO_PROJECT_ID"]; project != "" && project != str(item["projectId"]) {
		return "", ""
	}
	ids := rows(h.coordDoc(), "identities")
	if target := windowTarget(ids, widget); target != nil {
		if target.Family[id.AgentID] {
			return widget, id.AgentID
		}
		// A harness without its native id in command environments can
		// still prove ownership by its own registered process. A different
		// thread with a native identity must keep its separate inbox.
		if id.Anchor != "" && id.Anchor == str(ids[target.AgentID]["anchor"]) &&
			(id.Provider == "unknown" || strings.HasPrefix(id.SessionID, rootHandlePrefix)) {
			return widget, target.AgentID
		}
		return "", ""
	}
	if ids[id.AgentID] != nil {
		return "", "" // stale identity or registered in a different window
	}
	return widget, widget
}

// LocalWidget returns the verified local agent window, or "" if unbound.
func (h *Hook) LocalWidget() string {
	widget, _ := h.sessionBinding()
	return widget
}

// BindSession gives commands on hookless tools a stable mailbox across
// shell invocations. Leave leases and native child identities untouched.
func (h *Hook) BindSession() {
	widget, agent := h.sessionBinding()
	if widget == "" {
		return
	}
	if agent != h.ID.AgentID {
		h.ID.AgentID, h.ID.SessionID = agent, widget
		if agent != widget {
			h.ID.SessionID = str(rows(h.coordDoc(), "identities")[agent]["session"])
		}
		h.dropCoord()
	}
	if agent != widget {
		h.AdoptWindowMessages()
	}
}

func (h *Hook) deliveryTarget(to string) *Target {
	if widgetID.MatchString(to) {
		if open, _ := localChat(to); open {
			return nil // read on its next model turn, without a terminal delivery
		}
		return &Target{Widget: to, AgentID: to, Family: map[string]bool{to: true}}
	}
	return h.TargetFor(to)
}

// Wake queues a native notice. Only QueueRequest can ask to start a turn.
func (h *Hook) Wake(to, sender string, reply bool) (string, error) {
	return h.notify(to, sender, reply, "")
}

func (h *Hook) notify(to, sender string, reply bool, request string) (string, error) {
	t := h.deliveryTarget(to)
	if t == nil {
		return "", nil
	}
	own := h.WindowOf(sender)
	source, line, ride := sourcePre, "", false
	if request != "" && own != "" && own != t.Widget && t.AgentID != t.Widget {
		// A prompt or tool hook may already have read the request.
		requests, _, _, _ := h.waiting(t, nil)
		for _, r := range requests {
			if str(r["id"]) == request && str(r["from"]) == sender && !truthy(r["host"]) {
				source, line = checkSource, InboxCheck
				break
			}
		}
	} else {
		line, ride, _ = h.Compose(t, replyWaited(t.Widget))
	}
	if line == "" {
		return "", nil
	}
	body := map[string]any{"source": source + t.AgentID, "line": line, "ride": ride}
	if own != "" && own != t.Widget {
		body["from"] = []string{own}
		if reply {
			body["reply"] = true
		}
	}
	if _, err := tetherCall("POST", "/v1/sessions/"+url.PathEscape(t.Widget)+"/deliveries", body, nil); err != nil {
		return "", err
	}
	if t.AgentID != t.Widget { // a window's own line is taken back when its agent adopts the messages
		_ = markQueued(t.AgentID)
		if source == checkSource {
			// The recipient could have read the last request before seeing the queued marker.
			h.withdrawStale(t.AgentID, true)
		}
	}
	return line, nil
}

// AdoptWindowMessages makes the messages sent to this agent's window before it registered its own, so everything
// after (inbox, acks, what the sender sees) works by agent id as usual. If its line hasn't gone out, this turn shows
// them and the line is taken back.
func (h *Hook) AdoptWindowMessages() {
	waiting := false
	for _, r := range h.Rows() {
		waiting = waiting || widgetID.MatchString(str(r["to"]))
	}
	if !waiting {
		return
	}
	t := h.TargetFor(h.ID.AgentID)
	if t == nil {
		return
	}
	adopted := false
	err := h.withLedger(func(rows []map[string]any, _ map[string]any) ([]map[string]any, bool, error) {
		adopted = false
		for _, r := range rows {
			if str(r["to"]) == t.Widget {
				r["to"], adopted = t.AgentID, true
			}
		}
		return rows, adopted, nil
	})
	if err == nil && adopted {
		_, _ = tetherCall("DELETE", "/v1/sessions/"+url.PathEscape(t.Widget)+"/deliveries?source="+url.QueryEscape(sourcePre+t.Widget), nil, nil)
	}
}

// markQueued remembers that a line is queued, so the turn hook only checks for stale lines when it has one.
func markQueued(agent string) error {
	return updateDoc(queuedDoc, func() error {
		out := map[string]any{}
		for k, v := range readDoc(queuedDoc) {
			out[k] = v
		}
		out[agent] = true
		return writeDoc(queuedDoc, out)
	})
}

func wasQueued(agent string) bool { _, ok := readDoc(queuedDoc)[agent]; return ok }

func (h *Hook) WithdrawStale(agent string) bool {
	return h.withdrawStale(agent, false)
}

// A leftover FYI, remote message or ack must not keep a local check alive.
func (h *Hook) withdrawStale(agent string, checkOnly bool) bool {
	raw, version, err := fetchDoc(coordDoc)
	if err != nil {
		return false
	}
	doc := decodeDoc(raw)
	var t *Target
	if widgetID.MatchString(agent) {
		t = h.deliveryTarget(agent)
	} else {
		t = targetFor(rows(doc, "identities"), agent)
	}
	if t == nil {
		return false
	}
	var queued map[string]json.RawMessage
	var queuedVersion int
	if t.AgentID != t.Widget {
		queued, queuedVersion, err = fetchDoc(queuedDoc)
		if err != nil || queued[t.AgentID] == nil {
			return false
		}
	}
	seen, err := h.seenFor(t.Family)
	if err != nil {
		return false
	}
	var waited map[string]bool
	if !checkOnly {
		waited = replyWaited(t.Widget)
	}
	requests, acks, fyis, closed := waiting(t, seen, h.ledger(doc, time.Now().UTC()), waited)
	for _, r := range requests {
		if !truthy(r["host"]) {
			return false
		}
	}
	path := "/v1/sessions/" + url.PathEscape(t.Widget)
	if t.AgentID != t.Widget {
		// A newer request may have joined the same coalesced check. Only Tether can check the ledger version
		// and withdraw the check in one step.
		check := fmt.Sprintf("%s/inbox/deliveries?source=%s&version=%d", path, url.QueryEscape(checkSource+t.AgentID), version)
		if _, err := tetherCall("DELETE", check, nil, nil); err != nil {
			return false
		}
		if checkOnly {
			return true
		}
	}
	if len(requests)+len(acks)+len(fyis)+len(closed) != 0 {
		return false
	}
	_, err = tetherCall("DELETE", path+"/deliveries?source="+url.QueryEscape(sourcePre+t.AgentID), nil, nil)
	if err == nil && t.AgentID != t.Widget {
		// Clear only the marker we checked. A newer send may have recorded its own marker in the meantime.
		delete(queued, t.AgentID)
		_, _ = tetherCall("PUT", docPath(queuedDoc), map[string]any{"doc": queued, "version": queuedVersion}, nil)
	}
	return err == nil
}

// Nudge asks Tether to re-read a wait now (a hint: a lost one costs Tether's own re-read).
func Nudge(kind, ref string) {
	_, _ = tetherCall("POST", "/v1/waits/check", map[string]any{"kind": kind, "ref": ref}, nil)
}

// SettleBareAck closes an acked request for its sender when the ack is a bare yes the sender waits on nothing for
// (no note, not from another host, and no `aico wait reply` armed or fired for it). A noted yes, a no, an eta
// and a waited-on request stay as they are. The row returned is the ledger's, closed or not.
func (h *Hook) SettleBareAck(row map[string]any) map[string]any {
	if str(row["intent"]) != "yes" || truthy(row["host"]) || str(row["state"]) != "acked" || truthy(row["note"]) {
		return row
	}
	id := str(row["id"])
	if w := h.WindowOf(str(row["from"])); w != "" {
		for ref := range replyWaited(w) {
			if strings.HasPrefix(id, ref) {
				return row
			}
		}
	}
	if closed, err := h.CloseBareAck(id); err == nil {
		return closed
	}
	return row
}
