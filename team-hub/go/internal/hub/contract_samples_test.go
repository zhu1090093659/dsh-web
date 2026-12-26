package hub

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type handshakeContractSample struct {
	URL      string            `json:"url"`
	Headers  map[string]string `json:"headers"`
	Rejected []struct {
		Case    string `json:"case"`
		Example string `json:"example"`
		Status  int    `json:"status"`
		Error   string `json:"error"`
	} `json:"rejected"`
	Frames struct {
		Client []map[string]any `json:"client"`
		Server []map[string]any `json:"server"`
	} `json:"frames"`
}

func readContractJSON(t *testing.T, name string, target any) {
	t.Helper()
	raw, err := os.ReadFile(teamHubRepoFile(t, "contract", name))
	if err != nil {
		t.Fatalf("read contract sample %s: %v", name, err)
	}
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatalf("decode contract sample %s: %v", name, err)
	}
}

func TestContractHandshakeSampleMatchesGoHub(t *testing.T) {
	var sample handshakeContractSample
	readContractJSON(t, "ws-handshake.json", &sample)

	if len(sample.Headers) < 2 {
		t.Fatalf("handshake sample headers must have at least 2 entries, got %d", len(sample.Headers))
	}
	if len(sample.Rejected) == 0 || len(sample.Rejected) < 3 {
		t.Fatalf("handshake rejected samples must be non-empty and at least 3, got %d", len(sample.Rejected))
	}
	if len(sample.Frames.Client) == 0 || len(sample.Frames.Client) < 2 {
		t.Fatalf("handshake client frames must be non-empty and at least 2, got %d", len(sample.Frames.Client))
	}
	if len(sample.Frames.Server) == 0 || len(sample.Frames.Server) < 3 {
		t.Fatalf("handshake server frames must be non-empty and at least 3, got %d", len(sample.Frames.Server))
	}
	if sample.Headers[ProtocolHeader] != ProtocolVersion {
		t.Fatalf("handshake protocol header %q != hub %q", sample.Headers[ProtocolHeader], ProtocolVersion)
	}
	if !strings.HasPrefix(sample.Headers["Authorization"], "Bearer ") {
		t.Fatalf("handshake Authorization sample is not Bearer: %q", sample.Headers["Authorization"])
	}
	if !strings.Contains(sample.URL, "protocol_version="+ProtocolVersion) {
		t.Fatalf("handshake sample URL lacks protocol_version=%s: %s", ProtocolVersion, sample.URL)
	}

	server := startTestHub(t)
	team := server.seedTeam()

	for _, rejected := range sample.Rejected {
		t.Run(rejected.Case, func(t *testing.T) {
			parsed, err := url.Parse(rejected.Example)
			if err != nil {
				t.Fatalf("parse rejected example %q: %v", rejected.Example, err)
			}
			path := strings.ReplaceAll(parsed.Path, ":teamId", team.teamID)
			target := "ws" + strings.TrimPrefix(server.base, "http") + path
			if parsed.RawQuery != "" {
				target += "?" + parsed.RawQuery
			}
			dialer := websocket.Dialer{HandshakeTimeout: 5 * time.Second}
			conn, resp, err := dialer.Dial(target, http.Header{})
			if err == nil {
				_ = conn.Close()
				t.Fatalf("expected handshake %q to be refused, got open socket", rejected.Case)
			}
			if resp == nil {
				t.Fatalf("no HTTP refusal for %q: %v", rejected.Case, err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != rejected.Status {
				t.Fatalf("status %d != sample %d", resp.StatusCode, rejected.Status)
			}
			body := map[string]any{}
			if raw, readErr := io.ReadAll(resp.Body); readErr == nil {
				_ = json.Unmarshal(raw, &body)
			}
			if errorCode(body) != rejected.Error {
				t.Fatalf("error code %q != sample %q (body %v)", errorCode(body), rejected.Error, body)
			}
		})
	}

	serverTypes := map[string]bool{}
	for _, frame := range sample.Frames.Server {
		serverTypes[stringField(frame, "t")] = true
	}
	if len(serverTypes) != 3 {
		t.Fatalf("sample server frames must name 3 distinct frame types, got %v", serverTypes)
	}
	for _, clientFrame := range sample.Frames.Client {
		client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
		encoded, err := json.Marshal(clientFrame)
		if err != nil {
			t.Fatalf("marshal client frame sample: %v", err)
		}
		client.send(string(encoded))
		reply := readRawFrameMap(t, client)
		replyType := stringField(reply, "t")
		if replyType == stringField(clientFrame, "t") || !serverTypes[replyType] {
			t.Fatalf("client frame %v produced unlisted server reply %v", clientFrame, reply)
		}
		client.close()
	}
}

type eventCatalogueFile struct {
	Events []struct {
		Event     string         `json:"event"`
		Recipient string         `json:"recipient"`
		Payload   map[string]any `json:"payload"`
	} `json:"events"`
}

func replayEventsBetween(t *testing.T, server *testHub, teamID, token string, before, after int64) map[int64]map[string]any {
	t.Helper()
	bySeq := map[int64]map[string]any{}
	if after <= before {
		return bySeq
	}
	client := server.connect(teamID, token, map[string]string{
		"protocol_version": ProtocolVersion, "since_seq": strconv.FormatInt(before, 10),
	})
	defer client.close()
	remaining := after - before
	for remaining > 0 {
		frame := readRawFrameMap(t, client)
		if frame["t"] != "event" {
			continue
		}
		bySeq[numberField(frame, "seq")] = frame
		remaining--
	}
	return bySeq
}
func sameJSONKind(got, want any) bool {
	if want == nil {
		return true
	}
	switch want.(type) {
	case string:
		_, ok := got.(string)
		return ok
	case float64:
		_, ok := got.(float64)
		return ok
	case bool:
		_, ok := got.(bool)
		return ok
	case map[string]any:
		_, ok := got.(map[string]any)
		return ok
	case []any:
		_, ok := got.([]any)
		return ok
	}
	return false
}

func TestContractEventCatalogueCoversGoEvents(t *testing.T) {
	var file eventCatalogueFile
	readContractJSON(t, "ws-events.json", &file)

	if len(file.Events) == 0 || len(file.Events) < 12 {
		t.Fatalf("ws-events.json must list non-empty at least 12 events, got %d", len(file.Events))
	}
	catalogue := map[string]map[string]any{}
	for _, entry := range file.Events {
		if entry.Event == "" || entry.Recipient == "" || len(entry.Payload) == 0 {
			t.Fatalf("incomplete event entry: %+v", entry)
		}
		if _, dup := catalogue[entry.Event]; dup {
			t.Fatalf("duplicate event in catalogue: %s", entry.Event)
		}
		catalogue[entry.Event] = entry.Payload
	}

	server := startTestHub(t)
	team := server.seedTeam()
	host := server.seedHost(team.teamID, team.admin.accessToken, "host-a",
		[]map[string]any{{"name": "qa-bot", "preset_id": "liangshen"}})

	observed := map[string][]map[string]any{}
	recordStep := func(run func()) {
		before, _ := server.hub.Channel().State(team.teamID)
		run()
		after, _ := server.hub.Channel().State(team.teamID)
		framesBySeq := replayEventsBetween(t, server, team.teamID, team.admin.accessToken, before, after)
		for seq, frame := range replayEventsBetween(t, server, team.teamID, host.hostToken, before, after) {
			framesBySeq[seq] = frame
		}
		for _, frame := range framesBySeq {
			name := stringField(frame, "event")
			payload, _ := frame["payload"].(map[string]any)
			observed[name] = append(observed[name], payload)
		}
	}

	var issue map[string]any
	recordStep(func() {
		issue = server.createIssue(team.teamID, team.admin.accessToken, map[string]any{
			"title": "shared event catalogue", "assignee_type": "agent", "assignee_id": stringField(host.agents[0], "id"),
		})
	})
	issueID := stringField(issue, "id")

	recordStep(func() {
		claim := server.api("POST", "/api/v1/teams/"+team.teamID+"/issues/"+issueID+"/claim",
			apiOptions{token: host.hostToken, body: map[string]any{}})
		if claim.status != http.StatusOK {
			t.Fatalf("claim failed: %d %s", claim.status, claim.text)
		}
	})

	recordStep(func() {
		comment := server.api("POST", "/api/v1/teams/"+team.teamID+"/issues/"+issueID+"/comments",
			apiOptions{token: team.admin.accessToken, body: map[string]any{"content": "@qa-bot please continue"}})
		if comment.status != http.StatusCreated {
			t.Fatalf("comment failed: %d %s", comment.status, comment.text)
		}
	})

	recordStep(func() {
		patched := server.api("PATCH", "/api/v1/teams/"+team.teamID+"/issues/"+issueID,
			apiOptions{token: team.admin.accessToken, body: map[string]any{"title": "renamed catalogue title"}})
		if patched.status != http.StatusOK {
			t.Fatalf("patch failed: %d %s", patched.status, patched.text)
		}
	})
	if len(observed) < 5 {
		t.Fatalf("expected at least 5 distinct live hub events, observed %d: %v", len(observed), observed)
	}
	for name, payloads := range observed {
		declared, ok := catalogue[name]
		if !ok {
			t.Fatalf("hub emitted event %q missing from ws-events.json", name)
		}
		for _, payload := range payloads {
			if len(payload) != len(declared) {
				t.Fatalf("%s payload keys %v differ from catalogue keys %v", name, payload, declared)
			}
			for key, wantValue := range declared {
				gotValue, exists := payload[key]
				if !exists || !sameJSONKind(gotValue, wantValue) {
					t.Fatalf("%s field %s = %v (%T), catalogue expects %v (%T)", name, key, gotValue, gotValue, wantValue, wantValue)
				}
			}
		}
	}
}
