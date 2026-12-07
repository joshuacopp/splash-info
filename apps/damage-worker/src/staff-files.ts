// Staff-only claim files (2026-12-07).
//
// `/claims-api/photo/...` is public so a customer can see their own photos and
// so emailed links work. But every file under `claims/{claim_id}/` was public
// the same way, including the internal ones -- quotes, receipts and check
// requests (payee, amount, approver signatures) -- and their names follow
// from the claim id, which the customer is given. Those three types now need
// either a signed-in session with the "claims" tool (the admin pages, which
// load them same-origin with the session cookie) or a signed link (the quote
// link in the AP / Incidents check-request email, whose readers may have no
// login). Customer photos and the claim summary PDF are unchanged.
//
// A file is staff-only when its claim_photos row says so (any row, deleted or
// not), or when its name is a check request (`Req_...pdf`, `.../checkreq/...`)
// even if no row exists. Anything else stays public, exactly as before.

export const STAFF_ONLY_PHOTO_TYPES = ["Quote", "Check Request", "Receipt"] as const;

/** Name-only test: check-request PDFs are recognisable without a lookup. */
export function looksLikeCheckRequest(r2Key: string): boolean {
  const name = r2Key.slice(r2Key.lastIndexOf("/") + 1);
  return /^Req_.*\.pdf$/i.test(name) || r2Key.includes("/checkreq/");
}

/**
 * True when the object at `r2Key` must not be served anonymously. Throws on a
 * D1 failure; the caller treats that as "can't tell" and refuses anonymous
 * access rather than guess.
 */
export async function isStaffOnlyClaimFile(db: D1Database, r2Key: string): Promise<boolean> {
  if (looksLikeCheckRequest(r2Key)) return true;
  const placeholders = STAFF_ONLY_PHOTO_TYPES.map(() => "?").join(",");
  const row = await db
    .prepare(`SELECT 1 AS hit FROM claim_photos WHERE r2_key = ? AND photo_type IN (${placeholders}) LIMIT 1`)
    .bind(r2Key, ...STAFF_ONLY_PHOTO_TYPES)
    .first<{ hit: number }>();
  return !!row;
}

// ---- signed links ---------------------------------------------------------
// HMAC-SHA256 over a labelled message, keyed by the worker's service key (no
// new secret to provision). The label keeps this signature from being valid
// for anything else signed with the same key. No expiry: the link lives as
// long as the email it was sent in, like the claim itself.

const SIGN_LABEL = "splash-claim-file-link:v1:";

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(SIGN_LABEL + message)));
  let hex = "";
  for (const b of sig) hex += b.toString(16).padStart(2, "0");
  return hex.slice(0, 40); // 160 bits
}

export async function signClaimFileKey(secret: string, r2Key: string): Promise<string> {
  return hmacHex(secret, r2Key);
}

export async function verifyClaimFileSig(secret: string | undefined, r2Key: string, sig: string | null): Promise<boolean> {
  if (!secret || !sig || !/^[0-9a-f]{40}$/.test(sig)) return false;
  const expected = await hmacHex(secret, r2Key);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}

/** Staff files must not sit in a shared cache. */
export function makePrivate(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "private, max-age=300");
  return out;
}
