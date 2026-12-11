// P&L Questions -- who may see and act on which site.
//
// Same rule as ../site-access.ts (email on public.locations), kept as its own
// resolver for two reasons that site-access cannot answer:
//
//   1. P&L Questions needs the RD as a DISTINCT role. site-access collapses
//      am_email into "rm" (fine for action items, where both may verify), but
//      a P&L comment is stamped site / rm / rd / admin, and the queue shows
//      the RD the sites they oversee rather than "your sites".
//   2. The browser needs each location's display names (locations.site and
//      locations.mla_location) to pick the matching workbook tab, plus the
//      contact emails for notifications. One read gets all of it.
//
// THE JOIN KEY IS PADDED. locations.site_number is an integer (19);
// pricing_simple.site is text zero-padded to 3 digits ("019"). A plain cast
// matches nothing and fails silently -- see ../site-access.ts for the history.
//
// Admin for this feature = full admin tier, OR the `pl_questions` tool grant
// (accounting / controller, who review every site but are on no location row).

import type { Session } from "@splash/auth";
import type { Env } from "../index.js";
import { sbFetch } from "./db.js";

export type PlRole = "site" | "rm" | "rd" | "admin";

export interface PlLocation {
  location_code: string;
  site_number: number;
  /** locations.site, e.g. "Elmira Heights". */
  site: string | null;
  /** locations.mla_location, e.g. "Splash Elmira". */
  mla_location: string | null;
  /** pricing_simple.location_pretty. */
  location_pretty: string | null;
  rm_email: string | null;
  am_email: string | null;
  site_email: string | null;
  role: PlRole;
}

export interface PlAccess {
  isAdmin: boolean;
  email: string;
  userId: string | null;
  /** location_code -> location. For an admin this is every location. */
  locations: Map<string, PlLocation>;
}

const ROLE_RANK: Record<PlRole, number> = { site: 1, rm: 2, rd: 3, admin: 4 };

export function isPlAdmin(session: Session): boolean {
  return (
    session.role === "super_admin" ||
    session.dcRole === "admin" ||
    session.dcRole === "super_admin" ||
    (session.tools as readonly string[]).includes("pl_questions")
  );
}

/** Bridge locations.site_number (int) to pricing_simple.site (padded text). */
export function padSite(siteNumber: number): string {
  return String(siteNumber).padStart(3, "0");
}

interface LocationRow {
  site_number: number | null;
  site: string | null;
  mla_location: string | null;
  am_email: string | null;
  rm_email: string | null;
  site_email: string | null;
}

interface PricingRow {
  site: string | null;
  location_code: string | null;
  location_pretty: string | null;
}

function lc(s: string | null | undefined): string {
  return (s ?? "").trim().toLowerCase();
}

/**
 * Load locations joined to their location_code(s).
 *   emailFilter set   -> only rows where that email is am / rm / site.
 *   siteNumbers set   -> only those site numbers.
 *   neither           -> every location (admin).
 * `roleFor` decides the caller's role per location row.
 */
async function loadLocations(
  env: Env,
  opts: { emailFilter?: string; siteNumbers?: number[] },
  roleFor: (row: LocationRow) => PlRole | null
): Promise<Map<string, PlLocation>> {
  const out = new Map<string, PlLocation>();
  const q = new URLSearchParams();
  q.set("select", "site_number,site,mla_location,am_email,rm_email,site_email");
  q.set("limit", "500");
  if (opts.emailFilter) {
    // Quoted so an address can't inject operators into the or() list.
    const e = `"${opts.emailFilter.replace(/["\\]/g, "\\$&")}"`;
    q.set("or", `(am_email.eq.${e},rm_email.eq.${e},site_email.eq.${e})`);
  }
  if (opts.siteNumbers) {
    if (opts.siteNumbers.length === 0) return out;
    q.set("site_number", `in.(${opts.siteNumbers.join(",")})`);
  }
  const rows = await sbFetch<LocationRow[]>(env, "GET", `locations?${q}`);

  const bySite = new Map<string, { row: LocationRow; role: PlRole }>();
  for (const row of rows) {
    if (typeof row.site_number !== "number") continue;
    const role = roleFor(row);
    if (!role) continue;
    bySite.set(padSite(row.site_number), { row, role });
  }
  if (bySite.size === 0) return out;

  const pq = new URLSearchParams();
  pq.set("select", "site,location_code,location_pretty");
  const sites = [...bySite.keys()];
  // Admin loads every location; filtering by 89 padded sites is the same rows.
  if (opts.emailFilter || opts.siteNumbers) {
    pq.set("site", `in.(${sites.map((s) => `"${s}"`).join(",")})`);
  }
  pq.set("limit", "10000");
  // One row per package, so many duplicates; dedupe by location_code below.
  const prs = await sbFetch<PricingRow[]>(env, "GET", `pricing_simple?${pq}`);
  for (const p of prs) {
    if (!p.location_code || !p.site) continue;
    const hit = bySite.get(p.site);
    if (!hit) continue;
    const existing = out.get(p.location_code);
    if (existing && ROLE_RANK[existing.role] >= ROLE_RANK[hit.role]) continue;
    out.set(p.location_code, {
      location_code: p.location_code,
      site_number: hit.row.site_number as number,
      site: hit.row.site,
      mla_location: hit.row.mla_location,
      location_pretty: p.location_pretty,
      rm_email: hit.row.rm_email,
      am_email: hit.row.am_email,
      site_email: hit.row.site_email,
      role: hit.role
    });
  }
  return out;
}

/**
 * Resolve the caller's P&L Questions access. FAILS CLOSED: an unreadable
 * permission source throws, and the handler turns that into a 503 rather
 * than a page that quietly shows nothing.
 */
export async function resolvePlAccess(env: Env, session: Session): Promise<PlAccess> {
  const email = lc(session.email);
  const isAdmin = isPlAdmin(session);
  const locations = isAdmin
    ? await loadLocations(env, {}, () => "admin")
    : email
      ? await loadLocations(env, { emailFilter: email }, (row) => {
          // Strongest match wins when one email sits on two columns.
          if (lc(row.am_email) === email) return "rd";
          if (lc(row.rm_email) === email) return "rm";
          if (lc(row.site_email) === email) return "site";
          return null;
        })
      : new Map<string, PlLocation>();
  return { isAdmin, email, userId: session.userId ?? null, locations };
}

/** Contact details for locations, independent of the caller (emails, cron). */
export async function loadLocationsByCode(
  env: Env,
  codes: string[]
): Promise<Map<string, PlLocation>> {
  const all = await loadLocations(env, {}, () => "admin");
  const want = new Set(codes);
  return new Map([...all].filter(([code]) => want.has(code)));
}

export function roleAt(access: PlAccess, locationCode: string): PlRole | null {
  return access.locations.get(locationCode)?.role ?? null;
}

export function canRead(access: PlAccess, locationCode: string): boolean {
  return access.isAdmin || access.locations.has(locationCode);
}

/** Reviewing (status, resolution, closing) is for the RM, the RD and admins --
 *  never the site, which is the side asking the question. */
export function canReview(access: PlAccess, locationCode: string): boolean {
  const role = roleAt(access, locationCode);
  return access.isAdmin || role === "rm" || role === "rd";
}

/** Display name for a location: the name staff know it by. */
export function locationLabel(loc: PlLocation | undefined, fallback: string): string {
  return loc?.site || loc?.location_pretty || fallback;
}
