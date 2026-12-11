"use client";

// Start a P&L question: site, month, the person's name. Creates a DRAFT and
// opens it; the workbook is chosen on the next screen, where lines are ticked.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";

import { createDraftAction } from "../actions";
import type { PlContextLocation } from "../_lib/types";

/** The month before today, as YYYY-MM: P&Ls are reviewed after month end. */
function lastMonth(): string {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export default function NewQuestionForm({ locations }: { locations: PlContextLocation[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [location, setLocation] = useState(locations.length === 1 ? locations[0]!.location_code : "");
  const [month, setMonth] = useState(lastMonth());
  const [name, setName] = useState("");

  function go(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!location) return setError("Choose a location.");
    if (!month) return setError("Choose the P&L month.");
    if (!name.trim()) return setError("Type your name. Site logins are shared, so we need to know who is asking.");
    start(async () => {
      const r = await createDraftAction({ location_code: location, pl_month: month, submitted_by_name: name.trim() });
      if (!r.ok) return setError(r.error);
      router.push(`/pl-questions/${r.data.question.id}`);
    });
  }

  const input = "mt-1 w-full rounded-splash-sm border border-gray-light px-3 py-2 text-sm text-splash-navy";
  return (
    <form onSubmit={go} className="grid gap-3 sm:grid-cols-3">
      <label className="text-xs font-semibold text-splash-navy/70">
        Location
        {locations.length === 1 ? (
          <div className={`${input} bg-gray-light/30`}>{locations[0]!.label}</div>
        ) : (
          <select className={input} value={location} onChange={(e) => setLocation(e.target.value)}>
            <option value="">Choose…</option>
            {locations.map((l) => (
              <option key={l.location_code} value={l.location_code}>
                {l.label}
              </option>
            ))}
          </select>
        )}
      </label>
      <label className="text-xs font-semibold text-splash-navy/70">
        P&amp;L month
        <input type="month" className={input} value={month} onChange={(e) => setMonth(e.target.value)} />
      </label>
      <label className="text-xs font-semibold text-splash-navy/70">
        Your name
        <input
          className={input}
          value={name}
          maxLength={120}
          autoComplete="off"
          placeholder="First and last name"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <div className="sm:col-span-3 flex items-center gap-3">
        <button
          type="submit"
          disabled={pending}
          className="rounded-splash-sm bg-splash-blue px-4 py-2 text-sm font-semibold text-white disabled:opacity-60"
        >
          {pending ? "Starting…" : "Start"}
        </button>
        {error ? (
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}
