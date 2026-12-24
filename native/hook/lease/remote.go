package lease

import (
	"fmt"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

var peerName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

// Address a live widget on the owning host. An explicit widget@host also
// covers the return path from a worker with no view of the owner's sessions.
func (h *Hook) Route(o SendOpts) (SendOpts, error) {
	name, host, qualified := strings.Cut(o.To, "@")
	if !qualified && !h.KnownTarget(o.To) {
		target, err := findSession(o.To)
		if err != nil {
			return o, err
		}
		host = str(target["host"])
		if host == "" {
			o.To, err = h.localTarget(o.To, target)
			return o, err
		}
		if target["available"] == false || str(target["status"]) != "running" ||
			str(target["tool"]) == "" || str(target["tool"]) == "shell" {
			return o, fmt.Errorf("not sent: %s is not an available agent on %s", o.To, host)
		}
		name = str(target["id"])
	}
	if !qualified && host == "" {
		var err error
		o.To, err = h.SendTarget(o.To)
		return o, err
	}
	if !peerName.MatchString(host) || !widgetID.MatchString(name) {
		return o, fmt.Errorf("not sent: use a remote window ID and machine name, e.g. 1234abcd@machine")
	}
	o.Host, o.ToWindow, o.FromWindow = host, name, h.LocalWidget()
	if o.FromWindow == "" {
		return o, fmt.Errorf("not sent: run this command in a local Aico agent session")
	}
	local, err := findSession(o.FromWindow)
	if err != nil {
		return o, err
	}
	o.Project = str(local["projectId"])
	if o.Project == "" {
		return o, fmt.Errorf("not sent: remote mail needs a project session")
	}
	o.To = name + "@" + host
	return o, nil
}

// Keep raw message and note validation in step with Tether's mail fields.
func validateRemoteText(text string) error {
	if !utf8.ValidString(text) || utf8.RuneCountInString(text) > MaxText ||
		strings.IndexFunc(text, func(r rune) bool {
			return unicode.In(r, unicode.Cc, unicode.Cf, unicode.Zl, unicode.Zp)
		}) >= 0 {
		return fmt.Errorf("remote messages and notes must be a single line of at most %d characters without control or formatting characters", MaxText)
	}
	return nil
}

// Persist transport state separately from the handshake. An interrupted
// round trip can be retried under the same ID, even after the peer saved it.
func (h *Hook) markDelivery(sent map[string]any, key string, pending bool) error {
	id := str(sent["id"])
	return h.withLedger(func(rows []map[string]any, _ map[string]any) ([]map[string]any, bool, error) {
		row, err := find(rows, id)
		if err != nil {
			return rows, false, err
		}
		if pending == truthy(row[key]) {
			return rows, false, nil
		}
		// A reply or withdrawal can change while the peer is answering.
		// A late success belongs to that earlier revision only.
		if key == "relay_pending" {
			// The ledger derives an open state for a lapsed ETA, but the
			// acknowledgement itself still has the same revision.
			for _, field := range []string{"created", "host", "from_window", "to_window", "acked_at", "closed_at", "intent", "eta_min", "note", "withdrawn"} {
				if str(sent[field]) != str(row[field]) {
					return rows, false, fmt.Errorf("request %s changed during delivery, check st sessions inbox", id)
				}
			}
		}
		if pending {
			row[key] = true
		} else {
			delete(row, key)
		}
		return rows, true, nil
	})
}

func (h *Hook) Relay(row map[string]any, action string) error {
	id := str(row["id"])
	from := h.LocalWidget()
	if from == "" {
		return fmt.Errorf("no active local session for remote message %s", id)
	}
	var accepted struct {
		ID       string `json:"id"`
		Accepted bool   `json:"accepted"`
	}
	status, err := tetherCall("POST", "/v1/coordination/relay", map[string]string{
		"action": action, "id": id, "from": from,
	}, &accepted)
	if err != nil || accepted.ID != id || !accepted.Accepted {
		reason := "peer is offline or unavailable, delivery unconfirmed"
		switch status {
		case 421:
			target, host := str(row["to_window"]), str(row["host"])
			if action == "send" && widgetID.MatchString(target) && peerName.MatchString(host) {
				return fmt.Errorf("remote send %s: not sent. No direct route from this machine to %s. Run st sessions coordinate request %s@%s. After approval, pipe the message to st sessions coordinate send LINK", id, host, target, host)
			}
			return fmt.Errorf("remote %s %s: not sent. No direct route from this machine to that peer", action, id)
		case 403:
			if target := str(row["to_window"]); action == "send" && widgetID.MatchString(target) {
				return fmt.Errorf("remote send %s: session or project access denied. For a managed guest, check st sessions coordinate list. If there is no link, the owner's coordinator can run st sessions coordinate request %s on the hub for that guest session. Both machines need to support this command", id, target)
			}
			return fmt.Errorf("remote %s %s: session or project access denied", action, id)
		case 404:
			reason = "peer does not support session mail or the session is missing"
		case 409:
			reason = "the peer has a different request state"
		case 400:
			reason = "the message is invalid"
		}
		return fmt.Errorf("remote %s %s: %s. Retry the same command to reuse the request", action, id, reason)
	}
	return h.markDelivery(row, "relay_pending", false)
}

// A duplicate is not another notification. Only attempt a missing wake
// after a failed queue operation and while the request is still unread.
func (h *Hook) QueueRequest(row map[string]any, duplicate bool) (string, error) {
	if duplicate && (!truthy(row["wake_pending"]) || str(row["state"]) != "open" || h.Surfaced(row)) {
		return "", nil
	}
	request := ""
	if str(row["state"]) == "open" && !truthy(row["host"]) {
		request = str(row["id"])
	}
	line, err := h.notify(str(row["to"]), str(row["from"]), false, request)
	if !truthy(row["host"]) && str(row["state"]) == "open" && (duplicate || line == "") {
		if saveErr := h.markDelivery(row, "wake_pending", line == ""); err == nil {
			err = saveErr
		}
	}
	return line, err
}
