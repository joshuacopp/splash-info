// "Email site links" -- the things that can be sent. Each source says what its
// link is, whether the link differs per site, and what the email says about
// it. Adding a third kind = a case in loadSource (+ the source_type check in
// supabase/site-link-sends-01.sql and the access rule in admin.ts).

import type { Env } from "../index.js";
import { getFormDetail } from "../db/admin-forms.js";
import { easternToday, getGiveaway, giveawayState } from "../giveaways/data.js";

export const APP_BASE = "https://splashcarwashes.info";

export type SourceType = "giveaway" | "form";

export interface LinkSource {
  type: SourceType;
  id: string;
  title: string;
  /** What the link is built from; a change means sites hold an old link. */
  linkVersion: string;
  /** true = each site gets its own link (?site=N). */
  perSiteLink: boolean;
  linkFor(siteNumber: number | null): string;
  /** "giveaway entry link" / "link to the form" -- used in the email's lead line. */
  noun: string;
  buttonLabel: string;
  subject(siteName: string | null): string;
  details: Array<[string, string]>;
  footer: string;
  /** Set = sending is refused, with this reason. */
  closedReason: string | null;
  /** Form test mode: emails only ever go to this address. */
  forcedTestTo: string | null;
}

function fmtDay(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!)).toLocaleDateString("en-US", {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    year: "numeric"
  });
}

export async function loadSource(env: Env, type: SourceType, id: string): Promise<LinkSource | null> {
  if (type === "giveaway") {
    const g = await getGiveaway(env, id);
    if (!g) return null;
    const state = giveawayState(g, easternToday());
    const details: Array<[string, string]> = [];
    if (g.starts_on && g.ends_on) details.push(["Dates", `${fmtDay(g.starts_on)} to ${fmtDay(g.ends_on)}`]);
    else if (g.starts_on) details.push(["Starts", fmtDay(g.starts_on)]);
    else if (g.ends_on) details.push(["Ends", fmtDay(g.ends_on)]);
    if (g.prize) details.push(["Prize", g.prize]);
    return {
      type,
      id: g.id,
      title: g.title,
      linkVersion: g.token,
      perSiteLink: true,
      linkFor: (n) => `${APP_BASE}/forms/giveaway/${g.token}${n !== null ? `?site=${n}` : ""}`,
      noun: "giveaway entry link",
      buttonLabel: "Open the entry page",
      subject: (site) => `Giveaway tablet link${site ? ` for ${site}` : ""}: ${g.title}`,
      details,
      footer:
        "Open it on your site's tablets so customers can enter; entries made through it are recorded for your site. Keep this link on the tablets only -- anyone who has it can enter.",
      closedReason: state === "ended" || state === "archived" ? "This giveaway has ended, so its link no longer takes entries." : null,
      forcedTestTo: null
    };
  }

  const d = await getFormDetail(env, id);
  if (!d) return null;
  const key = d.form.audience === "link-only" && d.linkKey ? d.linkKey : d.form.slug;
  return {
    type,
    id: d.form.id,
    title: d.form.title,
    linkVersion: key,
    perSiteLink: false,
    linkFor: () => `${APP_BASE}/forms/${key}`,
    noun: "link to the form",
    buttonLabel: "Open the form",
    subject: () => `Form link: ${d.form.title}`,
    details: d.form.description ? [["About", d.form.description]] : [],
    footer:
      d.form.audience === "internal"
        ? "The form asks you to sign in with your Splash account."
        : "Bookmark it on your site's devices so it's there when you need it.",
    closedReason: d.form.status !== "published" ? "This form isn't published, so its link doesn't work yet." : null,
    forcedTestTo: d.testEmailTo
  };
}
