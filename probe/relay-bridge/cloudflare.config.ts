import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
	worker: {
		name: "dsh-relay-bridge-probe",
		compatibilityDate: "2026-08-18",
		entrypoint: "src/probe.ts",
		observability: {
			enabled: true,
		},
		env: {
			PROBE_INSTANCE: bindings.text("shadow-1"),
			BRIDGE: bindings.durableObject({
				worker: "dsh-relay-bridge-probe",
				exportName: "RelayBridge",
			}),
		},
		// RelayBridge keeps its SQLite storage; no data migration is involved.
		exports: {
			RelayBridge: exports.durableObject({ storage: "sqlite" }),
		},
	},
});
