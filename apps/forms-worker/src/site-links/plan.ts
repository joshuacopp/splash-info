// "Email site links" -- who gets which email, and when. Pure (no I/O) so it
// can be tested.
//
// A source whose link differs per site (a giveaway: ?site=N) sends one email
// per site per recipient. A source with one shared link (a form: the site is
// typed on the form) sends each address ONE email naming all its sites, so an
// RM over ten sites doesn't get ten copies of the same link.
//
// PACING: Outlook lets a mailbox send 30 messages a minute, and the Power
// Automate drain takes 25 queued emails every 2 minutes. Each send is spread
// out with outbound_emails.scheduled_for -- PACE_GROUP emails every
// PACE_MINUTES -- so a send to every site never bursts.

export const PACE_GROUP = 20;
export const PACE_MINUTES = 2;
/** Most emails one send may queue. */
export const MAX_EMAILS_PER_SEND = 400;
/** A test send mails only this many samples. */
export const TEST_SAMPLES = 3;

export interface PlanSite {
  site_number: number;
  site: string;
  site_email: string | null;
  rm_email: string | null;
  rd_email: string | null;
}

export interface PlannedEmail {
  to: string;
  /** The sites this email is for (one, for a per-site link). */
  sites: PlanSite[];
}

export interface Plan {
  emails: PlannedEmail[];
  /** Selected numbers with no such site. */
  unknown: number[];
  /** Sites nobody could be emailed for (no site inbox, and RM/RD not chosen or missing). */
  no_recipient: PlanSite[];
  /** Sites whose own inbox is missing but that still went to RM / RD. */
  no_site_email: PlanSite[];
  /** Per site: every address its link went to. */
  recipientsBySite: Map<number, string[]>;
}

export function planSends(
  selected: number[],
  directory: PlanSite[],
  opts: { includeRm: boolean; includeRd: boolean; perSiteLink: boolean }
): Plan {
  const byNumber = new Map(directory.map((s) => [s.site_number, s]));
  const unknown: number[] = [];
  const no_recipient: PlanSite[] = [];
  const no_site_email: PlanSite[] = [];
  const recipientsBySite = new Map<number, string[]>();
  const emails: PlannedEmail[] = [];
  const shared = new Map<string, PlannedEmail>();
  const seen = new Set<number>();

  for (const n of selected) {
    if (seen.has(n)) continue;
    seen.add(n);
    const site = byNumber.get(n);
    if (!site) {
      unknown.push(n);
      continue;
    }
    const to = [
      ...new Set(
        [site.site_email, opts.includeRm ? site.rm_email : null, opts.includeRd ? site.rd_email : null]
          .map((e) => (e ?? "").trim().toLowerCase())
          .filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e))
      )
    ];
    if (to.length === 0) {
      no_recipient.push(site);
      continue;
    }
    if (!site.site_email) no_site_email.push(site);
    recipientsBySite.set(n, to);
    for (const addr of to) {
      if (opts.perSiteLink) {
        emails.push({ to: addr, sites: [site] });
      } else {
        const e = shared.get(addr);
        if (e) e.sites.push(site);
        else {
          const fresh = { to: addr, sites: [site] };
          shared.set(addr, fresh);
          emails.push(fresh);
        }
      }
    }
  }
  return { emails, unknown, no_recipient, no_site_email, recipientsBySite };
}

/** When the i-th email (0-based) of a send may go out. */
export function scheduleFor(i: number, now: Date): Date {
  return new Date(now.getTime() + Math.floor(i / PACE_GROUP) * PACE_MINUTES * 60_000);
}
