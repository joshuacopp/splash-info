"use client";

// "Email site links" -- the site checklist. Shared by giveaways and forms.
// The "Last sent" column comes from the worker's send history, so "Not sent
// yet" always reflects reality and nobody keeps a list.

import { useMemo, useState } from "react";
import { ActionForm } from "../_components/ActionForm";
import { SubmitButton } from "../_components/SubmitButton";
import { sendSiteLinksAction } from "./actions";
import type { SiteLinkSite, SiteLinkSource, SiteLinkState } from "./worker-fetch";

const INPUT =
  "w-full rounded-splash-sm border border-gray-light bg-white px-3 py-2 text-sm text-splash-navy focus:border-splash-blue focus:outline-none";
const CHIP =
  "rounded-full border border-splash-blue px-3 py-1 text-xs font-bold text-splash-blue hover:bg-splash-blue/5";

function fmtSent(iso: string): string {
  return new Date(iso).toLocaleString("en-US", {
    timeZone: "America/New_York",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  });
}

function needsLink(s: SiteLinkSite): boolean {
  return !s.last || !s.last.current;
}

export function SiteLinkMailer({
  sourceType,
  sourceId,
  state
}: {
  sourceType: SiteLinkSource;
  sourceId: string;
  state: SiteLinkState;
}) {
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [includeRm, setIncludeRm] = useState(false);
  const [includeRd, setIncludeRd] = useState(false);
  const [filter, setFilter] = useState("");

  const rds = useMemo(() => [...new Set(state.sites.map((s) => s.rd_name).filter((n): n is string => !!n))].sort(), [state.sites]);
  const rms = useMemo(() => [...new Set(state.sites.map((s) => s.rm_name).filter((n): n is string => !!n))].sort(), [state.sites]);
  const notSent = state.sites.filter(needsLink);

  const q = filter.trim().toLowerCase();
  const shown = q
    ? state.sites.filter((s) => String(s.site_number).includes(q) || s.site.toLowerCase().includes(q))
    : state.sites;

  const reachable = (s: SiteLinkSite) =>
    s.has_site_email || (includeRm && s.has_rm_email) || (includeRd && s.has_rd_email);

  function add(list: SiteLinkSite[]) {
    setSelected((prev) => new Set([...prev, ...list.map((s) => s.site_number)]));
  }
  function toggle(n: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else next.add(n);
      return next;
    });
  }

  const picked = state.sites.filter((s) => selected.has(s.site_number));
  const unreachable = picked.filter((s) => !reachable(s));
  // Rough email count for the timing hint (the worker has the exact one).
  const perSite = 1 + (includeRm ? 1 : 0) + (includeRd ? 1 : 0);
  const estEmails = state.per_site_link ? picked.length * perSite : picked.length;
  const estMinutes = Math.floor(Math.max(estEmails - 1, 0) / state.pace.group) * state.pace.minutes;

  if (state.closed_reason) {
    return <p className="rounded-splash-sm bg-splash-warn/15 p-3 text-sm text-splash-navy">{state.closed_reason}</p>;
  }

  return (
    <ActionForm
      action={sendSiteLinksAction}
      resetOnSuccess={false}
      className="space-y-4"
      onResult={(r) => {
        if (r.ok && !r.message?.startsWith("Test:")) setSelected(new Set());
      }}
    >
      <input type="hidden" name="source_type" value={sourceType} />
      <input type="hidden" name="source_id" value={sourceId} />
      <input type="hidden" name="sites" value={[...selected].join(",")} />

      <p className="text-xs text-splash-navy/60">
        {state.per_site_link
          ? "Each site gets its own email with its own link (the site number already in it)."
          : "Everyone gets one email with the form link, naming their sites. The site number is typed on the form."}{" "}
        Example link: <code className="break-all">{state.example_link}</code>
      </p>
      {state.test_mode_to && (
        <p className="rounded-splash-sm bg-splash-warn/15 p-3 text-sm text-splash-navy">
          This form is in test mode: a send mails {state.test_samples} samples to {state.test_mode_to} and marks nothing as sent.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={CHIP} onClick={() => add(notSent)}>
          Not sent yet ({notSent.length})
        </button>
        <button type="button" className={CHIP} onClick={() => add(state.sites)}>
          All sites ({state.sites.length})
        </button>
        <select
          className="rounded-full border border-splash-blue px-3 py-1 text-xs font-bold text-splash-blue"
          value=""
          onChange={(e) => add(state.sites.filter((s) => s.rd_name === e.target.value))}
        >
          <option value="">+ Regional Director…</option>
          {rds.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <select
          className="rounded-full border border-splash-blue px-3 py-1 text-xs font-bold text-splash-blue"
          value=""
          onChange={(e) => add(state.sites.filter((s) => s.rm_name === e.target.value))}
        >
          <option value="">+ Regional Manager…</option>
          {rms.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        {selected.size > 0 && (
          <button type="button" className="text-xs font-semibold text-splash-deny hover:underline" onClick={() => setSelected(new Set())}>
            Clear ({selected.size})
          </button>
        )}
        <input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Find a site"
          className="ml-auto w-40 rounded-splash-sm border border-gray-light px-2 py-1 text-xs text-splash-navy"
        />
      </div>

      <div className="max-h-80 overflow-y-auto rounded-splash-sm border border-gray-light">
        <table className="w-full text-sm">
          <thead className="sticky top-0 bg-white text-left text-xs uppercase tracking-wider text-splash-navy/60">
            <tr>
              <th className="w-8 px-2 py-2" />
              <th className="px-2 py-2">Site</th>
              <th className="hidden px-2 py-2 sm:table-cell">RM</th>
              <th className="px-2 py-2">Last sent</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.site_number} className="border-t border-gray-light hover:bg-splash-navy/5">
                <td className="px-2 py-1.5">
                  <input
                    type="checkbox"
                    checked={selected.has(s.site_number)}
                    onChange={() => toggle(s.site_number)}
                    aria-label={`${s.site} (${s.site_number})`}
                  />
                </td>
                <td className="px-2 py-1.5 text-splash-navy">
                  <button type="button" className="text-left" onClick={() => toggle(s.site_number)}>
                    {s.site} <span className="text-splash-navy/50">({s.site_number})</span>
                  </button>
                  {!s.has_site_email && (
                    <span className="ml-2 rounded-full bg-splash-warn/20 px-2 py-0.5 text-xs text-splash-navy" title="No site email on file">
                      no site email
                    </span>
                  )}
                </td>
                <td className="hidden px-2 py-1.5 text-xs text-splash-navy/70 sm:table-cell">{s.rm_name ?? ""}</td>
                <td className="px-2 py-1.5 text-xs">
                  {!s.last ? (
                    <span className="text-splash-navy/50">Not sent</span>
                  ) : s.last.current ? (
                    <span className="text-splash-success" title={s.last.sent_by ? `by ${s.last.sent_by}` : undefined}>
                      {fmtSent(s.last.sent_at)}
                    </span>
                  ) : (
                    <span className="text-splash-deny" title="The link has changed since this send">
                      Old link ({fmtSent(s.last.sent_at)})
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap gap-4 text-sm text-splash-navy">
        <span className="font-semibold">Send to:</span>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked disabled /> Site inbox
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="include_rm" checked={includeRm} onChange={(e) => setIncludeRm(e.target.checked)} /> Regional Manager
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" name="include_rd" checked={includeRd} onChange={(e) => setIncludeRd(e.target.checked)} /> Regional Director
        </label>
      </div>

      <label className="block space-y-1">
        <span className="block text-xs font-semibold uppercase tracking-wider text-splash-navy/70">Note to add (optional)</span>
        <textarea name="message" rows={2} maxLength={1000} placeholder="e.g. Please have this up on both tablets by Friday." className={INPUT} />
      </label>

      {!state.test_mode_to && (
        <label className="flex items-center gap-2 text-sm text-splash-navy">
          <input type="checkbox" name="test" />
          Test: send {state.test_samples} samples to me instead
        </label>
      )}

      {unreachable.length > 0 && (
        <p className="text-xs text-splash-deny">
          No one to email for {unreachable.map((s) => `${s.site} (${s.site_number})`).join(", ")} -- tick Regional Manager or Regional Director to reach them.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <SubmitButton
          disabled={picked.length === 0}
          pendingText="Sending…"
          className="rounded-splash-sm bg-splash-blue px-4 py-2 text-sm font-bold text-white shadow-splash-btn hover:bg-splash-blue-dark disabled:opacity-60"
        >
          {`Email ${picked.length} site${picked.length === 1 ? "" : "s"}`}
        </SubmitButton>
        {picked.length > 0 && (
          <span className="text-xs text-splash-navy/60">
            {estMinutes > 0
              ? `Sent in groups of ${state.pace.group}, about ${estMinutes} min to send them all.`
              : "Goes out on the next send (within a few minutes)."}
          </span>
        )}
      </div>
    </ActionForm>
  );
}
