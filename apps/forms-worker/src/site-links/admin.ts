// "Email site links" -- signed-in API.
//
//   GET  /forms/admin/api/site-links/{giveaway|form}/{id}   sites + last send for each
//   POST /forms/admin/api/site-links/{giveaway|form}/{id}   {sites:number[], include_rm?, include_rd?, message?, test?}
//
// WHO: the same people who manage the thing being sent -- a giveaway: admin
// tier or the `giveaways` grant; a form: admin tier (the form builder's gate).

import { isOriginAllowed } from "@splash/http";
import type { Session } from "@splash/auth";
import type { Env } from "../index.js";
import { authenticate } from "../admin/auth.js";
import { hasGrant } from "../giveaways/admin.js";
import { listSites } from "../site-status/data.js";
import { MAX_EMAILS_PER_SEND, PACE_GROUP, PACE_MINUTES, TEST_SAMPLES } from "./plan.js";
import { lastSends, sendLinks } from "./send.js";
import { loadSource, type SourceType } from "./sources.js";

const PREFIX = "/forms/admin/api/site-links/";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}

function isAdminTier(s: Session): boolean {
  return s.role === "super_admin" || s.dcRole === "admin" || s.dcRole === "super_admin";
}

async function mayManage(env: Env, s: Session, type: SourceType): Promise<boolean> {
  if (isAdminTier(s)) return true;
  if (type === "giveaway") return !!s.userId && (await hasGrant(env, s.userId));
  return false;
}

export async function handleSiteLinksAdmin(env: Env, req: Request, url: URL): Promise<Response | null> {
  if (!url.pathname.startsWith(PREFIX)) return null;
  const m = url.pathname.slice(PREFIX.length).match(/^(giveaway|form)\/([0-9a-f-]{36})$/i);
  if (!m) return json(404, { error: "no_such_endpoint" });
  const type = m[1]!.toLowerCase() as SourceType;
  const id = m[2]!.toLowerCase();

  if (!env.SUPABASE_SERVICE_KEY) return json(503, { error: "service_key_unbound" });
  const auth = await authenticate(req, env);
  if (auth.status !== "authenticated") return json(401, { error: "Sign in first." });
  const session = auth.session;
  const me = (session.email ?? "").toLowerCase();

  try {
    if (!(await mayManage(env, session, type))) return json(403, { error: "You can't send links for this." });
    if (req.method !== "GET" && !isOriginAllowed(req)) {
      return json(403, { error: "Couldn't verify the page. Reload and try again." });
    }
    const src = await loadSource(env, type, id);
    if (!src) return json(404, { error: "That no longer exists." });

    if (req.method === "GET") {
      const [sites, last] = await Promise.all([listSites(env), lastSends(env, src)]);
      return json(200, {
        title: src.title,
        per_site_link: src.perSiteLink,
        example_link: src.linkFor(src.perSiteLink ? 122 : null),
        closed_reason: src.closedReason,
        test_mode_to: src.forcedTestTo,
        pace: { group: PACE_GROUP, minutes: PACE_MINUTES },
        max_emails: MAX_EMAILS_PER_SEND,
        test_samples: TEST_SAMPLES,
        sites: sites.map((s) => {
          const l = last.get(s.site_number);
          return {
            site_number: s.site_number,
            site: s.site,
            rd_name: s.rd_name,
            rm_name: s.rm_name,
            has_site_email: !!s.site_email,
            has_rm_email: !!s.rm_email,
            has_rd_email: !!s.rd_email,
            last: l ?? null
          };
        })
      });
    }

    if (req.method === "POST") {
      let body: Record<string, unknown> = {};
      try {
        const b = await req.json();
        if (b && typeof b === "object") body = b as Record<string, unknown>;
      } catch {
        /* empty body -> validation below */
      }
      const sites = Array.isArray(body.sites)
        ? body.sites.filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n < 1000)
        : [];
      const test = body.test === true;
      if (test && !me) return json(400, { error: "Your account has no email address to send a test to." });
      const r = await sendLinks(
        env,
        src,
        {
          sites,
          includeRm: body.include_rm === true,
          includeRd: body.include_rd === true,
          message: typeof body.message === "string" ? body.message : "",
          testTo: test ? me : null
        },
        me
      );
      if (!r.ok) return json(400, { error: r.error });
      return json(200, { ok: true, ...r.result });
    }
    return json(405, { error: "method_not_allowed" });
  } catch (err) {
    console.error("[site-links] admin failed", err);
    return json(500, { error: "Something went wrong. Try again." });
  }
}
