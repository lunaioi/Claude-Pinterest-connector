/**
 * The web pages and sign-in steps of the connector:
 *
 *   Claude ──(1)──▶ /authorize  : we show a "connect LUNA Pin Helper?" page
 *          ◀─(2)──               then send the browser to Pinterest
 *   Pinterest ─(3)─▶ /callback  : Pinterest sends back a one-time code; we swap it
 *                                 for tokens, check the account is allowed, store
 *                                 the tokens encrypted, then send the browser back
 *                                 to Claude with its own token.
 *
 * Adapted from Cloudflare's remote-mcp-github-oauth demo (MIT licence).
 */
import type { AuthRequest, OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { Hono } from "hono";
import { buildAuthorizeUrl, exchangeCode, getUserAccount, pinterestConfig } from "./pinterest";
import { saveTokens } from "./token-store";
import {
	addApprovedClient,
	bindStateToSession,
	createOAuthState,
	generateCSRFProtection,
	isClientApproved,
	OAuthError,
	renderApprovalDialog,
	sanitizeText,
	validateCSRFToken,
	validateOAuthState,
} from "./workers-oauth-utils";

export const APP_NAME = "LUNA Pin Helper";

/** What Claude's token carries about the signed-in user (stored encrypted by the OAuth library). */
export type Props = {
	/** Our key for the user's stored Pinterest tokens. */
	userId: string;
	username: string;
};

type Bindings = Env & { OAUTH_PROVIDER: OAuthHelpers };
const app = new Hono<{ Bindings: Bindings }>();

app.get("/", (c) =>
	c.html(
		page(
			APP_NAME,
			`<p>This is a private connector that lets Claude create boards and Pins on its owner's account to promote the LUNA shop.</p>
			 <p>To use it, add <code>${sanitizeText(new URL("/mcp", c.req.url).href)}</code> as a custom connector in Claude.</p>
			 <p><a href="/privacy.html">Privacy policy</a></p>`,
		),
	),
);

app.get("/authorize", async (c) => {
	const oauthReqInfo = await c.env.OAUTH_PROVIDER.parseAuthRequest(c.req.raw);
	const { clientId } = oauthReqInfo;
	if (!clientId) return c.text("Invalid request", 400);

	// Already approved in this browser before: skip straight to Pinterest.
	if (await isClientApproved(c.req.raw, clientId, c.env.COOKIE_ENCRYPTION_KEY)) {
		const { stateToken } = await createOAuthState(oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie } = await bindStateToSession(stateToken);
		return redirectToPinterest(c.req.raw, c.env, stateToken, { "Set-Cookie": setCookie });
	}

	const { token: csrfToken, setCookie } = generateCSRFProtection();
	return renderApprovalDialog(c.req.raw, {
		client: await c.env.OAUTH_PROVIDER.lookupClient(clientId),
		csrfToken,
		server: {
			name: APP_NAME,
			logo: new URL("/logo.png", c.req.url).href,
			description:
				"Lets Claude see your boards, create boards and publish Pins on your own account. You'll sign in on Pinterest's own website next.",
		},
		setCookie,
		state: { oauthReqInfo },
	});
});

app.post("/authorize", async (c) => {
	try {
		const formData = await c.req.raw.formData();
		validateCSRFToken(formData, c.req.raw);

		const encodedState = formData.get("state");
		if (!encodedState || typeof encodedState !== "string") return c.text("Missing state in form data", 400);

		let state: { oauthReqInfo?: AuthRequest };
		try {
			state = JSON.parse(atob(encodedState));
		} catch {
			return c.text("Invalid state data", 400);
		}
		if (!state.oauthReqInfo?.clientId) return c.text("Invalid request", 400);

		const approvedClientCookie = await addApprovedClient(
			c.req.raw,
			state.oauthReqInfo.clientId,
			c.env.COOKIE_ENCRYPTION_KEY,
		);
		const { stateToken } = await createOAuthState(state.oauthReqInfo, c.env.OAUTH_KV);
		const { setCookie: sessionBindingCookie } = await bindStateToSession(stateToken);

		const headers = new Headers();
		headers.append("Set-Cookie", approvedClientCookie);
		headers.append("Set-Cookie", sessionBindingCookie);
		return redirectToPinterest(c.req.raw, c.env, stateToken, headers);
	} catch (error: any) {
		console.error("POST /authorize error:", error);
		if (error instanceof OAuthError) return error.toResponse();
		return c.text("Something went wrong. Please try connecting again.", 500);
	}
});

function redirectToPinterest(request: Request, env: Env, stateToken: string, headers: HeadersInit) {
	const location = buildAuthorizeUrl(pinterestConfig(env), callbackUrl(request), stateToken);
	const h = new Headers(headers);
	h.set("Location", location);
	return new Response(null, { status: 302, headers: h });
}

/** The address Pinterest sends people back to. It must be registered in the Pinterest app. */
function callbackUrl(request: Request) {
	return new URL("/callback", request.url).href;
}

app.get("/callback", async (c) => {
	// Pinterest sends ?error=... if the person clicked "Cancel" / declined.
	if (c.req.query("error")) {
		return c.html(page("Not connected", "<p>Pinterest access wasn't approved, so nothing was connected. You can close this window.</p>"), 400);
	}

	let oauthReqInfo: AuthRequest;
	let clearSessionCookie: string;
	try {
		const result = await validateOAuthState(c.req.raw, c.env.OAUTH_KV);
		oauthReqInfo = result.oauthReqInfo;
		clearSessionCookie = result.clearCookie;
	} catch (error: any) {
		if (error instanceof OAuthError) return error.toResponse();
		return c.text("Internal server error", 500);
	}
	if (!oauthReqInfo.clientId) return c.text("Invalid OAuth request data", 400);

	const code = c.req.query("code");
	if (!code) return c.text("Missing code from Pinterest", 400);

	const cfg = pinterestConfig(c.env);
	let tokens;
	let account;
	try {
		tokens = await exchangeCode(cfg, code, callbackUrl(c.req.raw));
		account = await getUserAccount(cfg, tokens.accessToken);
	} catch (error: any) {
		console.error("Pinterest sign-in failed:", error);
		return c.html(page("Sign-in failed", `<p>Pinterest sign-in didn't work: ${sanitizeText(String(error?.message ?? error))}</p><p>Please try connecting again.</p>`), 502);
	}

	const username = (account.username ?? "").trim();
	if (!isAllowed(c.env, username)) {
		return c.html(
			page(
				"Account not allowed",
				`<p>The Pinterest account <strong>${sanitizeText(username || "(unknown)")}</strong> isn't allowed to use this connector.</p>
				 <p>If this is your connector, add that username to the <code>ALLOWED_PINTEREST_USERS</code> setting and try again.</p>`,
			),
			403,
		);
	}

	const userId = account.id || username;
	await saveTokens(c.env.OAUTH_KV, c.env.COOKIE_ENCRYPTION_KEY, userId, tokens);

	const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
		metadata: { label: username },
		props: { userId, username } satisfies Props,
		request: oauthReqInfo,
		scope: oauthReqInfo.scope,
		userId,
	});

	const headers = new Headers({ Location: redirectTo });
	if (clearSessionCookie) headers.set("Set-Cookie", clearSessionCookie);
	return new Response(null, { status: 302, headers });
});

/** Only Pinterest usernames listed in ALLOWED_PINTEREST_USERS may connect. */
export function isAllowed(env: Env, username: string): boolean {
	const allowed = (env.ALLOWED_PINTEREST_USERS ?? "")
		.split(/[\s,]+/)
		.map((u) => u.trim().replace(/^@/, "").toLowerCase())
		.filter(Boolean);
	return username !== "" && allowed.includes(username.toLowerCase());
}

function page(title: string, body: string) {
	return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${sanitizeText(title)} – ${APP_NAME}</title><link rel="icon" href="/logo.png">
<style>body{margin:0;background:#FFF4F8;color:#2a1530;font:17px/1.6 system-ui,-apple-system,Segoe UI,sans-serif}
main{max-width:620px;margin:0 auto;padding:56px 24px}header{display:flex;align-items:center;gap:14px;margin-bottom:24px}
header img{width:56px;height:56px;border-radius:14px}h1{font-size:1.7rem;color:#3B1E3F;margin:0}a{color:#C2357A}
code{background:#fff;padding:2px 6px;border-radius:6px;word-break:break-all}</style></head>
<body><main><header><img src="/logo.png" alt=""><h1>${sanitizeText(title)}</h1></header>${body}</main></body></html>`;
}

export { app as AuthHandler };
