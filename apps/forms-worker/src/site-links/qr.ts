// "Email site links" -- QR codes. Site tablets aren't signed in to email, so
// the email carries a QR code: someone opens it on a phone or PC and the
// tablet scans it. Drawn here (qrcode-generator makes a GIF with no DOM), so
// no outside QR service ever sees a link.
//
// The GIF rides the email as an INLINE attachment (is_inline + content_id,
// shown by <img src="cid:...">). That works because the Forms Mailer PA flow
// sends through Microsoft Graph (PRE_DEPLOY_PROMO.md 6.5, verified desktop +
// iOS Outlook) and the Cloudflare drain maps inline attachments too.

import type { OutboundEmailAttachment } from "@splash/db-supabase";
import qrcode from "qrcode-generator";

/** Pixels per module. A typical link is ~37 modules + 8 margin = ~270 px. */
const CELL = 6;
/** Quiet zone in modules; 4 is the QR spec minimum. */
const MARGIN = 4;

export const QR_CONTENT_ID = "site-link-qr";

/** Base64 GIF of the QR code for `link`. */
export function qrGifBase64(link: string): string {
  // Level M survives a glare-y screen or a scuffed printout.
  const qr = qrcode(0, "M");
  qr.addData(link);
  qr.make();
  const dataUrl = qr.createDataURL(CELL, MARGIN);
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

/** The inline attachment for `link`; reference it as `cid:${QR_CONTENT_ID}`. */
export function qrAttachment(link: string, filename: string): OutboundEmailAttachment {
  const base64 = qrGifBase64(link);
  return {
    filename,
    mime: "image/gif",
    base64,
    size_bytes: Math.floor((base64.length * 3) / 4),
    is_inline: true,
    content_id: QR_CONTENT_ID
  };
}
