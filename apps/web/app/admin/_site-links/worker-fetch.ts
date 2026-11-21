// Server-side calls into splash-forms' "Email site links" API
// (apps/forms-worker/src/site-links/admin.ts). Service binding first, URL
// fallback for `next dev`.

import { cookies, headers } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";

export type SiteLinkSource = "giveaway" | "form";

export interface SiteLinkSite {
  site_number: number;
  site: string;
  rd_name: string | null;
  rm_name: string | null;
  has_site_email: boolean;
  has_rm_email: boolean;
  has_rd_email: boolean;
  last: { sent_at: string; sent_by: string | null; current: boolean } | null;
}

export interface SiteLinkState {
  title: string;
  per_site_link: boolean;
  example_link: string;
  closed_reason: string | null;
  test_mode_to: string | null;
  pace: { group: number; minutes: number };
  max_emails: number;
  test_samples: number;
  sites: SiteLinkSite[];
}

async function workerUrl(path: string): Promise<string> {
  const base = process.env.NEXT_PUBLIC_FORMS_WORKER_URL;
  if (base) return `${base}${path}`;
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? "https";
  return `${proto}://${host}${path}`;
}

async function call(path: string, method: "GET" | "POST", body?: unknown): Promise<Response> {
  const cookieHeader = (await cookies()).toString();
  const build = (url: string) =>
    new Request(url, {
      method,
      headers: {
        Cookie: cookieHeader,
        Origin: new URL(url).origin,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store"
    });
  try {
    const { env } = await getCloudflareContext({ async: true });
    if (env.FORMS_WORKER) return await env.FORMS_WORKER.fetch(build(`https://internal${path}`));
  } catch {
    /* next dev: no Workers runtime -- fall through to URL fetch */
  }
  return fetch(build(await workerUrl(path)));
}

const path = (type: SiteLinkSource, id: string) =>
  `/forms/admin/api/site-links/${type}/${encodeURIComponent(id)}`;

export async function getSiteLinkState(
  type: SiteLinkSource,
  id: string
): Promise<{ data: SiteLinkState } | { error: string }> {
  try {
    const resp = await call(path(type, id), "GET");
    const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    if (!resp.ok) return { error: typeof parsed.error === "string" ? parsed.error : `Couldn't load (${resp.status}).` };
    return { data: parsed as unknown as SiteLinkState };
  } catch {
    return { error: "Could not reach the server." };
  }
}

export async function postSiteLinks(
  type: SiteLinkSource,
  id: string,
  body: unknown
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  let resp: Response;
  try {
    resp = await call(path(type, id), "POST", body);
  } catch {
    return { ok: false, error: "Could not reach the server. Try again." };
  }
  const parsed = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (resp.ok) return { ok: true, data: parsed };
  return { ok: false, error: typeof parsed.error === "string" ? parsed.error : `Request failed (${resp.status}).` };
}
