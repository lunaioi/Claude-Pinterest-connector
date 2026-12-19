# Demo video for Pinterest Standard access

Pinterest asks for a short screen recording that shows **(1) the Pinterest sign-in (OAuth) in your app** and **(2) your app doing a real action**, such as creating a Pin. Here's a simple script that shows both clearly.

**Length:** 1–3 minutes. No voice-over is needed, but short captions help.
**Record with:** iPad/iPhone screen recording (Control Centre → ⏺), or any screen recorder on a computer.

## Before you record
- [ ] The connector works end to end (you've already made one test Pin).
- [ ] In Claude, **disconnect** the connector (Settings → Connectors → LUNA Pin Helper → Disconnect), so the sign-in appears on camera.
- [ ] Have an image link ready, for example your Roblox guide cover image.
- [ ] Close private tabs and notifications. Don't show your App secret or the Cloudflare secrets page.

## Shot list

| # | Show | Caption idea |
|---|---|---|
| 1 | Claude → Settings → Connectors, with **LUNA Pin Helper** listed | "LUNA Pin Helper connects Claude to my Pinterest account." |
| 2 | Press **Connect**. The **LUNA Pin Helper** approval page opens. Press **Approve**. | "Step 1: the user approves the app." |
| 3 | **Pinterest's own sign-in / permission page** appears, showing the app name and the permissions (boards, pins). Sign in if asked, then press **Allow / Give access**. | "Step 2: Pinterest OAuth: the user grants boards and pins access." |
| 4 | You land back in Claude, and the connector shows **Connected**. | "Connected." |
| 5 | In a chat, type: *"List my Pinterest boards."* Show the answer. | "Reading the user's own boards (boards:read)." |
| 6 | Type: *"Create a Pin on my Roblox Game Guides board with this image: https://…, title 'Build Your First Roblox Game in Under 4 Hours', description '…', link https://ko-fi.com/llunaioi."* Show Claude's reply with the Pin link. | "Creating a Pin (pins:write)." |
| 7 | Tap the Pin link, or open Pinterest, and show the **new Pin on the board**. | "The Pin is live on the user's board." |

## Tips
- Go slowly and pause a second on each screen, especially the Pinterest permission page.
- If Pinterest's application form asks for a description, use the "App purpose" text from the app form.
- Upload the video unlisted (for example, YouTube "Unlisted" or a Google Drive link set to "anyone with the link") if the form asks for a link.
