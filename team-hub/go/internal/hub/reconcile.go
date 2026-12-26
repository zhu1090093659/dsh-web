package hub

// Reconciliation rulebook shared with dsh-remote-bridge reconcile.ts:
// only a tombstone or a fetch requested after the last live write may remove a row.

import (
	"sort"
	"strings"
)

const (
	VanishGuardWindowMS     int64 = 10 * 60 * 1000
	PendingReplacementTTLMS int64 = 5 * 60 * 1000
	LedgerMaxEntries              = 1000
	VanishGuardEventName          = "thread_messages_vanish_guard_triggered"
	OptimisticIDPrefix            = "optimistic-"

	ApplicationReconcile     = "reconcile"
	ApplicationBlock         = "block"
	ApplicationCacheMetadata = "cache-metadata"
)

type RowTraits[T any] struct {
	ID               func(T) string
	OptimisticID     func(T) string
	SlotID           func(T) string
	DepthRole        func(T) (int, string, bool)
	WithOptimisticID func(T, string) T
	WithSlotID       func(T, string) T
}

func (t RowTraits[T]) id(row T) string { return t.ID(row) }

func (t RowTraits[T]) optimisticID(row T) string {
	if t.OptimisticID == nil {
		return ""
	}
	return t.OptimisticID(row)
}

func (t RowTraits[T]) slotID(row T) string {
	if t.SlotID == nil {
		return ""
	}
	return t.SlotID(row)
}

func (t RowTraits[T]) depthRole(row T) (int, string, bool) {
	if t.DepthRole == nil {
		return 0, "", false
	}
	return t.DepthRole(row)
}

func (t RowTraits[T]) withOptimisticID(row T, key string) T {
	if t.WithOptimisticID == nil {
		return row
	}
	return t.WithOptimisticID(row, key)
}

func (t RowTraits[T]) withSlotID(row T, slot string) T {
	if t.WithSlotID == nil {
		return row
	}
	return t.WithSlotID(row, slot)
}

type ReconcileResult[T any] struct {
	Rows    []T
	Dropped []string
}

type BufferedLiveItem[T any] struct {
	Seq       int64 `json:"seq"`
	Row       T     `json:"row"`
	Tombstone bool  `json:"tombstone"`
}

type ResetBaselineInput[T any] struct {
	Baseline          []T                   `json:"baseline"`
	BaselineWatermark int64                 `json:"baselineWatermark"`
	PrevWatermark     int64                 `json:"prevWatermark"`
	Tombstones        []string              `json:"tombstones"`
	Buffered          []BufferedLiveItem[T] `json:"buffered"`
}

type ResetBaselineResult[T any] struct {
	Watermark int64
	Rows      []T
}

type VanishGuardOptions struct {
	Now                 int64
	LiveWrites          map[string]int64
	Tombstones          map[string]bool
	PathDropped         map[string]bool
	PendingReplacements map[string]int64
	WindowMS            int64
	PendingTTLMS        int64
}

type VanishTelemetry struct {
	Event string   `json:"event"`
	IDs   []string `json:"ids"`
	Count int      `json:"count"`
	At    int64    `json:"at"`
}

type VanishGuardResult[T any] struct {
	Rows      []T
	Restored  []string
	Telemetry *VanishTelemetry
}

func UIRowKey[T any](traits RowTraits[T], row T) string {
	if oid := traits.optimisticID(row); oid != "" {
		return oid
	}
	return traits.id(row)
}

func IsOptimisticRow[T any](traits RowTraits[T], row T) bool {
	return strings.HasPrefix(traits.id(row), OptimisticIDPrefix)
}

func DecideSnapshotApplication(isGenuineFetch, hasLiveState, isHandshake bool) string {
	if isGenuineFetch {
		return ApplicationReconcile
	}
	if !hasLiveState && !isHandshake {
		return ApplicationBlock
	}
	return ApplicationCacheMetadata
}

func IsGenuineFetch(requestedAt *int64, entryFence int64, lastAppliedRequestedAt *int64, scopeMatches bool) bool {
	if !scopeMatches || requestedAt == nil || *requestedAt <= entryFence {
		return false
	}
	return lastAppliedRequestedAt == nil || *requestedAt != *lastAppliedRequestedAt
}

func ApplyCacheMetadataRows[T any](traits RowTraits[T], prevRows, cachedRows []T, tombstones map[string]bool) []T {
	if prevRows != nil {
		return prevRows
	}
	out := make([]T, 0, len(cachedRows))
	for _, row := range cachedRows {
		if !tombstones[traits.id(row)] {
			out = append(out, row)
		}
	}
	return out
}

func withRowKey[T any](traits RowTraits[T], row T, key string) T {
	if UIRowKey(traits, row) == key {
		return row
	}
	return traits.withOptimisticID(row, key)
}

func prepareClaimedRow[T any](traits RowTraits[T], existing, incoming T) T {
	chosen := incoming
	if slot := traits.slotID(existing); slot != "" && slot != traits.slotID(chosen) {
		chosen = traits.withSlotID(chosen, slot)
	}
	return withRowKey(traits, chosen, UIRowKey(traits, existing))
}

func MergeLiveRows[T any](traits RowTraits[T], prev []T, incoming T) ([]T, []string) {
	replaceAt := func(index int, row T) []T {
		out := append([]T(nil), prev...)
		out[index] = row
		return out
	}
	for i, existing := range prev {
		if traits.id(existing) == traits.id(incoming) {
			return replaceAt(i, prepareClaimedRow(traits, existing, incoming)), nil
		}
	}
	if claim := traits.optimisticID(incoming); claim != "" {
		for i, candidate := range prev {
			if !IsOptimisticRow(traits, candidate) {
				continue
			}
			if traits.id(candidate) != claim && traits.optimisticID(candidate) != claim {
				continue
			}
			return replaceAt(i, prepareClaimedRow(traits, candidate, incoming)), nil
		}
	}
	if d, role, ok := traits.depthRole(incoming); ok && role != "" {
		for i, candidate := range prev {
			if !IsOptimisticRow(traits, candidate) {
				continue
			}
			cd, cro, cok := traits.depthRole(candidate)
			if !cok || cd != d || cro != role {
				continue
			}
			return replaceAt(i, prepareClaimedRow(traits, candidate, incoming)), nil
		}
	}
	if slot := traits.slotID(incoming); slot != "" {
		for i, candidate := range prev {
			if traits.slotID(candidate) != slot || traits.id(candidate) == traits.id(incoming) {
				continue
			}
			dropped := make([]string, 0, len(prev)-i)
			for _, tail := range prev[i:] {
				if id := traits.id(tail); id != traits.id(incoming) {
					dropped = append(dropped, id)
				}
			}
			out := append([]T(nil), prev[:i]...)
			out = append(out, incoming)
			return out, dropped
		}
	}
	out := append([]T(nil), prev...)
	out = append(out, incoming)
	return out, nil
}

func mergeHeldRows[T any](traits RowTraits[T], rows []T, held T, prevRows []T, prevIndex int) []T {
	next, _ := MergeLiveRows(traits, rows, held)
	last := len(next) - 1
	if len(next) != len(rows)+1 || last < 0 || traits.id(next[last]) != traits.id(held) {
		return next
	}
	if prevIndex < 0 || prevIndex >= len(prevRows) {
		return next
	}
	item := next[last]
	for _, after := range prevRows[prevIndex+1:] {
		at := -1
		for i := 0; i < last; i++ {
			got := next[i]
			gotKey := traits.optimisticID(got)
			afterOpt := traits.optimisticID(after)
			if traits.id(got) == traits.id(after) || (gotKey != "" && gotKey == traits.id(after)) || (afterOpt != "" && traits.id(got) == afterOpt) {
				at = i
				break
			}
		}
		if at >= 0 {
			out := make([]T, 0, len(next))
			out = append(out, next[:at]...)
			out = append(out, item)
			out = append(out, next[at:last]...)
			return out
		}
	}
	return next
}

func ReconcileSnapshotRows[T any](traits RowTraits[T], prev, snapshot []T, requestedAt int64, liveWrites map[string]int64, tombstones map[string]bool) ReconcileResult[T] {
	dropped := make([]string, 0)
	if prev == nil {
		rows := make([]T, 0, len(snapshot))
		for _, row := range snapshot {
			if !tombstones[traits.id(row)] {
				rows = append(rows, row)
			}
		}
		return ReconcileResult[T]{Rows: rows, Dropped: dropped}
	}
	prevByID := make(map[string]T, len(prev))
	for _, row := range prev {
		prevByID[traits.id(row)] = row
	}
	base := make([]T, 0, len(snapshot))
	for _, snapRow := range snapshot {
		if tombstones[traits.id(snapRow)] {
			continue
		}
		liveCopy, ok := prevByID[traits.id(snapRow)]
		if !ok {
			base = append(base, snapRow)
			continue
		}
		chosen := snapRow
		if liveTime, hasLive := liveWrites[traits.id(snapRow)]; hasLive && liveTime > requestedAt {
			chosen = liveCopy
		}
		if slot := traits.slotID(liveCopy); slot != "" && traits.slotID(chosen) != slot {
			chosen = traits.withSlotID(chosen, slot)
		}
		base = append(base, chosen)
	}
	merged := base
	baseIDs := make(map[string]bool, len(base))
	baseSlots := make(map[string]bool)
	baseClaims := make(map[string]bool)
	for _, row := range base {
		baseIDs[traits.id(row)] = true
		if s := traits.slotID(row); s != "" {
			baseSlots[s] = true
		}
		if c := traits.optimisticID(row); c != "" {
			baseClaims[c] = true
		}
	}
	for index, liveRow := range prev {
		if baseIDs[traits.id(liveRow)] || tombstones[traits.id(liveRow)] {
			continue
		}
		if IsOptimisticRow(traits, liveRow) {
			if baseClaims[traits.id(liveRow)] {
				continue
			}
			if c := traits.optimisticID(liveRow); c != "" && baseClaims[c] {
				continue
			}
			if s := traits.slotID(liveRow); s != "" && baseSlots[s] {
				continue
			}
			merged = mergeHeldRows(traits, merged, liveRow, prev, index)
			continue
		}
		liveTime := liveWrites[traits.id(liveRow)]
		if liveTime > requestedAt {
			merged = mergeHeldRows(traits, merged, liveRow, prev, index)
		} else {
			dropped = append(dropped, traits.id(liveRow))
		}
	}
	return ReconcileResult[T]{Rows: merged, Dropped: dropped}
}

func ReconcileResetBaseline[T any](traits RowTraits[T], input ResetBaselineInput[T]) ResetBaselineResult[T] {
	tombstones := make(map[string]bool, len(input.Tombstones))
	for _, id := range input.Tombstones {
		tombstones[id] = true
	}
	for _, item := range input.Buffered {
		if item.Tombstone {
			tombstones[traits.id(item.Row)] = true
		}
	}
	rows := make([]T, 0, len(input.Baseline))
	for _, row := range input.Baseline {
		if !tombstones[traits.id(row)] {
			rows = append(rows, row)
		}
	}
	fresh := make([]BufferedLiveItem[T], 0, len(input.Buffered))
	for _, item := range input.Buffered {
		if item.Seq > input.BaselineWatermark && !item.Tombstone && !tombstones[traits.id(item.Row)] {
			fresh = append(fresh, item)
		}
	}
	sort.SliceStable(fresh, func(i, j int) bool { return fresh[i].Seq < fresh[j].Seq })
	for _, item := range fresh {
		rows, _ = MergeLiveRows(traits, rows, item.Row)
	}
	watermark := input.PrevWatermark
	if input.BaselineWatermark > watermark {
		watermark = input.BaselineWatermark
	}
	for _, item := range input.Buffered {
		if item.Seq > input.BaselineWatermark && item.Seq > watermark {
			watermark = item.Seq
		}
	}
	return ResetBaselineResult[T]{Watermark: watermark, Rows: rows}
}

func ShouldAnnounceTurnEnd(kind string, isSync bool, eventSeq, watermark *int64) bool {
	if isSync || kind != "turn-end" {
		return false
	}
	if eventSeq != nil && watermark != nil {
		return *eventSeq > *watermark
	}
	return true
}

func FindIllegitimatelyLostRows[T any](traits RowTraits[T], prev, next []T, options VanishGuardOptions) []T {
	nextIDs := make(map[string]bool, len(next))
	nextKeys := make(map[string]bool, len(next))
	nextSlots := make(map[string]bool)
	for _, row := range next {
		nextIDs[traits.id(row)] = true
		nextKeys[UIRowKey(traits, row)] = true
		if s := traits.slotID(row); s != "" {
			nextSlots[s] = true
		}
	}
	window := options.WindowMS
	if window <= 0 {
		window = VanishGuardWindowMS
	}
	ttl := options.PendingTTLMS
	if ttl <= 0 {
		ttl = PendingReplacementTTLMS
	}
	lost := make([]T, 0)
	for _, row := range prev {
		if nextIDs[traits.id(row)] || nextKeys[UIRowKey(traits, row)] {
			continue
		}
		if IsOptimisticRow(traits, row) {
			continue
		}
		if s := traits.slotID(row); s != "" && nextSlots[s] {
			continue
		}
		if options.Tombstones[traits.id(row)] || options.PathDropped[traits.id(row)] {
			continue
		}
		if pendingAt, ok := options.PendingReplacements[traits.id(row)]; ok && options.Now-pendingAt <= ttl {
			continue
		}
		if liveTime, ok := options.LiveWrites[traits.id(row)]; ok && options.Now-liveTime < window {
			lost = append(lost, row)
		}
	}
	return lost
}

func RestoreLostRows[T any](traits RowTraits[T], next, lost, prev []T) []T {
	merged := append([]T{}, next...)
	for _, row := range lost {
		index := -1
		if prev != nil {
			for i, item := range prev {
				if traits.id(item) == traits.id(row) {
					index = i
					break
				}
			}
		}
		if index >= 0 {
			merged = mergeHeldRows(traits, merged, row, prev, index)
		} else {
			merged, _ = MergeLiveRows(traits, merged, row)
		}
	}
	return merged
}

func ApplyVanishGuardRows[T any](traits RowTraits[T], prev, next []T, options VanishGuardOptions) VanishGuardResult[T] {
	lost := FindIllegitimatelyLostRows(traits, prev, next, options)
	if len(lost) == 0 {
		return VanishGuardResult[T]{Rows: append([]T{}, next...), Restored: []string{}}
	}
	rows := RestoreLostRows(traits, next, lost, prev)
	ids := make([]string, 0, len(lost))
	for _, row := range lost {
		ids = append(ids, traits.id(row))
	}
	telemetry := &VanishTelemetry{Event: VanishGuardEventName, IDs: ids, Count: len(ids), At: options.Now}
	return VanishGuardResult[T]{Rows: rows, Restored: ids, Telemetry: telemetry}
}

type ledgerStampMap struct {
	m    map[string]int64
	keys []string
}

func (s *ledgerStampMap) get(k string) (int64, bool) {
	v, ok := s.m[k]
	return v, ok
}

func (s *ledgerStampMap) set(k string, v int64) {
	if s.m == nil {
		s.m = make(map[string]int64)
	}
	if _, ok := s.m[k]; !ok {
		s.keys = append(s.keys, k)
	}
	s.m[k] = v
	for len(s.m) > LedgerMaxEntries && len(s.keys) > 0 {
		old := s.keys[0]
		s.keys = s.keys[1:]
		delete(s.m, old)
	}
}

func (s *ledgerStampMap) del(k string) {
	if _, ok := s.m[k]; !ok {
		return
	}
	delete(s.m, k)
	for i, key := range s.keys {
		if key == k {
			s.keys = append(s.keys[:i], s.keys[i+1:]...)
			break
		}
	}
}

func (s *ledgerStampMap) stampCopy() map[string]int64 {
	out := make(map[string]int64, len(s.m))
	for k, v := range s.m {
		out[k] = v
	}
	return out
}

func (s *ledgerStampMap) keySet() map[string]bool {
	out := make(map[string]bool, len(s.m))
	for k := range s.m {
		out[k] = true
	}
	return out
}

type ReconcileLedger[T any] struct {
	Traits RowTraits[T]
	Now    func() int64
	Report func(VanishTelemetry)

	liveWrites          ledgerStampMap
	tombstones          ledgerStampMap
	pathDropped         ledgerStampMap
	pendingReplacements ledgerStampMap
}

func NewReconcileLedger[T any](traits RowTraits[T], now func() int64) *ReconcileLedger[T] {
	if now == nil {
		now = nowMS
	}
	return &ReconcileLedger[T]{Traits: traits, Now: now}
}

func (l *ReconcileLedger[T]) nowValue() int64 { return l.Now() }

func (l *ReconcileLedger[T]) MarkLiveWrite(id string, at int64) {
	l.liveWrites.set(id, at)
	l.pathDropped.del(id)
}

func (l *ReconcileLedger[T]) LiveWriteTime(id string) (int64, bool) {
	return l.liveWrites.get(id)
}

func (l *ReconcileLedger[T]) AddTombstone(id string, at int64) {
	l.tombstones.set(id, at)
}

func (l *ReconcileLedger[T]) IsTombstoned(id string) bool {
	_, ok := l.tombstones.get(id)
	return ok
}

func (l *ReconcileLedger[T]) MarkPathDropped(id string, at int64) {
	l.pathDropped.set(id, at)
}

func (l *ReconcileLedger[T]) IsPathDropped(id string) bool {
	_, ok := l.pathDropped.get(id)
	return ok
}

func (l *ReconcileLedger[T]) MarkPendingReplacement(id string, at int64) {
	l.pendingReplacements.set(id, at)
}

func (l *ReconcileLedger[T]) ClearPendingReplacement(id string) {
	l.pendingReplacements.del(id)
}

func (l *ReconcileLedger[T]) IsPendingReplacement(id string) bool {
	at, ok := l.pendingReplacements.get(id)
	if !ok {
		return false
	}
	if l.nowValue()-at > PendingReplacementTTLMS {
		l.pendingReplacements.del(id)
		return false
	}
	return true
}

func (l *ReconcileLedger[T]) recordDrops(ids []string) {
	if len(ids) == 0 {
		return
	}
	now := l.nowValue()
	for _, id := range ids {
		l.pathDropped.set(id, now)
	}
}

func (l *ReconcileLedger[T]) MergeLiveRow(prev []T, incoming T) ReconcileResult[T] {
	rows, dropped := MergeLiveRows(l.Traits, prev, incoming)
	l.recordDrops(dropped)
	if dropped == nil {
		dropped = []string{}
	}
	return ReconcileResult[T]{Rows: rows, Dropped: dropped}
}

func (l *ReconcileLedger[T]) ReconcileSnapshot(prev, snapshot []T, requestedAt int64) ReconcileResult[T] {
	result := ReconcileSnapshotRows(l.Traits, prev, snapshot, requestedAt, l.liveWrites.stampCopy(), l.tombstones.keySet())
	l.recordDrops(result.Dropped)
	return result
}

func (l *ReconcileLedger[T]) ApplyCacheMetadata(prevRows, cachedRows []T) []T {
	return ApplyCacheMetadataRows(l.Traits, prevRows, cachedRows, l.tombstones.keySet())
}

func (l *ReconcileLedger[T]) ReconcileResetBaseline(input ResetBaselineInput[T]) ResetBaselineResult[T] {
	merged := append([]string(nil), input.Tombstones...)
	for id := range l.tombstones.keySet() {
		merged = append(merged, id)
	}
	input.Tombstones = merged
	return ReconcileResetBaseline(l.Traits, input)
}

func (l *ReconcileLedger[T]) ApplyVanishGuard(prev, next []T) VanishGuardResult[T] {
	now := l.nowValue()
	for id, at := range l.pendingReplacements.stampCopy() {
		if now-at > PendingReplacementTTLMS {
			l.pendingReplacements.del(id)
		}
	}
	result := ApplyVanishGuardRows(l.Traits, prev, next, VanishGuardOptions{
		Now:                 now,
		LiveWrites:          l.liveWrites.stampCopy(),
		Tombstones:          l.tombstones.keySet(),
		PathDropped:         l.pathDropped.keySet(),
		PendingReplacements: l.pendingReplacements.stampCopy(),
	})
	if result.Telemetry != nil && l.Report != nil {
		l.Report(*result.Telemetry)
	}
	return result
}
