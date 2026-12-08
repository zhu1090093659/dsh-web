import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "dsh-market-telemetry-view",
		compatibilityDate: "2026-08-01",
		entrypoint: "src/index.js",
		observability: {
			enabled: true,
		},
		domains: [
			"tv.dsh-market.com",
		],
		env: {
			// A public fetch would re-enter the market worker chain and trigger loop protection.
			MARKET: bindings.worker({
				worker: "dsh-market",
			}),
		},
	},
});
