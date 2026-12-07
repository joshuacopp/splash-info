import { describe, expect, it } from "vitest";
import { evaluate, selectForAlert, type Snapshot } from "./evaluate";
import { recipients } from "./run";
import { groupSuperAdmins } from "./render";

const NOW = Date.parse("2026-12-07T13:20:00Z");

function quiet(over: Partial<Snapshot> = {}): Snapshot {
  return {
    since: "2026-12-07T12:20:00Z",
    until: "2026-12-07T13:20:00Z",
    logins_ok: 4,
    event_counts: {},
    failed_by_email: [],
    failed_by_ip: [],
    mfa_failed_by_email: [],
    account_events: [],
    new_users: [],
    access_changes: [],
    impersonations: [],
    super_admins: ["a@x.com (site)", "b@x.com (site)"],
    mfa_not_enrolled: { count: 0, signed_in_30d: [] },
    mfa_enrolled: [],
    users_total: 10,
    email_queue: { sent: 3, last_sent_at: "2026-12-07T13:00:00Z", late: 0, oldest_late: null, stuck: 0 },
    jobs: { work_orders_incremental: { last_success_at: "2026-12-07T13:15:00Z", last_status: "OK" } },
    ...over
  };
}

const kinds = (s: Snapshot, prev: string[] | null = ["a@x.com (site)", "b@x.com (site)"]) =>
  evaluate(s, prev, NOW).map((f) => f.kind);

describe("evaluate", () => {
  it("finds nothing in a quiet hour", () => {
    expect(kinds(quiet())).toEqual([]);
  });

  it("ignores a few typos but flags repeated failures on one account", () => {
    expect(kinds(quiet({ failed_by_email: [{ email: "u@x.com", count: 9, ips: 1 }] }))).toEqual([]);
    expect(kinds(quiet({ failed_by_email: [{ email: "u@x.com", count: 10, ips: 1 }] }))).toEqual(["account_attack"]);
  });

  it("flags an address trying many accounts even at a low count", () => {
    expect(kinds(quiet({ failed_by_ip: [{ ip: "1.2.3.4", count: 6, accounts: 5 }] }))).toEqual(["ip_attack"]);
    expect(kinds(quiet({ failed_by_ip: [{ ip: "1.2.3.4", count: 24, accounts: 4 }] }))).toEqual([]);
  });

  it("flags wrong codes after a correct password", () => {
    expect(kinds(quiet({ mfa_failed_by_email: [{ email: "u@x.com", count: 2, throttled: false }] }))).toEqual([]);
    expect(kinds(quiet({ mfa_failed_by_email: [{ email: "u@x.com", count: 3, throttled: false }] }))).toEqual(["mfa_guessing"]);
    expect(kinds(quiet({ mfa_failed_by_email: [{ email: "u@x.com", count: 1, throttled: true }] }))).toEqual(["mfa_guessing"]);
  });

  it("reports super admin changes against the stored list, but not on the first run", () => {
    const s = quiet({ super_admins: ["a@x.com (site)", "c@x.com (site)"] });
    const f = evaluate(s, ["a@x.com (site)", "b@x.com (site)"], NOW);
    expect(f.map((x) => x.kind)).toEqual(["super_admin_change"]);
    expect(f[0]!.lines).toEqual(["Added: c@x.com (site)", "Removed: b@x.com (site)"]);
    expect(kinds(s, null)).toEqual([]);
  });

  it("flags act mode but not view mode", () => {
    const view = { at: "x", actor: "a", target: "t", mode: "view", reason: null };
    expect(kinds(quiet({ impersonations: [view] }))).toEqual([]);
    expect(kinds(quiet({ impersonations: [{ ...view, mode: "act" }] }))).toEqual(["act_as_user"]);
    expect(
      kinds(quiet({
        access_changes: [{
          at: "x", actor: "a", action: "impersonation_mode", target_type: null, target_id: null,
          target_email: null, notes: null, after: { mode: "act" }
        }]
      }))
    ).toEqual(["act_as_user"]);
  });

  it("flags a stalled email queue and a stale MaintainX sync", () => {
    expect(kinds(quiet({ email_queue: { sent: 0, last_sent_at: null, late: 4, oldest_late: "t", stuck: 0 } }))).toEqual([
      "email_queue_late"
    ]);
    expect(
      kinds(quiet({ jobs: { work_orders_incremental: { last_success_at: "2026-12-07T12:10:00Z", last_status: "OK" } } }))
    ).toEqual(["job_stale"]);
    expect(kinds(quiet({ jobs: {} }))).toEqual(["job_stale"]);
  });
});

describe("selectForAlert", () => {
  it("sends health findings once a day and security findings every time", () => {
    const f = evaluate(
      quiet({
        email_queue: { sent: 0, last_sent_at: null, late: 1, oldest_late: "t", stuck: 0 },
        failed_by_email: [{ email: "u@x.com", count: 50, ips: 3 }]
      }),
      null,
      NOW
    );
    expect(selectForAlert(f, {}, "2026-12-07").map((x) => x.kind)).toEqual(["account_attack", "email_queue_late"]);
    expect(selectForAlert(f, { email_queue_late: "2026-12-07" }, "2026-12-07").map((x) => x.kind)).toEqual(["account_attack"]);
    expect(selectForAlert(f, { email_queue_late: "2026-12-06" }, "2026-12-07").map((x) => x.kind)).toEqual([
      "account_attack",
      "email_queue_late"
    ]);
  });
});

describe("recipients", () => {
  it("splits, trims, lowercases and drops junk", () => {
    expect(recipients(" A@x.com, ,b@y.org,nope ")).toEqual(["a@x.com", "b@y.org"]);
    expect(recipients(undefined)).toEqual([]);
  });
});

describe("groupSuperAdmins", () => {
  it("puts each person on one line with their grants in a fixed order", () => {
    expect(
      groupSuperAdmins([
        "b@x.com (site)",
        "a@x.com (promotions)",
        "a@x.com (claims)",
        "a@x.com (site)"
      ])
    ).toBe("a@x.com (site, claims, promotions); b@x.com (site)");
  });
});
