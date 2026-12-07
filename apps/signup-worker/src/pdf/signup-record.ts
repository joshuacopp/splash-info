// One MaxPass signup as a PDF: the record a customer agreed to, for a
// chargeback, a dispute, or a customer asking what they signed up for.
//
// Built on demand from the maxpass_signups row and never stored. Everything
// on it comes from that row, so the PDF says exactly what the database says
// -- in particular the terms are `terms_text` VERBATIM, the exact string the
// customer was shown, not a re-rendering of today's terms.
//
// There is no signature: the inline signup form collects an "I agree"
// checkbox, not a drawn signature. The evidence of agreement is the
// checkbox, the time, the IP address and the device, which is what the
// "Agreement record" section shows.

import { PDFDocument, type PDFImage } from "pdf-lib";
import {
  COLORS,
  CONTENT_WIDTH,
  MARGIN,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  addPageIfNeeded,
  drawFooters,
  drawKeyValueGrid,
  drawLabelValue,
  drawSectionHeading,
  formatEst,
  loadFonts,
  sanitizeForWinAnsi,
  wrapText,
  type Cursor
} from "@splash/pdf-report";
import { ASSETS } from "@splash/storage-r2";

/** maxpass_signups columns the PDF reads. */
export interface SignupRecord {
  id: number | string;
  submitted_at: string | null;
  location_code: string | null;
  location_pretty: string | null;
  package_code: string | null;
  package_pretty: string | null;
  today_price: number | string | null;
  monthly_price: number | string | null;
  email: string | null;
  phone_formatted: string | null;
  terms_text: string | null;
  terms_agreed: boolean | null;
  ip_address: string | null;
  user_agent: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  confirmation_token: string | null;
  email_sent_at: string | null;
  is_bogo: boolean | null;
  recurring_start_date: string | null;
}

export const SIGNUP_PDF_SELECT = [
  "id", "submitted_at", "location_code", "location_pretty", "package_code",
  "package_pretty", "today_price", "monthly_price", "email", "phone_formatted",
  "terms_text", "terms_agreed", "ip_address", "user_agent", "city", "region",
  "country", "confirmation_token", "email_sent_at", "is_bogo",
  "recurring_start_date"
].join(",");

const HEADER_HEIGHT = 80;

// Characters pdf-lib's standard fonts can draw (WinAnsi), beyond printable
// ASCII and Latin-1. sanitizeForWinAnsi maps the common typographic ones; this
// catches anything else a customer could type into an email or a user agent
// could carry, which would otherwise make drawText throw and the whole PDF
// fail over one character.
const WINANSI_EXTRA = "€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";

function clean(s: string | null | undefined): string {
  if (!s) return "";
  const mapped = sanitizeForWinAnsi(s.replace(/\t/g, " "));
  let out = "";
  for (const ch of mapped) {
    const c = ch.codePointAt(0) ?? 0;
    const ok =
      ch === "\n" ||
      ch === "\r" ||
      (c >= 0x20 && c <= 0x7e) ||
      (c >= 0xa0 && c <= 0xff) ||
      WINANSI_EXTRA.includes(ch);
    out += ok ? ch : "?";
  }
  return out;
}

function money(v: number | string | null | undefined): string {
  if (v == null || v === "") return "-";
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? `$${n.toFixed(2)}` : clean(String(v));
}

/** YYYY-MM-DD -> "January 7, 2027" without a timezone shift. */
function longDate(ymd: string | null | undefined): string {
  if (!ymd) return "-";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd);
  if (!m) return clean(ymd);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toLocaleDateString("en-US", {
    timeZone: "UTC",
    year: "numeric",
    month: "long",
    day: "numeric"
  });
}

async function loadLogo(doc: PDFDocument): Promise<PDFImage | null> {
  try {
    const res = await fetch(ASSETS.logoWhite);
    if (!res.ok) return null;
    return await doc.embedPng(new Uint8Array(await res.arrayBuffer()));
  } catch {
    return null; // text-only header
  }
}

export function signupPdfFilename(r: SignupRecord): string {
  const loc = (r.location_code ?? "signup").replace(/[^a-z0-9_-]/gi, "");
  const day = (r.submitted_at ?? "").slice(0, 10) || "undated";
  return `maxpass-signup-${loc}-${r.id}-${day}.pdf`;
}

export async function renderSignupPdf(r: SignupRecord): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(`MaxPass signup ${r.id}`);
  doc.setAuthor("Splash Car Wash");
  const fonts = await loadFonts(doc);
  const page = doc.addPage([PAGE_WIDTH, PAGE_HEIGHT]);

  // ---- Header band.
  page.drawRectangle({
    x: 0,
    y: PAGE_HEIGHT - HEADER_HEIGHT,
    width: PAGE_WIDTH,
    height: HEADER_HEIGHT,
    color: COLORS.navy
  });
  const logo = await loadLogo(doc);
  if (logo) {
    const h = 36;
    page.drawImage(logo, {
      x: MARGIN,
      y: PAGE_HEIGHT - HEADER_HEIGHT / 2 - h / 2,
      width: h * (logo.width / logo.height),
      height: h
    });
  }
  const title = "MaxPass Signup";
  const titleW = fonts.bold.widthOfTextAtSize(title, 18);
  page.drawText(title, {
    x: PAGE_WIDTH - MARGIN - titleW,
    y: PAGE_HEIGHT - 32,
    size: 18,
    font: fonts.bold,
    color: COLORS.white
  });
  const sub = clean(`Signup #${r.id} - ${r.location_pretty || r.location_code || ""}`);
  const subW = fonts.regular.widthOfTextAtSize(sub, 10);
  page.drawText(sub, {
    x: PAGE_WIDTH - MARGIN - subW,
    y: PAGE_HEIGHT - 52,
    size: 10,
    font: fonts.regular,
    color: COLORS.white
  });

  const cursor: Cursor = { page, y: PAGE_HEIGHT - HEADER_HEIGHT - 28 };

  // ---- Membership.
  drawSectionHeading(doc, cursor, fonts, "Membership");
  drawKeyValueGrid(doc, cursor, fonts, [
    ["Location", clean(r.location_pretty || r.location_code)],
    ["Package", clean(r.package_pretty || r.package_code)],
    ["Charged at signup", money(r.today_price)],
    ["Monthly price", money(r.monthly_price)],
    ["Submitted", formatEst(r.submitted_at)],
    ["Buy One Get One", r.is_bogo ? "Yes" : "No"]
  ]);

  if (r.is_bogo) {
    const lines = [
      `Today: ${money(r.today_price)} plus tax.`,
      "Second month: FREE.",
      `Recurring billing at ${money(r.monthly_price)} plus tax begins ${longDate(r.recurring_start_date)}.`
    ];
    const lh = 14;
    const boxH = 24 + lines.length * lh;
    addPageIfNeeded(doc, cursor, boxH + 10);
    cursor.page.drawRectangle({
      x: MARGIN,
      y: cursor.y - boxH + 10,
      width: CONTENT_WIDTH,
      height: boxH,
      color: COLORS.amberFill,
      borderColor: COLORS.amberBorder,
      borderWidth: 1
    });
    cursor.page.drawText("BOGO schedule", {
      x: MARGIN + 10,
      y: cursor.y - 4,
      size: 10,
      font: fonts.bold,
      color: COLORS.text
    });
    let y = cursor.y - 4 - lh - 2;
    for (const line of lines) {
      cursor.page.drawText(clean(line), {
        x: MARGIN + 10,
        y,
        size: 10,
        font: fonts.regular,
        color: COLORS.text
      });
      y -= lh;
    }
    cursor.y -= boxH + 12;
  }

  // ---- Customer.
  drawSectionHeading(doc, cursor, fonts, "Customer");
  drawKeyValueGrid(doc, cursor, fonts, [
    ["Email", clean(r.email)],
    ["Phone", clean(r.phone_formatted)]
  ]);

  // ---- Agreement record.
  drawSectionHeading(doc, cursor, fonts, "Agreement record");
  const place = [r.city, r.region, r.country].filter(Boolean).join(", ");
  drawKeyValueGrid(doc, cursor, fonts, [
    ["Agreed to terms", r.terms_agreed === false ? "No" : r.terms_agreed ? "Yes (checkbox)" : "-"],
    ["Agreed at", formatEst(r.submitted_at)],
    ["IP address", clean(r.ip_address)],
    ["Approximate location (from IP)", clean(place)],
    ["Confirmation email queued", r.email_sent_at ? formatEst(r.email_sent_at) : "Not sent"],
    ["Confirmation token", clean(r.confirmation_token)]
  ]);
  drawLabelValue(doc, cursor, fonts, "Device / browser", clean(r.user_agent), { valueSize: 9 });

  // ---- Terms, verbatim.
  drawSectionHeading(doc, cursor, fonts, "Terms the customer agreed to");
  const size = 9.5;
  const lh = size * 1.4;
  const terms = clean(r.terms_text) || "(No terms text recorded on this signup.)";
  for (const line of wrapText(terms, fonts.regular, size, CONTENT_WIDTH)) {
    addPageIfNeeded(doc, cursor, lh);
    cursor.page.drawText(line, {
      x: MARGIN,
      y: cursor.y,
      size,
      font: fonts.regular,
      color: COLORS.text
    });
    cursor.y -= lh;
  }

  cursor.y -= 10;
  addPageIfNeeded(doc, cursor, 30);
  for (const line of wrapText(
    `Generated from the signup record on ${formatEst(new Date().toISOString())}. ` +
      "The terms above are the exact text shown to the customer at signup.",
    fonts.regular,
    8,
    CONTENT_WIDTH
  )) {
    cursor.page.drawText(line, {
      x: MARGIN,
      y: cursor.y,
      size: 8,
      font: fonts.regular,
      color: COLORS.muted
    });
    cursor.y -= 11;
  }

  drawFooters(doc, fonts);
  return doc.save();
}
