// Check Request PDF generation + storage + email pipeline.
//
// Source: legacy/damagemanager.js:2186-2408. Field-by-field port — drift
// in the AcroForm field names or the webhook payload shape breaks
// downstream Power Automate / SharePoint integrations.
//
// PDF library: pdf-lib (pure JS, ArrayBuffer-based, Workers-compatible).
// Confirmed compatible with the Workers runtime under nodejs_compat — no
// native deps, no fs.
//
// Template: env.R2_BUCKET object at key "templates/check-request.pdf".
// The operator MUST upload the AcroForm template to that key before any
// transition that triggers PDF generation can succeed. When the template
// is missing, the worker logs an activity row noting the failure and
// continues — the status transition itself is never rolled back.

import { signClaimFileKey } from "./staff-files.js";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { fileTypeFromBuffer } from "file-type";
import type { ClaimPhotoRow, ClaimRow } from "@splash/types/claims";
import type { ImagesBinding } from "@splash/storage-r2";

const CHECK_REQUEST_TEMPLATE_KEY = "templates/check-request.pdf";

/**
 * Brief 171 — quote-append size guard. Quotes larger than this are NOT
 * embedded into the check-request PDF (the bundled PDF rides Power
 * Automate's base64-in-webhook payload; an oversized quote would push the
 * total past PA's ~4 MB inbound ceiling). Oversized quotes fall back to
 * a link in the webhook instead of being bundled.
 */
const QUOTE_BUNDLE_MAX_BYTES = 5 * 1024 * 1024; // 5 MB raw quote file

interface CheckRequestFields {
  date: string;
  location: string;
  email: string;
  phone: string;
  amount: string;
  makeOutTo: string;
  addressLines: string[];
  explanation: string;
  incidentNumber: string;
  requestorSignature: string;
  approvalSignature: string;
}

/**
 * Fill the AcroForm template and return the resulting PDF bytes.
 * Source: legacy/damagemanager.js:2205 generateCheckRequestPdf.
 *
 * AcroForm field names match the template exactly — do not rename without
 * updating the template (or vice versa).
 *
 * Brief 171 — also appends the approved quote (when supplied) as extra
 * page(s) AFTER the form fill but BEFORE `form.flatten()` / `save()`.
 * `quoteBundled` reports whether the append succeeded; callers thread it
 * through to the webhook payload so PA can decide whether to surface the
 * "View Quote" link. The quote-append step is fully fail-soft — any
 * failure logs and returns `quoteBundled: false`; the check-request PDF
 * itself always saves.
 */
export async function generateCheckRequestPdf(
  bucket: R2Bucket,
  fields: CheckRequestFields,
  quote?: ClaimPhotoRow,
  images?: ImagesBinding,
  // Feature 3 — claim summary PDF bytes to merge into the check request as
  // extra page(s) after the quote. When absent/empty the check request is
  // built exactly as before. Fail-soft: a merge failure returns
  // claimSummaryBundled=false and the caller falls back to a link.
  claimSummaryBytes?: Uint8Array | null,
  // Historic backfill only — PNG bytes of the signatures captured on the
  // original JotForm check request. Live call sites omit this and the two
  // signature fields stay plain text exactly as before.
  signatureImages?: SignatureImages | null
): Promise<{ pdfBytes: Uint8Array; quoteBundled: boolean; claimSummaryBundled: boolean }> {
  const templateObj = await bucket.get(CHECK_REQUEST_TEMPLATE_KEY);
  if (!templateObj) {
    throw new Error(
      `Check request template not found in R2 at ${CHECK_REQUEST_TEMPLATE_KEY}`
    );
  }
  const templateBytes = await templateObj.arrayBuffer();

  const pdfDoc = await PDFDocument.load(templateBytes);
  const form = pdfDoc.getForm();

  // The template's fields carry a FIXED font size, so a long value (an email
  // in "Signature of Requestor") ran past the box edge and was clipped. For
  // single-line fields, shrink the size just enough to fit -- never grow it,
  // so short values look exactly as before. Measured in Helvetica, the font
  // pdf-lib uses when it regenerates the appearance at flatten.
  const measureFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const MIN_FONT_SIZE = 6;
  const fitToWidth = (field: ReturnType<typeof form.getTextField>, text: string) => {
    if (!text || field.isMultiline()) return;
    const widget = field.acroField.getWidgets()[0];
    if (!widget) return;
    const da = field.acroField.getDefaultAppearance() ?? "";
    const current = Number(/([\d.]+)\s+Tf/.exec(da)?.[1] ?? "0");
    if (!current) return; // 0 = auto-size; the viewer already fits it
    const usable = widget.getRectangle().width - 4; // pdf-lib's 2pt padding each side
    const needed = measureFont.widthOfTextAtSize(text, current);
    if (needed <= usable) return;
    const fitted = Math.max(MIN_FONT_SIZE, Math.floor((current * usable) / needed * 10) / 10);
    field.setFontSize(fitted);
  };

  const setIf = (name: string, value: string | null | undefined) => {
    if (value === null || value === undefined) return;
    try {
      const field = form.getTextField(name);
      field.setText(String(value));
      fitToWidth(field, String(value));
    } catch (err) {
      console.warn(
        `generateCheckRequestPdf: could not set field "${name}":`,
        err instanceof Error ? err.message : err
      );
    }
  };

  setIf("Date", fields.date);
  setIf("Location", fields.location);
  setIf("Email", fields.email);
  setIf("Phone Number", fields.phone);
  setIf("Dollar Amount", fields.amount);
  setIf("Check Made out to", fields.makeOutTo);
  setIf("Address Line 1", fields.addressLines[0] ?? "");
  setIf("Address Line 2", fields.addressLines[1] ?? "");
  setIf("Address Line 3", fields.addressLines[2] ?? "");
  setIf("Address Line 4", fields.addressLines[3] ?? "");
  setIf("Explanation", fields.explanation);
  setIf("Incident Number", fields.incidentNumber);
  // When a real signature image is supplied the text goes in blank — the
  // drawn PNG replaces it. Two writers in the same box would overlap.
  setIf(
    "Signature of Requestor",
    signatureImages?.requestor ? "" : fields.requestorSignature
  );
  setIf("Approval", signatureImages?.approval ? "" : fields.approvalSignature);

  // Rects must be read BEFORE flatten — flatten destroys the widgets. The
  // drawing itself happens after, so nothing the form renders sits on top.
  const signatureTargets = signatureImages
    ? [
        { bytes: signatureImages.requestor, rect: widgetRectOf(pdfDoc, form, "Signature of Requestor") },
        { bytes: signatureImages.approval, rect: widgetRectOf(pdfDoc, form, "Approval") }
      ]
    : [];

  // Brief 171 — append the approved quote pages BEFORE flatten/save.
  // `appendQuoteToPdf` never throws; on failure it just returns false and
  // we fall back to the link in the webhook payload.
  let quoteBundled = false;
  if (quote) {
    quoteBundled = await appendQuoteToPdf(pdfDoc, bucket, images, quote);
  }

  // Feature 3 — append the claim summary pages AFTER the quote (order:
  // check-request form → quote → claim summary). Same copy-pages mechanism
  // as the PDF-quote branch; never throws.
  let claimSummaryBundled = false;
  if (claimSummaryBytes && claimSummaryBytes.length > 0) {
    claimSummaryBundled = await appendClaimSummaryToPdf(pdfDoc, claimSummaryBytes);
  }

  // Flatten the form so AP receives a non-editable PDF. Failures here are
  // non-fatal — better an unflattened PDF than no PDF. The appended quote
  // pages have no form fields (PDF branch) or are drawn-content images,
  // so flatten remains safe.
  try {
    form.flatten();
  } catch (err) {
    console.warn(
      "generateCheckRequestPdf: flatten failed (continuing unflattened):",
      err instanceof Error ? err.message : err
    );
  }

  // Post-flatten so the drawn signature is the only thing in the box.
  for (const target of signatureTargets) {
    if (!target.bytes || !target.rect) continue;
    await drawSignatureImage(pdfDoc, target.rect, target.bytes);
  }

  const pdfBytes = await pdfDoc.save();
  return { pdfBytes, quoteBundled, claimSummaryBundled };
}

/** PNG bytes for the two signature boxes. Historic backfill only. */
export interface SignatureImages {
  requestor?: Uint8Array | null;
  approval?: Uint8Array | null;
}

interface WidgetRect {
  pageIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Page + rectangle of a text field's first widget, or null if the field is
 * missing / has no widget / isn't on a page we can identify. Never throws —
 * a signature that can't be placed is a cosmetic loss, not a failed backfill.
 */
function widgetRectOf(
  pdfDoc: PDFDocument,
  form: ReturnType<PDFDocument["getForm"]>,
  fieldName: string
): WidgetRect | null {
  try {
    const widget = form.getTextField(fieldName).acroField.getWidgets()[0];
    if (!widget) return null;
    const rect = widget.getRectangle();
    const pageRef = widget.P();
    const pageIndex = pdfDoc
      .getPages()
      .findIndex((p) => pageRef && p.ref === pageRef);
    return {
      pageIndex: pageIndex >= 0 ? pageIndex : 0,
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height
    };
  } catch {
    return null;
  }
}

/**
 * Draw a signature PNG centred inside `rect`, preserving aspect ratio and
 * leaving a small margin so the stroke doesn't touch the box edge. Fail-soft.
 */
async function drawSignatureImage(
  pdfDoc: PDFDocument,
  rect: WidgetRect,
  bytes: Uint8Array
): Promise<boolean> {
  try {
    const png = await pdfDoc.embedPng(bytes);
    const boxW = rect.width * 0.94;
    const boxH = rect.height * 0.9;
    const scale = Math.min(boxW / png.width, boxH / png.height);
    if (!Number.isFinite(scale) || scale <= 0) return false;
    const drawW = png.width * scale;
    const drawH = png.height * scale;
    const page = pdfDoc.getPage(rect.pageIndex);
    page.drawImage(png, {
      x: rect.x + (rect.width - drawW) / 2,
      y: rect.y + (rect.height - drawH) / 2,
      width: drawW,
      height: drawH
    });
    return true;
  } catch (err) {
    console.warn(
      "[checkreq.signature] draw failed (continuing without image):",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/**
 * Feature 3 — append every page of a claim summary PDF to `pdfDoc`. Same
 * copy-pages mechanism as the PDF-quote branch. Returns true when the pages
 * were merged, false on load/copy failure (caller falls back to a link in
 * the webhook payload). NEVER throws.
 */
async function appendClaimSummaryToPdf(
  pdfDoc: PDFDocument,
  bytes: Uint8Array
): Promise<boolean> {
  try {
    let src: PDFDocument;
    try {
      src = await PDFDocument.load(bytes);
    } catch (loadErr) {
      console.warn(
        "[checkreq.claim] append failed (fallback to link): claim summary PDF load threw:",
        loadErr instanceof Error ? loadErr.message : loadErr
      );
      return false;
    }
    const pages = await pdfDoc.copyPages(src, src.getPageIndices());
    for (const p of pages) pdfDoc.addPage(p);
    return true;
  } catch (err) {
    console.warn(
      "[checkreq.claim] append failed (fallback to link):",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

/**
 * Brief 171 — best-effort: append the approved quote to `pdfDoc` as extra
 * page(s). Returns true if the quote was embedded, false if it must fall
 * back to a link (unsupported / oversized / conversion-failed /
 * read-failed). NEVER throws — every failure path logs and returns false.
 *
 *  - application/pdf       → copyPages + addPage for each quote page
 *  - image/jpeg            → embedJpg → one fitted page
 *  - image/png             → embedPng → one fitted page
 *  - image/heic|heif(+seq) → convert to JPEG via env.IMAGES, then embedJpg
 *  - anything else / IMAGES unbound / decode error / size > cap → false
 *
 * Reads the quote bytes from R2 directly with `bucket.get(quote.r2_key)`.
 * `r2_key` for quote `claim_photos` rows already includes the `claims/`
 * prefix (see `uploadClaimPhoto` in `@splash/storage-r2`) — do NOT
 * double-prefix (Brief 104 footgun).
 */
export async function appendQuoteToPdf(
  pdfDoc: PDFDocument,
  bucket: R2Bucket,
  images: ImagesBinding | undefined,
  quote: ClaimPhotoRow
): Promise<boolean> {
  try {
    if (!quote.r2_key) {
      console.warn("[checkreq.quote] append skipped: quote has no r2_key");
      return false;
    }

    const obj = await bucket.get(quote.r2_key);
    if (!obj) {
      console.warn(
        `[checkreq.quote] append failed (fallback to link): R2 object not found at ${quote.r2_key}`
      );
      return false;
    }
    // Size guard — checked against `size` before pulling bytes.
    if (obj.size > QUOTE_BUNDLE_MAX_BYTES) {
      console.warn(
        `[checkreq.quote] append skipped (size ${obj.size} > ${QUOTE_BUNDLE_MAX_BYTES}): falling back to link`
      );
      return false;
    }

    const bytes = new Uint8Array(await obj.arrayBuffer());

    // Resolve MIME — prefer the stored content_type, but sniff if it's
    // empty / generic so we don't mis-dispatch on a stale value.
    let mime = (quote.content_type ?? "").toLowerCase();
    if (!mime || mime === "application/octet-stream") {
      const sniffed = await fileTypeFromBuffer(
        bytes.subarray(0, Math.min(bytes.length, 4100))
      );
      if (sniffed) mime = sniffed.mime;
    }

    if (mime === "application/pdf") {
      return await appendPdfQuotePages(pdfDoc, bytes);
    }
    if (mime === "image/jpeg") {
      return await appendImageQuotePage(pdfDoc, bytes, "jpeg", quote);
    }
    if (mime === "image/png") {
      return await appendImageQuotePage(pdfDoc, bytes, "png", quote);
    }
    if (
      mime === "image/heic" ||
      mime === "image/heif" ||
      mime === "image/heic-sequence" ||
      mime === "image/heif-sequence"
    ) {
      if (!images) {
        console.warn(
          "[checkreq.quote] append failed (fallback to link): IMAGES binding unbound, cannot convert HEIC/HEIF"
        );
        return false;
      }
      let jpegBytes: Uint8Array;
      try {
        const stream = new Blob([bytes as BlobPart]).stream();
        const result = await images.input(stream).output({ format: "image/jpeg" });
        const buf = await result.response().arrayBuffer();
        jpegBytes = new Uint8Array(buf);
      } catch (convErr) {
        console.warn(
          "[checkreq.quote] append failed (fallback to link): HEIC→JPEG conversion threw:",
          convErr instanceof Error ? convErr.message : convErr
        );
        return false;
      }
      return await appendImageQuotePage(pdfDoc, jpegBytes, "jpeg", quote);
    }

    console.warn(
      `[checkreq.quote] append skipped (unsupported MIME "${mime}"): falling back to link`
    );
    return false;
  } catch (err) {
    console.warn(
      "[checkreq.quote] append failed (fallback to link):",
      err instanceof Error ? err.message : err
    );
    return false;
  }
}

async function appendPdfQuotePages(
  pdfDoc: PDFDocument,
  bytes: Uint8Array
): Promise<boolean> {
  let q: PDFDocument;
  try {
    q = await PDFDocument.load(bytes);
  } catch (loadErr) {
    console.warn(
      "[checkreq.quote] append failed (fallback to link): PDF load threw (likely encrypted/corrupt):",
      loadErr instanceof Error ? loadErr.message : loadErr
    );
    return false;
  }
  const pages = await pdfDoc.copyPages(q, q.getPageIndices());
  for (const p of pages) pdfDoc.addPage(p);
  return true;
}

async function appendImageQuotePage(
  pdfDoc: PDFDocument,
  bytes: Uint8Array,
  format: "jpeg" | "png",
  quote: ClaimPhotoRow
): Promise<boolean> {
  let image;
  try {
    image =
      format === "jpeg"
        ? await pdfDoc.embedJpg(bytes)
        : await pdfDoc.embedPng(bytes);
  } catch (embedErr) {
    console.warn(
      `[checkreq.quote] append failed (fallback to link): embed${
        format === "jpeg" ? "Jpg" : "Png"
      } threw:`,
      embedErr instanceof Error ? embedErr.message : embedErr
    );
    return false;
  }

  // US Letter; ~0.5 in margins; small header label above the image.
  const pageWidth = 612;
  const pageHeight = 792;
  const margin = 36; // 0.5 in
  const headerHeight = 24;
  const page = pdfDoc.addPage([pageWidth, pageHeight]);

  // Header label: "Approved Quote — {vendor}" near the top margin.
  try {
    const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const label = quote.vendor
      ? `Approved Quote — ${quote.vendor}`
      : "Approved Quote";
    page.drawText(label, {
      x: margin,
      y: pageHeight - margin - 12,
      size: 12,
      font,
      color: rgb(0.04, 0.16, 0.34) // splash-navy-ish
    });
  } catch {
    /* swallow — header is cosmetic, never block the image */
  }

  const availW = pageWidth - margin * 2;
  const availH = pageHeight - margin * 2 - headerHeight;
  const scale = Math.min(availW / image.width, availH / image.height, 1);
  const drawW = image.width * scale;
  const drawH = image.height * scale;
  const drawX = margin + (availW - drawW) / 2;
  const drawY = margin + (availH - drawH) / 2; // bottom margin + center within remaining

  page.drawImage(image, {
    x: drawX,
    y: drawY,
    width: drawW,
    height: drawH
  });

  return true;
}

/**
 * Split a single-line mailing address into up to 4 lines. Source: legacy:2258.
 * Heuristic: split on newlines first, then on commas if needed.
 */
function splitAddressLines(address: string | null | undefined): string[] {
  if (!address) return [];
  const trimmed = String(address).trim();
  if (!trimmed) return [];
  let lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 1) {
    lines = trimmed.split(",").map((l) => l.trim()).filter(Boolean);
  }
  return lines.slice(0, 4);
}

/**
 * "6074831925" -> "(607) 483-1925" (also "16074831925" / "+1 607..."). Any
 * other shape is returned as typed -- better an odd number than a mangled one.
 */
export function formatPhone(raw: string): string {
  const digits = raw.replace(/\D/g, "");
  const ten = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (ten.length !== 10) return raw.trim();
  return `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}`;
}

/**
 * Field-level overrides for the historic check-request backfill. Every live
 * call site omits this and behaves exactly as before.
 */
export interface CheckRequestOverrides {
  /** Pre-formatted MM/DD/YYYY. */
  date?: string | null;
  makeOutTo?: string | null;
  addressLines?: string[] | null;
  explanation?: string | null;
  email?: string | null;
  phone?: string | null;
  location?: string | null;
}

/**
 * Build PDF field set from a quote + claim. Source: legacy:2273
 * buildCheckRequestFields.
 *
 * Both signature parameters are strings (never null) for the preview path
 * — preview passes "(preview — not signed)" / "DRAFT — NOT FOR PAYMENT".
 * For the real generation path, requestor is the actor's email and
 * approval is either "" (RM stage) or actor's email (incidents stage).
 *
 * `overrides` exists for the historic check-request backfill and is ignored
 * by every live call site (they pass nothing and behave exactly as before):
 *
 *   - `date` — the live path stamps today, which is right for a request being
 *     raised now and wrong for one being reconstructed from a 2026 JotForm
 *     submission. The rebuilt document must carry the date it was submitted.
 *   - `makeOutTo` / `addressLines` — the JotForm check request records the
 *     payee name and address exactly as they were written on the cheque, and
 *     that is the better source: `claim.customer_mailing_address` is usually
 *     empty (the damage form never asked for it), so deriving from the claim
 *     would blank all four address lines. Note the payee is a person in nearly
 *     every submission, so pay_to_type stays 'customer' — the override is
 *     about fidelity to the original document, not about vendor payments.
 *   - `explanation` — the submitter's own words beat the generated sentence.
 *   - `location` / `email` / `phone` — the check-request form captured these
 *     separately from the damage form, and they are what the original document
 *     showed. They fall back to the claim record when the submission left them
 *     blank.
 */
export function buildCheckRequestFields(
  claim: ClaimRow,
  quote: ClaimPhotoRow,
  requestorSignature: string,
  approvalSignature: string,
  overrides?: CheckRequestOverrides
): CheckRequestFields {
  const today = new Date();
  const dateStr = today.toLocaleDateString("en-US", {
    timeZone: "America/New_York",
    month: "2-digit",
    day: "2-digit",
    year: "numeric"
  });

  let makeOutTo: string;
  let addressLines: string[];
  if (quote.pay_to_type === "vendor") {
    makeOutTo = quote.vendor ?? "";
    addressLines = splitAddressLines(quote.vendor_address);
  } else {
    makeOutTo = claim.customer_name ?? "";
    addressLines = splitAddressLines(claim.customer_mailing_address);
  }
  if (overrides?.makeOutTo) makeOutTo = overrides.makeOutTo;
  if (overrides?.addressLines && overrides.addressLines.length > 0) {
    addressLines = overrides.addressLines.slice(0, 4);
  }

  const vehicleDesc = [claim.vehicle_year, claim.vehicle_make, claim.vehicle_model]
    .filter(Boolean)
    .join(" ");
  const vendorPart = quote.vendor ? `${quote.vendor} quote` : "Quote";
  const explanation =
    overrides?.explanation ||
    `Vehicle damage claim for ${vehicleDesc || "customer vehicle"}` +
      (claim.license_plate ? ` (plate ${claim.license_plate})` : "") +
      `. ${vendorPart}: $${Number(quote.amount ?? 0).toFixed(2)}.`;

  return {
    date: overrides?.date || dateStr,
    location: overrides?.location || claim.location_pretty || "",
    email: overrides?.email || claim.customer_email || "",
    phone: formatPhone(overrides?.phone || claim.customer_phone || ""),
    amount:
      quote.amount !== null && quote.amount !== undefined
        ? Number(quote.amount).toFixed(2)
        : "",
    makeOutTo,
    addressLines,
    explanation,
    incidentNumber: claim.claim_id,
    requestorSignature,
    approvalSignature
  };
}

interface StoredCheckRequestPdf {
  id: number | null;
  r2Key: string;
  filename: string;
  pdfBytes: Uint8Array;
  /** Brief 171 — true when the approved quote was embedded into the
   *  generated PDF (extra page[s] after the check-request form). When
   *  false the caller should include the quote link in the webhook
   *  payload so PA can surface the "View Quote" link. */
  quoteBundled: boolean;
  /** Feature 3 — true when the claim summary PDF was merged into the check
   *  request. When false the caller includes the claim summary link in the
   *  webhook payload as a fallback. */
  claimSummaryBundled: boolean;
}

/**
 * Generate the PDF, write to R2, insert a claim_photos row of type
 * "Check Request". Source: legacy:2316 storeCheckRequestPdf.
 *
 * Filename: Req_{claim_id}_{stage-slug}.pdf — with a sequence suffix only
 * if the same claim+stage was generated more than once (admin re-fire).
 */
export async function storeCheckRequestPdf(
  db: D1Database,
  bucket: R2Bucket,
  claim: ClaimRow,
  quote: ClaimPhotoRow,
  requestorEmail: string,
  approvalEmail: string,
  stageLabel: string,
  images: ImagesBinding | undefined,
  // Feature 3 — claim summary PDF bytes to merge into the check request.
  // Only the Submit-for-Payment (AP) call site supplies these.
  claimSummaryBytes?: Uint8Array | null,
  // Historic backfill only — see CheckRequestOverrides. Live call sites omit.
  overrides?: CheckRequestOverrides,
  signatureImages?: SignatureImages | null,
  // Historic backfill only — the filename stem. Live calls derive it from the
  // stage label; the backfill needs a stable, re-runnable name so a second
  // pass overwrites rather than appending "_2".
  filenameOverride?: string | null
): Promise<StoredCheckRequestPdf> {
  const fields = buildCheckRequestFields(
    claim,
    quote,
    requestorEmail,
    approvalEmail,
    overrides
  );
  const { pdfBytes, quoteBundled, claimSummaryBundled } = await generateCheckRequestPdf(
    bucket,
    fields,
    quote,
    images,
    claimSummaryBytes,
    signatureImages
  );

  const stageSlug = stageLabel
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  const baseFilename = filenameOverride || `Req_${claim.claim_id}_${stageSlug}`;

  // Check existing files with this base — append sequence suffix if any.
  // The backfill passes its own stem and skips this, because a re-run must
  // land on the same key: an admin re-fire wants a new numbered document, but
  // an idempotent import wants to overwrite the one it wrote last time.
  let filename = `${baseFilename}.pdf`;
  if (!filenameOverride) {
    // Prefix match via substr(), NOT `LIKE ?`. D1 caps LIKE patterns at 50
    // bytes and `Req_{claim_id}_{stage-slug}%` is ~54, so LIKE threw
    // "LIKE or GLOB pattern too complex" -- but only once a Check Request row
    // already existed (SQLite evaluates LIKE per candidate row). The first
    // generation always passed and every re-fire failed. substr() has no cap
    // and also stops `_` in the stem acting as a wildcard.
    const existingResult = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM claim_photos
         WHERE claim_id = ? AND photo_type = 'Check Request'
         AND substr(filename, 1, length(?2)) = ?2
         AND deleted_at IS NULL`
      )
      .bind(claim.claim_id, baseFilename)
      .first<{ n: number }>();
    const existingCount = existingResult?.n ?? 0;
    if (existingCount > 0) filename = `${baseFilename}_${existingCount + 1}.pdf`;
  }
  const r2Key = `claims/${claim.claim_id}/${filename}`;

  await bucket.put(r2Key, pdfBytes, {
    httpMetadata: { contentType: "application/pdf" }
  });

  const insertResult = await db
    .prepare(
      `INSERT INTO claim_photos (
        claim_id, photo_type, r2_key, filename, content_type,
        vendor, amount, notes, uploaded_by
      ) VALUES (?, 'Check Request', ?, ?, 'application/pdf', NULL, ?, ?, ?)`
    )
    .bind(claim.claim_id, r2Key, filename, quote.amount, stageLabel, requestorEmail || "system")
    .run();

  return {
    id: insertResult.meta?.last_row_id ?? null,
    r2Key,
    filename,
    pdfBytes,
    quoteBundled,
    claimSummaryBundled
  };
}

/**
 * Encode bytes to base64. Source: legacy:2375-2379 (manual loop pattern —
 * works for arbitrary binary input where btoa() alone would corrupt UTF-8
 * surrogates).
 */
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  // Loop bound guarantees `bytes[i]` is in range; the `!` asserts that for
  // tsconfig's noUncheckedIndexedAccess. Workers runtime supports btoa().
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

/**
 * Brief 171 — build the public `/claims-api/photo/...` URL for a quote's
 * R2 key. Mirrors the strip-`claims/`-prefix-and-URL-encode-segments
 * shape used by `apps/web`'s `damagePhotoUrl` and the internal new-claim
 * webhook builder in `notifications.ts` (Brief 104 fix). Returns null when
 * the r2_key is empty/missing so the webhook surfaces an explicit null
 * (PA can branch on that vs. a stale empty string).
 */
async function buildQuoteUrl(
  r2Key: string | null | undefined,
  linkSecret: string | undefined
): Promise<string | null> {
  if (!r2Key) return null;
  const stripped = r2Key.startsWith("claims/")
    ? r2Key.slice("claims/".length)
    : r2Key;
  const segments = stripped.split("/").map(encodeURIComponent).join("/");
  const base = `https://splashcarwashes.info/claims-api/photo/${segments}`;
  // 2026-12-07 — quotes are staff-only (staff-files.ts). The AP / Incidents
  // readers of this email may have no login, so the link carries a signature.
  // The route verifies it against the key it hands R2, which is this same
  // r2Key (claims/ + the decoded path), so the two must stay in step.
  if (!linkSecret) return base;
  return `${base}?sig=${await signClaimFileKey(linkSecret, r2Key)}`;
}

interface SendEmailResult {
  ok: boolean;
  status: number;
  error?: string;
}

/**
 * POST the PDF + claim summary to a Power Automate webhook.
 * Returns a result tuple (never throws). Source: legacy:2368 sendCheckRequestEmail.
 *
 * Webhook payload shape MUST match legacy field-by-field — Power Automate's
 * Parse JSON action consumes these names downstream.
 */
export async function sendCheckRequestEmail(
  webhookUrl: string | undefined,
  claim: ClaimRow,
  quote: ClaimPhotoRow,
  pdfBytes: Uint8Array,
  pdfFilename: string,
  requestorEmail: string,
  quoteBundled: boolean,
  // Feature 3 — the claim summary is merged INTO the check request PDF (not a
  // separate attachment). These fields let PA surface a "View Claim" link when
  // the merge failed (claimSummaryBundled === false), mirroring quoteUrl /
  // quoteBundled. Omitted at the Incidents call site.
  claimSummary?: { bundled: boolean; url: string | null },
  /** Key for the signed quote link (env.SUPABASE_SERVICE_KEY). */
  linkSecret?: string
): Promise<SendEmailResult> {
  if (!webhookUrl) {
    console.warn("sendCheckRequestEmail: webhook URL not configured, skipping");
    return { ok: false, status: 0, error: "webhook URL not configured" };
  }

  const pdfBase64 = bytesToBase64(pdfBytes);

  // Brief 171 — build the link-fallback URL from quote.r2_key with the
  // same strip-and-encode shape `notifications.ts` uses for the internal
  // new-claim webhook (Brief 104). `serveClaimPhoto` prepends "claims/"
  // before the R2 .get(), so the URL path must NOT include that prefix
  // already baked into r2_key.
  const quoteUrl = await buildQuoteUrl(quote.r2_key, linkSecret);

  const payload = {
    claimId: claim.claim_id,
    customerName: claim.customer_name ?? "",
    locationPretty: claim.location_pretty ?? "",
    amount: Number(quote.amount ?? 0),
    vendorName: quote.vendor ?? "",
    rmEmail: requestorEmail || "",
    claimUrl: `https://splashcarwashes.info/manage/claim/${encodeURIComponent(claim.claim_id)}`,
    pdfBase64,
    pdfFilename,
    // Brief 171 — additive only; existing field names unchanged.
    // `quoteUrl` is always sent (cheap, canonical reference); operator
    // wires the conditional "View Quote" link in PA on `quoteBundled === false`.
    quoteUrl,
    quoteBundled,
    // Feature 3 — the claim summary is bundled INTO pdfBase64 above. These are
    // additive, mirroring quoteUrl/quoteBundled: claimSummaryBundled tells PA
    // whether the claim pages are already in the attached PDF; claimSummaryUrl
    // is the link fallback to surface when the merge failed.
    claimSummaryUrl: claimSummary?.url ?? null,
    claimSummaryBundled: claimSummary?.bundled ?? false
  };

  try {
    const response = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      console.error("sendCheckRequestEmail: webhook returned", response.status);
      return {
        ok: false,
        status: response.status,
        error: `webhook returned ${response.status}`
      };
    }
    return { ok: true, status: response.status };
  } catch (err) {
    console.error("sendCheckRequestEmail: fetch failed:", err);
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err)
    };
  }
}

/**
 * Wrapper around storeCheckRequestPdf + sendCheckRequestEmail. Logs an
 * activity row indicating the outcome. Never throws — failures are logged
 * + swallowed so the status transition that triggered this is never rolled
 * back (R2 has the canonical archive even when SharePoint sync fails).
 *
 * Source: legacy:2089 runCheckRequestPdfStep.
 *
 * Two distinct call sites:
 *   1. RM Approve Quote        → requestorEmail = RM, approvalEmail = "",
 *                                 stageLabel = "Pending Incidents Review",
 *                                 webhookUrl = INCIDENTS_WEBHOOK_URL,
 *                                 recipientLabel = "incidents"
 *   2. Submit for Payment      → requestorEmail = original RM (from
 *                                 claim.rm_approved_by), approvalEmail =
 *                                 incidents user, stageLabel = "Submitted to AP",
 *                                 webhookUrl = AP_WEBHOOK_URL,
 *                                 recipientLabel = "AP"
 */
export async function runCheckRequestPdfStep(args: {
  db: D1Database;
  bucket: R2Bucket;
  claim: ClaimRow;
  quote: ClaimPhotoRow;
  requestorEmail: string;
  approvalEmail: string;
  stageLabel: string;
  webhookUrl: string | undefined;
  recipientLabel: string;
  /** Brief 171 — env.IMAGES, for HEIC→JPEG conversion of HEIC quotes
   *  during the bundled-quote append step. Optional; when undefined the
   *  HEIC branch falls back to the link in the webhook payload. */
  images: ImagesBinding | undefined;
  /** Feature 3 — optional claim summary PDF, MERGED into the check request
   *  PDF (the AP package = single PDF: check request + bundled quote + claim
   *  summary). Only the Submit-for-Payment call site supplies these; the
   *  Incidents-review call site omits them. claimSummaryUrl is the link
   *  fallback PA surfaces when the merge fails (R2 object missing / corrupt). */
  claimSummaryBytes?: Uint8Array | null;
  claimSummaryUrl?: string | null;
  /** 2026-12-07 — signs the quote link in the email (staff-only files). */
  linkSecret?: string;
}): Promise<void> {
  const {
    db,
    bucket,
    claim,
    quote,
    requestorEmail,
    approvalEmail,
    stageLabel,
    webhookUrl,
    recipientLabel,
    images,
    claimSummaryBytes = null,
    claimSummaryUrl = null,
    linkSecret
  } = args;

  let stored: StoredCheckRequestPdf;
  try {
    stored = await storeCheckRequestPdf(
      db,
      bucket,
      claim,
      quote,
      requestorEmail,
      approvalEmail,
      stageLabel,
      images,
      // Feature 3 — merge the claim summary into this PDF (AP call site only).
      claimSummaryBytes
    );
  } catch (err) {
    console.error("runCheckRequestPdfStep: PDF generation/storage failed:", err);
    try {
      await db
        .prepare(
          `INSERT INTO claim_activity (
            claim_id, activity_type, notes, actor_email, actor_name
          ) VALUES (?, 'note', ?, 'system', 'system')`
        )
        .bind(
          claim.claim_id,
          `[System] Failed to generate Check Request PDF (${stageLabel}): ${
            err instanceof Error ? err.message : String(err)
          }`
        )
        .run();
    } catch {
      /* swallow — best-effort audit */
    }
    return;
  }

  const emailResult = await sendCheckRequestEmail(
    webhookUrl,
    claim,
    quote,
    stored.pdfBytes,
    stored.filename,
    requestorEmail,
    stored.quoteBundled,
    // Feature 3 — the claim summary is merged into stored.pdfBytes; pass the
    // bundled flag + link fallback so PA can surface "View Claim" on failure.
    // Supplied only when the AP call site passed a claim summary URL/bytes.
    claimSummaryUrl !== null || claimSummaryBytes !== null
      ? { bundled: stored.claimSummaryBundled, url: claimSummaryUrl }
      : undefined,
    linkSecret
  );
  // Brief 171 — surface the bundled-quote outcome in the activity-log
  // note so the claim timeline records which path fired (in-PDF vs.
  // link-fallback). Helps later audits explain why a given AP email had
  // / didn't have the quote pages attached.
  const quoteOutcome = stored.quoteBundled
    ? " Quote bundled into PDF."
    : " Quote too large/unsupported to bundle — link included.";
  const noteText = emailResult.ok
    ? `Generated Check Request (${stageLabel}) and emailed to ${recipientLabel}.${quoteOutcome}`
    : `Generated Check Request (${stageLabel}). Email to ${recipientLabel} FAILED: ${
        emailResult.error ?? "status " + emailResult.status
      }.${quoteOutcome}`;
  try {
    await db
      .prepare(
        `INSERT INTO claim_activity (
          claim_id, activity_type, notes, actor_email, actor_name
        ) VALUES (?, 'document_added', ?, 'system', 'system')`
      )
      .bind(claim.claim_id, noteText)
      .run();
  } catch (err) {
    console.error("runCheckRequestPdfStep: failed to log activity row:", err);
  }
}
