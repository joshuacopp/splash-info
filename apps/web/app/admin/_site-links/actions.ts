"use server";

// "Email site links" -- the send. The worker checks access and everything else.

import type { ActionResult } from "../_components/ActionForm";
import { postSiteLinks, type SiteLinkSource } from "./worker-fetch";

interface SiteRef {
  site_number: number;
  site: string;
}

const names = (l: SiteRef[]) => l.map((s) => `${s.site} (${s.site_number})`).join(", ");

function etTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
}

export async function sendSiteLinksAction(_prev: ActionResult | null, fd: FormData): Promise<ActionResult> {
  const type = String(fd.get("source_type") ?? "") as SiteLinkSource;
  const id = String(fd.get("source_id") ?? "");
  if (type !== "giveaway" && type !== "form") return { ok: false, error: "Unknown source." };
  const sites = String(fd.get("sites") ?? "")
    .split(",")
    .map((s) => Number(s))
    .filter((n) => Number.isInteger(n) && n > 0);
  const r = await postSiteLinks(type, id, {
    sites,
    include_rm: fd.get("include_rm") === "on",
    include_rd: fd.get("include_rd") === "on",
    message: String(fd.get("message") ?? ""),
    test: fd.get("test") === "on"
  });
  if (!r.ok) return { ok: false, error: r.error };

  const d = r.data;
  const queued = typeof d.emails_queued === "number" ? d.emails_queued : 0;
  const testTo = typeof d.test_to === "string" ? d.test_to : null;
  const sent = (d.sites_sent as SiteRef[] | undefined) ?? [];
  const failed = (d.failed as SiteRef[] | undefined) ?? [];
  const noRecipient = (d.no_recipient as SiteRef[] | undefined) ?? [];
  const noSiteEmail = (d.no_site_email as SiteRef[] | undefined) ?? [];
  const unknown = (d.unknown as number[] | undefined) ?? [];
  const lastAt = typeof d.last_at === "string" ? d.last_at : null;

  const notes: string[] = [];
  if (noRecipient.length) notes.push(`Nobody to email for: ${names(noRecipient)} (no site email on file).`);
  if (noSiteEmail.length) notes.push(`No site inbox, sent to RM/RD only: ${names(noSiteEmail)}.`);
  if (unknown.length) notes.push(`No site with number ${unknown.join(", ")}.`);
  if (failed.length) notes.push(`Couldn't queue: ${names(failed)} -- try those again.`);
  if (queued === 0) return { ok: false, error: `Nothing sent. ${notes.join(" ")}`.trim() };

  const head = testTo
    ? `Test: sent ${queued} sample email${queued === 1 ? "" : "s"} to ${testTo}. Nothing is marked as sent.`
    : `Queued ${queued} email${queued === 1 ? "" : "s"} for ${sent.length} site${sent.length === 1 ? "" : "s"}` +
      (lastAt ? `; the last goes out after about ${etTime(lastAt)}.` : ".");
  return { ok: true, message: [head, ...notes].join(" ") };
}
