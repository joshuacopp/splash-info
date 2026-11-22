// "Email site links" -- rendering, queueing and the send history.

import { enqueueOutboundEmail, type OutboundEmailAttachment } from "@splash/db-supabase";
import { escapeHtml, wrapInEmailShell } from "@splash/email-shell";
import type { Env } from "../index.js";
import { listSites } from "../site-status/data.js";
import {
  MAX_EMAILS_PER_SEND,
  TEST_SAMPLES,
  planSends,
  scheduleFor,
  type PlanSite,
  type PlannedEmail
} from "./plan.js";
import { QR_CONTENT_ID, qrAttachment } from "./qr.js";
import type { LinkSource } from "./sources.js";

const MESSAGE_MAX = 1000;

const headers = (env: Env): Record<string, string> => ({
  apikey: env.SUPABASE_SERVICE_KEY,
  Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
});

export function siteLabel(s: { site: string; site_number: number }): string {
  return `${s.site} (${s.site_number})`;
}

function listText(sites: PlanSite[]): string {
  return sites.map(siteLabel).join(", ");
}

export function renderLinkEmail(
  src: LinkSource,
  e: PlannedEmail,
  message: string | null
): { subject: string; html: string; text: string; qrAttachment: OutboundEmailAttachment } {
  const one = e.sites.length === 1 ? e.sites[0]! : null;
  const url = src.linkFor(src.perSiteLink && one ? one.site_number : null);
  const subject = src.subject(one ? one.site : null);
  const forWhat = one ? siteLabel(one) : listText(e.sites);
  const lead = `Here is the ${src.noun} for ${one ? "" : "your sites: "}`;
  const note = message
    ? `<div style="background:#fff4d6;border:1px solid #e0b84c;padding:10px 12px;margin:0 0 16px;font-size:14px;color:#5a4300">${escapeHtml(message).replace(/\n/g, "<br />")}</div>`
    : "";
  // Site tablets aren't signed in to email: open this on a phone or PC and
  // scan the code with the tablet's camera.
  const qrHtml =
    `<p style="margin:0 0 8px;color:#0b2a4a;font-size:14px"><strong>On the tablet:</strong> open the camera and scan this code.</p>` +
    `<p style="margin:0 0 16px"><img src="cid:${QR_CONTENT_ID}" width="220" height="220" alt="QR code for the link above" style="display:block;width:220px;height:220px;border:0" /></p>`;
  const qr = qrAttachment(url, `QR code${one ? ` - ${one.site} (${one.site_number})` : ""}.gif`);
  const rows = src.details
    .map(
      ([k, v]) =>
        `<tr><td style="padding:6px 12px 6px 0;color:#5b6b82;font-size:13px;white-space:nowrap;vertical-align:top">${escapeHtml(k)}</td><td style="padding:6px 0;color:#0b2a4a;font-size:14px">${escapeHtml(v).replace(/\n/g, "<br />")}</td></tr>`
    )
    .join("");
  const body =
    `<h2 style="margin:0 0 12px;color:#0b2a4a;font-size:20px">${escapeHtml(src.title)}</h2>` +
    note +
    `<p style="margin:0 0 14px;color:#0b2a4a;font-size:15px">${escapeHtml(lead)}<strong>${escapeHtml(forWhat)}</strong>.</p>` +
    (rows ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px">${rows}</table>` : "") +
    `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px"><tr><td style="background:#1f7ae0;border-radius:6px"><a href="${escapeHtml(url)}" style="display:inline-block;padding:12px 22px;color:#ffffff;font-weight:bold;font-size:15px;text-decoration:none">${escapeHtml(src.buttonLabel)}</a></td></tr></table>` +
    `<p style="margin:0 0 6px;color:#5b6b82;font-size:13px">Or copy this link:</p>` +
    `<p style="margin:0 0 16px;font-family:Consolas,monospace;font-size:13px;word-break:break-all"><a href="${escapeHtml(url)}" style="color:#1f7ae0">${escapeHtml(url)}</a></p>` +
    qrHtml +
    `<p style="margin:0;color:#5b6b82;font-size:13px">${escapeHtml(src.footer)}</p>`;
  const text = [
    src.title,
    "",
    ...(message ? [message, ""] : []),
    `${lead}${forWhat}.`,
    "",
    ...src.details.map(([k, v]) => `${k}: ${v}`),
    ...(src.details.length ? [""] : []),
    url,
    "",
    "On the tablet: scan the QR code in this email with the camera.",
    "",
    src.footer
  ].join("\n");
  return { subject, html: wrapInEmailShell(body, { title: subject, preheader: `${src.title} -- ${forWhat}` }), text, qrAttachment: qr };
}

// ---- history --------------------------------------------------------------------

export interface LastSend {
  sent_at: string;
  sent_by: string | null;
  current: boolean;
}

/** Latest send per site for one source. */
export async function lastSends(env: Env, src: LinkSource): Promise<Map<number, LastSend>> {
  const url = new URL("/rest/v1/site_link_sends", env.SUPABASE_URL);
  url.searchParams.set("select", "site_number,link_version,sent_by_email,sent_at");
  url.searchParams.set("source_type", `eq.${src.type}`);
  url.searchParams.set("source_id", `eq.${src.id}`);
  url.searchParams.set("order", "sent_at.desc");
  url.searchParams.set("limit", "1000");
  const resp = await fetch(url.toString(), { headers: headers(env) });
  if (!resp.ok) throw new Error(`[site-links] history read ${resp.status}`);
  const rows = (await resp.json()) as Array<{ site_number: number; link_version: string; sent_by_email: string | null; sent_at: string }>;
  const out = new Map<number, LastSend>();
  for (const r of rows) {
    if (out.has(r.site_number)) continue;
    out.set(r.site_number, { sent_at: r.sent_at, sent_by: r.sent_by_email, current: r.link_version === src.linkVersion });
  }
  return out;
}

async function recordSends(
  env: Env,
  src: LinkSource,
  rows: Array<{ site: PlanSite; recipients: string[] }>,
  by: string
): Promise<void> {
  if (rows.length === 0) return;
  const url = new URL("/rest/v1/site_link_sends", env.SUPABASE_URL);
  const resp = await fetch(url.toString(), {
    method: "POST",
    headers: { ...headers(env), "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify(
      rows.map((r) => ({
        source_type: src.type,
        source_id: src.id,
        site_number: r.site.site_number,
        site_name: r.site.site,
        link_version: src.linkVersion,
        recipients: r.recipients,
        sent_by_email: by || null
      }))
    )
  });
  if (!resp.ok) throw new Error(`[site-links] history write ${resp.status} ${(await resp.text()).slice(0, 200)}`);
}

// ---- send -------------------------------------------------------------------------

export interface SendInput {
  sites: number[];
  includeRm: boolean;
  includeRd: boolean;
  message: string;
  /** "Send me samples" -- the caller's address. */
  testTo: string | null;
}

export interface SendResult {
  test_to: string | null;
  emails_queued: number;
  sites_sent: Array<{ site_number: number; site: string }>;
  failed: Array<{ site_number: number; site: string }>;
  unknown: number[];
  no_recipient: Array<{ site_number: number; site: string }>;
  no_site_email: Array<{ site_number: number; site: string }>;
  /** When the last email may go out (ISO). */
  last_at: string | null;
}

const brief = (s: PlanSite) => ({ site_number: s.site_number, site: s.site });

export async function sendLinks(
  env: Env,
  src: LinkSource,
  input: SendInput,
  by: string
): Promise<{ ok: true; result: SendResult } | { ok: false; error: string }> {
  if (src.closedReason) return { ok: false, error: src.closedReason };
  if (input.sites.length === 0) return { ok: false, error: "Pick at least one site." };
  const message = input.message.trim().slice(0, MESSAGE_MAX) || null;

  const plan = planSends(input.sites, await listSites(env), {
    includeRm: input.includeRm,
    includeRd: input.includeRd,
    perSiteLink: src.perSiteLink
  });
  if (plan.emails.length > MAX_EMAILS_PER_SEND) {
    return { ok: false, error: `That's ${plan.emails.length} emails; one send can queue at most ${MAX_EMAILS_PER_SEND}. Pick fewer sites.` };
  }

  // A test (asked for, or the form is in test mode) mails a few samples to one
  // address, marked with who would really get them, and records nothing.
  const testTo = src.forcedTestTo ?? input.testTo;
  const toSend = testTo ? plan.emails.slice(0, TEST_SAMPLES) : plan.emails;
  // One id per send: a deliberate re-send is new mail; a repeat of the same
  // request is dropped by the queue's dedup index.
  const batch = crypto.randomUUID();
  const now = new Date();
  const failedSites = new Set<number>();
  let queued = 0;
  let lastAt: Date | null = null;

  for (let i = 0; i < toSend.length; i++) {
    const e = toSend[i]!;
    const rendered = renderLinkEmail(src, e, message);
    let { subject, html, text } = rendered;
    let to = e.to;
    if (testTo) {
      to = testTo;
      subject = `[TEST] ${subject}`;
      const banner = `TEST - in a real send this would go to ${e.to}`;
      html = html.replace(
        /(<body[^>]*>)/i,
        `$1<div style="background:#fff4d6;border-bottom:1px solid #e0b84c;padding:10px 12px;font-size:13px;color:#5a4300">${escapeHtml(banner)}</div>`
      );
      text = `${banner}\n\n${text}`;
    }
    const at = scheduleFor(i, now);
    try {
      await enqueueOutboundEmail(env, {
        source_worker: "forms-worker",
        source_kind: `site-link-${src.type}`,
        source_id: `${src.id}:${batch}:${i}`,
        recipient: to,
        subject,
        body_html: html,
        body_text: text,
        scheduled_for: at.toISOString(),
        attachments: [rendered.qrAttachment]
      });
      queued++;
      lastAt = at;
    } catch (err) {
      console.error(`[site-links] enqueue failed for ${e.to}`, err);
      for (const s of e.sites) failedSites.add(s.site_number);
    }
  }

  // A site counts as sent only when every email carrying its link was queued.
  const planned = new Map<number, PlanSite>();
  for (const e of plan.emails) for (const s of e.sites) planned.set(s.site_number, s);
  const sent = [...planned.values()].filter((s) => !failedSites.has(s.site_number));
  const failed = [...planned.values()].filter((s) => failedSites.has(s.site_number));
  if (!testTo) {
    try {
      await recordSends(
        env,
        src,
        sent.map((site) => ({ site, recipients: plan.recipientsBySite.get(site.site_number) ?? [] })),
        by
      );
    } catch (err) {
      // The emails are queued either way; only the "sent" column will lag.
      console.error("[site-links] history write failed", err);
    }
  }

  return {
    ok: true,
    result: {
      test_to: testTo,
      emails_queued: queued,
      sites_sent: sent.map(brief),
      failed: failed.map(brief),
      unknown: plan.unknown,
      no_recipient: plan.no_recipient.map(brief),
      no_site_email: plan.no_site_email.map(brief),
      last_at: lastAt ? lastAt.toISOString() : null
    }
  };
}
