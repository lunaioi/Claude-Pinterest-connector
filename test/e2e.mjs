// End-to-end test: runs the connector locally with `wrangler dev`, points it at a
// pretend Pinterest (mock-pinterest.mjs), and walks through what Claude does:
// discover the server, register, sign in, get a token, then call every tool.
//
// Run with:  npm run test:e2e
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { startMockPinterest } from "./mock-pinterest.mjs";

const MOCK_PORT = 9999;
const DEV_PORT = 8799;
const BASE = `http://localhost:${DEV_PORT}`;
const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

let passed = 0;
const step = async (name, fn) => {
	await fn();
	passed += 1;
	console.log(`  ✓ ${name}`);
};

// ---- tiny cookie jar (the browser's job in real life) ----
const jar = new Map();
const storeCookies = (res) => {
	for (const line of res.headers.getSetCookie()) {
		const [pair] = line.split(";");
		const i = pair.indexOf("=");
		const name = pair.slice(0, i);
		const value = pair.slice(i + 1);
		if (/max-age=0/i.test(line) || value === "") jar.delete(name);
		else jar.set(name, value);
	}
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
const browser = async (url, init = {}) => {
	const res = await fetch(url, { ...init, redirect: "manual", headers: { ...(init.headers ?? {}), Cookie: cookieHeader() } });
	storeCookies(res);
	return res;
};

const persistDir = mkdtempSync(join(tmpdir(), "luna-e2e-"));
const mock = await startMockPinterest({ port: MOCK_PORT });
const mockBase = `http://localhost:${MOCK_PORT}`;
const vars = {
	PINTEREST_APP_ID: "test-app-id",
	PINTEREST_APP_SECRET: "test-app-secret",
	COOKIE_ENCRYPTION_KEY: "test-cookie-key-0123456789abcdef0123456789",
	ALLOWED_PINTEREST_USERS: "lunaioi",
	PINTEREST_API_BASE: `${mockBase}/v5`,
	PINTEREST_OAUTH_API_BASE: `${mockBase}/v5`,
	PINTEREST_AUTHORIZE_URL: `${mockBase}/oauth/`,
};
// Secrets are only read from env files, so the test settings go in a temporary one.
const envFile = join(persistDir, "test.env");
writeFileSync(envFile, Object.entries(vars).map(([k, v]) => `${k}=${v}`).join("\n"));
const dev = spawn(
	"npx",
	["wrangler", "dev", "--port", String(DEV_PORT), "--persist-to", join(persistDir, "state"), "--env-file", envFile],
	{ env: { ...process.env, WRANGLER_SEND_METRICS: "false", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true },
);
let devLog = "";
dev.stdout.on("data", (d) => (devLog += d));
dev.stderr.on("data", (d) => (devLog += d));

const cleanup = () => {
	// Stop wrangler and the workerd process it started (they share a process group).
	try {
		process.kill(-dev.pid, "SIGTERM");
	} catch {}
	mock.server.closeAllConnections();
	mock.close();
	rmSync(persistDir, { recursive: true, force: true });
};

try {
	// Wait for the local server to start.
	for (let i = 0; ; i++) {
		try {
			const r = await fetch(`${BASE}/`, { signal: AbortSignal.timeout(3000) });
			if (r.ok) break;
		} catch {
			if (i > 120) throw new Error(`wrangler dev did not start:\n${devLog}`);
			await new Promise((r) => setTimeout(r, 500));
		}
	}

	console.log("Discovery");
	let authServer;
	await step("home page, logo and privacy policy are served", async () => {
		const home = await fetch(`${BASE}/`);
		assert.equal(home.status, 200);
		assert.match(await home.text(), /LUNA Pin Helper/);
		const logo = await fetch(`${BASE}/logo.png`);
		assert.equal(logo.status, 200);
		assert.match(logo.headers.get("content-type") ?? "", /image\/png/);
		const privacy = await fetch(`${BASE}/privacy.html`);
		assert.equal(privacy.status, 200);
		assert.match(await privacy.text(), /Privacy Policy/);
	});
	await step("/mcp without a token answers 401 pointing at the resource metadata", async () => {
		const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
		assert.equal(res.status, 401);
		assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata="[^"]*oauth-protected-resource/);
	});
	await step("protected resource + authorization server metadata", async () => {
		const prm = await (await fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json();
		assert.equal(prm.resource, `${BASE}/mcp`);
		authServer = await (await fetch(`${BASE}/.well-known/oauth-authorization-server`)).json();
		assert.equal(authServer.registration_endpoint, `${BASE}/register`);
		assert.ok(authServer.code_challenge_methods_supported.includes("S256"));
	});

	console.log("Sign-in (as Claude would do it)");
	let clientId;
	await step("dynamic client registration with Claude's callback URL", async () => {
		const res = await fetch(authServer.registration_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ client_name: "Claude", redirect_uris: [CLAUDE_CALLBACK], token_endpoint_auth_method: "none" }),
		});
		assert.equal(res.status, 201);
		clientId = (await res.json()).client_id;
		assert.ok(clientId);
	});

	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const authorizeUrl = new URL(authServer.authorization_endpoint);
	Object.entries({
		response_type: "code",
		client_id: clientId,
		redirect_uri: CLAUDE_CALLBACK,
		code_challenge: challenge,
		code_challenge_method: "S256",
		state: "claude-state-123",
		resource: `${BASE}/mcp`,
	}).forEach(([k, v]) => authorizeUrl.searchParams.set(k, v));

	let pinterestRedirect;
	await step("approval page shows LUNA Pin Helper, then sends the browser to Pinterest", async () => {
		const page = await browser(authorizeUrl.href);
		assert.equal(page.status, 200);
		const html = await page.text();
		assert.match(html, /LUNA Pin Helper/);
		const fields = Object.fromEntries([...html.matchAll(/<input[^>]*type="hidden"[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
		assert.ok(fields.state && fields.csrf_token, "form has state and csrf_token");
		const res = await browser(`${BASE}/authorize`, { method: "POST", body: new URLSearchParams(fields) });
		assert.equal(res.status, 302, await res.clone().text());
		pinterestRedirect = new URL(res.headers.get("location"));
		assert.equal(pinterestRedirect.origin + pinterestRedirect.pathname, `${mockBase}/oauth/`);
		assert.equal(pinterestRedirect.searchParams.get("client_id"), "test-app-id");
		assert.equal(pinterestRedirect.searchParams.get("redirect_uri"), `${BASE}/callback`);
		assert.equal(pinterestRedirect.searchParams.get("response_type"), "code");
		assert.equal(pinterestRedirect.searchParams.get("scope"), "boards:read,boards:write,pins:read,pins:write,user_accounts:read");
	});

	let claudeCode;
	await step("Pinterest callback swaps the code, checks the user, returns to Claude", async () => {
		const res = await browser(`${BASE}/callback?code=good-code&state=${pinterestRedirect.searchParams.get("state")}`);
		assert.equal(res.status, 302, devLog.slice(-2000));
		const back = new URL(res.headers.get("location"));
		assert.equal(back.origin + back.pathname, CLAUDE_CALLBACK);
		assert.equal(back.searchParams.get("state"), "claude-state-123");
		claudeCode = back.searchParams.get("code");
		const tokenCall = mock.state.requests.find((r) => r.path === "/v5/oauth/token");
		const form = new URLSearchParams(tokenCall.body);
		assert.equal(form.get("grant_type"), "authorization_code");
		assert.equal(form.get("redirect_uri"), `${BASE}/callback`);
		assert.equal(tokenCall.headers.authorization, `Basic ${Buffer.from("test-app-id:test-app-secret").toString("base64")}`);
	});

	let accessToken;
	let refreshToken;
	await step("Claude exchanges its code (with PKCE) for tokens", async () => {
		const res = await fetch(authServer.token_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code: claudeCode, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, code_verifier: verifier }),
		});
		assert.equal(res.status, 200);
		const data = await res.json();
		accessToken = data.access_token;
		refreshToken = data.refresh_token;
		assert.ok(accessToken && refreshToken);
	});

	console.log("Tools");
	let rpcId = 0;
	const rpc = async (method, params, token = accessToken) => {
		const res = await fetch(`${BASE}/mcp`, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
			body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
		});
		const text = await res.text();
		assert.equal(res.status, 200, text);
		const payload = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:"))?.slice(5);
		const msg = JSON.parse(payload);
		assert.ok(!msg.error, JSON.stringify(msg.error));
		return msg.result;
	};
	const call = async (name, args = {}) => rpc("tools/call", { name, arguments: args });
	const text = (r) => r.content.map((c) => c.text).join("\n");

	await step("initialize + tools/list shows the three tools", async () => {
		const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
		assert.equal(init.serverInfo.name, "LUNA Pin Helper");
		const { tools } = await rpc("tools/list", {});
		assert.deepEqual(tools.map((t) => t.name).sort(), ["create_board", "create_pin", "list_boards"]);
		assert.equal(tools.find((t) => t.name === "list_boards").annotations.readOnlyHint, true);
	});
	await step("list_boards", async () => {
		const r = await call("list_boards");
		assert.ok(!r.isError, text(r));
		assert.match(text(r), /Roblox Game Guides \(ID: 1001\)/);
	});
	await step("create_board", async () => {
		const r = await call("create_board", { name: "LUNA Shop", description: "Printables and guides", privacy: "PUBLIC" });
		assert.ok(!r.isError, text(r));
		assert.match(text(r), /Created board "LUNA Shop"/);
	});
	await step("create_pin by board name sends the right body to Pinterest", async () => {
		const r = await call("create_pin", {
			board: "roblox game guides",
			image_url: "https://example.com/cover.png",
			title: "Build Your First Roblox Game in Under 4 Hours",
			description: "A step-by-step PDF guide. #roblox #gamedev",
			link: "https://ko-fi.com/llunaioi",
			alt_text: "Cover of the LUNA Roblox guide",
		});
		assert.ok(!r.isError, text(r));
		assert.match(text(r), /https:\/\/www\.pinterest\.com\/pin\/9000\//);
		const sent = JSON.parse(mock.state.requests.findLast((x) => x.path === "/v5/pins").body);
		assert.deepEqual(sent, {
			board_id: "1001",
			title: "Build Your First Roblox Game in Under 4 Hours",
			description: "A step-by-step PDF guide. #roblox #gamedev",
			link: "https://ko-fi.com/llunaioi",
			alt_text: "Cover of the LUNA Roblox guide",
			media_source: { source_type: "image_url", url: "https://example.com/cover.png" },
		});
	});
	await step("create_pin with an unknown board lists the real boards", async () => {
		const r = await call("create_pin", { board: "Nope", image_url: "https://example.com/a.png", title: "x" });
		assert.equal(r.isError, true);
		assert.match(text(r), /No board called "Nope".*Roblox Game Guides/s);
	});
	await step("create_pin rejects an over-long title before calling Pinterest", async () => {
		const before = mock.state.requests.length;
		const r = await call("create_pin", { board: "1001", image_url: "https://example.com/a.png", title: "x".repeat(101) });
		assert.equal(r.isError, true);
		assert.equal(mock.state.requests.length, before);
	});

	console.log("Token handling");
	await step("an expiring Pinterest token is refreshed automatically", async () => {
		// Make Pinterest's current token "expired": revoke it and sign in again with a short-lived one.
		mock.state.accessTokenLifetime = 60; // under the 5-minute refresh margin
		mock.state.validAccessTokens.clear();
		await signInAgain();
		const refreshesBefore = mock.state.requests.filter((r) => r.path === "/v5/oauth/token" && r.body.includes("refresh_token")).length;
		const r = await call("list_boards");
		assert.ok(!r.isError, text(r));
		const refreshes = mock.state.requests.filter((r) => r.path === "/v5/oauth/token" && r.body.includes("grant_type=refresh_token"));
		assert.equal(refreshes.length, refreshesBefore + 1);
		mock.state.accessTokenLifetime = 30 * 24 * 3600;
	});
	await step("Claude's own refresh token works", async () => {
		const res = await fetch(authServer.token_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
		});
		assert.equal(res.status, 200);
		accessToken = (await res.json()).access_token;
		const r = await call("list_boards");
		assert.ok(!r.isError, text(r));
	});
	await step("if access is removed on Pinterest, the tool asks to reconnect", async () => {
		mock.state.validAccessTokens.clear();
		mock.state.validRefreshTokens.clear();
		const r = await call("list_boards");
		assert.equal(r.isError, true);
		assert.match(text(r), /reconnect/i);
		// Stored tokens were deleted, so the next call also says reconnect without calling Pinterest.
		const before = mock.state.requests.length;
		const again = await call("list_boards");
		assert.match(text(again), /reconnect/i);
		assert.equal(mock.state.requests.length, before);
	});

	console.log("Access control");
	await step("a Pinterest account not on the allow-list is refused", async () => {
		mock.state.username = "someone-else";
		const res = await signInAgain({ expectFailure: true });
		assert.equal(res.status, 403);
		assert.match(await res.text(), /isn't allowed/);
		mock.state.username = "lunaioi";
	});
	await step("a wrong token is rejected", async () => {
		const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { Authorization: "Bearer nope", "Content-Type": "application/json" }, body: "{}" });
		assert.equal(res.status, 401);
	});

	console.log(`\nAll ${passed} checks passed.`);

	// Repeats the browser sign-in and updates accessToken (used by the token tests).
	async function signInAgain({ expectFailure = false } = {}) {
		const v = randomBytes(32).toString("base64url");
		const u = new URL(authorizeUrl);
		u.searchParams.set("code_challenge", createHash("sha256").update(v).digest("base64url"));
		const first = await browser(u.href); // approval remembered → straight to Pinterest
		assert.equal(first.status, 302);
		const to = new URL(first.headers.get("location"));
		const cb = await browser(`${BASE}/callback?code=good-code&state=${to.searchParams.get("state")}`);
		if (expectFailure) return cb;
		const code = new URL(cb.headers.get("location")).searchParams.get("code");
		const tok = await fetch(authServer.token_endpoint, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, code_verifier: v }),
		});
		const data = await tok.json();
		accessToken = data.access_token;
		refreshToken = data.refresh_token;
		return cb;
	}
} catch (err) {
	console.error(`\n✗ Failed after ${passed} passing checks:\n`, err);
	console.error("\n--- wrangler dev output (last part) ---\n", devLog.slice(-3000));
	process.exitCode = 1;
} finally {
	cleanup();
	setTimeout(() => process.exit(), 500).unref();
}
