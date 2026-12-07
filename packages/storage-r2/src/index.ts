// R2 helpers for the Splash MaxPass system. Currently used only by the
// damage worker; exposed as a shared package so future workers (e.g., a
// receipts/voucher service) can reuse the upload primitives.
//
// Key layout in `splash-vehicle-claims` bucket:
//   claims/{claimId}/{type-slug}_{n}.{ext}   — photos + docs
//   submissions/{claimId}.json                — full claim JSON archive
//   failed_submissions/{claimId}.json         — Power Automate failure fallback
//
// Brand asset URL constants live in ./assets (already populated in Step 3
// before this package was ported).

export { ASSETS, type AssetKey } from "./assets.js";

/**
 * Minimal Cloudflare Images binding shape — only the methods we use.
 * Defined locally so the package doesn't pin to a specific
 * @cloudflare/workers-types version that may or may not export the type.
 */
export interface ImagesBinding {
  input(stream: ReadableStream): {
    output(opts: { format: string }): Promise<{
      response(): Response;
    }>;
  };
}

/* ============================================================
 * Helpers
 * ============================================================ */

/**
 * Generate a claim ID like `BIN-20260502-143055-AB12` for an arbitrary
 * instant. Format is `LOC-YYYYMMDD-HHMMSS-XXXX` (UTC) — identical to
 * `generateClaimId`; only the clock source differs.
 *
 * Needed by the JotForm historic seed: `generateClaimId` stamps
 * `new Date()`, which would encode the *run* date into every backfilled
 * claim id and make the ids useless for eyeballing. Pass the submission's
 * timestamp instead so the id encodes when the incident was reported.
 *
 * A caller seeding from a date-only value should still pass a full Date —
 * if every claim at one location lands at 00:00:00 the 4-char random
 * suffix becomes the only thing keeping ids distinct.
 */
export function generateClaimIdAt(
  location: string | null | undefined,
  at: Date
): string {
  const when =
    at instanceof Date && !Number.isNaN(at.getTime()) ? at : new Date();
  const dateStr = when.toISOString().slice(0, 10).replace(/-/g, "");
  const timeStr = when.toISOString().slice(11, 19).replace(/:/g, "");
  // 8 characters from the platform CSPRNG (2026-12-07; was 4 from
  // Math.random). The claim id is what a customer's PDF and photo links hang
  // on, so the random tail is the only unguessable part. Existing ids keep
  // their 4-character tail; nothing parses its length.
  const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  let random = "";
  for (const b of bytes) random += ALPHABET.charAt(b % 36);
  const locCode = (location ?? "UNK").substring(0, 3).toUpperCase();
  return `${locCode}-${dateStr}-${timeStr}-${random}`;
}

/**
 * Generate a claim ID like `BIN-20260502-143055-AB12` for right now.
 * Source: legacy/damagemanager.js:243 generateClaimId.
 */
export function generateClaimId(location: string | null | undefined): string {
  return generateClaimIdAt(location, new Date());
}

/**
 * Detect HEIC/HEIF files by extension or MIME type.
 * Source: legacy/damagemanager.js:252 isHeicFile.
 */
export function isHeicFile(file: File): boolean {
  const ext = (file.name.split(".").pop() ?? "").toLowerCase();
  const type = (file.type ?? "").toLowerCase();
  return (
    ext === "heic" ||
    ext === "heif" ||
    type === "image/heic" ||
    type === "image/heif" ||
    type === "image/heic-sequence" ||
    type === "image/heif-sequence"
  );
}

/* ============================================================
 * Photo upload
 * ============================================================ */

export interface UploadClaimPhotoArgs {
  bucket: R2Bucket;
  file: File;
  claimId: string;
  /** Human-friendly category, e.g. "Vehicle Overview" / "VIN" / "Damage". */
  photoType: string;
  /** Index within the category (0-based on input, +1 in the key). */
  index: number;
  /** Optional Cloudflare Images binding for HEIC→JPEG conversion. When
   *  undefined, HEIC files are stored as-is. */
  images?: ImagesBinding;
}

export interface UploadClaimPhotoResult {
  key: string;
  contentType: string;
  /** Final extension after any HEIC→JPEG conversion. */
  ext: string;
}

/**
 * Upload one photo to the claims bucket. HEIC inputs are converted to JPEG
 * via the Images binding when provided; otherwise stored as-is.
 *
 * Source: legacy/damagemanager.js:260 uploadToR2.
 *
 * Returns null on failure (logged via console.error). Caller should treat
 * null as "skip this photo" — submission JSON in R2 still preserves the
 * record (per the unconditional saveSubmissionToR2 contract).
 */
export async function uploadClaimPhoto(
  args: UploadClaimPhotoArgs
): Promise<UploadClaimPhotoResult | null> {
  const { bucket, file, claimId, photoType, index, images } = args;
  try {
    let ext = (file.name.split(".").pop() ?? "jpg").toLowerCase();
    const sanitizedType = photoType.replace(/\s+/g, "_").toLowerCase();

    let body: ArrayBuffer;
    let contentType = file.type || "application/octet-stream";

    if (isHeicFile(file) && images) {
      try {
        const result = await images.input(file.stream()).output({ format: "image/jpeg" });
        body = await result.response().arrayBuffer();
        ext = "jpg";
        contentType = "image/jpeg";
      } catch (convErr) {
        console.error("HEIC->JPEG conversion failed for", file.name, convErr);
        body = await file.arrayBuffer();
      }
    } else {
      body = await file.arrayBuffer();
    }

    const key = `claims/${claimId}/${sanitizedType}_${index + 1}.${ext}`;

    await bucket.put(key, body, {
      httpMetadata: { contentType },
      customMetadata: {
        claimId,
        photoType,
        originalName: file.name,
        uploadedAt: new Date().toISOString()
      }
    });

    return { key, contentType, ext };
  } catch (error) {
    console.error("R2 upload error:", error);
    return null;
  }
}

/* ============================================================
 * Submission JSON archives
 * ============================================================ */

/**
 * Save the full claim JSON to R2 unconditionally (canonical record even if
 * Power Automate / D1 fail downstream). Matches gotcha #287:
 * "Photos and submission JSON go to R2 unconditionally — even if Power
 * Automate fails".
 *
 * Source: legacy/damagemanager.js:318 saveSubmissionToR2.
 */
export async function saveClaimSubmission(
  bucket: R2Bucket,
  claimData: { claimId: string } & Record<string, unknown>
): Promise<void> {
  try {
    const key = `submissions/${claimData.claimId}.json`;
    await bucket.put(key, JSON.stringify(claimData, null, 2), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: {
        savedAt: new Date().toISOString(),
        claimId: claimData.claimId
      }
    });
  } catch (error) {
    // Log but don't throw — pipeline must continue.
    console.error("Failed to save submission JSON to R2:", error);
  }
}

/**
 * Save submission JSON to the failed-submissions prefix when Power Automate
 * rejects the claim. Separate from saveClaimSubmission so the canonical
 * archive stays untouched.
 *
 * Source: legacy/damagemanager.js:301 saveFailedSubmission.
 */
export async function saveFailedSubmission(
  bucket: R2Bucket,
  claimData: { claimId: string } & Record<string, unknown>,
  reason = "Power Automate POST failed"
): Promise<void> {
  try {
    const key = `failed_submissions/${claimData.claimId}.json`;
    await bucket.put(key, JSON.stringify(claimData, null, 2), {
      httpMetadata: { contentType: "application/json" },
      customMetadata: {
        failedAt: new Date().toISOString(),
        reason
      }
    });
  } catch (error) {
    console.error("Failed to save submission to R2:", error);
  }
}

/* ============================================================
 * Photo serving
 * ============================================================ */

/**
 * True when a content-type / key names a HEIC/HEIF image. Browsers other
 * than Safari can't decode HEIC in an <img> tag, so these must be
 * transcoded to JPEG before serving to the admin viewer.
 */
export function isHeicContentType(
  contentType: string | null | undefined,
  key?: string | null
): boolean {
  const ct = (contentType ?? "").toLowerCase();
  if (
    ct === "image/heic" ||
    ct === "image/heif" ||
    ct === "image/heic-sequence" ||
    ct === "image/heif-sequence"
  ) {
    return true;
  }
  const ext = (key ?? "").split(".").pop()?.toLowerCase();
  return ext === "heic" || ext === "heif";
}

/**
 * Types the claim photo route may hand to the browser to render inline. The
 * stored type comes from the uploader (the legacy multipart claim path takes
 * file.type as sent), so anything else -- text/html, image/svg+xml, script --
 * would otherwise render as a live page on splashcarwashes.info, with staff
 * cookies. Those are sent as a download in a sandbox instead.
 */
const INLINE_SAFE_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/tiff",
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
  "application/pdf"
]);

function servingHeaders(contentType: string, key: string): Headers {
  const headers = new Headers();
  headers.set("Content-Type", contentType);
  headers.set("Cache-Control", "public, max-age=86400");
  headers.set("X-Content-Type-Options", "nosniff");
  const bare = contentType.split(";")[0]!.trim().toLowerCase();
  if (!INLINE_SAFE_TYPES.has(bare)) {
    const name = (key.split("/").pop() ?? "download").replace(/["\\\r\n]/g, "_");
    headers.set("Content-Disposition", `attachment; filename="${name}"`);
    headers.set("Content-Security-Policy", "sandbox");
  }
  return headers;
}

/**
 * Build the serving Response for an R2 object, transcoding HEIC/HEIF to
 * JPEG on the fly when a Cloudflare Images binding is available. Shared by
 * serveClaimPhoto (legacy `claims/` keys) and the worker's serveR2KeyDirect
 * (Brief 146 `claim-uploads/` keys) so both prefixes preview identically.
 *
 * When the object isn't HEIC, or no Images binding is passed, the original
 * bytes are streamed through unchanged (behaviour-preserving). A failed
 * conversion falls back to the original bytes rather than erroring.
 */
export async function buildPhotoResponse(
  object: R2ObjectBody,
  key: string,
  images?: ImagesBinding
): Promise<Response> {
  const storedType = object.httpMetadata?.contentType ?? "image/jpeg";

  if (images && isHeicContentType(storedType, key)) {
    // Buffer the source bytes up front so a failed conversion can still
    // fall back to the original (the body stream is single-use — feeding it
    // to images.input() consumes it).
    const original = await object.arrayBuffer();
    try {
      const converted = await images
        .input(new Response(original).body as ReadableStream)
        .output({ format: "image/jpeg" });
      return new Response(converted.response().body, {
        headers: servingHeaders("image/jpeg", key)
      });
    } catch (convErr) {
      // Serve the original bytes — a broken preview is better than a 500,
      // and the viewer's "Open original" still lets staff download the file.
      console.error("[serve] HEIC->JPEG conversion failed for", key, convErr);
      return new Response(original, { headers: servingHeaders(storedType, key) });
    }
  }

  return new Response(object.body, { headers: servingHeaders(storedType, key) });
}

/**
 * Serve a photo by R2 key suffix (the path after `claims/`). Returns 404
 * when the object is missing. 24-hour cache control matches the legacy
 * behavior.
 *
 * Source: legacy/damagemanager.js:5666 serveR2Photo.
 *
 * The damage-worker route `/claims-api/photo/{rest}` calls this with
 * the `{rest}` portion (everything after `claims-api/photo/`). The legacy
 * prepended "claims/" before the lookup — we preserve that here.
 *
 * When `images` is supplied, HEIC/HEIF objects are transcoded to JPEG so
 * non-Safari browsers can render the preview. Optional for back-compat.
 */
export async function serveClaimPhoto(
  bucket: R2Bucket,
  photoPathSuffix: string,
  images?: ImagesBinding
): Promise<Response> {
  try {
    const key = `claims/${photoPathSuffix}`;
    const object = await bucket.get(key);
    if (!object) {
      return new Response("Photo not found", { status: 404 });
    }
    return await buildPhotoResponse(object, key, images);
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown error";
    return new Response("Error fetching photo: " + message, { status: 500 });
  }
}
