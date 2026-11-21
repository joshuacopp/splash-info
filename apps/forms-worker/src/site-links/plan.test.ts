import { describe, expect, it } from "vitest";
import { planSends, scheduleFor, type PlanSite } from "./plan.js";

const site = (n: number, over: Partial<PlanSite> = {}): PlanSite => ({
  site_number: n,
  site: `Site ${n}`,
  site_email: `site${n}@x.com`,
  rm_email: "rm@x.com",
  rd_email: "rd@x.com",
  ...over
});
const dir = [site(122), site(127), site(140, { site_email: null }), site(150, { site_email: null, rm_email: null })];

describe("planSends", () => {
  it("per-site link: one email per site per recipient", () => {
    const p = planSends([122, 127], dir, { includeRm: true, includeRd: false, perSiteLink: true });
    expect(p.emails.map((e) => `${e.to}:${e.sites[0]!.site_number}`)).toEqual([
      "site122@x.com:122",
      "rm@x.com:122",
      "site127@x.com:127",
      "rm@x.com:127"
    ]);
  });

  it("shared link: each address once, naming all its sites", () => {
    const p = planSends([122, 127], dir, { includeRm: true, includeRd: false, perSiteLink: false });
    expect(p.emails).toHaveLength(3);
    expect(p.emails.find((e) => e.to === "rm@x.com")!.sites.map((s) => s.site_number)).toEqual([122, 127]);
  });

  it("reports unknown sites, sites with nobody to email, and missing site inboxes", () => {
    const p = planSends([999, 140, 150, 122, 122], dir, { includeRm: true, includeRd: false, perSiteLink: true });
    expect(p.unknown).toEqual([999]);
    expect(p.no_recipient.map((s) => s.site_number)).toEqual([150]);
    expect(p.no_site_email.map((s) => s.site_number)).toEqual([140]);
    expect(p.recipientsBySite.get(140)).toEqual(["rm@x.com"]);
    expect(p.emails.filter((e) => e.sites[0]!.site_number === 122)).toHaveLength(2);
  });

  it("site inbox only by default", () => {
    const p = planSends([140], dir, { includeRm: false, includeRd: false, perSiteLink: true });
    expect(p.emails).toEqual([]);
    expect(p.no_recipient.map((s) => s.site_number)).toEqual([140]);
  });
});

describe("scheduleFor", () => {
  it("20 emails every 2 minutes", () => {
    const now = new Date("2026-11-21T12:00:00Z");
    expect(scheduleFor(0, now).toISOString()).toBe("2026-11-21T12:00:00.000Z");
    expect(scheduleFor(19, now).toISOString()).toBe("2026-11-21T12:00:00.000Z");
    expect(scheduleFor(20, now).toISOString()).toBe("2026-11-21T12:02:00.000Z");
    expect(scheduleFor(84, now).toISOString()).toBe("2026-11-21T12:08:00.000Z");
  });
});
