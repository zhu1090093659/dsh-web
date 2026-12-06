import { bindings, defineConfig, exports, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "dsh-market",
		compatibilityDate: "2026-08-01",
		entrypoint: "src/index.js",
		observability: {
			enabled: true,
		},
		assets: {
			// Static site assets live in wrangler.config.ts; runWorkerFirst keeps the API,
			// /app.js and the document root on the Worker.
			runWorkerFirst: [
				"/api/*",
				"/.well-known/*",
				"/",
				"/index.html",
				"/app.js",
			],
		},
		triggers: [
			// The wildcard zone route needs "/*": without a path it matches only "/", and
			// relay hostnames fell through to the DNS origin (2026-09-02). Custom domains
			// stay dashboard-managed because declaring one route replaces the worker's
			// whole domain list.
			triggers.fetch({
				pattern: "*.dsh-market.com/*",
				zone: "dsh-market.com",
			}),
			// The scheduled handler refreshes badges, rollups and summary cache so no
			// request path runs a full-table scan.
			triggers.scheduled({
				schedule: "*/30 * * * *",
			}),
		],
		// One Durable Object per relay instance (idFromName); additive until a lease
		// flips to mode 'bridge'.
		// This exports ledger is Cloudflare's Durable Object class registry, not the D1 migrations.
		exports: {
			RelayBridge: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// CF_API_TOKEN (Tunnel Edit; DNS Edit on dsh-market.com), CF_ACCOUNT_ID and
			// CF_ZONE_ID are read from secrets; without all three claims answer 503.
			// RELAY_MODE is the deployment-wide default: absent means "bridge"; "quick"
			// rolls back to the tunnel proxy and "named" selects named tunnels. A
			// per-lease relay_leases.mode overrides it. Bridge is default because tunnels
			// cost four account calls against the shared 1200/300s account budget.
			DB: bindings.d1({
				name: "dsh-market",
				id: "95f4e8ae-444a-46d0-98be-c367a9dbe6e8",
			}),
			// tv.dsh-market.com is forwarded to the telemetry-view worker; /app.js stays
			// worker-first for its same-origin script.
			TELEMETRY_VIEW: bindings.worker({
				worker: "dsh-market-telemetry-view",
			}),
			RELAY_BRIDGE: bindings.durableObject({
				worker: "dsh-market",
				exportName: "RelayBridge",
			}),
			ASSETS: bindings.assets(),
		},
	},
});
