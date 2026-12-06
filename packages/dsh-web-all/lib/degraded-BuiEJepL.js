//#region src/state.ts
const KEY = Symbol.for("dsh-web-all.shell-state");
function shellState() {
	const registry = globalThis;
	return registry[KEY] ??= {
		activeRows: /* @__PURE__ */ new Set(),
		degraded: /* @__PURE__ */ new Map(),
		healthRoutes: { count: 0 }
	};
}
//#endregion
//#region src/degraded.ts
const DEGRADED_REASON_MAX = 500;
function failureReason(error, maxLength = 500) {
	const line = ((error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "").trim();
	const reason = line === "" ? "unknown failure" : line;
	return reason.length <= maxLength ? reason : reason.slice(0, maxLength - 3) + "...";
}
function recordDegraded(plugin, stage, error) {
	const message = error instanceof Error ? error.stack ?? error.message : String(error);
	console.error(`[dsh-web-all] plugin degraded (${stage}): ${plugin}\n${message}`);
	shellState().degraded.set(plugin, {
		plugin,
		stage,
		message,
		reason: failureReason(error),
		at: (/* @__PURE__ */ new Date()).toISOString()
	});
}
function clearDegraded(plugin) {
	shellState().degraded.delete(plugin);
}
function listDegraded() {
	return [...shellState().degraded.values()];
}
function _resetDegradedForTest() {
	shellState().degraded.clear();
}
//#endregion
export { listDegraded as a, failureReason as i, _resetDegradedForTest as n, recordDegraded as o, clearDegraded as r, shellState as s, DEGRADED_REASON_MAX as t };

//# sourceMappingURL=degraded-BuiEJepL.js.map