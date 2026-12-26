package hub

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"testing"
	"time"
)

type fixtureRow struct {
	ID           string `json:"id"`
	OptimisticID string `json:"optimisticId"`
	SlotID       string `json:"slotId"`
	Depth        *int   `json:"depth"`
	Role         string `json:"role"`
	Text         string `json:"text"`
}

func fixtureTraits() RowTraits[fixtureRow] {
	return RowTraits[fixtureRow]{
		ID:           func(r fixtureRow) string { return r.ID },
		OptimisticID: func(r fixtureRow) string { return r.OptimisticID },
		SlotID:       func(r fixtureRow) string { return r.SlotID },
		DepthRole: func(r fixtureRow) (int, string, bool) {
			if r.Depth == nil {
				return 0, "", false
			}
			return *r.Depth, r.Role, true
		},
		WithOptimisticID: func(r fixtureRow, key string) fixtureRow { r.OptimisticID = key; return r },
		WithSlotID:       func(r fixtureRow, slot string) fixtureRow { r.SlotID = slot; return r },
	}
}

type reconcileTruthTable struct {
	SnapshotApplication []struct {
		IsGenuineFetch bool   `json:"isGenuineFetch"`
		HasLiveState   bool   `json:"hasLiveState"`
		IsHandshake    bool   `json:"isHandshake"`
		Expect         string `json:"expect"`
	} `json:"snapshotApplication"`
	GenuineFetch []struct {
		Name                 string `json:"name"`
		RequestedAt          *int64 `json:"requestedAt"`
		EntryFence           int64  `json:"entryFence"`
		LastAppliedRequested *int64 `json:"lastAppliedRequestedAt"`
		ScopeMatches         bool   `json:"scopeMatches"`
		Expect               bool   `json:"expect"`
	} `json:"genuineFetch"`
	ReconcileSnapshot []struct {
		Name          string           `json:"name"`
		Prev          []fixtureRow     `json:"prev"`
		Snapshot      []fixtureRow     `json:"snapshot"`
		RequestedAt   int64            `json:"requestedAt"`
		LiveWrites    map[string]int64 `json:"liveWrites"`
		Tombstones    []string         `json:"tombstones"`
		ExpectIDs     []string         `json:"expectIds"`
		ExpectDropped []string         `json:"expectDropped"`
		ExpectTexts   []string         `json:"expectTexts"`
	} `json:"reconcileSnapshot"`
	CacheMetadata []struct {
		Name            string       `json:"name"`
		Prev            []fixtureRow `json:"prev"`
		Cached          []fixtureRow `json:"cached"`
		Tombstones      []string     `json:"tombstones"`
		ExpectIDs       []string     `json:"expectIds"`
		ExpectSameArray bool         `json:"expectSameArray"`
	} `json:"cacheMetadata"`
	OptimisticMerge []struct {
		Name        string       `json:"name"`
		Prev        []fixtureRow `json:"prev"`
		Incoming    fixtureRow   `json:"incoming"`
		ExpectIDs   []string     `json:"expectIds"`
		ExpectKeys  []string     `json:"expectKeys"`
		ExpectSlots []*string    `json:"expectSlots"`
		ExpectDrop  []string     `json:"expectDropped"`
	} `json:"optimisticMerge"`
	ResetBaseline []struct {
		Name            string                         `json:"name"`
		Baseline        []fixtureRow                   `json:"baseline"`
		BaselineWatermk int64                          `json:"baselineWatermark"`
		PrevWatermark   int64                          `json:"prevWatermark"`
		Tombstones      []string                       `json:"tombstones"`
		Buffered        []BufferedLiveItem[fixtureRow] `json:"buffered"`
		ExpectWatermark int64                          `json:"expectWatermark"`
		ExpectIDs       []string                       `json:"expectIds"`
	} `json:"resetBaseline"`
	TurnEnd []struct {
		Name      string `json:"name"`
		Kind      string `json:"kind"`
		IsSync    bool   `json:"isSync"`
		EventSeq  *int64 `json:"eventSeq"`
		Watermark *int64 `json:"watermark"`
		Expect    bool   `json:"expect"`
	} `json:"turnEnd"`
	VanishGuard []struct {
		Name                string           `json:"name"`
		Now                 int64            `json:"now"`
		Prev                []fixtureRow     `json:"prev"`
		Next                []fixtureRow     `json:"next"`
		LiveWrites          map[string]int64 `json:"liveWrites"`
		Tombstones          []string         `json:"tombstones"`
		PathDropped         []string         `json:"pathDropped"`
		PendingReplacements map[string]int64 `json:"pendingReplacements"`
		ExpectIDs           []string         `json:"expectIds"`
		ExpectRestored      []string         `json:"expectRestored"`
		ExpectTelemetry     bool             `json:"expectTelemetry"`
		ExpectEvent         string           `json:"expectEvent"`
	} `json:"vanishGuard"`
}

func loadReconcileTruthTable(t *testing.T) reconcileTruthTable {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	path := filepath.Join(filepath.Dir(file), "..", "..", "..", "contract", "reconcile-truth-table.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read truth table %s: %v", path, err)
	}
	var table reconcileTruthTable
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatalf("decode truth table: %v", err)
	}
	return table
}

func boolSet(ids []string) map[string]bool {
	out := make(map[string]bool, len(ids))
	for _, id := range ids {
		out[id] = true
	}
	return out
}

func idsOfRows(rows []fixtureRow) []string {
	out := make([]string, 0, len(rows))
	for _, r := range rows {
		out = append(out, r.ID)
	}
	return out
}

func int64Ptr(v int64) *int64 { return &v }

func TestReconcileTruthTableSharedJSON(t *testing.T) {
	table := loadReconcileTruthTable(t)
	traits := fixtureTraits()

	if len(table.SnapshotApplication) != 8 {
		t.Fatalf("snapshotApplication must enumerate 8 combinations, got %d", len(table.SnapshotApplication))
	}
	for i, tc := range table.SnapshotApplication {
		if got := DecideSnapshotApplication(tc.IsGenuineFetch, tc.HasLiveState, tc.IsHandshake); got != tc.Expect {
			t.Fatalf("snapshotApplication[%d] got %s want %s", i, got, tc.Expect)
		}
	}

	for _, tc := range table.GenuineFetch {
		t.Run(tc.Name, func(t *testing.T) {
			if got := IsGenuineFetch(tc.RequestedAt, tc.EntryFence, tc.LastAppliedRequested, tc.ScopeMatches); got != tc.Expect {
				t.Fatalf("IsGenuineFetch = %v, want %v", got, tc.Expect)
			}
		})
	}

	for _, tc := range table.ReconcileSnapshot {
		t.Run(tc.Name, func(t *testing.T) {
			got := ReconcileSnapshotRows(traits, tc.Prev, tc.Snapshot, tc.RequestedAt, tc.LiveWrites, boolSet(tc.Tombstones))
			assertRowOutcome(t, got.Rows, got.Dropped, tc.ExpectIDs, tc.ExpectDropped)
			if tc.ExpectTexts != nil {
				texts := make([]string, 0, len(got.Rows))
				for _, row := range got.Rows {
					texts = append(texts, row.Text)
				}
				if !slices.Equal(texts, tc.ExpectTexts) {
					t.Fatalf("texts = %v, want %v", texts, tc.ExpectTexts)
				}
			}

			clock := tc.RequestedAt + 1
			ledger := NewReconcileLedger[fixtureRow](traits, func() int64 { return clock })
			for id, at := range tc.LiveWrites {
				ledger.MarkLiveWrite(id, at)
			}
			for _, id := range tc.Tombstones {
				ledger.AddTombstone(id, clock)
			}
			liveResult := ledger.ReconcileSnapshot(tc.Prev, tc.Snapshot, tc.RequestedAt)
			assertRowOutcome(t, liveResult.Rows, liveResult.Dropped, tc.ExpectIDs, tc.ExpectDropped)
		})
	}

	for _, tc := range table.CacheMetadata {
		t.Run(tc.Name, func(t *testing.T) {
			cachedCopy := append([]fixtureRow(nil), tc.Cached...)
			got := ApplyCacheMetadataRows(traits, tc.Prev, tc.Cached, boolSet(tc.Tombstones))
			if !slices.Equal(idsOfRows(got), tc.ExpectIDs) {
				t.Fatalf("ids = %v, want %v", idsOfRows(got), tc.ExpectIDs)
			}
			if tc.ExpectSameArray && tc.Prev != nil && len(tc.Prev) > 0 && &got[0] != &tc.Prev[0] {
				t.Fatal("metadata-only update allocated a new row array instead of reusing prev")
			}
			if !reflect.DeepEqual(tc.Cached, cachedCopy) {
				t.Fatal("ApplyCacheMetadataRows mutated cached input slice")
			}
		})
	}

	for _, tc := range table.OptimisticMerge {
		t.Run(tc.Name, func(t *testing.T) {
			rows, dropped := MergeLiveRows(traits, tc.Prev, tc.Incoming)
			keys := make([]string, 0, len(rows))
			slots := make([]string, 0, len(rows))
			wantSlots := make([]string, 0, len(tc.ExpectSlots))
			for _, row := range rows {
				keys = append(keys, UIRowKey(traits, row))
				slots = append(slots, row.SlotID)
			}
			for _, s := range tc.ExpectSlots {
				if s == nil {
					wantSlots = append(wantSlots, "")
				} else {
					wantSlots = append(wantSlots, *s)
				}
			}
			if !slices.Equal(idsOfRows(rows), tc.ExpectIDs) || !slices.Equal(keys, tc.ExpectKeys) || !slices.Equal(slots, wantSlots) || !slices.Equal(dropped, tc.ExpectDrop) {
				t.Fatalf("got ids=%v keys=%v slots=%v dropped=%v; want ids=%v keys=%v slots=%v dropped=%v",
					idsOfRows(rows), keys, slots, dropped, tc.ExpectIDs, tc.ExpectKeys, wantSlots, tc.ExpectDrop)
			}
		})
	}

	for _, tc := range table.ResetBaseline {
		t.Run(tc.Name, func(t *testing.T) {
			got := ReconcileResetBaseline(traits, ResetBaselineInput[fixtureRow]{
				Baseline: tc.Baseline, BaselineWatermark: tc.BaselineWatermk, PrevWatermark: tc.PrevWatermark,
				Tombstones: tc.Tombstones, Buffered: tc.Buffered,
			})
			if got.Watermark != tc.ExpectWatermark || !slices.Equal(idsOfRows(got.Rows), tc.ExpectIDs) {
				t.Fatalf("got watermark=%d ids=%v; want watermark=%d ids=%v", got.Watermark, idsOfRows(got.Rows), tc.ExpectWatermark, tc.ExpectIDs)
			}
		})
	}

	for _, tc := range table.TurnEnd {
		t.Run(tc.Name, func(t *testing.T) {
			if got := ShouldAnnounceTurnEnd(tc.Kind, tc.IsSync, tc.EventSeq, tc.Watermark); got != tc.Expect {
				t.Fatalf("ShouldAnnounceTurnEnd = %v, want %v", got, tc.Expect)
			}
		})
	}

	for _, tc := range table.VanishGuard {
		t.Run(tc.Name, func(t *testing.T) {
			opts := VanishGuardOptions{
				Now: tc.Now, LiveWrites: tc.LiveWrites, Tombstones: boolSet(tc.Tombstones),
				PathDropped: boolSet(tc.PathDropped), PendingReplacements: tc.PendingReplacements,
			}
			pure := ApplyVanishGuardRows(traits, tc.Prev, tc.Next, opts)
			if !slices.Equal(idsOfRows(pure.Rows), tc.ExpectIDs) || !slices.Equal(pure.Restored, tc.ExpectRestored) {
				t.Fatalf("pure guard got ids=%v restored=%v; want ids=%v restored=%v", idsOfRows(pure.Rows), pure.Restored, tc.ExpectIDs, tc.ExpectRestored)
			}
			if (pure.Telemetry != nil) != tc.ExpectTelemetry {
				t.Fatalf("pure guard telemetry present = %v, want %v", pure.Telemetry != nil, tc.ExpectTelemetry)
			}

			reported := make([]VanishTelemetry, 0)
			ledger := NewReconcileLedger[fixtureRow](traits, func() int64 { return tc.Now })
			ledger.Report = func(ev VanishTelemetry) { reported = append(reported, ev) }
			for id, at := range tc.LiveWrites {
				ledger.MarkLiveWrite(id, at)
			}
			for _, id := range tc.Tombstones {
				ledger.AddTombstone(id, tc.Now)
			}
			for _, id := range tc.PathDropped {
				ledger.MarkPathDropped(id, tc.Now)
			}
			for id, at := range tc.PendingReplacements {
				ledger.MarkPendingReplacement(id, at)
			}
			live := ledger.ApplyVanishGuard(tc.Prev, tc.Next)
			if !slices.Equal(idsOfRows(live.Rows), tc.ExpectIDs) || !slices.Equal(live.Restored, tc.ExpectRestored) {
				t.Fatalf("ledger guard got ids=%v restored=%v", idsOfRows(live.Rows), live.Restored)
			}
			if tc.ExpectTelemetry {
				if len(reported) != 1 || reported[0].Event != tc.ExpectEvent || reported[0].At != tc.Now || reported[0].Count != len(tc.ExpectRestored) || !slices.Equal(reported[0].IDs, tc.ExpectRestored) {
					t.Fatalf("reported telemetry mismatch: %+v", reported)
				}
			} else if len(reported) != 0 || live.Telemetry != nil {
				t.Fatalf("expected no telemetry, got %+v", reported)
			}
		})
	}
}

func assertRowOutcome(t *testing.T, rows []fixtureRow, dropped, wantIDs, wantDropped []string) {
	t.Helper()
	if !slices.Equal(idsOfRows(rows), wantIDs) || !slices.Equal(dropped, wantDropped) {
		t.Fatalf("got ids=%v dropped=%v; want ids=%v dropped=%v", idsOfRows(rows), dropped, wantIDs, wantDropped)
	}
}

func TestReconcileLedgerChainedTombstoneAndPathDropSurviveGuard(t *testing.T) {
	now := int64(1_000_000)
	ledger := NewReconcileLedger[fixtureRow](fixtureTraits(), func() int64 { return now })
	prev := []fixtureRow{{ID: "m1"}, {ID: "keep"}, {ID: "gone"}, {ID: "drop"}}
	for _, r := range prev {
		ledger.MarkLiveWrite(r.ID, now-10)
	}
	ledger.AddTombstone("gone", now-5)
	snap := []fixtureRow{{ID: "m1"}, {ID: "keep"}, {ID: "gone"}}
	rec := ledger.ReconcileSnapshot(prev, snap, now)
	if !slices.Equal(idsOfRows(rec.Rows), []string{"m1", "keep"}) || !slices.Equal(rec.Dropped, []string{"drop"}) {
		t.Fatalf("unexpected reconcile result: %+v", rec)
	}
	guarded := ledger.ApplyVanishGuard(prev, rec.Rows)
	if len(guarded.Restored) != 0 || guarded.Telemetry != nil || !slices.Equal(idsOfRows(guarded.Rows), []string{"m1", "keep"}) {
		t.Fatalf("guard resurrected tombstoned or authoritatively dropped rows: %+v", guarded)
	}

	ledger.MarkLiveWrite("drop", now)
	if ledger.IsPathDropped("drop") {
		t.Fatal("live write must clear pathDropped")
	}
}

func TestPlanChannelResumeAndSyncClassifier(t *testing.T) {
	plans := []struct {
		name     string
		since    *int64
		latest   int64
		oldest   *int64
		wantMode string
		wantWhy  string
	}{
		{"nil since resyncs", nil, 10, int64Ptr(1), ResumeModeResync, "no_sequence"},
		{"zero since resyncs", int64Ptr(0), 10, int64Ptr(1), ResumeModeResync, "no_sequence"},
		{"future since resyncs", int64Ptr(11), 10, int64Ptr(1), ResumeModeResync, "sequence_ahead"},
		{"too old since resyncs", int64Ptr(2), 10, int64Ptr(5), ResumeModeResync, "sequence_too_old"},
		{"exact oldest minus one replays", int64Ptr(4), 10, int64Ptr(5), ResumeModeReplay, ""},
		{"caught up since replays empty window", int64Ptr(10), 10, int64Ptr(1), ResumeModeReplay, ""},
		{"empty buffer requires contiguous checkpoint", int64Ptr(3), 10, nil, ResumeModeResync, "sequence_too_old"},
		{"empty buffer at latest replays", int64Ptr(10), 10, nil, ResumeModeReplay, ""},
	}
	for _, tc := range plans {
		t.Run(tc.name, func(t *testing.T) {
			plan := PlanChannelResume(tc.since, tc.latest, tc.oldest)
			if plan.Mode != tc.wantMode || plan.Reason != tc.wantWhy || plan.Watermark != tc.latest {
				t.Fatalf("plan = %+v, want mode=%s reason=%s watermark=%d", plan, tc.wantMode, tc.wantWhy, tc.latest)
			}
		})
	}

	liveWire, err := json.Marshal(map[string]any{"t": "event", "seq": 12, "event": "issue.updated", "payload": map[string]any{}, "ts": 5})
	if err != nil {
		t.Fatal(err)
	}
	if IsSyncChannelFrame(liveWire) {
		t.Fatal("live event frame misclassified as sync")
	}
	if !IsSyncChannelFrame([]byte("{bad")) || !IsSyncChannelFrame([]byte(`{"t":"resync_required"}`)) {
		t.Fatal("sync/control or malformed frames must be treated as non-live (fail-closed)")
	}
}

func TestReplayedAndResyncFramesCarrySyncMarkerOnWire(t *testing.T) {
	server := startTestHub(t)
	team := server.seedTeam()
	server.createIssue(team.teamID, team.admin.accessToken, map[string]any{"title": "baseline"})
	checkpoint, _ := server.hub.Channel().State(team.teamID)
	for _, title := range []string{"r1", "r2"} {
		server.createIssue(team.teamID, team.admin.accessToken, map[string]any{"title": title})
	}

	replay := server.connect(team.teamID, team.admin.accessToken, map[string]string{
		"protocol_version": ProtocolVersion, "since_seq": fmt.Sprintf("%d", checkpoint),
	})
	defer replay.close()
	for i := int64(1); i <= 2; i++ {
		raw, parsed := readRawSocketFrame(t, replay)
		if int64(parsed["seq"].(float64)) != checkpoint+i || parsed["t"] != "event" || parsed["sync"] != true {
			t.Fatalf("replay frame %d missing sync marker: %s", i, string(raw))
		}
		if !IsSyncChannelFrame(raw) {
			t.Fatalf("replay frame reported as live: %s", string(raw))
		}
	}

	server.createIssue(team.teamID, team.admin.accessToken, map[string]any{"title": "live-after"})
	liveRaw, liveParsed := readRawSocketFrame(t, replay)
	if liveParsed["seq"].(float64) != float64(checkpoint+3) || IsSyncChannelFrame(liveRaw) {
		t.Fatalf("live tail after replay must be non-sync: %s", string(liveRaw))
	}
	if _, hasSync := liveParsed["sync"]; hasSync {
		t.Fatalf("live frame must not carry sync key: %s", string(liveRaw))
	}

	resync := server.connect(team.teamID, team.admin.accessToken, map[string]string{
		"protocol_version": ProtocolVersion, "since_seq": "0",
	})
	defer resync.close()
	raw, parsed := readRawSocketFrame(t, resync)
	if parsed["t"] != "resync_required" || parsed["sync"] != true || !IsSyncChannelFrame(raw) {
		t.Fatalf("resync_required must carry sync=true: %s", string(raw))
	}
}

func readRawSocketFrame(t *testing.T, client *socketClient) ([]byte, map[string]any) {
	t.Helper()
	_ = client.conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, data, err := client.conn.ReadMessage()
	if err != nil {
		t.Fatalf("read raw frame: %v", err)
	}
	parsed := map[string]any{}
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("decode raw frame %q: %v", string(data), err)
	}
	return data, parsed
}

func TestInboxAndActivityFeedReconciliationOnRealStore(t *testing.T) {
	server := startTestHub(t)
	team := server.seedTeam()
	memberID := stringField(team.admin.member, "id")
	principal := &Principal{Kind: "member", Member: &Member{ID: memberID}}

	issue := server.createIssue(team.teamID, team.admin.accessToken, map[string]any{
		"title": "assigned card", "assignee_type": "member", "assignee_id": memberID,
	})
	issueID := stringField(issue, "id")
	created := server.api("POST", "/api/v1/teams/"+team.teamID+"/issues/"+issueID+"/comments", apiOptions{
		token: team.admin.accessToken, body: map[string]any{"content": "plain body without handle"},
	})
	if created.status >= 300 {
		t.Fatalf("comment create failed: %d %s", created.status, created.text)
	}
	commentMap, _ := created.body["comment"].(map[string]any)
	if commentMap == nil {
		commentMap = created.body
	}
	commentID := stringField(commentMap, "id")
	if _, err := server.hub.DB().Exec("INSERT INTO comment_mentions (comment_id, target_type, target_member_id, read_at) VALUES (?, ?, ?, NULL)", commentID, "member", memberID); err != nil {
		t.Fatalf("seed mention: %v", err)
	}

	now := nowMS()
	var clock int64 = now
	inboxBefore, err := server.hub.GetInbox(team.teamID, principal)
	if err != nil {
		t.Fatal(err)
	}
	if len(inboxBefore.Assigned) != 1 || len(inboxBefore.Mentions) != 1 {
		t.Fatalf("seeded inbox shape: assigned=%d mentions=%d", len(inboxBefore.Assigned), len(inboxBefore.Mentions))
	}

	if err := server.hub.MarkMentionRead(team.teamID, principal, commentID, now); err != nil {
		t.Fatal(err)
	}

	issuesLedger := NewReconcileLedger[IssueView](IssueRowTraits(), func() int64 { return clock })
	questionsLedger := NewReconcileLedger[QuestionView](QuestionRowTraits(), func() int64 { return clock })
	mentionsLedger := NewReconcileLedger[InboxMention](InboxMentionRowTraits(), func() int64 { return clock })
	issuesLedger.MarkLiveWrite(issueID, now)
	mentionsLedger.AddTombstone(commentID, now)

	requestedAt := now - 100
	staleSnapshot := &inboxResponse{
		Assigned: []IssueView{}, Review: inboxBefore.Review, Questions: inboxBefore.Questions, Mentions: inboxBefore.Mentions,
	}
	merged := ReconcileInboxSnapshot(inboxBefore, staleSnapshot, issuesLedger, questionsLedger, mentionsLedger, requestedAt)
	if len(merged.Assigned) != 1 || merged.Assigned[0].ID != issueID {
		t.Fatalf("live-written issue was dropped by stale snapshot: %+v", merged.Assigned)
	}
	if len(merged.Mentions) != 0 {
		t.Fatalf("read mention tombstoned locally was resurrected by stale snapshot: %+v", merged.Mentions)
	}

	baseTime := now + 10_000
	for i := int64(1); i <= 5; i++ {
		if err := server.hub.recordActivity(team.teamID, issueID, "comment.created", ActivityActor{Kind: "member", MemberID: memberID}, map[string]any{"n": i}, baseTime+i); err != nil {
			t.Fatal(err)
		}
	}
	page1, err := server.hub.ListActivityFeed(team.teamID, issueID, "", false, 3)
	if err != nil || page1.NextCursor == nil || len(page1.Activity) != 3 {
		t.Fatalf("page1: %+v err=%v", page1, err)
	}
	if err := server.hub.recordActivity(team.teamID, issueID, "comment.created", ActivityActor{Kind: "member", MemberID: memberID}, map[string]any{"n": 6}, baseTime+6); err != nil {
		t.Fatal(err)
	}
	page2, err := server.hub.ListActivityFeed(team.teamID, issueID, *page1.NextCursor, true, 3)
	if err != nil || len(page2.Activity) == 0 {
		t.Fatalf("page2: %+v err=%v", page2, err)
	}

	assertFeedWellFormed := func(label string, rows []ActivityView) {
		t.Helper()
		seen := map[string]bool{}
		for i, row := range rows {
			if seen[row.ID] {
				t.Fatalf("%s duplicated row id %s", label, row.ID)
			}
			seen[row.ID] = true
			if i > 0 && (rows[i-1].CreatedAt < row.CreatedAt || (rows[i-1].CreatedAt == row.CreatedAt && rows[i-1].ID < row.ID)) {
				t.Fatalf("%s not ordered by created_at DESC, id DESC at index %d", label, i)
			}
		}
	}
	mergedPages := MergeActivityRows(page1.Activity, page2.Activity)
	assertFeedWellFormed("mergedPages", mergedPages)
	if len(mergedPages) != len(page1.Activity)+len(page2.Activity) {
		t.Fatalf("disjoint keyset pages should union without loss: got %d rows", len(mergedPages))
	}
	liveWithNew := MergeActivityRows([]ActivityView{{ID: "live-new", CreatedAt: baseTime + 6}}, page1.Activity)
	afterPage := MergeActivityRows(liveWithNew, page2.Activity)
	assertFeedWellFormed("afterPage", afterPage)
	if afterPage[0].ID != "live-new" || len(afterPage) != len(mergedPages)+1 {
		t.Fatalf("older page merge dropped newer live row or duplicated: %+v", afterPage)
	}
}
