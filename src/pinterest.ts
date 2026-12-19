/**
 * A small client for the parts of the Pinterest API v5 this connector uses:
 * the OAuth sign-in (code exchange and token refresh), the signed-in account,
 * boards and pins.
 */

/** Scopes we ask Pinterest for. user_accounts:read lets us check who signed in. */
export const PINTEREST_SCOPES = [
	"boards:read",
	"boards:write",
	"pins:read",
	"pins:write",
	"user_accounts:read",
];

export const DEFAULTS = {
	authorizeUrl: "https://www.pinterest.com/oauth/",
	apiBase: "https://api.pinterest.com/v5",
};

/** Settings that come from wrangler.jsonc "vars" (or .dev.vars when testing). */
export interface PinterestConfig {
	appId: string;
	appSecret: string;
	/** Where pins and boards are created. Production by default; can point at the sandbox. */
	apiBase: string;
	/** Where the OAuth token endpoint lives. Always production unless testing. */
	oauthApiBase: string;
	authorizeUrl: string;
}

export function pinterestConfig(env: Env): PinterestConfig {
	return {
		appId: env.PINTEREST_APP_ID,
		appSecret: env.PINTEREST_APP_SECRET,
		apiBase: trimSlash(env.PINTEREST_API_BASE || DEFAULTS.apiBase),
		oauthApiBase: trimSlash(env.PINTEREST_OAUTH_API_BASE || DEFAULTS.apiBase),
		authorizeUrl: env.PINTEREST_AUTHORIZE_URL || DEFAULTS.authorizeUrl,
	};
}

function trimSlash(url: string) {
	return url.replace(/\/+$/, "");
}

/** What we keep after a successful sign-in or refresh. Times are Unix milliseconds. */
export interface PinterestTokens {
	accessToken: string;
	accessTokenExpiresAt: number;
	refreshToken: string;
	refreshTokenExpiresAt: number;
	scope: string;
}

/** An error from Pinterest, with a friendly message we can show to Claude. */
export class PinterestError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code?: number | string,
	) {
		super(message);
		this.name = "PinterestError";
	}
}

/** Thrown when the stored sign-in no longer works and the user has to connect again. */
export class ReauthRequiredError extends Error {
	constructor(message = "Pinterest sign-in has expired or was removed. Please reconnect the connector in Claude's settings.") {
		super(message);
		this.name = "ReauthRequiredError";
	}
}

/** Builds the Pinterest page where the user approves access. */
export function buildAuthorizeUrl(cfg: PinterestConfig, redirectUri: string, state: string): string {
	const url = new URL(cfg.authorizeUrl);
	url.searchParams.set("client_id", cfg.appId);
	url.searchParams.set("redirect_uri", redirectUri);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("scope", PINTEREST_SCOPES.join(","));
	url.searchParams.set("state", state);
	return url.href;
}

/** Swaps the one-time code from Pinterest's redirect for access and refresh tokens. */
export function exchangeCode(cfg: PinterestConfig, code: string, redirectUri: string): Promise<PinterestTokens> {
	return tokenRequest(cfg, {
		grant_type: "authorization_code",
		code,
		redirect_uri: redirectUri,
	});
}

/**
 * Gets a fresh access token. Pinterest's "continuous" refresh tokens last 60 days
 * and are renewed on each refresh, so a regularly used connector stays signed in.
 */
export async function refreshTokens(cfg: PinterestConfig, current: PinterestTokens): Promise<PinterestTokens> {
	const next = await tokenRequest(cfg, {
		grant_type: "refresh_token",
		refresh_token: current.refreshToken,
	});
	// If Pinterest doesn't send a new refresh token, keep using the old one.
	if (!next.refreshToken) {
		next.refreshToken = current.refreshToken;
		next.refreshTokenExpiresAt = current.refreshTokenExpiresAt;
	}
	return next;
}

async function tokenRequest(cfg: PinterestConfig, body: Record<string, string>): Promise<PinterestTokens> {
	const res = await fetch(`${cfg.oauthApiBase}/oauth/token`, {
		method: "POST",
		headers: {
			Authorization: `Basic ${btoa(`${cfg.appId}:${cfg.appSecret}`)}`,
			"Content-Type": "application/x-www-form-urlencoded",
			Accept: "application/json",
		},
		body: new URLSearchParams(body).toString(),
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok || typeof data.access_token !== "string") {
		// 400/401 from the token endpoint means the code or refresh token is no good.
		if (res.status === 400 || res.status === 401) {
			throw new ReauthRequiredError();
		}
		throw new PinterestError(describeError(data, res.status), res.status, data.code as number | undefined);
	}
	const now = Date.now();
	const expiresIn = Number(data.expires_in) || 0;
	const refreshExpiresAt =
		typeof data.refresh_token_expires_at === "number"
			? data.refresh_token_expires_at * 1000
			: now + (Number(data.refresh_token_expires_in) || 60 * 24 * 3600) * 1000;
	return {
		accessToken: data.access_token,
		accessTokenExpiresAt: now + expiresIn * 1000,
		refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
		refreshTokenExpiresAt: refreshExpiresAt,
		scope: typeof data.scope === "string" ? data.scope : "",
	};
}

/** Calls the Pinterest API with the user's access token. */
export async function api<T>(
	cfg: PinterestConfig,
	accessToken: string,
	method: "GET" | "POST",
	path: string,
	options: { query?: Record<string, string | undefined>; body?: unknown; base?: string } = {},
): Promise<T> {
	const url = new URL(`${options.base ?? cfg.apiBase}${path}`);
	for (const [k, v] of Object.entries(options.query ?? {})) {
		if (v !== undefined && v !== "") url.searchParams.set(k, v);
	}
	const res = await fetch(url.href, {
		method,
		headers: {
			Authorization: `Bearer ${accessToken}`,
			Accept: "application/json",
			...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
		},
		body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
	});
	const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		throw new PinterestError(describeError(data, res.status), res.status, data.code as number | undefined);
	}
	return data as T;
}

function describeError(data: Record<string, unknown>, status: number): string {
	const message = typeof data.message === "string" ? data.message : "";
	const hints: Record<number, string> = {
		401: "Pinterest rejected the sign-in. Try reconnecting the connector.",
		403: "Pinterest says this app isn't allowed to do that yet. With Trial access, some actions may need the sandbox or Standard access.",
		404: "Pinterest couldn't find that board or item. Check the board ID with list_boards.",
		429: "Pinterest's rate limit was reached. Wait a while and try again.",
	};
	const hint = hints[status] ?? `Pinterest returned an error (HTTP ${status}).`;
	return message ? `${hint} Details: ${message}` : hint;
}

// ---------- Typed helpers for the calls we make ----------

export interface UserAccount {
	username?: string;
	id?: string;
	business_name?: string | null;
	account_type?: string;
}

export interface Board {
	id: string;
	name: string;
	description?: string | null;
	privacy?: "PUBLIC" | "PROTECTED" | "SECRET";
	pin_count?: number;
}

export interface Pin {
	id: string;
	title?: string | null;
	link?: string | null;
	board_id?: string;
}

export function getUserAccount(cfg: PinterestConfig, token: string) {
	// The account lookup always goes to production: it identifies who signed in.
	return api<UserAccount>(cfg, token, "GET", "/user_account", { base: cfg.oauthApiBase });
}

/** Lists all the user's boards, following Pinterest's page bookmarks (up to `max`). */
export async function listBoards(cfg: PinterestConfig, token: string, max = 250): Promise<Board[]> {
	const boards: Board[] = [];
	let bookmark: string | undefined;
	do {
		const page = await api<{ items: Board[]; bookmark?: string | null }>(cfg, token, "GET", "/boards", {
			query: { page_size: "100", bookmark },
		});
		boards.push(...(page.items ?? []));
		bookmark = page.bookmark ?? undefined;
	} while (bookmark && boards.length < max);
	return boards.slice(0, max);
}

export function createBoard(
	cfg: PinterestConfig,
	token: string,
	input: { name: string; description?: string; privacy?: "PUBLIC" | "SECRET" },
) {
	return api<Board>(cfg, token, "POST", "/boards", { body: input });
}

export function createPin(
	cfg: PinterestConfig,
	token: string,
	input: {
		board_id: string;
		image_url: string;
		title?: string;
		description?: string;
		link?: string;
		alt_text?: string;
	},
) {
	return api<Pin>(cfg, token, "POST", "/pins", {
		body: {
			board_id: input.board_id,
			title: input.title,
			description: input.description,
			link: input.link,
			alt_text: input.alt_text,
			media_source: { source_type: "image_url", url: input.image_url },
		},
	});
}

export function pinUrl(pinId: string) {
	return `https://www.pinterest.com/pin/${pinId}/`;
}
