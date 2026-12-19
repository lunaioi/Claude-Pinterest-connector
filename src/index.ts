/**
 * LUNA Pin Helper: a remote MCP server that lets Claude list boards,
 * create boards and create Pins on the signed-in user's own account.
 *
 * Request flow:
 *   /mcp                    → MCP tools (needs a token Claude got by signing in)
 *   /authorize, /callback   → sign-in pages (auth-handler.ts)
 *   /register, /token, /.well-known/* → handled by the OAuth library
 *   /logo.png, /privacy.html → static files in /public
 */
import { env as workerEnv } from "cloudflare:workers";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp/server";
import { z } from "zod";
import { APP_NAME, AuthHandler, type Props } from "./auth-handler";
import {
	type Board,
	createBoard,
	createPin,
	listBoards,
	PinterestError,
	pinterestConfig,
	pinUrl,
	ReauthRequiredError,
} from "./pinterest";
import { deleteTokens, getValidAccessToken } from "./token-store";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const fail = (text: string): ToolResult => ({ content: [{ type: "text", text }], isError: true });

/** Runs a tool with a valid Pinterest token, turning errors into friendly messages. */
async function withPinterest(env: Env, run: (token: string) => Promise<ToolResult>): Promise<ToolResult> {
	const props = getMcpAuthContext()?.props as Props | undefined;
	if (!props?.userId) return fail("Not signed in to Pinterest. Please reconnect the connector in Claude's settings.");
	const cfg = pinterestConfig(env);
	try {
		const token = await getValidAccessToken(env.OAUTH_KV, env.COOKIE_ENCRYPTION_KEY, cfg, props.userId);
		return await run(token);
	} catch (err) {
		if (err instanceof PinterestError && err.status === 401) {
			// Access was removed on Pinterest's side: forget the stored tokens.
			await deleteTokens(env.OAUTH_KV, props.userId);
			return fail(new ReauthRequiredError().message);
		}
		if (err instanceof ReauthRequiredError || err instanceof PinterestError) return fail(err.message);
		console.error("Unexpected tool error:", err);
		return fail("Something unexpected went wrong talking to Pinterest. Please try again.");
	}
}

/** Accepts a board ID or a board name (case-insensitive) and returns the board ID. */
async function resolveBoardId(env: Env, token: string, board: string): Promise<{ id: string; name: string } | string> {
	const boards = await listBoards(pinterestConfig(env), token);
	const byId = boards.find((b) => b.id === board.trim());
	if (byId) return { id: byId.id, name: byId.name };
	const wanted = board.trim().toLowerCase();
	const byName = boards.filter((b) => b.name.trim().toLowerCase() === wanted);
	if (byName.length === 1) return { id: byName[0].id, name: byName[0].name };
	if (byName.length > 1) {
		return `More than one board is called "${board}". Use the board ID instead: ${byName.map((b) => b.id).join(", ")}.`;
	}
	const names = boards.map((b) => `"${b.name}"`).join(", ") || "(no boards yet)";
	return `No board called "${board}" was found. Your boards are: ${names}. You can create one with create_board.`;
}

function describeBoard(b: Board) {
	const bits = [`${b.name} (ID: ${b.id})`];
	if (b.privacy) bits.push(b.privacy.toLowerCase());
	if (typeof b.pin_count === "number") bits.push(`${b.pin_count} pins`);
	if (b.description) bits.push(`"${b.description}"`);
	return `- ${bits.join(" · ")}`;
}

const httpsUrl = z
	.string()
	.trim()
	.url()
	.refine((u) => u.startsWith("https://"), "Must start with https://");

export function createServer(env: Env) {
	const server = new McpServer({ name: APP_NAME, version: "0.1.0" });

	server.registerTool(
		"list_boards",
		{
			title: "List Pinterest boards",
			description: "Lists the boards on the signed-in Pinterest account, with each board's ID, name, privacy and pin count.",
			inputSchema: z.object({}),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async () =>
			withPinterest(env, async (token) => {
				const boards = await listBoards(pinterestConfig(env), token);
				if (boards.length === 0) return ok("This account has no boards yet. Use create_board to make one.");
				return ok(`Found ${boards.length} board(s):\n${boards.map(describeBoard).join("\n")}`);
			}),
	);

	server.registerTool(
		"create_board",
		{
			title: "Create a Pinterest board",
			description: "Creates a new board on the signed-in Pinterest account.",
			inputSchema: z.object({
				name: z.string().trim().min(1).max(180).describe("Board name, e.g. 'Roblox Game Guides'."),
				description: z.string().trim().max(500).optional().describe("Optional board description."),
				privacy: z
					.enum(["PUBLIC", "SECRET"])
					.default("PUBLIC")
					.describe("PUBLIC (anyone can see it) or SECRET (only you)."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		async ({ name, description, privacy }) =>
			withPinterest(env, async (token) => {
				const board = await createBoard(pinterestConfig(env), token, { name, description, privacy });
				return ok(`Created board "${board.name}" (ID: ${board.id}, ${String(board.privacy ?? privacy).toLowerCase()}).`);
			}),
	);

	server.registerTool(
		"create_pin",
		{
			title: "Create a Pinterest Pin",
			description:
				"Publishes a new image Pin to one of the signed-in account's boards. The image must be a public https URL of a JPG/PNG/WebP image. Pinterest's limits: title 100 characters, description 800, alt text 500.",
			inputSchema: z.object({
				board: z.string().trim().min(1).describe("Board ID or exact board name (see list_boards)."),
				image_url: httpsUrl.describe("Public https link to the image to pin."),
				title: z.string().trim().max(100).describe("Pin title (max 100 characters)."),
				description: z.string().trim().max(800).optional().describe("Pin description (max 800 characters). Hashtags and keywords help people find it."),
				link: httpsUrl.max(2048).optional().describe("Where people go when they click the Pin, e.g. your Ko-fi shop item."),
				alt_text: z.string().trim().max(500).optional().describe("Short description of the image for people using screen readers."),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
		},
		async ({ board, image_url, title, description, link, alt_text }) =>
			withPinterest(env, async (token) => {
				const target = await resolveBoardId(env, token, board);
				if (typeof target === "string") return fail(target);
				const pin = await createPin(pinterestConfig(env), token, {
					board_id: target.id,
					image_url,
					title,
					description,
					link,
					alt_text,
				});
				return ok(`Created Pin "${title}" on board "${target.name}".\nPin ID: ${pin.id}\nView it: ${pinUrl(pin.id)}`);
			}),
	);

	return server;
}

// The OAuth library checks Claude's token, then passes the user's Props here;
// tools read them with getMcpAuthContext().
const mcpHandler = createMcpHandler(() => createServer(workerEnv));
const apiHandler = {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return mcpHandler(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;

/** Claude's sign-in lasts as long as Pinterest's refresh token: 60 days since last use. */
const SIXTY_DAYS = 60 * 24 * 60 * 60;

const providers = new Map<string, OAuthProvider<Env>>();

/**
 * The OAuth library needs to know the public /mcp address. Set MCP_RESOURCE to
 * pin it; otherwise it is worked out from the address the request came in on,
 * so no extra setup is needed after deploying.
 */
function providerFor(request: Request, env: Env) {
	const resource = env.MCP_RESOURCE || new URL("/mcp", request.url).href;
	let provider = providers.get(resource);
	if (!provider) {
		provider = new OAuthProvider<Env>({
			apiHandler,
			apiRoute: "/mcp",
			authorizeEndpoint: "/authorize",
			clientRegistrationEndpoint: "/register",
			tokenEndpoint: "/token",
			defaultHandler: AuthHandler as any,
			resourceMetadata: { resource, resource_name: APP_NAME },
			refreshTokenTTL: SIXTY_DAYS,
			refreshTokenIdleTTL: SIXTY_DAYS,
		});
		providers.set(resource, provider);
	}
	return provider;
}

const REQUIRED_SECRETS = ["PINTEREST_APP_ID", "PINTEREST_APP_SECRET", "COOKIE_ENCRYPTION_KEY", "ALLOWED_PINTEREST_USERS"] as const;

/** Shows a clear message instead of a crash if a secret hasn't been added yet. */
function setupProblem(env: Env): Response | null {
	const missing = REQUIRED_SECRETS.filter((name) => !String(env[name] ?? "").trim());
	if (!env.OAUTH_KV) missing.push("OAUTH_KV (storage)" as never);
	if (missing.length === 0) return null;
	const list = missing.map((m) => `<li><code>${m}</code></li>`).join("");
	return new Response(
		`<!DOCTYPE html><meta charset="utf-8"><title>Setup not finished</title><body style="font:17px/1.6 system-ui;max-width:600px;margin:48px auto;padding:0 24px;color:#2a1530;background:#FFF4F8"><h1 style="color:#3B1E3F">Setup not finished</h1><p>${APP_NAME} is running, but these settings haven't been added yet:</p><ul>${list}</ul><p>Add them in the Cloudflare dashboard under your Worker → <strong>Settings → Variables and Secrets</strong>, then try again.</p></body>`,
		{ status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } },
	);
}

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext) {
		return setupProblem(env) ?? providerFor(request, env).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
