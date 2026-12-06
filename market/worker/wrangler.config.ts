import { defineWranglerConfig } from "wrangler/experimental-config";

// Wrangler owns the static asset directory; the rest is in cloudflare.config.ts.
export default defineWranglerConfig({
	assetsDirectory: "../dist",
});
