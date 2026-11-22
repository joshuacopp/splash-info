import { describe, expect, it } from "vitest";
import { QR_CONTENT_ID, qrAttachment, qrGifBase64 } from "./qr.js";

const LINK = "https://splashcarwashes.info/forms/giveaway/abcdefghijklmnopqrstuvwx?site=123";

describe("site-link QR codes", () => {
  it("draws a GIF", () => {
    expect(qrGifBase64(LINK).startsWith("R0lGOD")).toBe(true); // "GIF8"
  });

  it("is an inline attachment matching the cid in the body", () => {
    const a = qrAttachment(LINK, "QR code.gif");
    expect(a.is_inline).toBe(true);
    expect(a.content_id).toBe(QR_CONTENT_ID);
    expect(a.mime).toBe("image/gif");
    expect(a.size_bytes).toBeGreaterThan(500);
  });
});
