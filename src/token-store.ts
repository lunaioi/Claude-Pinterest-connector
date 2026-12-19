/**
 * Keeps each user's Pinterest tokens in Workers KV, encrypted with AES-GCM.
 * The encryption key is derived from the COOKIE_ENCRYPTION_KEY secret, so the
 * stored data is unreadable without that secret.
 */
import {
	type PinterestConfig,
	type PinterestTokens,
	ReauthRequiredError,
	refreshTokens,
} from "./pinterest";

/** Refresh the access token if it expires within this window. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const keyFor = (userId: string) => `pinterest-tokens:${userId}`;

async function deriveKey(secret: string): Promise<CryptoKey> {
	const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{
			name: "HKDF",
			hash: "SHA-256",
			salt: new TextEncoder().encode("luna-pin-helper"),
			info: new TextEncoder().encode("pinterest-token-store-v1"),
		},
		base,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

const toB64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function saveTokens(kv: KVNamespace, secret: string, userId: string, tokens: PinterestTokens) {
	const key = await deriveKey(secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const plain = new TextEncoder().encode(JSON.stringify(tokens));
	const cipher = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
	// Let KV drop the entry by itself once the refresh token can no longer be used.
	const ttlSeconds = Math.floor((tokens.refreshTokenExpiresAt - Date.now()) / 1000);
	await kv.put(keyFor(userId), JSON.stringify({ iv: toB64(iv), data: toB64(cipher) }), {
		expirationTtl: Math.max(ttlSeconds, 60),
	});
}

export async function loadTokens(kv: KVNamespace, secret: string, userId: string): Promise<PinterestTokens | null> {
	const raw = await kv.get(keyFor(userId));
	if (!raw) return null;
	try {
		const { iv, data } = JSON.parse(raw) as { iv: string; data: string };
		const key = await deriveKey(secret);
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, key, fromB64(data));
		return JSON.parse(new TextDecoder().decode(plain)) as PinterestTokens;
	} catch {
		// Wrong key (for example, the secret was changed) or damaged data.
		return null;
	}
}

export function deleteTokens(kv: KVNamespace, userId: string) {
	return kv.delete(keyFor(userId));
}

/**
 * Returns an access token that is good for at least a few more minutes,
 * refreshing and re-saving it if needed. If Pinterest says the sign-in is no
 * longer valid, the stored tokens are deleted and the user is asked to reconnect.
 */
export async function getValidAccessToken(
	kv: KVNamespace,
	secret: string,
	cfg: PinterestConfig,
	userId: string,
): Promise<string> {
	const tokens = await loadTokens(kv, secret, userId);
	if (!tokens) throw new ReauthRequiredError();
	if (tokens.accessTokenExpiresAt - Date.now() > REFRESH_MARGIN_MS) {
		return tokens.accessToken;
	}
	try {
		const fresh = await refreshTokens(cfg, tokens);
		await saveTokens(kv, secret, userId, fresh);
		return fresh.accessToken;
	} catch (err) {
		if (err instanceof ReauthRequiredError) await deleteTokens(kv, userId);
		throw err;
	}
}
