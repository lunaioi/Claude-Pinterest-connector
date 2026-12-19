<p align="center"><img src="public/logo.png" width="96" alt="LUNA Pin Helper logo"></p>

# LUNA Pin Helper

A small server that lets **Claude** post to your **Pinterest**. You add it to Claude once as a *custom connector*, and then you can ask Claude, from your laptop, iPad or phone, things like:

> "Make a Pin for my Roblox guide on my Roblox Game Guides board, using this image, and link it to my Ko-fi shop."

It gives Claude three tools:

| Tool | What it does |
|---|---|
| `list_boards` | Shows your boards (name, ID, privacy, number of pins) |
| `create_board` | Makes a new board (public or secret) |
| `create_pin` | Publishes an image Pin: image link, title, description, destination link, board (by name or ID), optional alt text |

It is free to run on Cloudflare Workers' free plan.

---

## How it works (in plain words)

There are **two sign-ins chained together**:

```
 Claude ──▶ your server ──▶ Pinterest
   ▲            │                │
   └── token ───┘◀── tokens ─────┘
```

1. When you connect it in Claude, Claude opens **your server's** "Approve" page.
2. Your server sends you to **Pinterest's own website** to sign in and allow access. Your password only ever goes to Pinterest.
3. Pinterest gives your server keys (tokens). Your server **encrypts** them and stores them in Cloudflare.
4. Your server gives Claude its own separate key, so Claude can use the tools.

Your server only lets in the Pinterest account(s) you list in `ALLOWED_PINTEREST_USERS`, so even though its address is public, nobody else can use it.

Pinterest keys are refreshed automatically. If you don't use the connector for **60 days**, you'll be asked to sign in again.

---

## Setup (works from an iPad, all in the browser)

> 🛑 = a step where you create an account or publish something. Every step here is free.

### 1. Pinterest developer app ✅
Already done: your app is submitted. When Pinterest approves it, open **developers.pinterest.com → My apps → your app** and find:
- **App ID**
- **App secret key** (keep it private, like a password)

### 2. 🛑 Create a free Cloudflare account
Go to **dash.cloudflare.com/sign-up**. The Workers Free plan doesn't need a card.

When it asks you to choose a **workers.dev subdomain**, pick something like `lunaioi`. **Don't use the word "Pinterest"**: Pinterest's forms reject links containing it.

### 3. 🛑 Deploy the server from GitHub
1. In the Cloudflare dashboard, open **Workers & Pages**, then **Create application**.
2. Choose **Import a repository** → **GitHub**, and allow Cloudflare to see `lunaioi/Claude-Pinterest-connector`.
3. Select the repository and check the settings:
   - **Project name:** `luna-pin-helper`
   - **Deploy command:** `npx wrangler deploy` (usually already filled in)
4. Press **Deploy**. It takes a minute or two.
5. Your server's address will be:
   `https://luna-pin-helper.<your-subdomain>.workers.dev`

The storage for sign-in data (`OAUTH_KV`) is created automatically on this first deploy.

Opening the address now shows **"Setup not finished"**. That's expected: it lists the secrets still missing.

### 4. Add your secrets (never on GitHub)
In Cloudflare: **Workers & Pages → luna-pin-helper → Settings → Variables and Secrets → Add**. Add each one with **Type: Secret**:

| Name | Value |
|---|---|
| `PINTEREST_APP_ID` | Your Pinterest **App ID** |
| `PINTEREST_APP_SECRET` | Your Pinterest **App secret key** |
| `COOKIE_ENCRYPTION_KEY` | A long random password (30+ characters). On iPad/iPhone, the **Passwords** app can make one. You never need to type it again. |
| `ALLOWED_PINTEREST_USERS` | Your Pinterest **username** (the small grey name under your display name on your profile) |

Then open your server's address again. You should see the **LUNA Pin Helper** page.

> ⚠️ If you ever change `COOKIE_ENCRYPTION_KEY`, the saved sign-in can no longer be read, and you'll just need to reconnect in Claude.

### 5. Tell Pinterest your server's address
In **developers.pinterest.com → My apps → your app**, add this **Redirect URI** exactly:

```
https://luna-pin-helper.<your-subdomain>.workers.dev/callback
```

Use your real subdomain, `https`, and `/callback` at the end. This is **not** the claude.ai link: Pinterest sends you back to *your server*, and your server sends you back to Claude.

### 6. Add the connector to Claude
1. In Claude, go to **Settings → Connectors → Add custom connector**.
2. Name: `LUNA Pin Helper`
3. URL: `https://luna-pin-helper.<your-subdomain>.workers.dev/mcp` (note the **/mcp** at the end)
4. Sign-in method: leave it on automatic (OAuth / automatic registration). No client ID is needed.
5. Press **Add**, then **Connect**.
6. Press **Approve** on the LUNA page. Pinterest opens: sign in and allow access. You land back in Claude, connected.

Claude's free plan allows one custom connector, and this one appears on all your devices.

### 7. Try it
Ask Claude:
- "List my Pinterest boards."
- "Create a public board called LUNA Shop."
- "Create a Pin on LUNA Shop with this image: https://… Title it '…', description '…', and link it to https://ko-fi.com/llunaioi."

The image must be a **public https link to a JPG/PNG/WebP**, for example the image address of one of your Ko-fi product images.

---

## Trial access vs Standard access

New Pinterest apps start on **Trial access**: Pins you create are only visible to you, and there's a daily call limit. To post publicly you apply for **Standard access**, which needs a short demo video. See **[DEMO-VIDEO.md](DEMO-VIDEO.md)** for a shot-by-shot script.

If Pinterest answers `create_pin` with a "not allowed" error while on Trial, your app may have to use Pinterest's **sandbox** first. Edit `wrangler.jsonc` on GitHub (pencil icon), set `"PINTEREST_API_BASE": "https://api-sandbox.pinterest.com/v5"` and commit. Cloudflare redeploys automatically. Set it back to `""` once you have Standard access. (Change it in `wrangler.jsonc` rather than the Cloudflare dashboard: each deploy resets dashboard variables to what this file says.)

## Troubleshooting

| What you see | What to do |
|---|---|
| "Setup not finished" | Add the secrets it lists (step 4). |
| Pinterest says the redirect URI doesn't match | The Redirect URI in your Pinterest app must be exactly `https://…workers.dev/callback` (step 5). |
| "Account not allowed" | Put the username it shows into `ALLOWED_PINTEREST_USERS`. |
| Claude says to reconnect | Open Claude's connector settings and press Connect again. |
| `create_pin` says no board found | Ask Claude to list your boards and use the exact name or the ID. |

## Privacy
The privacy policy is in [PRIVACY.md](PRIVACY.md), and it's also served by your server at `/privacy.html`. The app stores only your encrypted Pinterest tokens and your Pinterest user ID/username.

---

## For developers

```bash
npm install          # .npmrc sets legacy-peer-deps
npm run type-check   # TypeScript
npm test             # end-to-end test: real OAuth flow + all tools against a pretend Pinterest
npm run dev          # local server on http://localhost:8788 (put secrets in .dev.vars, see .dev.vars.example)
```

| File | Purpose |
|---|---|
| `src/index.ts` | MCP tools and the OAuth provider (Claude ↔ server) |
| `src/auth-handler.ts` | Approval page, Pinterest sign-in redirect and `/callback` |
| `src/pinterest.ts` | Pinterest API v5 client (OAuth, boards, pins) |
| `src/token-store.ts` | Encrypted Pinterest token storage in KV with automatic refresh |
| `src/workers-oauth-utils.ts` | CSRF/state helpers from Cloudflare's MIT-licensed demo |
| `test/` | End-to-end test and the pretend Pinterest |
| `public/` | Logo and privacy page |

Built on [`@cloudflare/workers-oauth-provider`](https://www.npmjs.com/package/@cloudflare/workers-oauth-provider) and the [Model Context Protocol](https://modelcontextprotocol.io) SDK, adapted from Cloudflare's `remote-mcp-github-oauth` demo.
