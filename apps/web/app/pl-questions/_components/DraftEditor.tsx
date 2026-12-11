"use client";

// The draft editor: choose the PLDetail workbook, tick the lines to ask
// about, say what's wrong with each, submit.
//
// THE WORKBOOK NEVER LEAVES THIS BROWSER. It is read into memory here,
// @splash/pl-detail parses ONE sheet (the site's), and only the lines the
// user ticks are sent to the worker. The file is not kept: coming back to a
// draft shows the lines already ticked, and the file is chosen again to add
// more. Sheet NAMES (never cell data) are logged to pl_tab_scan so we learn
// whether tab names ever fail to match a location.
//
// SHEET CHOICE, per the settled rules:
//   one sheet -> use it; otherwise match by normalized location name;
//   no match + SITE login -> error, no picker (site workbooks carry the other
//     sites' tabs, hidden; a picker would open them);
//   no match + RM / RD / admin -> a picker limited to sheets named for the
//     caller's own sites (admins: every sheet).
//
// SheetJS is loaded only when a file is chosen (dynamic import), so the page
// itself stays small.

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import type { PlLine, SheetInfo } from "@splash/pl-detail";

import {
  addItemsAction,
  deleteDraftAction,
  flaggedAction,
  logTabScanAction,
  patchItemAction,
  removeItemAction,
  submitAction,
  updateDraftAction,
  type LinePayload
} from "../actions";
import {
  ISSUE_LABEL,
  QUESTION_STATUS_LABEL,
  fmtMoney,
  monthLabel,
  stamp,
  type FlaggedLine,
  type IssueType,
  type Item,
  type PlContextLocation,
  type QuestionDetail
} from "../_lib/types";

const ACCEPT = ".xlsx,.xlsm,.xlsb";
const RENDER_LIMIT = 300;
const SAVE_DELAY_MS = 700;

type PdModule = typeof import("@splash/pl-detail");

interface Loaded {
  fileName: string;
  sheet: string;
  lines: PlLine[];
  warnings: string[];
}

export default function DraftEditor({
  detail,
  locations,
  isAdmin
}: {
  detail: QuestionDetail;
  locations: PlContextLocation[];
  isAdmin: boolean;
}) {
  const router = useRouter();
  const q = detail.question;
  const loc = detail.location;
  const isSite = detail.role === "site";

  const [name, setName] = useState(q.submitted_by_name ?? "");
  const [month, setMonth] = useState(q.pl_month.slice(0, 7));
  const [items, setItems] = useState<Item[]>(detail.items);
  const [flagged, setFlagged] = useState<FlaggedLine[]>([]);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [picker, setPicker] = useState<{ fileName: string; options: string[] } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyKeys, setBusyKeys] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(0);
  const [search, setSearch] = useState("");
  const [account, setAccount] = useState("");
  const [submitting, startSubmit] = useTransition();
  const bufRef = useRef<ArrayBuffer | null>(null);
  const pdRef = useRef<PdModule | null>(null);

  const plMonth = `${month}-01`;

  // ---------------------------------------------------------------------------
  // Draft header (name, month) -- saved on blur / change
  // ---------------------------------------------------------------------------

  async function saveHeader(patch: { pl_month?: string; submitted_by_name?: string }) {
    setSaving((n) => n + 1);
    const r = await updateDraftAction(q.id, patch);
    setSaving((n) => n - 1);
    if (!r.ok) setError(r.error);
  }

  // ---------------------------------------------------------------------------
  // Workbook
  // ---------------------------------------------------------------------------

  async function loadFlagged() {
    const r = await flaggedAction(q.location_code);
    if (r.ok) setFlagged(r.data);
  }

  function candidateNames(l: { site: string | null; mla_location: string | null; location_pretty: string | null; location_code: string }) {
    return [l.site, l.mla_location, l.location_pretty, l.location_code.replace(/_/g, " ")].filter(
      (s): s is string => !!s
    );
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ""; // choosing the same file again re-reads it
    setFileError(null);
    setPicker(null);
    setLoaded(null);
    bufRef.current = null;
    if (!file) return;
    if (!/\.(xlsx|xlsm|xlsb)$/i.test(file.name)) {
      setFileError(
        "Use the Excel Workbook (.xlsx) version of the PLDetail file. Older .xls files and CSVs can't be read safely."
      );
      return;
    }
    let pd: PdModule;
    let buf: ArrayBuffer;
    let sheets: SheetInfo[];
    try {
      pd = pdRef.current ?? (await import("@splash/pl-detail"));
      pdRef.current = pd;
      buf = await file.arrayBuffer();
      sheets = pd.listSheets(buf);
    } catch (err) {
      setFileError(err instanceof Error ? err.message : String(err));
      return;
    }

    const pick = pd.pickSheet(sheets, candidateNames(loc));
    void logTabScanAction({
      location_code: q.location_code,
      pl_month: plMonth,
      file_name: file.name.slice(0, 255),
      sheet_names: sheets.map((s) => ({ name: s.name, hidden: s.hidden })),
      matched_sheet: pick.sheet,
      matched: pick.sheet !== null
    });

    if (pick.sheet) {
      bufRef.current = buf;
      parse(pd, buf, file.name, pick.sheet);
      return;
    }

    if (isSite) {
      setFileError(
        pick.reason === "ambiguous"
          ? `More than one tab in this workbook looks like ${loc.label}. Ask your RM for the right file.`
          : `This workbook has no tab for ${loc.label}. Check it's your site's PLDetail file, or ask your RM.`
      );
      return;
    }

    // Reviewer / admin: only sheets named for one of THEIR sites.
    const own = new Set(locations.flatMap((l) => candidateNames(l).map((n) => pd.normalizeName(n))));
    const options = isAdmin
      ? sheets.map((s) => s.name)
      : sheets.filter((s) => own.has(pd.normalizeName(s.name))).map((s) => s.name);
    if (options.length === 0) {
      setFileError(`No tab in this workbook matches ${loc.label} or any of your sites.`);
      return;
    }
    bufRef.current = buf;
    setPicker({ fileName: file.name, options });
  }

  function parse(pd: PdModule, buf: ArrayBuffer, fileName: string, sheet: string) {
    try {
      const res = pd.parseSheet(buf, sheet);
      setLoaded({ fileName, sheet, lines: res.lines, warnings: res.warnings });
      setPicker(null);
      void loadFlagged();
    } catch (err) {
      setFileError(err instanceof Error ? err.message : String(err));
    }
  }

  // ---------------------------------------------------------------------------
  // Derived
  // ---------------------------------------------------------------------------

  const draftKeys = useMemo(() => new Map(items.map((i) => [i.line_key, i])), [items]);
  const flaggedByKey = useMemo(() => new Map(flagged.map((f) => [f.line_key, f])), [flagged]);
  const flaggedDocs = useMemo(() => {
    const m = new Map<string, Set<string>>();
    for (const f of flagged) {
      const s = m.get(f.document_no) ?? new Set<string>();
      s.add(f.line_key);
      m.set(f.document_no, s);
    }
    for (const i of items) {
      const s = m.get(i.document_no) ?? new Set<string>();
      s.add(i.line_key);
      m.set(i.document_no, s);
    }
    return m;
  }, [flagged, items]);
  const outOfMonth = useMemo(() => {
    if (!loaded || !pdRef.current) return new Set<number>();
    try {
      return new Set(pdRef.current.checkMonth(loaded.lines, plMonth).map((l) => l.source_row));
    } catch {
      return new Set<number>();
    }
  }, [loaded, plMonth]);

  const accounts = useMemo(() => {
    if (!loaded) return [];
    const m = new Map<string, string>();
    for (const l of loaded.lines) m.set(l.account_no, l.account_name ?? "");
    return [...m].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  }, [loaded]);

  const visible = useMemo(() => {
    if (!loaded) return [];
    const needle = search.trim().toLowerCase();
    return loaded.lines.filter((l) => {
      if (account && l.account_no !== account) return false;
      if (!needle) return true;
      return [
        l.account_no,
        l.account_name,
        l.vendor_name,
        l.memo,
        l.memo_2,
        l.document_no,
        l.transaction_ref,
        l.financial_row,
        l.type_name,
        l.amount.toFixed(2)
      ].some((v) => v && v.toLowerCase().includes(needle));
    });
  }, [loaded, search, account]);

  // ---------------------------------------------------------------------------
  // Tick / untick
  // ---------------------------------------------------------------------------

  function busy(key: string, on: boolean) {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  async function tick(l: PlLine) {
    setError(null);
    setNotice(null);
    busy(l.line_key, true);
    const payload: LinePayload = {
      financial_row: l.financial_row,
      type_name: l.type_name,
      account_no: l.account_no,
      account_name: l.account_name,
      trans_type: l.trans_type,
      transaction_date: l.transaction_date,
      document_no: l.document_no,
      transaction_ref: l.transaction_ref,
      vendor_name: l.vendor_name,
      memo: l.memo,
      memo_2: l.memo_2,
      amount: l.amount,
      source_sheet: l.source_sheet,
      source_row: l.source_row,
      issue_type: "dont_understand"
    };
    const r = await addItemsAction(q.id, [payload]);
    busy(l.line_key, false);
    if (!r.ok) return setError(r.error);
    if (r.data.items.length) setItems((prev) => [...prev, ...r.data.items]);
    if (r.data.conflicts.length) {
      const c = r.data.conflicts[0]!;
      setNotice(
        c.same_question
          ? "That line is already on this question."
          : `Someone already asked about that line: ${c.submitted_by_name ?? c.created_by_email ?? "another user"}, ${QUESTION_STATUS_LABEL[c.question_status].toLowerCase()}.`
      );
      void loadFlagged();
    }
  }

  async function untick(item: Item) {
    if ((item.explanation || item.suggested_category) && !window.confirm("Remove this line and what you wrote about it?")) {
      return;
    }
    setError(null);
    busy(item.line_key, true);
    const r = await removeItemAction(q.id, item.id);
    busy(item.line_key, false);
    if (!r.ok) return setError(r.error);
    setItems((prev) => prev.filter((i) => i.id !== item.id));
  }

  // ---------------------------------------------------------------------------
  // Per-line fields: autosave, debounced per item
  // ---------------------------------------------------------------------------

  const pending = useRef(new Map<string, { timer: ReturnType<typeof setTimeout>; patch: Record<string, string> }>());

  function editItem(item: Item, field: "issue_type" | "suggested_category" | "expected_amount" | "explanation", value: string) {
    setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, [field]: value } : i)));
    const entry = pending.current.get(item.id);
    if (entry) clearTimeout(entry.timer);
    const patch = { ...(entry?.patch ?? {}), [field]: value };
    const timer = setTimeout(() => void flush(item.id), field === "issue_type" ? 0 : SAVE_DELAY_MS);
    pending.current.set(item.id, { timer, patch });
  }

  async function flush(itemId: string) {
    const entry = pending.current.get(itemId);
    if (!entry) return;
    pending.current.delete(itemId);
    clearTimeout(entry.timer);
    setSaving((n) => n + 1);
    const r = await patchItemAction(q.id, itemId, entry.patch as Parameters<typeof patchItemAction>[2]);
    setSaving((n) => n - 1);
    if (!r.ok) setError(r.error);
  }

  async function flushAll() {
    await Promise.all([...pending.current.keys()].map((id) => flush(id)));
  }

  // Leaving with unsaved edits: flush what we can and warn.
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (pending.current.size > 0 || saving > 0) {
        void flushAll();
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saving]);

  // ---------------------------------------------------------------------------
  // Submit / delete
  // ---------------------------------------------------------------------------

  function submit() {
    setError(null);
    if (!name.trim()) return setError("Type your name before submitting.");
    if (items.length === 0) return setError("Tick at least one line before submitting.");
    startSubmit(async () => {
      await flushAll();
      const r = await submitAction(q.id);
      if (!r.ok) return setError(r.error);
      router.refresh();
    });
  }

  function remove() {
    if (!window.confirm("Delete this draft and every line on it?")) return;
    startSubmit(async () => {
      const r = await deleteDraftAction(q.id);
      if (!r.ok) return setError(r.error);
      router.push("/pl-questions");
    });
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const input = "mt-1 w-full rounded-splash-sm border border-gray-light px-3 py-2 text-sm text-splash-navy";
  const shown = visible.slice(0, RENDER_LIMIT);

  return (
    <div className="space-y-6">
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold text-splash-navy">
            P&amp;L questions — {loc.label}
          </h1>
          <p className="text-sm text-splash-navy/60">
            Draft, started {stamp(q.created_at)}. Nothing is sent to your RM until you submit.
          </p>
        </div>
        <p className="text-xs text-splash-navy/50" aria-live="polite">
          {saving > 0 ? "Saving…" : "All changes saved"}
        </p>
      </header>

      <section className="grid gap-3 rounded-splash-md border border-gray-light bg-white p-4 sm:grid-cols-2">
        <label className="text-xs font-semibold text-splash-navy/70">
          Your name
          <input
            className={input}
            value={name}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
            onBlur={() => name.trim() !== (q.submitted_by_name ?? "") && void saveHeader({ submitted_by_name: name.trim() })}
          />
        </label>
        <label className="text-xs font-semibold text-splash-navy/70">
          P&amp;L month
          <input
            type="month"
            className={input}
            value={month}
            onChange={(e) => {
              if (!e.target.value) return;
              setMonth(e.target.value);
              void saveHeader({ pl_month: e.target.value });
            }}
          />
        </label>
      </section>

      <section className="rounded-splash-md border border-gray-light bg-white p-4">
        <h2 className="text-base font-bold text-splash-navy">1. Open your PLDetail file</h2>
        <p className="mt-1 text-sm text-splash-navy/70">
          Choose the Monthly PLDetail Excel file. It is read on this computer and is <strong>not uploaded</strong>; only the
          lines you tick are saved.
        </p>
        <input type="file" accept={ACCEPT} onChange={onFile} className="mt-3 text-sm" />
        {fileError ? (
          <p role="alert" className="mt-2 text-sm text-red-700">
            {fileError}
          </p>
        ) : null}
        {picker ? (
          <div className="mt-3 rounded-splash-sm border border-amber-300 bg-amber-50 p-3 text-sm">
            <p className="mb-2 text-splash-navy">
              No tab in <strong>{picker.fileName}</strong> is named for {loc.label}. Choose the tab to read:
            </p>
            <div className="flex flex-wrap gap-2">
              {picker.options.map((s) => (
                <button
                  key={s}
                  type="button"
                  className="rounded-splash-sm border border-gray-light bg-white px-3 py-1"
                  onClick={() => bufRef.current && pdRef.current && parse(pdRef.current, bufRef.current, picker.fileName, s)}
                >
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {loaded ? (
          <p className="mt-2 text-xs text-splash-navy/60">
            Reading tab <strong>{loaded.sheet}</strong> of {loaded.fileName}: {loaded.lines.length} lines.
            {outOfMonth.size > 0 ? ` ${outOfMonth.size} are dated outside ${monthLabel(plMonth)}.` : ""}
          </p>
        ) : null}
        {loaded && loaded.warnings.length > 0 ? (
          <details className="mt-1 text-xs text-amber-800">
            <summary className="cursor-pointer">{loaded.warnings.length} note(s) while reading the file</summary>
            <ul className="ml-4 list-disc">
              {loaded.warnings.slice(0, 50).map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          </details>
        ) : null}
      </section>

      {loaded ? (
        <section className="rounded-splash-md border border-gray-light bg-white p-4">
          <h2 className="text-base font-bold text-splash-navy">2. Tick the lines you have a question about</h2>
          <div className="mt-3 flex flex-wrap gap-3">
            <input
              className="min-w-[240px] flex-1 rounded-splash-sm border border-gray-light px-3 py-2 text-sm"
              placeholder="Search vendor, memo, account, document, amount…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <select
              className="rounded-splash-sm border border-gray-light px-2 py-2 text-sm"
              value={account}
              onChange={(e) => setAccount(e.target.value)}
            >
              <option value="">All accounts</option>
              {accounts.map(([no, nm]) => (
                <option key={no} value={no}>
                  {no}
                  {nm ? ` - ${nm}` : ""}
                </option>
              ))}
            </select>
          </div>
          {notice ? <p className="mt-2 text-sm text-amber-800">{notice}</p> : null}
          <div className="mt-3 max-h-[560px] overflow-auto">
            <table className="w-full text-xs">
              <thead className="sticky top-0 bg-white">
                <tr className="border-b border-gray-light text-left text-splash-navy/60">
                  <th className="py-2 pr-2"></th>
                  <th className="py-2 pr-2">Date</th>
                  <th className="py-2 pr-2">Account</th>
                  <th className="py-2 pr-2">Type</th>
                  <th className="py-2 pr-2">Document</th>
                  <th className="py-2 pr-2">Vendor</th>
                  <th className="py-2 pr-2">Memo</th>
                  <th className="py-2 pr-2 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((l) => {
                  const mine = draftKeys.get(l.line_key);
                  // This draft's own lines come back in `flagged` too; only
                  // ANOTHER question's claim on the line blocks it.
                  const hit = !mine ? flaggedByKey.get(l.line_key) : undefined;
                  const other = hit && hit.question_id !== q.id ? hit : undefined;
                  const je = flaggedDocs.get(l.document_no);
                  const jeOthers = je ? [...je].filter((k) => k !== l.line_key).length : 0;
                  const isBusy = busyKeys.has(l.line_key);
                  return (
                    <tr
                      key={`${l.source_row}`}
                      className={`border-b border-gray-light/50 align-top ${mine ? "bg-blue-50" : ""} ${other ? "opacity-60" : ""}`}
                    >
                      <td className="py-1.5 pr-2">
                        <input
                          type="checkbox"
                          aria-label={`Ask about ${l.document_no} ${fmtMoney(l.amount)}`}
                          checked={!!mine}
                          disabled={isBusy || !!other}
                          onChange={() => (mine ? void untick(mine) : void tick(l))}
                        />
                      </td>
                      <td className="py-1.5 pr-2 whitespace-nowrap">
                        {l.transaction_date ?? ""}
                        {outOfMonth.has(l.source_row) ? (
                          <span className="ml-1 rounded bg-amber-100 px-1 text-amber-900" title={`Dated outside ${monthLabel(plMonth)}`}>
                            other month
                          </span>
                        ) : null}
                      </td>
                      <td className="py-1.5 pr-2">
                        {l.account_no}
                        {l.account_name ? <span className="text-splash-navy/60"> {l.account_name}</span> : null}
                      </td>
                      <td className="py-1.5 pr-2">{l.trans_type ?? ""}</td>
                      <td className="py-1.5 pr-2">
                        {l.document_no}
                        {l.transaction_ref ? <div className="text-splash-navy/50">{l.transaction_ref}</div> : null}
                        {other ? (
                          <div className="text-amber-800">
                            Already asked by {other.submitted_by_name ?? other.created_by_email ?? "someone"} (
                            {QUESTION_STATUS_LABEL[other.question_status].toLowerCase()}) —{" "}
                            <a className="underline" href={`/pl-questions/${other.question_id}`}>
                              view
                            </a>
                          </div>
                        ) : jeOthers > 0 ? (
                          <div className="text-amber-700">Other lines on this entry already have questions</div>
                        ) : null}
                      </td>
                      <td className="py-1.5 pr-2">{l.vendor_name ?? ""}</td>
                      <td className="py-1.5 pr-2">
                        {l.memo ?? ""}
                        {l.memo_2 ? <div className="text-splash-navy/50">{l.memo_2}</div> : null}
                      </td>
                      <td className="py-1.5 pr-2 text-right whitespace-nowrap">{fmtMoney(l.amount)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-splash-navy/50">
            {visible.length > RENDER_LIMIT
              ? `Showing the first ${RENDER_LIMIT} of ${visible.length} matching lines. Search or pick an account to narrow it down.`
              : `${visible.length} line${visible.length === 1 ? "" : "s"}.`}
          </p>
        </section>
      ) : null}

      <section className="rounded-splash-md border border-gray-light bg-white p-4">
        <h2 className="text-base font-bold text-splash-navy">
          {loaded ? "3." : "2."} Your questions ({items.length})
        </h2>
        {items.length === 0 ? (
          <p className="mt-1 text-sm text-splash-navy/60">
            {loaded ? "Tick lines above to add them here." : "Open your PLDetail file to choose lines."}
          </p>
        ) : (
          <ul className="mt-3 space-y-3">
            {items.map((i) => (
              <li key={i.id} className="rounded-splash-sm border border-gray-light p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                  <p className="text-splash-navy">
                    <strong>
                      {i.account_no}
                      {i.account_name ? ` ${i.account_name}` : ""}
                    </strong>{" "}
                    · {i.document_no} · {i.transaction_date ?? "no date"} · {[i.vendor_name, i.memo].filter(Boolean).join(" — ")}
                  </p>
                  <span className="font-semibold">{fmtMoney(i.amount)}</span>
                </div>
                {/* The extra field depends on the kind of question: only a
                    miscategorized line gets "where should it go", only a
                    wrong amount gets "what did you expect". Showing both for
                    every line made people type their question into the
                    category box, which then read as "should be: <question>". */}
                <div className="mt-2 grid gap-2 sm:grid-cols-2">
                  <label className="text-xs font-semibold text-splash-navy/70">
                    What kind of question?
                    <select
                      className={input}
                      value={i.issue_type}
                      onChange={(e) => editItem(i, "issue_type", e.target.value as IssueType)}
                    >
                      {(Object.keys(ISSUE_LABEL) as IssueType[]).map((t) => (
                        <option key={t} value={t}>
                          {ISSUE_LABEL[t]}
                        </option>
                      ))}
                    </select>
                  </label>
                  {i.issue_type === "miscategorized" ? (
                    <label className="text-xs font-semibold text-splash-navy/70">
                      Which account should it be in? (optional)
                      <input
                        className={input}
                        maxLength={200}
                        placeholder="e.g. 6420 - Repairs"
                        value={i.suggested_category ?? ""}
                        onChange={(e) => editItem(i, "suggested_category", e.target.value)}
                      />
                    </label>
                  ) : i.issue_type === "appears_wrong" ? (
                    <label className="text-xs font-semibold text-splash-navy/70">
                      What amount did you expect? (optional)
                      <input
                        className={input}
                        inputMode="decimal"
                        placeholder="$0.00"
                        value={i.expected_amount === null ? "" : String(i.expected_amount)}
                        onChange={(e) => editItem(i, "expected_amount", e.target.value)}
                      />
                    </label>
                  ) : null}
                </div>
                <label className="mt-2 block text-xs font-semibold text-splash-navy/70">
                  Your question
                  <textarea
                    className={input}
                    rows={2}
                    maxLength={4000}
                    placeholder={
                      i.issue_type === "miscategorized"
                        ? "Why do you think it's in the wrong account?"
                        : i.issue_type === "appears_wrong"
                          ? "What looks wrong about it?"
                          : "What would you like to know about this line?"
                    }
                    value={i.explanation ?? ""}
                    onChange={(e) => editItem(i, "explanation", e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="mt-2 text-xs text-red-700 underline disabled:opacity-50"
                  disabled={busyKeys.has(i.line_key)}
                  onClick={() => void untick(i)}
                >
                  Remove this line
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={submit}
          disabled={submitting || items.length === 0}
          className="rounded-splash-sm bg-splash-blue px-5 py-2 text-sm font-semibold text-white disabled:opacity-60"
        >
          {submitting ? "Sending…" : `Submit ${items.length} question${items.length === 1 ? "" : "s"} to the RM`}
        </button>
        <button type="button" onClick={remove} disabled={submitting} className="text-sm text-red-700 underline">
          Delete draft
        </button>
      </div>
    </div>
  );
}
