// Security health check -- the scheduled run (2026-12-07).
//
// Called from the every-minute cron in index.ts at minute 20 of each hour:
//   - every hour: look at the last 60 minutes; email only if evaluate() finds
//     something (source_kind 'security-alert').
//   - once a day at 12:20 UTC (7:20 / 8:20 AM Eastern): a summary of the last
//     24 hours, sent even when quiet (source_kind 'security-health'), so a
//     missing summary itself says the check has stopped. The first run after
//     deploy also sends one, so the setup is proven the same day.
//
// Both email kinds are routed to the Cloudflare drain in outbound_email_routes
// (supabase/security-health-01.sql), NOT the Power Automate flow: one thing
// this check reports is that flow stalling, and that report can't travel
// through the thing that stalled.
//
// Dedup: source_id is the hour (alert) or Eastern date (summary), so the
// outbound_emails unique index makes an overlapping or repeated tick a no-op.
//
// Recipients: SECURITY_ALERT_TO in wrangler.toml (comma-separated). Unset =
// the check runs and logs but sends nothing.

import { enqueueOutboundEmail } from "@splash/db-supabase";
import type { Env } from "../index.js";
import { evaluate, HEALTH_KINDS, selectForAlert, type FindingKind, type Snapshot } from "./evaluate.js";
import { renderAlert, renderDaily, type RenderedEmail } from "./render.js";

const APP_URL = "https://splashcarwashes.info";
const DAILY_UTC_HOUR = 12;
const EVENT_RETENTION_DAYS = 180;

type HealthEnv = Env & { SECURITY_ALERT_TO?: string };

function headers(env: Env, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extra
  };
}

async function snapshot(env: Env, since: Date): Promise<Snapshot> {
  const res = await fetch(new URL("/rest/v1/rpc/security_health_snapshot", env.SUPABASE_URL), {
    method: "POST",
    headers: headers(env),
    body: JSON.stringify({ p_since: since.toISOString() })
  });
  if (!res.ok) throw new Error(`snapshot ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as Snapshot;
}

interface State {
  super_admins?: string[];
  health_sent_on?: Partial<Record<FindingKind, string>>;
  last_daily?: string;
}

async function readState(env: Env): Promise<State> {
  const url = new URL("/rest/v1/security_health_state", env.SUPABASE_URL);
  url.searchParams.set("select", "key,value");
  const res = await fetch(url, { headers: headers(env) });
  // A failed read must not look like "first run": that would silently reset
  // the super admin baseline. Throw and skip the tick instead.
  if (!res.ok) throw new Error(`state read ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const rows = (await res.json()) as Array<{ key: string; value: unknown }>;
  const out: Record<string, unknown> = {};
  for (const r of rows) out[r.key] = r.value;
  return out as State;
}

async function writeState(env: Env, patch: State): Promise<void> {
  const rows = Object.entries(patch)
    .filter(([, v]) => v !== undefined)
    .map(([key, value]) => ({ key, value, updated_at: new Date().toISOString() }));
  if (!rows.length) return;
  const url = new URL("/rest/v1/security_health_state", env.SUPABASE_URL);
  url.searchParams.set("on_conflict", "key");
  const res = await fetch(url, {
    method: "POST",
    headers: headers(env, { Prefer: "resolution=merge-duplicates,return=minimal" }),
    body: JSON.stringify(rows)
  });
  if (!res.ok) console.error("[security-health] state write failed", res.status, (await res.text()).slice(0, 200));
}

async function purgeOldEvents(env: Env, now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - EVENT_RETENTION_DAYS * 86_400_000).toISOString();
  const url = new URL("/rest/v1/security_events", env.SUPABASE_URL);
  url.searchParams.set("at", `lt.${cutoff}`);
  const res = await fetch(url, { method: "DELETE", headers: headers(env, { Prefer: "return=minimal" }) });
  if (!res.ok) console.error("[security-health] purge failed", res.status);
}

export function easternDate(d: Date): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(d);
}

export function recipients(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s));
}

async function send(
  env: Env,
  to: string[],
  kind: "security-alert" | "security-health",
  sourceId: string,
  r: RenderedEmail
): Promise<number> {
  let ok = 0;
  for (const recipient of to) {
    try {
      await enqueueOutboundEmail(env, {
        source_worker: "forms-worker",
        source_kind: kind,
        source_id: sourceId,
        recipient,
        subject: r.subject,
        body_html: r.html,
        body_text: r.text
      });
      ok++;
    } catch (err) {
      console.error(`[security-health] enqueue ${kind} for ${recipient} failed`, err);
    }
  }
  return ok;
}

export interface SecurityHealthResult {
  alertFindings: number;
  alertSent: boolean;
  dailySent: boolean;
  skipped?: string;
}

export async function runSecurityHealth(env: HealthEnv, scheduledTime: number): Promise<SecurityHealthResult> {
  const to = recipients(env.SECURITY_ALERT_TO);
  // Pin the window to the whole minute the tick was scheduled for, so
  // consecutive hourly windows meet exactly with no gap or overlap.
  const now = new Date(Math.floor(scheduledTime / 60_000) * 60_000);
  const hourKey = now.toISOString().slice(0, 13); // 2026-12-07T13
  const todayEt = easternDate(now);

  const state = await readState(env);
  const prevSuperAdmins = Array.isArray(state.super_admins) ? state.super_admins : null;
  const healthSentOn = { ...(state.health_sent_on ?? {}) };

  // ---- hourly ----
  const hourly = await snapshot(env, new Date(now.getTime() - 60 * 60_000));
  const findings = evaluate(hourly, prevSuperAdmins, now.getTime());
  const toAlert = selectForAlert(findings, healthSentOn, todayEt);
  let alertSent = false;
  if (toAlert.length && to.length) {
    const sent = await send(env, to, "security-alert", `alert:${hourKey}`, renderAlert(toAlert, hourly, APP_URL));
    alertSent = sent > 0;
    if (alertSent) for (const f of toAlert) if (HEALTH_KINDS.has(f.kind)) healthSentOn[f.kind] = todayEt;
  }

  // ---- daily ----
  let dailySent = false;
  const dailyDue = now.getUTCHours() === DAILY_UTC_HOUR || !state.last_daily;
  if (dailyDue && state.last_daily !== todayEt) {
    const daily = await snapshot(env, new Date(now.getTime() - 24 * 60 * 60_000));
    const dailyFindings = evaluate(daily, prevSuperAdmins, now.getTime());
    const changed = dailyFindings.some((f) => f.kind === "super_admin_change");
    if (to.length) {
      const sent = await send(env, to, "security-health", `daily:${todayEt}`, renderDaily(daily, dailyFindings, changed, APP_URL));
      dailySent = sent > 0;
    }
    await purgeOldEvents(env, now);
  }

  // Super admin baseline moves only after this tick has reported on it.
  await writeState(env, {
    super_admins: hourly.super_admins,
    health_sent_on: healthSentOn,
    last_daily: dailySent ? todayEt : state.last_daily
  });

  return {
    alertFindings: findings.length,
    alertSent,
    dailySent,
    skipped: to.length ? undefined : "SECURITY_ALERT_TO unset"
  };
}
