// A pretend Pinterest used by the end-to-end test. It imitates only the parts the
// connector uses: the approval page, /v5/oauth/token, /v5/user_account,
// /v5/boards and /v5/pins. Every request is recorded so the test can check it.
import http from "node:http";

export function startMockPinterest({ port = 9999, appId = "test-app-id", appSecret = "test-app-secret" } = {}) {
	const state = {
		requests: [],
		username: "lunaioi",
		accessTokenLifetime: 30 * 24 * 3600,
		tokenCounter: 0,
		validAccessTokens: new Set(),
		validRefreshTokens: new Set(),
		boards: [
			{ id: "1001", name: "Roblox Game Guides", description: "Guides for making games", privacy: "PUBLIC", pin_count: 2 },
			{ id: "1002", name: "Study Printables", description: null, privacy: "PUBLIC", pin_count: 1 },
		],
		pins: [],
		failNextApiCallWith: null,
	};

	const issueTokens = () => {
		state.tokenCounter += 1;
		const access = `access-${state.tokenCounter}`;
		const refresh = `refresh-${state.tokenCounter}`;
		state.validAccessTokens.add(access);
		state.validRefreshTokens.add(refresh);
		return {
			access_token: access,
			refresh_token: refresh,
			token_type: "bearer",
			expires_in: state.accessTokenLifetime,
			refresh_token_expires_in: 60 * 24 * 3600,
			scope: "boards:read,boards:write,pins:read,pins:write,user_accounts:read",
		};
	};

	const server = http.createServer(async (req, res) => {
		const url = new URL(req.url, `http://localhost:${port}`);
		let body = "";
		for await (const chunk of req) body += chunk;
		state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
		const json = (status, data) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(data));
		};

		if (url.pathname === "/v5/oauth/token" && req.method === "POST") {
			const expected = `Basic ${Buffer.from(`${appId}:${appSecret}`).toString("base64")}`;
			if (req.headers.authorization !== expected) return json(401, { code: 2, message: "Authentication failed." });
			if (!String(req.headers["content-type"]).startsWith("application/x-www-form-urlencoded")) {
				return json(400, { code: 1, message: "Wrong content type" });
			}
			const form = new URLSearchParams(body);
			if (form.get("grant_type") === "authorization_code") {
				if (form.get("code") !== "good-code") return json(400, { code: 1, message: "Invalid code" });
				return json(200, issueTokens());
			}
			if (form.get("grant_type") === "refresh_token") {
				if (!state.validRefreshTokens.has(form.get("refresh_token"))) return json(400, { code: 1, message: "Invalid refresh token" });
				return json(200, issueTokens());
			}
			return json(400, { code: 1, message: "Unsupported grant" });
		}

		if (url.pathname.startsWith("/v5/")) {
			const token = String(req.headers.authorization ?? "").replace(/^Bearer /, "");
			if (!state.validAccessTokens.has(token)) return json(401, { code: 2, message: "Authentication failed." });
			if (state.failNextApiCallWith) {
				const status = state.failNextApiCallWith;
				state.failNextApiCallWith = null;
				return json(status, { code: 99, message: `Simulated ${status}` });
			}
		}

		if (url.pathname === "/v5/user_account" && req.method === "GET") {
			return json(200, { username: state.username, id: `id-${state.username}`, account_type: "BUSINESS", business_name: "LUNAIOI" });
		}
		if (url.pathname === "/v5/boards" && req.method === "GET") {
			return json(200, { items: state.boards, bookmark: null });
		}
		if (url.pathname === "/v5/boards" && req.method === "POST") {
			const input = JSON.parse(body);
			const board = { id: String(2000 + state.boards.length), name: input.name, description: input.description ?? null, privacy: input.privacy ?? "PUBLIC", pin_count: 0 };
			state.boards.push(board);
			return json(201, board);
		}
		if (url.pathname === "/v5/pins" && req.method === "POST") {
			const input = JSON.parse(body);
			if (!state.boards.some((b) => b.id === input.board_id)) return json(404, { code: 40, message: "Board not found." });
			const pin = { id: String(9000 + state.pins.length), ...input };
			state.pins.push(pin);
			return json(201, pin);
		}
		json(404, { code: 404, message: "Not found" });
	});

	return new Promise((resolve) => server.listen(port, () => resolve({ server, state, close: () => server.close() })));
}
