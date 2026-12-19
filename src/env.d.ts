// Secrets added in the Cloudflare dashboard (never in code or on GitHub).
// `wrangler types` only knows about the settings in wrangler.jsonc, so these are listed here.
interface LunaSecrets {
	PINTEREST_APP_ID: string;
	PINTEREST_APP_SECRET: string;
	COOKIE_ENCRYPTION_KEY: string;
	ALLOWED_PINTEREST_USERS: string;
}
interface Env extends LunaSecrets {}
declare namespace Cloudflare {
	interface Env extends LunaSecrets {}
}
