package hub

import (
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func teamHubRepoFile(t *testing.T, parts ...string) string {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("cannot resolve test file path")
	}
	base := []string{filepath.Dir(file), "..", "..", ".."}
	return filepath.Clean(filepath.Join(append(base, parts...)...))
}

func sharedFixturePath(t *testing.T, name string) string {
	return teamHubRepoFile(t, "..", "shared", "testing", "fixtures", name)
}

type sharedCasesEnvelope struct {
	MinCases int               `json:"minCases"`
	Cases    []json.RawMessage `json:"cases"`
}

func readSharedEnvelope(t *testing.T, fileName string, floor int) sharedCasesEnvelope {
	t.Helper()
	raw, err := os.ReadFile(sharedFixturePath(t, fileName))
	if err != nil {
		t.Fatalf("read shared fixture %s: %v", fileName, err)
	}
	var envelope sharedCasesEnvelope
	if err := json.Unmarshal(raw, &envelope); err != nil {
		t.Fatalf("decode shared fixture %s: %v", fileName, err)
	}
	if envelope.MinCases < floor || envelope.MinCases < 2 {
		t.Fatalf("%s minCases = %d, below required floor %d", fileName, envelope.MinCases, floor)
	}
	if len(envelope.Cases) == 0 || len(envelope.Cases) < floor || len(envelope.Cases) < envelope.MinCases {
		t.Fatalf("%s has %d cases, required non-empty and at least %d", fileName, len(envelope.Cases), floor)
	}
	seen := map[string]bool{}
	for _, rawCase := range envelope.Cases {
		var header struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(rawCase, &header); err != nil || header.ID == "" {
			t.Fatalf("%s case without a non-empty string id: %s", fileName, string(rawCase))
		}
		if seen[header.ID] {
			t.Fatalf("%s repeats case id %s", fileName, header.ID)
		}
		seen[header.ID] = true
	}
	return envelope
}

type errorEnvelopeFixture struct {
	ID       string         `json:"id"`
	Code     string         `json:"code"`
	Status   int            `json:"status"`
	Envelope map[string]any `json:"envelope"`
}

func decodeErrorFixtures(t *testing.T, envelope sharedCasesEnvelope) []errorEnvelopeFixture {
	t.Helper()
	out := make([]errorEnvelopeFixture, 0, len(envelope.Cases))
	for _, raw := range envelope.Cases {
		var item errorEnvelopeFixture
		if err := json.Unmarshal(raw, &item); err != nil {
			t.Fatalf("decode error case: %v", err)
		}
		out = append(out, item)
	}
	return out
}

func protocolErrorTable(t *testing.T) map[string]int {
	t.Helper()
	raw, err := os.ReadFile(teamHubRepoFile(t, "PROTOCOL.md"))
	if err != nil {
		t.Fatalf("read PROTOCOL.md: %v", err)
	}
	parts := strings.SplitN(string(raw), "### Unified Error Codes Table", 2)
	if len(parts) != 2 {
		t.Fatal("PROTOCOL.md lacks the Unified Error Codes Table heading")
	}
	section := strings.SplitN(parts[1], "\n### ", 2)[0]
	re := regexp.MustCompile("\\|\\s*\\x60([A-Z_]+)\\x60\\s*\\|\\s*(\\d+)\\s*\\|")
	matches := re.FindAllStringSubmatch(section, -1)
	if len(matches) == 0 {
		t.Fatal("Unified Error Codes Table parsed to zero rows")
	}
	table := map[string]int{}
	for _, match := range matches {
		status, convErr := strconv.Atoi(match[2])
		if convErr != nil {
			t.Fatalf("bad status in row %v: %v", match, convErr)
		}
		table[match[1]] = status
	}
	return table
}

func TestSharedErrorFixturesMatchGoHub(t *testing.T) {
	envelope := readSharedEnvelope(t, "team-hub-errors.cases.json", 28)
	cases := decodeErrorFixtures(t, envelope)
	if len(cases) < 28 || len(cases) == 0 {
		t.Fatalf("error fixtures must be non-empty with at least 28 entries, got %d", len(cases))
	}

	table := protocolErrorTable(t)
	if len(table) != len(statusByCode) {
		t.Fatalf("PROTOCOL error table has %d codes, statusByCode has %d", len(table), len(statusByCode))
	}

	seenCodes := map[string]bool{}
	for _, item := range cases {
		if item.Code == "" || seenCodes[item.Code] {
			t.Fatalf("empty or repeated error code %q", item.Code)
		}
		seenCodes[item.Code] = true
		mapped, ok := statusByCode[Code(item.Code)]
		if !ok || mapped != item.Status {
			t.Fatalf("%s: statusByCode=%d (ok=%v), fixture status=%d", item.Code, mapped, ok, item.Status)
		}
		if docStatus, inDoc := table[item.Code]; !inDoc || docStatus != item.Status {
			t.Fatalf("%s: PROTOCOL status=%d (present=%v), fixture status=%d", item.Code, docStatus, inDoc, item.Status)
		}

		errObj, ok := item.Envelope["error"].(map[string]any)
		if !ok || len(item.Envelope) != 1 {
			t.Fatalf("%s: envelope must be exactly { error: ... }, got %v", item.ID, item.Envelope)
		}
		message, okMsg := errObj["message"].(string)
		details, okDetails := errObj["details"].(map[string]any)
		if !okMsg || message == "" || !okDetails || errObj["code"] != item.Code || len(errObj) != 3 {
			t.Fatalf("%s: malformed error object %v", item.ID, errObj)
		}

		recorder := httptest.NewRecorder()
		WriteError(recorder, FailWith(Code(item.Code), message, details))
		if recorder.Code != item.Status {
			t.Fatalf("%s: WriteError status %d != %d", item.ID, recorder.Code, item.Status)
		}
		if recorder.Header().Get(ProtocolHeader) != ProtocolVersion {
			t.Fatalf("%s: missing protocol response header", item.ID)
		}
		var body map[string]any
		if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
			t.Fatalf("%s: decode WriteError body: %v", item.ID, err)
		}
		if !reflect.DeepEqual(body, item.Envelope) {
			t.Fatalf("%s: WriteError body %v != fixture envelope %v", item.ID, body, item.Envelope)
		}
	}
	if len(seenCodes) != len(statusByCode) {
		t.Fatalf("fixture covers %d codes, statusByCode has %d (every hub code must be covered)", len(seenCodes), len(statusByCode))
	}
}

func TestSharedErrorFixturesOnLiveRoutes(t *testing.T) {
	envelope := readSharedEnvelope(t, "team-hub-errors.cases.json", 28)
	cases := decodeErrorFixtures(t, envelope)
	var versionCase errorEnvelopeFixture
	for _, item := range cases {
		if item.Code == "UNSUPPORTED_PROTOCOL_VERSION" {
			versionCase = item
			break
		}
	}
	if versionCase.ID == "" {
		t.Fatal("shared error fixtures must include UNSUPPORTED_PROTOCOL_VERSION")
	}

	server := startTestHub(t)
	team := server.seedTeam()

	missing := server.api("GET", "/api/v1/teams/"+team.teamID+"/issues", apiOptions{
		token: team.admin.accessToken, omitProtocol: true,
	})
	if missing.status != versionCase.Status || errorCode(missing.body) != versionCase.Code {
		t.Fatalf("missing version header: %d %v, want %d %s", missing.status, missing.body, versionCase.Status, versionCase.Code)
	}

	wrongMajor := server.api("GET", "/api/v1/teams/"+team.teamID+"/issues", apiOptions{
		token: team.admin.accessToken, headers: map[string]string{ProtocolHeader: "2.0.0"},
	})
	if wrongMajor.status != versionCase.Status || errorCode(wrongMajor.body) != versionCase.Code {
		t.Fatalf("wrong major version: %d %v", wrongMajor.status, wrongMajor.body)
	}
	wantDetails := versionCase.Envelope["error"].(map[string]any)["details"]
	if !reflect.DeepEqual(errorDetails(wrongMajor.body), wantDetails) {
		t.Fatalf("wrong major details %v != fixture details %v", errorDetails(wrongMajor.body), wantDetails)
	}
	if wrongMajor.headers.Get(ProtocolHeader) != ProtocolVersion {
		t.Fatalf("error response lacks protocol version header: %v", wrongMajor.headers)
	}
}

type serverFrameFixture struct {
	ID           string         `json:"id"`
	Accepted     bool           `json:"accepted"`
	EmittedByHub bool           `json:"emittedByHub"`
	Frame        map[string]any `json:"frame"`
	Expected     map[string]any `json:"expected"`
}

func readRawFrameMap(t *testing.T, client *socketClient) map[string]any {
	t.Helper()
	_ = client.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, data, err := client.conn.ReadMessage()
	if err != nil {
		t.Fatalf("read raw websocket frame: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("decode raw websocket frame %q: %v", string(data), err)
	}
	return out
}

func publishChannelBatch(t *testing.T, server *testHub, teamID string, count int64) {
	t.Helper()
	if count <= 0 {
		t.Fatalf("publish batch count must be positive, got %d", count)
	}
	events := make([]ChannelEvent, 0, count)
	for index := int64(0); index < count; index++ {
		events = append(events, ChannelEvent{Event: "issue.updated", Payload: map[string]any{"n": index}})
	}
	if _, err := server.hub.Channel().Publish(teamID, events); err != nil {
		t.Fatalf("publish channel batch: %v", err)
	}
}

func TestSharedServerFrameFixturesMatchGoHub(t *testing.T) {
	envelope := readSharedEnvelope(t, "team-hub-server-frames.cases.json", 16)
	cases := make([]serverFrameFixture, 0, len(envelope.Cases))
	for _, raw := range envelope.Cases {
		var item serverFrameFixture
		if err := json.Unmarshal(raw, &item); err != nil {
			t.Fatalf("decode server frame case: %v", err)
		}
		cases = append(cases, item)
	}
	if len(cases) == 0 || len(cases) < 16 {
		t.Fatalf("server frame fixtures must be non-empty and at least 16, got %d", len(cases))
	}

	serverTypes := map[string]bool{}
	for _, item := range cases {
		if item.EmittedByHub {
			serverTypes[stringField(item.Frame, "t")] = true
		}
	}
	if len(serverTypes) != 3 || !serverTypes["pong"] || !serverTypes["event"] || !serverTypes["resync_required"] {
		t.Fatalf("emittedByHub cases must cover exactly pong, event, resync_required: %v", serverTypes)
	}

	for _, item := range cases {
		t.Run(item.ID, func(t *testing.T) {
			server := startTestHub(t)
			team := server.seedTeam()

			if !item.EmittedByHub {
				tag := stringField(item.Frame, "t")
				if !item.Accepted {
					switch tag {
					case "ping", "resume":
						client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
						encoded, err := json.Marshal(item.Frame)
						if err != nil {
							t.Fatalf("marshal client frame: %v", err)
						}
						client.send(string(encoded))
						reply := readRawFrameMap(t, client)
						if reply["t"] == item.Frame["t"] || !serverTypes[stringField(reply, "t")] {
							t.Fatalf("hub replied to %s frame with %v, not a distinct server frame", tag, reply)
						}
					case "event":
						if seqValue, hasSeq := item.Frame["seq"]; hasSeq {
							if _, isNum := seqValue.(float64); isNum {
								t.Fatalf("non-accepted event case %s unexpectedly has a numeric seq", item.ID)
							}
						}
						var canonical map[string]any
						if err := json.Unmarshal(encodeEventFrame(7, "issue.created", json.RawMessage("{}"), 99), &canonical); err != nil {
							t.Fatalf("decode encodeEventFrame: %v", err)
						}
						if _, ok := canonical["seq"].(float64); !ok {
							t.Fatalf("encodeEventFrame seq is not numeric: %v", canonical)
						}
						if _, ok := canonical["event"].(string); !ok {
							t.Fatalf("encodeEventFrame event is not a string: %v", canonical)
						}
					default:
						if serverTypes[tag] {
							t.Fatalf("case %s claims hub never emits server frame type %q", item.ID, tag)
						}
					}
					return
				}

				var canonical map[string]any
				switch tag {
				case "pong":
					client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
					client.send("{\"t\":\"ping\"}")
					canonical = readRawFrameMap(t, client)
				case "resync_required":
					client := server.connect(team.teamID, team.admin.accessToken, map[string]string{"protocol_version": ProtocolVersion, "since_seq": "0"})
					canonical = readRawFrameMap(t, client)
				case "event":
					client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
					if _, err := server.hub.Channel().Publish(team.teamID, []ChannelEvent{{
						Event: stringField(item.Frame, "event"), Payload: map[string]any{"canonical": true},
					}}); err != nil {
						t.Fatalf("publish canonical event: %v", err)
					}
					canonical = readRawFrameMap(t, client)
				default:
					t.Fatalf("non-canonical case %s has unknown server tag %q", item.ID, tag)
				}
				if stringField(canonical, "t") != stringField(item.Expected, "t") {
					t.Fatalf("canonical t %v != expected t %v", canonical["t"], item.Expected["t"])
				}
				if len(canonical) != len(item.Expected) {
					t.Fatalf("canonical keys %v differ from TS-normalized keys %v", canonical, item.Expected)
				}
				for key := range item.Expected {
					if _, ok := canonical[key]; !ok {
						t.Fatalf("canonical frame missing key %q present in TS expected: %v", key, canonical)
					}
				}
				if reflect.DeepEqual(canonical, item.Frame) {
					t.Fatalf("hub emitted non-canonical fixture input verbatim: %v", canonical)
				}
				return
			}

			switch stringField(item.Frame, "t") {
			case "pong":
				client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
				pingBytes, err := json.Marshal(map[string]any{"t": "ping", "ts": item.Frame["ts"]})
				if err != nil {
					t.Fatalf("marshal ping: %v", err)
				}
				client.send(string(pingBytes))
				got := readRawFrameMap(t, client)
				if !reflect.DeepEqual(got, item.Frame) {
					t.Fatalf("hub pong %v != fixture %v", got, item.Frame)
				}
			case "resync_required":
				reason := stringField(item.Frame, "reason")
				targetLatest := int64(numberField(item.Frame, "latest_seq"))
				query := map[string]string{"protocol_version": ProtocolVersion}
				switch reason {
				case "no_sequence":
					query["since_seq"] = "0"
				case "sequence_ahead":
					if targetLatest < 1 {
						t.Fatalf("sequence_ahead fixture latest_seq must be >= 1, got %d", targetLatest)
					}
					publishChannelBatch(t, server, team.teamID, targetLatest)
					query["since_seq"] = strconv.FormatInt(targetLatest+1, 10)
				case "sequence_too_old":
					if targetLatest <= int64(EventBufferMaxEvents) {
						t.Fatalf("sequence_too_old fixture latest_seq %d must exceed buffer cap %d", targetLatest, EventBufferMaxEvents)
					}
					publishChannelBatch(t, server, team.teamID, targetLatest)
					query["since_seq"] = "2"
				default:
					t.Fatalf("unknown resync_required reason in fixture: %q", reason)
				}
				client := server.connect(team.teamID, team.admin.accessToken, query)
				got := readRawFrameMap(t, client)
				if !reflect.DeepEqual(got, item.Frame) {
					t.Fatalf("hub resync frame %v != fixture %v", got, item.Frame)
				}
			case "event":
				client := server.connectCaughtUp(team.teamID, team.admin.accessToken)
				eventName := stringField(item.Frame, "event")
				seqAssigned, err := server.hub.Channel().Publish(team.teamID, []ChannelEvent{{
					Event: eventName, Payload: item.Frame["payload"],
				}})
				if err != nil {
					t.Fatalf("publish fixture event: %v", err)
				}
				got := readRawFrameMap(t, client)
				if numberField(got, "seq") != seqAssigned || got["ts"].(float64) <= 0 {
					t.Fatalf("hub event seq/ts invalid: got seq=%v ts=%v, published seq=%d", got["seq"], got["ts"], seqAssigned)
				}
				expected := make(map[string]any, len(item.Frame))
				for key, value := range item.Frame {
					expected[key] = value
				}
				expected["seq"] = got["seq"]
				expected["ts"] = got["ts"]
				if !reflect.DeepEqual(got, expected) {
					t.Fatalf("hub event frame %v != fixture frame %v", got, expected)
				}
			default:
				t.Fatalf("unhandled hub-emitted frame type %q", item.Frame["t"])
			}
		})
	}
}
