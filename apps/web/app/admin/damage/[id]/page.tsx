// Damage claim detail page (/admin/damage/[id]).
//
// Server component (with two client islands: the photo lightbox and the
// shared <ActionForm> wrapper around every server-action <form>). Brief
// 5b laid out the read view. Brief 5c added transitions, notes, and the
// check-request PDF preview link in the approval box. Brief 11a retrofit:
// transition buttons are now gated by the caller's dcRole. Brief 5d adds
// document upload, per-Quote/Receipt edit + delete, photo lightbox on
// image-typed tiles, per-Quote-tile check-request preview, and a
// confirm-delete banner driven by ?confirm_delete_id=N. Brief 19 flips
// every server action from redirect()-based feedback to ActionResult +
// router.refresh() via <ActionForm>; the page-level ?action_error banner
// is gone (per-form inline result rendering replaces it).
//
// Sections (top → bottom):
//   1. Confirm-delete banner (when ?confirm_delete_id=... is set, 5d).
//   2. Back link + page banner.
//   3. Summary card (Brief 5b) — approval-details box now includes the
//      check-request preview link when claim.approved_quote_id is set.
//      Brief 22 appends a "Recent notes" sub-box (latest 3 notes from
//      the activity timeline plus an "Add note" anchor button that
//      jumps to #add-note).
//   4. Move-forward section (Brief 5c, retrofit 11a, restored in 21) —
//      one ActionForm per transition that is valid-from-current-status,
//      submits to transitionAction. Transitions whose allowedRoles
//      don't include the caller's dcRole render with a disabled button
//      and an inline hint (show-disabled pattern, see below).
//   5. Photo gallery (Brief 5b, extended in 5d) — image tiles open a
//      lightbox; Quote/Receipt tiles get Edit/Delete affordances and a
//      per-Quote check-request preview link.
//   6. Upload-document card (Brief 5d) — between gallery and timeline.
//   7. Activity timeline (Brief 5b) — wrapper carries id="activity"
//      so the Recent-notes box can deep-link "View all activity ↓".
//   8. Add-note form (Brief 5c) — submits to addNoteAction. Wrapper
//      carries id="add-note" so the Recent-notes "Add note" button
//      anchor-jumps here.
//
// Four fetch branches:
//   - 401/403 -> no-access card with Sign In (return path = this URL)
//   - 404     -> "Claim not found" card with Back link
//   - other 5xx-class / network -> generic error card
//   - success -> the nine sections above.
//
// dc_role gating (Brief 11a, dropped in Brief 18, restored in Brief 21):
//   Every valid-from-current-status transition renders. When the caller's
//   dcRole isn't in the transition's allowedRoles the button is disabled
//   and a small hint below the action label names the minimum required
//   role ("Requires admin or higher"), with a special case for "Submit
//   for Payment" ("Pending final approval"). Show-disabled instead of
//   hide so users learn what's possible at this status even when they
//   personally can't act on it. Worker re-validates dc_role on POST as
//   defense in depth.
//
// canMutateDocument gating (Brief 5d): Edit/Delete buttons render only
// when the UI mirror in _lib/permissions.ts returns true. Worker
// re-validates as defense in depth.

import Link from "next/link";
import {
  damageCheckRequestUrl,
  damageGetJsonOrStatus,
  damagePhotoUrl
} from "../_lib/worker-fetch";
import { DangerZoneCard } from "../_components/DangerZoneCard";
import { DocumentEditDetails } from "../_components/DocumentEditDetails";
import { EquipmentOverrideSubmit } from "../_components/EquipmentOverrideModal";
import { LifecycleBadge } from "../_components/LifecycleBadge";
import { PhotoLightbox } from "../_components/PhotoLightbox";
import { StatusActionPill } from "../_components/StatusActionPill";
import { UploadDocumentCard } from "../_components/UploadDocumentCard";
import { canMutateDocument } from "../_lib/permissions";
import { transitionsFrom, type UITransition } from "../_lib/transitions";
import {
  addNoteAction,
  deleteDocumentAction,
  setFaultCategoryAction,
  transitionAction,
  updateCustomerAction
} from "./actions";
import { ActionForm } from "../../_components/ActionForm";
import { SubmitButton } from "../../_components/SubmitButton";
import { getMe } from "../../../_lib/me";
import type { Session } from "@splash/types/session";
import { ReportLinks } from "../vehicles/_components/ReportLinks";
import {
  formatVehicleYears,
  matchVehicleIssues,
  vehicleIssueTypeLabel,
  type VehicleIssue,
  type VehicleIssuesResponse
} from "@splash/types/vehicle-guide";
import {
  type ActivityType,
  type ClaimActivityRow,
  type ClaimDetermination,
  type ClaimPhotoRow,
  type ClaimPhotoType,
  type ClaimRow,
  type DamageRole,
  type FaultCategory,
  FAULT_CATEGORIES,
  displayLifecycleForStatus
} from "@splash/types/claims";

interface DetailResponse {
  claim: ClaimRow;
  photos: ClaimPhotoRow[];
  activity: ClaimActivityRow[];
}

interface PageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function firstParam(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? "";
  return value ?? "";
}

/**
 * Filter keys owned by the claims list page. The list is a server component
 * that reads its filters straight out of the URL, so a filtered view only
 * survives a visit to a claim if the detail page carries the params along and
 * hands them back on the way out.
 *
 * Deliberately an allow-list, not a blind copy of every param: detail-local
 * params (`confirm_delete_id`, `upload_error`) must NOT ride back to the list,
 * or the back link would resurrect a stale delete-confirm banner. Keep in sync
 * with the `qs` builder in ../page.tsx.
 *
 * THIRD copy of this list (2026-08-17): the document-upload form posts
 * straight to damage-worker, so the worker's 303 — not Next — decides where
 * the browser lands, and it re-applies the same allow-list before echoing the
 * params back. See UPLOAD_RETURN_FILTER_KEYS in damage-worker/src/index.ts.
 * Adding a filter means touching all three.
 */
const LIST_FILTER_KEYS = [
  "search",
  "location",
  "status",
  "lifecycle",
  "regional_director_email",
  "regional_manager_email",
  "submitted_from",
  "submitted_to"
] as const;

function listFilterQuery(
  sp: Record<string, string | string[] | undefined>
): string {
  const qs = new URLSearchParams();
  for (const key of LIST_FILTER_KEYS) {
    const value = firstParam(sp[key]).trim();
    if (value) qs.set(key, value);
  }
  return qs.toString();
}

// Photo categories rendered in this fixed order. Categories with zero
// non-deleted photos are skipped at render time; the order list keeps
// the gallery grouping stable.
const PHOTO_CATEGORY_ORDER: ReadonlyArray<ClaimPhotoType> = [
  "Vehicle Overview",
  "VIN",
  "Damage",
  "License Plate",
  "Quote",
  "Receipt",
  "Check Request"
];

const DETERMINATION_LABELS: Record<ClaimDetermination, string> = {
  no_responsibility: "No Responsibility",
  requires_gm_review: "Requires GM Review",
  customer_get_quotes: "Customer Get Quotes"
};

function formatPhone(raw: string | null): string {
  if (!raw) return "—";
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 10) {
    return `(${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  }
  return raw;
}

function joinNonEmpty(parts: Array<string | number | null>): string {
  const out = parts
    .map((p) => (p === null || p === undefined || p === "" ? null : String(p)))
    .filter((p): p is string => p !== null);
  return out.length === 0 ? "" : out.join(", ");
}

function formatVehicleFull(claim: ClaimRow): string {
  const joined = joinNonEmpty([
    claim.vehicle_year,
    claim.vehicle_make,
    claim.vehicle_model,
    claim.vehicle_color
  ]);
  return joined || "—";
}

/** Slice the date+time portion of an ISO timestamp without timezone math. */
function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  // ISO from D1 is "YYYY-MM-DD HH:mm:ss" or "YYYY-MM-DDTHH:mm:ss(.sss)Z".
  // Both start with YYYY-MM-DD; HH:mm slice avoids parsing into Date.
  if (iso.length < 16) return iso;
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}`;
}

function formatAmount(amount: number | null | undefined): string {
  if (amount === null || amount === undefined) return "—";
  return `$${amount.toFixed(2)}`;
}

function determinationLabel(d: ClaimDetermination | null): string {
  if (!d) return "—";
  return DETERMINATION_LABELS[d] ?? d;
}

function valueOrDash(v: string | number | null | undefined): string {
  if (v === null || v === undefined) return "—";
  const s = String(v);
  return s === "" ? "—" : s;
}

export default async function DamageClaimDetailPage({ params, searchParams }: PageProps) {
  const { id: rawId } = await params;
  const id = decodeURIComponent(rawId);
  const sp = await searchParams;
  // Brief 19: ?action_error reading is removed — <ActionForm> renders the
  // result inline under each server-action form now.
  // Brief 37: ?upload_error is read here because the document upload form
  // bypasses Next server actions entirely (UploadDocumentCard POSTs
  // directly to the damage-worker). The worker 303-redirects back here
  // with `?upload_error=<msg>` on validation/storage failure; the banner
  // below renders the message above the upload card.
  const confirmDeleteIdRaw = firstParam(sp.confirm_delete_id).trim();
  const confirmDeleteId =
    confirmDeleteIdRaw && /^\d+$/.test(confirmDeleteIdRaw)
      ? Number.parseInt(confirmDeleteIdRaw, 10)
      : null;
  const uploadError = firstParam(sp.upload_error).trim().slice(0, 240) || null;

  // Filter round-trip — see LIST_FILTER_KEYS. `listHref` is where every "back
  // to the list" affordance on this page points; it restores whatever filters
  // the user had set before they clicked into this claim. `returnPath` folds
  // them in too so a sign-in bounce doesn't quietly lose them either.
  const filterQs = listFilterQuery(sp);
  const listHref = filterQs ? `/admin/damage?${filterQs}` : "/admin/damage";
  const selfPath = `/admin/damage/${encodeURIComponent(id)}`;
  const returnPath = filterQs ? `${selfPath}?${filterQs}` : selfPath;

  // Fetch claim + session in parallel. getMe() is React-cached so the root
  // layout's call (for the Header) and this one share a single fetch.
  // The Vehicle Guide is fetched alongside so known vehicle issues for this
  // car can be shown; any failure there just means no box, never a broken page.
  const [result, session, guide] = await Promise.all([
    damageGetJsonOrStatus<DetailResponse>(
      `/manage/api/claim/${encodeURIComponent(id)}`
    ),
    getMe().catch(() => null),
    damageGetJsonOrStatus<VehicleIssuesResponse>("/manage/api/vehicle-issues").catch(() => null)
  ]);

  if ("status" in result) {
    if (result.status === 401 || result.status === 403) {
      return (
        <section className="mx-auto w-full max-w-[1100px] px-5 py-9">
          <BackLink href={listHref} />
          <PageBanner customerName={null} claimId={id} />
          <div className="rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
            <p className="mb-4 text-splash-deny">
              You don&rsquo;t have access to this claim. Contact your
              administrator if this is unexpected.
            </p>
            <Link
              href={`/login?return=${encodeURIComponent(returnPath)}`}
              className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-5 py-2.5 text-sm font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark"
            >
              Sign In
            </Link>
          </div>
        </section>
      );
    }

    if (result.status === 404) {
      return (
        <section className="mx-auto w-full max-w-[1100px] px-5 py-9">
          <BackLink href={listHref} />
          <PageBanner customerName={null} claimId={id} />
          <div className="rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
            <h2 className="mb-2 text-lg font-bold text-splash-navy">
              Claim not found
            </h2>
            <p className="mb-4 text-sm text-splash-navy/80">
              This claim does not exist, or it&rsquo;s outside your access
              scope. Verify the URL with whoever sent it to you, or use the
              link below.
            </p>
            <Link
              href={listHref}
              className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-5 py-2.5 text-sm font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark"
            >
              Back to claims list
            </Link>
          </div>
        </section>
      );
    }

    return (
      <section className="mx-auto w-full max-w-[1100px] px-5 py-9">
        <BackLink href={listHref} />
        <PageBanner customerName={null} claimId={id} />
        <div className="rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
          <h2 className="mb-2 text-lg font-bold text-splash-deny">
            Could not load claim
          </h2>
          <p className="text-sm text-splash-navy/80">
            The damage worker returned status {result.status}.
          </p>
          <p className="mt-2 text-sm text-splash-navy/60">
            Reload the page to retry.
          </p>
        </div>
      </section>
    );
  }

  const { claim, photos, activity } = result.data;
  const knownIssues =
    guide && "data" in guide
      ? matchVehicleIssues(
          guide.data.issues.filter((i) => i.category === "vehicle"),
          { make: claim.vehicle_make, model: claim.vehicle_model, year: claim.vehicle_year }
        )
      : [];

  // Defensive: filter soft-deleted photos. Worker may or may not include them.
  const livePhotos = photos.filter((p) => !p.deleted_at);
  const activeQuotes = livePhotos.filter((p) => p.photo_type === "Quote");

  // Pre-resolve check-request URL for the approval-details box (server
  // component can await; the URL is conditional on approved_quote_id).
  const checkRequestHref =
    claim.approved_quote_id !== null && claim.approved_quote_id !== undefined
      ? await damageCheckRequestUrl(claim.claim_id, claim.approved_quote_id)
      : null;

  // Brief 21 — show-disabled pattern. Render every valid-from-current-
  // status transition; mark each one enabled iff dcRole ∈ allowedRoles
  // (super_admin always passes because rolesAtLeast() includes it for
  // every transition). Disabled rows render with a greyed button + a
  // hint text explaining the minimum required role. Worker re-validates
  // dc_role on POST as defense in depth.
  const dcRole: DamageRole | null = session?.dcRole ?? null;
  const transitions = transitionsFrom(claim.claim_status).map((t) => ({
    transition: t,
    enabled: dcRole !== null && t.allowedRoles.includes(dcRole),
    disabledHint: transitionDisabledHint(t, dcRole)
  }));

  // Resolve the photo to delete (if a confirm_delete_id is present and
  // points at a live Quote/Receipt the user can mutate). Anything else
  // collapses to null and the banner is skipped — defensive against stale
  // URLs after a delete or scope change.
  const pendingDelete: ClaimPhotoRow | null =
    confirmDeleteId !== null
      ? livePhotos.find(
          (p) =>
            p.id === confirmDeleteId &&
            (p.photo_type === "Quote" || p.photo_type === "Receipt") &&
            canMutateDocument(session, p)
        ) ?? null
      : null;

  return (
    <section className="mx-auto w-full max-w-[1100px] px-5 py-9">
      {pendingDelete ? (
        <ConfirmDeleteBanner
          claimId={claim.claim_id}
          photo={pendingDelete}
          selfHref={returnPath}
        />
      ) : null}
      <BackLink href={listHref} />
      <PageBanner customerName={claim.customer_name} claimId={claim.claim_id} />

      <SummaryCard
        claim={claim}
        checkRequestHref={checkRequestHref}
        activity={activity}
        canEditCustomer={dcRole !== null}
      />
      {knownIssues.length ? <KnownVehicleIssuesCard issues={knownIssues} /> : null}
      {/* Brief 172 — Cause / fault attribution. Render for any caller with
       *  a damage role; worker re-validates dc_role on POST. Pre-migration
       *  D1 (column not yet added by operator) surfaces as `null` here and
       *  the form persists soft-success per the worker's tolerance. */}
      <CauseCard
        claimId={claim.claim_id}
        faultCategory={claim.fault_category ?? null}
        canEdit={dcRole !== null}
      />
      <TransitionSection
        claimId={claim.claim_id}
        transitions={transitions}
        quotes={activeQuotes}
        equipmentRelated={claim.equipment_related}
        approvedAmount={claim.approved_amount ?? null}
      />
      <PhotoGalleryCard
        claimId={claim.claim_id}
        photos={livePhotos}
        session={session}
        selfHref={returnPath}
      />
      {uploadError ? <UploadErrorBanner message={uploadError} /> : null}
      {/* filterQs rides along on the form's action URL — this form posts
          directly to the damage-worker, so the worker's 303 (not Next) picks
          the landing URL. Without it the upload drops the user's filters. */}
      <UploadDocumentCard claimId={claim.claim_id} filterQs={filterQs} />
      <ActivityTimelineCard activity={activity} />
      <AddNoteCard claimId={claim.claim_id} />
      {dcRole === "super_admin" ? (
        <DangerZoneCard claimId={claim.claim_id} />
      ) : null}
    </section>
  );
}

/* ============================================================
 * Known vehicle issues (Vehicle Guide, category "vehicle")
 *
 * Parts known to break on this make / model / year regardless of the wash,
 * often with a manufacturer bulletin. Shown so the reviewer sees it while
 * deciding responsibility; matching rule is matchVehicleIssues, the same one
 * the claim form uses. Read-only; entries are edited on the Vehicle Guide tab.
 * ============================================================ */

function KnownVehicleIssuesCard({ issues }: { issues: VehicleIssue[] }) {
  return (
    <section
      aria-label="Known vehicle issues"
      className="mb-6 rounded-splash-lg border border-orange-300 border-l-[6px] border-l-orange-500 bg-orange-50 p-5 shadow-splash-card"
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-bold text-orange-900">
          {issues.length === 1
            ? "Known issue for this vehicle"
            : `${issues.length} known issues for this vehicle`}
        </h2>
        <Link
          href="/admin/damage/vehicles?tab=vehicle"
          className="text-xs font-semibold text-splash-blue underline"
        >
          Vehicle Guide
        </Link>
      </div>
      <div className="flex flex-col divide-y divide-orange-200">
        {issues.map((i) => (
          <div key={i.id} className="py-3 text-sm first:pt-0 last:pb-0">
            <p className="font-bold text-splash-navy">
              {vehicleIssueTypeLabel(i.issue_type)} · {i.make} {i.model} (
              {formatVehicleYears(i.year_from, i.year_to)})
            </p>
            <p className="mt-1 whitespace-pre-wrap text-splash-navy">{i.issue}</p>
            <p className="mt-1 whitespace-pre-wrap text-splash-navy/80">
              <span className="font-semibold">How to handle it: </span>
              {i.solution}
            </p>
            {i.bulletin || i.bulletin_url ? (
              <p className="mt-1 text-splash-navy/80">
                <span className="font-semibold">Bulletin: </span>
                {i.bulletin_url ? (
                  <a
                    href={i.bulletin_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-semibold text-splash-blue underline"
                  >
                    {i.bulletin || "View bulletin"}
                  </a>
                ) : (
                  i.bulletin
                )}
              </p>
            ) : null}
            <ReportLinks links={i.report_links} className="mt-1 text-splash-navy/80" />
          </div>
        ))}
      </div>
    </section>
  );
}

/* ============================================================
 * Brief 172 — Cause / fault attribution card
 *
 * Renders below the summary card, above the transition section. Read-
 * only for callers without a dcRole; for everyone else a `<select>` +
 * Save persists via setFaultCategoryAction → POST
 * /manage/api/claim/{id}/fault-category. Empty string = clear → null.
 * Activity log captures the change via the worker; the timeline card
 * below shows it as a `[cause] ...` note entry.
 * ============================================================ */

const CAUSE_LABELS: Record<FaultCategory, string> = {
  "Employee Error": "Employee Error",
  "Equipment Malfunction": "Equipment Malfunction",
  "Not Employee/Equipment": "Not Employee/Equipment",
  "No Fault": "No Fault"
};

function CauseCard({
  claimId,
  faultCategory,
  canEdit
}: {
  claimId: string;
  faultCategory: FaultCategory | null;
  canEdit: boolean;
}) {
  return (
    <div className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
      <h2 className="mb-1 text-lg font-bold text-splash-navy">Cause</h2>
      <p className="mb-4 text-xs text-splash-navy/60">
        What caused this damage? Leave it unset until you&rsquo;ve
        determined the cause.
      </p>
      {canEdit ? (
        <ActionForm
          action={setFaultCategoryAction}
          className="flex flex-col gap-3 sm:flex-row sm:items-end"
        >
          <input type="hidden" name="claim_id" value={claimId} />
          <label className="flex flex-1 flex-col gap-1">
            <span className="text-xs font-semibold uppercase tracking-wider text-splash-navy/70">
              Cause
            </span>
            <select
              name="fault_category"
              defaultValue={faultCategory ?? ""}
              className="w-full rounded-splash-sm border border-gray-light bg-white px-3 py-2 text-sm text-splash-navy focus:border-splash-blue focus:outline-none sm:max-w-[320px]"
            >
              <option value="">Choose a cause</option>
              {FAULT_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {CAUSE_LABELS[c]}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-5 py-2.5 text-sm font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark"
          >
            Save cause
          </button>
        </ActionForm>
      ) : (
        <div className="text-sm text-splash-navy/80">
          <span className="font-semibold">Current:</span>{" "}
          {faultCategory ?? "Not set"}
          <p className="mt-2 text-xs italic text-splash-navy/60">
            You need a damage role to change this.
          </p>
        </div>
      )}
    </div>
  );
}

/* ============================================================
 * Edit customer info — collapsed under the Customer block. Fixes typos
 * from the customer form (name spelling, address, email, phone). The
 * worker logs every change old -> new on the activity timeline, so the
 * original values stay on record. resetOnSuccess={false} keeps what was
 * typed on screen until the refresh brings the saved values back.
 * ============================================================ */

function EditCustomerDetails({ claim }: { claim: ClaimRow }) {
  const input =
    "w-full rounded-splash-sm border border-gray-light bg-white px-3 py-2 text-sm text-splash-navy focus:border-splash-blue focus:outline-none";
  const label = "text-xs font-semibold uppercase tracking-wider text-splash-navy/70";
  return (
    <details className="mt-3">
      <summary className="cursor-pointer text-sm font-semibold text-splash-blue hover:text-splash-blue-dark">
        Edit customer info
      </summary>
      <ActionForm
        action={updateCustomerAction}
        resetOnSuccess={false}
        className="mt-3 flex flex-col gap-3"
      >
        <input type="hidden" name="claim_id" value={claim.claim_id} />
        <label className="flex flex-col gap-1">
          <span className={label}>Name</span>
          <input
            name="customer_name"
            required
            maxLength={200}
            defaultValue={claim.customer_name ?? ""}
            className={input}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Phone</span>
          <input
            name="customer_phone"
            type="tel"
            inputMode="tel"
            defaultValue={claim.customer_phone ? formatPhone(claim.customer_phone) : ""}
            className={input}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Email</span>
          <input
            name="customer_email"
            type="email"
            maxLength={254}
            defaultValue={claim.customer_email ?? ""}
            className={input}
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className={label}>Mailing address</span>
          <textarea
            name="customer_mailing_address"
            rows={3}
            maxLength={500}
            defaultValue={claim.customer_mailing_address ?? ""}
            className={input}
          />
        </label>
        <p className="text-xs text-splash-navy/60">
          Changes are recorded in the activity log with the old value. Emails and PDFs
          already sent are not resent.
        </p>
        <div>
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-5 py-2.5 text-sm font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark"
          >
            Save customer info
          </button>
        </div>
      </ActionForm>
    </details>
  );
}

/* ============================================================
 * Header pieces
 * ============================================================ */

function BackLink({ href = "/admin/damage" }: { href?: string }) {
  return (
    <div className="mb-3">
      <Link
        href={href}
        className="text-sm font-semibold text-splash-blue hover:text-splash-blue-dark"
      >
        &larr; Back to claims list
      </Link>
    </div>
  );
}

function PageBanner({
  customerName,
  claimId
}: {
  customerName: string | null;
  claimId: string;
}) {
  return (
    <div className="mb-6">
      <p className="mb-1 text-xs font-semibold uppercase tracking-[0.18em] text-sudsy-blue">
        Internal Tools
      </p>
      <h1 className="text-2xl font-bold text-splash-navy">
        {customerName ?? "Damage claim"}
      </h1>
      <p className="mt-1 font-mono text-xs text-splash-navy/60">{claimId}</p>
    </div>
  );
}

/* ============================================================
 * Summary card
 * ============================================================ */

function SummaryCard({
  claim,
  checkRequestHref,
  activity,
  canEditCustomer
}: {
  claim: ClaimRow;
  checkRequestHref: string | null;
  activity: ClaimActivityRow[];
  canEditCustomer: boolean;
}) {
  return (
    <div className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold text-splash-navy">
            {claim.customer_name}
          </h2>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center rounded-full bg-sudsy-blue-soft px-2.5 py-0.5 text-xs font-semibold text-splash-navy">
              {claim.claim_status}
            </span>
            <StatusActionPill status={claim.claim_status} />
            {/*
             * Brief 21 — contact_status was originally meant to track
             * customer-contact lifecycle (call left voicemail, scheduled
             * appointment, etc.) but the new worker never writes it, so
             * the only value ever observed is the legacy default
             * "Not Started", which adds visual noise without
             * information. Suppress null / empty / "Not Started" until a
             * future brief builds a real contact-tracking feature.
             */}
            {claim.contact_status && claim.contact_status !== "Not Started" ? (
              <span className="text-xs text-splash-navy/60">
                {claim.contact_status}
              </span>
            ) : null}
          </div>
        </div>
        {/* Brief 172 — derived 3-way bucket from claim_status. */}
        <LifecycleBadge state={displayLifecycleForStatus(claim.claim_status)} />
      </div>

      <dl className="grid grid-cols-1 gap-x-8 gap-y-4 md:grid-cols-2">
        {/* Left column */}
        <Field label="Customer">
          <div className="space-y-0.5 text-splash-navy">
            <div>{valueOrDash(claim.customer_name)}</div>
            <div className="text-sm text-splash-navy/80">
              {formatPhone(claim.customer_phone)}
            </div>
            <div className="text-sm text-splash-navy/80">
              {valueOrDash(claim.customer_email)}
            </div>
            <div className="whitespace-pre-line text-sm text-splash-navy/80">
              {valueOrDash(claim.customer_mailing_address)}
            </div>
          </div>
          {canEditCustomer ? <EditCustomerDetails claim={claim} /> : null}
        </Field>

        <Field label="Damage">
          <div className="whitespace-pre-line text-sm text-splash-navy">
            {valueOrDash(claim.damage_description)}
          </div>
        </Field>

        <Field label="Vehicle">
          <div className="space-y-0.5 text-splash-navy">
            <div>{formatVehicleFull(claim)}</div>
            <div className="text-sm text-splash-navy/80">
              Plate: {valueOrDash(claim.license_plate)}
            </div>
          </div>
        </Field>

        <Field label="Preexisting damage">
          <div className="whitespace-pre-line text-sm text-splash-navy">
            {valueOrDash(claim.preexisting_damage)}
          </div>
        </Field>

        <Field label="Vehicle condition">
          <div className="text-sm text-splash-navy">
            {valueOrDash(claim.vehicle_condition)}
          </div>
        </Field>

        <Field label="Location">
          <div className="space-y-0.5 text-splash-navy">
            <div>{claim.location_pretty}</div>
            <div className="font-mono text-xs text-splash-navy/60">
              {claim.location_code}
            </div>
          </div>
        </Field>

        <Field label="Staff notes">
          <div className="whitespace-pre-line text-sm text-splash-navy">
            {valueOrDash(claim.staff_notes)}
          </div>
        </Field>

        <Field label="Submitted">
          <div className="font-mono text-sm text-splash-navy/80">
            {formatDateTime(claim.submitted_at)}
          </div>
        </Field>

        <Field label="Incident date/time">
          <div className="font-mono text-sm text-splash-navy/80">
            {/* Date + time the customer says the damage occurred, stored as a
                no-timezone wall-clock string ('YYYY-MM-DD HH:MM'). Rendered raw
                (no Date parsing) so it never shifts across time zones. Legacy
                backfill rows show a date only. */}
            {valueOrDash(claim.incident_date)}
          </div>
        </Field>

        <Field label="Determination">
          <div className="text-splash-navy">
            <span>{determinationLabel(claim.determination)}</span>
            {claim.determination ? (
              <span className="ml-2 font-mono text-xs text-splash-navy/60">
                ({claim.determination})
              </span>
            ) : null}
          </div>
        </Field>

        <Field label="Submitted by">
          <div className="text-sm text-splash-navy">
            {valueOrDash(claim.submitted_by)}
          </div>
        </Field>

        <Field label="Damage Type">
          <div className="text-sm text-splash-navy">
            {claim.damage_type
              ? claim.damage_type === "Other" && claim.damage_other
                ? `Other — ${claim.damage_other}`
                : claim.damage_type
              : "—"}
          </div>
        </Field>

        <Field label="Equipment involved">
          <div className="text-sm text-splash-navy">
            {claim.equipment_related ? "Yes" : "No"}
            {claim.equipment_related && claim.equipment_piece ? (
              <span className="ml-2 text-splash-navy/80">
                — {claim.equipment_piece}
              </span>
            ) : null}
          </div>
        </Field>

        <Field label="MaintainX WO">
          <div className="text-sm text-splash-navy">
            {claim.maintainx_workorder_id != null ? (
              <a
                className="font-mono text-splash-blue underline hover:text-splash-navy"
                href={`https://app.getmaintainx.com/workorders/${claim.maintainx_workorder_id}`}
                target="_blank"
                rel="noopener noreferrer"
              >
                #{claim.maintainx_workorder_id}
              </a>
            ) : claim.equipment_related ? (
              <span className="inline-block rounded bg-yellow-100 px-2 py-0.5 text-xs font-medium text-yellow-800">
                MaintainX work order not created — see activity log.
              </span>
            ) : (
              <span className="text-splash-navy/60">—</span>
            )}
          </div>
        </Field>
      </dl>

      <AuditStamps claim={claim} />
      <ApprovalDetails claim={claim} checkRequestHref={checkRequestHref} />
      <RecentNotesBox activity={activity} />
    </div>
  );
}

function Field({
  label,
  children
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <dt className="mb-1 text-xs font-semibold uppercase tracking-wider text-splash-navy/60">
        {label}
      </dt>
      <dd>{children}</dd>
    </div>
  );
}

function AuditStamps({ claim }: { claim: ClaimRow }) {
  const stamps: Array<{ label: string; by: string | null; at: string | null }> = [
    { label: "GM", by: claim.gm_approved_by, at: claim.gm_approved_at },
    { label: "RM", by: claim.rm_approved_by, at: claim.rm_approved_at },
    { label: "CEO", by: claim.ceo_approved_by, at: claim.ceo_approved_at }
  ];
  const populated = stamps.filter((s) => s.by || s.at);
  if (populated.length === 0) return null;

  return (
    <div className="mt-5 border-t border-gray-light pt-4">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-splash-navy/60">
        Audit stamps
      </p>
      <ul className="space-y-1 text-sm text-splash-navy/80">
        {populated.map((s) => (
          <li key={s.label}>
            <span className="font-semibold text-splash-navy">{s.label}:</span>{" "}
            {s.by ? s.by : "(unknown)"}{" "}
            {s.at ? (
              <span className="text-splash-navy/60">on {formatDateTime(s.at)}</span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ApprovalDetails({
  claim,
  checkRequestHref
}: {
  claim: ClaimRow;
  checkRequestHref: string | null;
}) {
  const fields: Array<{ label: string; value: string | null }> = [
    {
      label: "Approved amount",
      value:
        claim.approved_amount !== null && claim.approved_amount !== undefined
          ? formatAmount(claim.approved_amount)
          : null
    },
    {
      label: "Approved quote ID",
      value:
        claim.approved_quote_id !== null && claim.approved_quote_id !== undefined
          ? String(claim.approved_quote_id)
          : null
    },
    { label: "Vendor", value: claim.vendor_name },
    { label: "Parts ordered", value: claim.parts_ordered }
  ];
  const populated = fields.filter((f) => f.value !== null && f.value !== "");
  // Brief 20 — defensive null gate: hide the entire box when none of the
  // four approval columns are populated. The worker now NULLs these on
  // revert/reopen transitions (clearApprovalDetails), so this is mostly a
  // safety net for legacy claims that were reverted before the worker fix
  // landed. checkRequestHref is derived from approved_quote_id, so an
  // empty `populated` implies a null checkRequestHref — kept as belt-and-
  // suspenders for clarity.
  if (populated.length === 0 && !checkRequestHref) return null;

  return (
    <div className="mt-4 rounded-splash-md border border-gray-light bg-sudsy-blue-soft/30 p-4">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-splash-navy/70">
        Approval details
      </p>
      {populated.length > 0 ? (
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2">
          {populated.map((f) => (
            <div key={f.label} className="flex flex-col">
              <dt className="text-xs text-splash-navy/60">{f.label}</dt>
              <dd className="whitespace-pre-line text-sm text-splash-navy">
                {f.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {checkRequestHref ? (
        <div className={populated.length > 0 ? "mt-3" : undefined}>
          <a
            href={checkRequestHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-4 py-2 text-xs font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark"
          >
            Preview check request &rarr;
          </a>
        </div>
      ) : null}
    </div>
  );
}

/* ============================================================
 * Recent notes box (Brief 22) — top-card subset of the activity
 * timeline. Lives inside SummaryCard; jump-button anchors to
 * #add-note (the AddNoteCard wrapper) so operators don't have to
 * scroll to add an update. The full timeline below remains the
 * source of truth; this is a curated snapshot of the latest 3
 * notes only.
 *
 * Brief 37 added a sibling "Add Document" anchor button next to
 * "Add note" — same anchor-button pattern, jumps to
 * #upload-document (the UploadDocumentCard root). The smooth-scroll
 * CSS rule (html { scroll-behavior: smooth; }) is already in place
 * from Brief 22.
 * ============================================================ */

function RecentNotesBox({ activity }: { activity: ClaimActivityRow[] }) {
  // Sort defensively: worker SELECTs ORDER BY created_at DESC, id DESC,
  // but ActivityTimelineCard re-sorts too — match that posture so a
  // future refetch ordering change doesn't silently scramble this.
  const notes = [...activity]
    .filter((entry) => entry.activity_type === "note")
    .sort((a, b) => {
      if (a.created_at === b.created_at) return b.id - a.id;
      return a.created_at < b.created_at ? 1 : -1;
    })
    .slice(0, 3);

  return (
    <div className="mt-4 rounded-splash-md border border-gray-light bg-sudsy-blue-soft/30 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-splash-navy/70">
          Recent notes
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <a
            href="#add-note"
            className="rounded-splash-sm border border-splash-blue bg-white px-3 py-1 text-xs font-semibold text-splash-blue transition-colors hover:bg-sudsy-blue-soft"
          >
            Add note
          </a>
          <a
            href="#upload-document"
            className="rounded-splash-sm border border-splash-blue bg-white px-3 py-1 text-xs font-semibold text-splash-blue transition-colors hover:bg-sudsy-blue-soft"
          >
            Add document
          </a>
        </div>
      </div>
      {notes.length === 0 ? (
        <p className="text-sm italic text-splash-navy/60">No notes yet.</p>
      ) : (
        <>
          <ul className="space-y-3">
            {notes.map((entry) => (
              <li
                key={entry.id}
                className="border-b border-gray-light/60 pb-2 last:border-b-0 last:pb-0"
              >
                <div className="font-mono text-xs text-splash-navy/60">
                  {formatDateTime(entry.created_at)}
                </div>
                <div className="font-semibold text-splash-navy">
                  {entry.actor_name}
                </div>
                <div className="mt-0.5 whitespace-pre-line text-sm text-splash-navy/80">
                  {entry.notes ?? ""}
                </div>
              </li>
            ))}
          </ul>
          <div className="mt-3 text-right">
            <a
              href="#activity"
              className="text-xs font-semibold text-splash-blue hover:text-splash-blue-dark"
            >
              View all activity ↓
            </a>
          </div>
        </>
      )}
    </div>
  );
}

/* ============================================================
 * Transition section (Brief 5c, dcRole gating restored in Brief 21)
 * ============================================================ */

interface TransitionRow {
  transition: UITransition;
  enabled: boolean;
  disabledHint: string;
}

/**
 * Brief 21 — hint copy for show-disabled transition rows. The "Submit
 * for Payment" branch is intentionally name-based: if the label string
 * in transitions.ts changes, this branch silently won't fire and the
 * row falls back to the generic "Requires <role> or higher" hint. Keep
 * this function in sync with the label in transitions.ts.
 */
function transitionDisabledHint(
  t: UITransition,
  dcRole: DamageRole | null
): string {
  if (!dcRole) return "Requires a damage role assignment";
  if (t.label === "Submit for Payment") return "Pending final approval";
  // Generic fallback — name the lowest-required role from the transition's
  // allowedRoles. allowedRoles is always a hierarchy slice (rolesAtLeast),
  // so the first hierarchy member that's present is the minimum.
  const roleHierarchy: readonly DamageRole[] = [
    "gm",
    "rm",
    "admin",
    "super_admin"
  ];
  const minRole = roleHierarchy.find((r) => t.allowedRoles.includes(r));
  if (!minRole) return "Not available";
  return `Requires ${minRole} or higher`;
}

function TransitionSection({
  claimId,
  transitions,
  quotes,
  equipmentRelated,
  approvedAmount
}: {
  claimId: string;
  transitions: TransitionRow[];
  quotes: ClaimPhotoRow[];
  equipmentRelated: 0 | 1;
  approvedAmount: number | null;
}) {
  return (
    <div className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
      <h2 className="mb-4 text-lg font-bold text-splash-navy">Move forward</h2>
      {transitions.length === 0 ? (
        <p className="text-sm text-splash-navy/60 opacity-60">
          No further transitions available from current status.
        </p>
      ) : (
        <div className="space-y-3">
          {transitions.map((row) => (
            <TransitionForm
              key={`${row.transition.from}->${row.transition.to}-${row.transition.label}`}
              claimId={claimId}
              transition={row.transition}
              quotes={quotes}
              enabled={row.enabled}
              disabledHint={row.disabledHint}
              equipmentRelated={equipmentRelated}
              approvedAmount={approvedAmount}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** Brief 43 — target statuses on which the equipment-override modal fires. */
const EQUIPMENT_OVERRIDE_TARGETS: ReadonlySet<string> = new Set([
  "Approved — Pending Quotes",
  "Approved — In House — Parts Ordered"
]);

function TransitionForm({
  claimId,
  transition,
  quotes,
  enabled,
  disabledHint,
  equipmentRelated,
  approvedAmount
}: {
  claimId: string;
  transition: UITransition;
  quotes: ClaimPhotoRow[];
  enabled: boolean;
  disabledHint: string;
  equipmentRelated: 0 | 1;
  approvedAmount: number | null;
}) {
  const { label, to, requiresAmount, requiresQuoteSelection, requiresNote } =
    transition;
  const noQuotesAvailable = requiresQuoteSelection && quotes.length === 0;

  // Feature 2 — a Submit-for-Payment check request of $500+ requires the
  // operator to hand-enter who approved it + date (the worker re-validates
  // and rejects a blank note in that case). Under $500 the worker
  // auto-attributes to the acting user, so no note field is shown.
  const requiresPaymentApproverNote =
    to === "Approved — Submitted for Payment" &&
    approvedAmount !== null &&
    approvedAmount >= 500;

  const inputCls =
    "w-full rounded-splash-sm border border-gray-light bg-white px-3 py-2 text-sm text-splash-navy placeholder:text-splash-navy/40 focus:border-splash-blue focus:outline-none";
  const labelCls =
    "text-xs font-semibold uppercase tracking-wider text-splash-navy/70";

  // Brief 20 — Bug 4 fix: when a transition needs a Quote selection but
  // the claim has no Quote-typed photos yet, render a hint card with an
  // anchor to the upload section instead of a disabled <select> + button.
  // Eliminates the "no quotes on file → button is greyed out, no guidance"
  // dead end.
  if (noQuotesAvailable) {
    return (
      <div className="flex flex-col gap-2 rounded-splash-md border border-sudsy-blue/40 bg-sudsy-blue-soft/40 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-1 flex-col gap-1">
          <span className={labelCls}>Action</span>
          <span className="text-sm font-semibold text-splash-navy">{label}</span>
          <span className="font-mono text-[11px] text-splash-navy/60">{to}</span>
        </div>
        <p className="text-sm text-splash-navy/80 sm:max-w-[420px]">
          No quotes uploaded yet.{" "}
          <a
            href="#upload-document"
            className="font-semibold text-splash-blue hover:text-splash-blue-dark"
          >
            Upload a quote first
          </a>{" "}
          to enable this action.
        </p>
      </div>
    );
  }

  return (
    <ActionForm
      action={transitionAction}
      className="flex flex-col gap-3 rounded-splash-md border border-gray-light bg-sudsy-blue-soft/20 p-4 sm:flex-row sm:flex-wrap sm:items-end"
    >
      <input type="hidden" name="claim_id" value={claimId} />
      <input type="hidden" name="to_status" value={to} />

      <div className="flex flex-1 flex-col gap-1 sm:min-w-[220px]">
        <span className={labelCls}>Action</span>
        <span className="text-sm font-semibold text-splash-navy">{label}</span>
        <span className="font-mono text-[11px] text-splash-navy/60">{to}</span>
        {!enabled ? (
          <span className="text-xs italic text-splash-navy/60">{disabledHint}</span>
        ) : null}
      </div>

      {requiresAmount ? (
        <label className="flex flex-col gap-1 sm:w-[160px]">
          <span className={labelCls}>Approved amount ($)</span>
          <input
            type="number"
            name="approved_amount"
            step="0.01"
            min="0"
            required
            placeholder="0.00"
            className={inputCls}
          />
        </label>
      ) : null}

      {requiresQuoteSelection ? (
        <label className="flex flex-col gap-1 sm:w-[260px]">
          <span className={labelCls}>Quote to approve</span>
          <select
            name="quote_id"
            required
            className={inputCls}
            defaultValue=""
          >
            <option value="" disabled>
              Select a quote…
            </option>
            {quotes.map((q) => {
              const labelParts: string[] = [`#${q.id}`];
              if (q.vendor) labelParts.push(q.vendor);
              if (q.amount !== null && q.amount !== undefined) {
                labelParts.push(formatAmount(q.amount));
              }
              return (
                <option key={q.id} value={q.id}>
                  {labelParts.join(" — ")}
                </option>
              );
            })}
          </select>
        </label>
      ) : null}

      {transition.requiresInputs.map((field) => (
        <label key={field} className="flex flex-col gap-1 sm:w-[200px]">
          <span className={labelCls}>{field}</span>
          <input
            type="text"
            name={field}
            required
            maxLength={1000}
            className={inputCls}
          />
        </label>
      ))}

      {transition.optionalInputs.map((field) => (
        <label key={field} className="flex flex-col gap-1 sm:w-[200px]">
          <span className={labelCls}>{field} (optional)</span>
          <input
            type="text"
            name={field}
            maxLength={1000}
            className={inputCls}
          />
        </label>
      ))}

      {requiresNote ? (
        <label className="flex flex-1 flex-col gap-1 sm:min-w-[260px]">
          <span className={labelCls}>Note (required)</span>
          <textarea
            name="note"
            required
            maxLength={5000}
            rows={2}
            className={inputCls}
          />
        </label>
      ) : requiresPaymentApproverNote ? (
        <label className="flex flex-1 flex-col gap-1 sm:min-w-[260px]">
          <span className={labelCls}>Approved by (required — $500+)</span>
          <textarea
            name="note"
            required
            maxLength={5000}
            rows={2}
            placeholder="Dan - 7/10/2026 incidents@splashcarwashes.com"
            className={inputCls}
          />
          <span className="text-[11px] text-splash-navy/60">
            Enter who approved this payment and the date. This becomes the
            &ldquo;approved by&rdquo; on the check request sent to Accounts
            Payable.
          </span>
        </label>
      ) : null}

      <div className="flex sm:items-end">
        <EquipmentOverrideSubmit
          label={label}
          enabled={enabled}
          modalEnabled={
            equipmentRelated === 0 && EQUIPMENT_OVERRIDE_TARGETS.has(to)
          }
          transitionLabel={label}
        />
      </div>
    </ActionForm>
  );
}

/* ============================================================
 * Add-note card (Brief 5c)
 * ============================================================ */

function AddNoteCard({ claimId }: { claimId: string }) {
  return (
    <div
      id="add-note"
      className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card"
    >
      <h2 className="mb-4 text-lg font-bold text-splash-navy">Add a note</h2>
      <ActionForm action={addNoteAction} className="flex flex-col gap-3">
        <input type="hidden" name="claim_id" value={claimId} />
        <textarea
          name="note"
          required
          maxLength={5000}
          rows={3}
          placeholder="Note text…"
          className="w-full rounded-splash-sm border border-gray-light bg-white px-3 py-2 text-sm text-splash-navy placeholder:text-splash-navy/40 focus:border-splash-blue focus:outline-none"
        />
        <div>
          <SubmitButton
            pendingText="Adding note…"
            className="inline-flex items-center gap-1.5 rounded-splash-sm bg-splash-blue px-5 py-2.5 text-sm font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-blue-dark disabled:cursor-wait disabled:opacity-70"
          >
            Add note
          </SubmitButton>
        </div>
      </ActionForm>
    </div>
  );
}

/* ============================================================
 * Photo gallery (5b base, 5d adds lightbox + per-tile mutate affordances)
 * ============================================================ */

const IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "heif"]);

/** Photo is image-renderable in <img>: explicit content_type wins; falls
 *  back to extension on the filename when content_type is missing. PDFs
 *  return false even when extension is unclear. */
function isImagePhoto(p: ClaimPhotoRow): boolean {
  if (p.content_type) return p.content_type.startsWith("image/");
  const m = (p.filename ?? "").toLowerCase().match(/\.([a-z0-9]+)$/);
  const ext = m?.[1];
  if (!ext) return false;
  return IMAGE_EXTENSIONS.has(ext);
}

async function PhotoGalleryCard({
  claimId,
  photos,
  session,
  selfHref
}: {
  claimId: string;
  photos: ClaimPhotoRow[];
  session: Session | null;
  /**
   * This claim's own URL *with the list's filter params still attached*
   * (see LIST_FILTER_KEYS). The document Delete / Cancel links below bounce
   * the user back to this page, and rebuilding the path from `claimId`
   * alone would silently strip the filters — so the next "back to list"
   * click would land on an unfiltered list. Passed down rather than
   * recomputed so there is exactly one place that knows the shape.
   */
  selfHref: string;
}) {
  if (photos.length === 0) {
    return (
      <div className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
        <h2 className="mb-2 text-lg font-bold text-splash-navy">Photos</h2>
        <p className="text-sm text-splash-navy/70">
          No photos or documents on this claim yet.
        </p>
      </div>
    );
  }

  // Group by photo_type, preserving the canonical category order.
  const groups = new Map<ClaimPhotoType, ClaimPhotoRow[]>();
  for (const p of photos) {
    const arr = groups.get(p.photo_type) ?? [];
    arr.push(p);
    groups.set(p.photo_type, arr);
  }

  // Pre-resolve URLs (server component, awaitable). The photo URL goes
  // both to the lightbox (for image tiles) and to <a target=_blank>
  // (for PDF tiles + the per-Quote check-request preview link).
  const photoUrlEntries = await Promise.all(
    photos.map(async (p) => [p.id, await damagePhotoUrl(p.r2_key)] as const)
  );
  const photoUrls = new Map<number, string>(photoUrlEntries);

  // Pre-resolve check-request preview URLs for every Quote tile (5d).
  // The worker accepts any quote_id; staff may want to preview unapproved
  // quotes too.
  const quoteCheckRequestEntries = await Promise.all(
    photos
      .filter((p) => p.photo_type === "Quote")
      .map(async (p) => [p.id, await damageCheckRequestUrl(claimId, p.id)] as const)
  );
  const quoteCheckRequestUrls = new Map<number, string>(quoteCheckRequestEntries);

  return (
    <div className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card">
      <h2 className="mb-4 text-lg font-bold text-splash-navy">Photos</h2>
      <div className="space-y-6">
        {PHOTO_CATEGORY_ORDER.filter((type) => (groups.get(type)?.length ?? 0) > 0).map(
          (type) => {
            const group = groups.get(type) ?? [];
            return (
              <div key={type}>
                <h3 className="mb-2 text-sm font-semibold uppercase tracking-wider text-splash-navy/70">
                  {type}
                </h3>
                <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(160px,1fr))]">
                  {group.map((photo) => (
                    <PhotoTile
                      key={photo.id}
                      claimId={claimId}
                      photo={photo}
                      url={photoUrls.get(photo.id) ?? "#"}
                      checkRequestUrl={
                        photo.photo_type === "Quote"
                          ? quoteCheckRequestUrls.get(photo.id) ?? null
                          : null
                      }
                      session={session}
                      selfHref={selfHref}
                    />
                  ))}
                </div>
              </div>
            );
          }
        )}
      </div>
    </div>
  );
}

function PhotoTile({
  claimId,
  photo,
  url,
  checkRequestUrl,
  session,
  selfHref
}: {
  claimId: string;
  photo: ClaimPhotoRow;
  url: string;
  checkRequestUrl: string | null;
  session: Session | null;
  /** Filter-preserving self URL — see PhotoGalleryCard. */
  selfHref: string;
}) {
  const isImage = isImagePhoto(photo);
  const isQuoteOrReceipt =
    photo.photo_type === "Quote" || photo.photo_type === "Receipt";
  const canMutate = isQuoteOrReceipt && canMutateDocument(session, photo);

  // Thumbnail visual — shared between the lightbox button (image-typed)
  // and the <a target=_blank> wrapper (non-image-typed).
  const thumb = (
    <>
      <div className="flex h-32 w-full items-center justify-center overflow-hidden bg-splash-navy/5">
        {isImage ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={url}
            alt={photo.filename || photo.photo_type}
            className="h-full w-full object-cover"
          />
        ) : (
          <span className="px-2 text-center text-xs font-semibold text-splash-navy/70">
            {(photo.content_type ?? "file").toUpperCase()}
          </span>
        )}
      </div>
      <div className="flex flex-col gap-0.5 px-2 py-1.5">
        <span
          className="truncate text-xs text-splash-navy/80"
          title={photo.filename}
        >
          {photo.filename || "—"}
        </span>
        {isQuoteOrReceipt ? (
          <span className="text-xs text-splash-navy/60">
            {photo.vendor || "(no vendor)"}
            {photo.amount !== null && photo.amount !== undefined
              ? ` · ${formatAmount(photo.amount)}`
              : ""}
          </span>
        ) : null}
      </div>
    </>
  );

  return (
    <div className="flex flex-col gap-1.5">
      {isImage ? (
        <PhotoLightbox
          url={url}
          alt={photo.filename || photo.photo_type}
          filename={photo.filename}
        >
          {thumb}
        </PhotoLightbox>
      ) : (
        <a
          href={url}
          target="_blank"
          rel="noopener noreferrer"
          className="group flex flex-col overflow-hidden rounded-splash-md border border-gray-light bg-white transition-shadow hover:shadow-splash-btn"
        >
          {thumb}
        </a>
      )}

      {photo.photo_type === "Quote" && checkRequestUrl ? (
        <a
          href={checkRequestUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs font-semibold text-splash-blue hover:text-splash-blue-dark"
        >
          Preview check request &rarr;
        </a>
      ) : null}

      {canMutate ? (
        <DocumentMutateRow
          claimId={claimId}
          photo={photo}
          selfHref={selfHref}
        />
      ) : null}
    </div>
  );
}

/* ============================================================
 * Per-tile Edit + Delete affordances (Brief 5d)
 * ============================================================ */

function DocumentMutateRow({
  claimId,
  photo,
  selfHref
}: {
  claimId: string;
  photo: ClaimPhotoRow;
  /** Filter-preserving self URL — see PhotoGalleryCard. */
  selfHref: string;
}) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap gap-2">
        {/* Brief 20 — DocumentEditDetails is now a client island that owns
         *  the <details> open state so it can close on a successful save
         *  (Bug 8) and that drives Quote-row conditional `required` attrs
         *  on amount / pay_to_type / vendor / vendor_address (Bugs 5+6). */}
        <DocumentEditDetails claimId={claimId} photo={photo} />
        {/* selfHref already carries the list's filter params, so it may or
         *  may not have a querystring — pick the right joiner rather than
         *  hardcoding "?". Dropping the filters here would break the back
         *  link after a delete. */}
        <Link
          href={`${selfHref}${
            selfHref.includes("?") ? "&" : "?"
          }confirm_delete_id=${photo.id}#docs`}
          className="rounded-splash-sm border border-splash-deny/40 bg-splash-deny/5 px-2 py-1 text-xs font-semibold text-splash-deny hover:bg-splash-deny/10"
        >
          Delete
        </Link>
      </div>
    </div>
  );
}

/* ============================================================
 * Confirm-delete banner (Brief 5d, simpler v1 — no anti-replay token)
 * ============================================================ */

function ConfirmDeleteBanner({
  claimId,
  photo,
  selfHref
}: {
  claimId: string;
  photo: ClaimPhotoRow;
  /** Filter-preserving self URL — see PhotoGalleryCard. */
  selfHref: string;
}) {
  return (
    <div
      role="alert"
      className="mb-5 flex flex-col gap-3 rounded-splash-md border border-splash-deny/40 bg-splash-deny/10 p-4 text-sm text-splash-navy sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex-1">
        <div className="font-bold text-splash-deny">Delete this document?</div>
        <div className="mt-1 text-splash-navy/80">
          {photo.photo_type}
          {photo.vendor ? ` from ${photo.vendor}` : ""}
          {photo.filename ? ` (${photo.filename})` : ""}. This soft-deletes
          the row; the file stays in storage.
        </div>
      </div>
      <div className="flex items-center gap-2">
        <ActionForm action={deleteDocumentAction}>
          <input type="hidden" name="claim_id" value={claimId} />
          <input type="hidden" name="doc_id" value={String(photo.id)} />
          <button
            type="submit"
            className="rounded-splash-sm bg-splash-deny px-4 py-2 text-xs font-bold text-white shadow-splash-btn transition-colors hover:bg-splash-deny/90"
          >
            Yes, delete
          </button>
        </ActionForm>
        {/* Cancel drops confirm_delete_id but keeps the list filters. */}
        <Link
          href={selfHref}
          className="rounded-splash-sm border border-gray-light bg-white px-4 py-2 text-xs font-semibold text-splash-navy hover:bg-sudsy-blue-soft"
        >
          Cancel
        </Link>
      </div>
    </div>
  );
}

/* ============================================================
 * Upload-document card moved to ../_components/UploadDocumentCard (Brief
 * 20 — converted to a client island so doc_type / pay_to_type can drive
 * conditional `required` attrs; Brief 37 — form now POSTs directly to
 * the damage-worker, bypassing Next 15 server actions). The card root
 * carries id="upload-document" which is the anchor target for both the
 * no-quotes hint card on the transition section above and the
 * "Add document" anchor button in the Recent notes box.
 * ============================================================ */

/* ============================================================
 * Upload error banner (Brief 37) — rendered above UploadDocumentCard
 * when ?upload_error=<msg> is present (worker-side validation /
 * storage failure 303-redirected back here).
 * ============================================================ */

function UploadErrorBanner({ message }: { message: string }) {
  return (
    <div
      role="alert"
      className="mb-3 rounded-splash-md border border-splash-deny/40 bg-splash-deny/10 px-4 py-3 text-sm font-medium text-splash-deny"
    >
      <span className="font-bold">Upload failed:</span> {message}
    </div>
  );
}

/* ============================================================
 * Activity timeline
 * ============================================================ */

function ActivityTimelineCard({ activity }: { activity: ClaimActivityRow[] }) {
  const sorted = [...activity].sort((a, b) => {
    if (a.created_at === b.created_at) return b.id - a.id;
    return a.created_at < b.created_at ? 1 : -1;
  });

  return (
    <div
      id="activity"
      className="mb-6 rounded-splash-lg border border-gray-light bg-white p-6 shadow-splash-card"
    >
      <h2 className="mb-4 text-lg font-bold text-splash-navy">Activity</h2>
      {sorted.length === 0 ? (
        <p className="text-sm text-splash-navy/70">
          No activity yet on this claim.
        </p>
      ) : (
        <ul className="space-y-4">
          {sorted.map((entry) => (
            <li
              key={entry.id}
              className="flex flex-col gap-1 border-b border-gray-light pb-3 last:border-b-0 last:pb-0 sm:flex-row sm:gap-4"
            >
              <div className="font-mono text-xs text-splash-navy/60 sm:w-32 sm:shrink-0 sm:pt-0.5">
                {formatDateTime(entry.created_at)}
              </div>
              <div className="flex-1">
                <div className="mb-0.5 font-semibold text-splash-navy">
                  {entry.actor_name}
                </div>
                <ActivityBody entry={entry} />
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function ActivityBody({ entry }: { entry: ClaimActivityRow }) {
  const type: ActivityType = entry.activity_type;

  if (type === "status_change") {
    return (
      <div className="text-sm text-splash-navy/80">
        changed status from{" "}
        <span className="font-semibold text-splash-navy">
          {entry.status_from ?? "(none)"}
        </span>{" "}
        to{" "}
        <span className="font-semibold text-splash-navy">
          {entry.status_to ?? "(none)"}
        </span>
        {entry.notes ? (
          <div className="mt-1 whitespace-pre-line text-splash-navy/80">
            {entry.notes}
          </div>
        ) : null}
      </div>
    );
  }

  if (type === "note") {
    return (
      <div className="text-sm text-splash-navy/80">
        added a note:
        <div className="mt-1 whitespace-pre-line text-splash-navy">
          {entry.notes ?? ""}
        </div>
      </div>
    );
  }

  // document_added — legacy overloads this for uploads, edits, AND deletes;
  // distinguished by the prose in `notes`. Render verbatim.
  return (
    <div className="whitespace-pre-line text-sm text-splash-navy/80">
      {entry.notes ?? "(document activity)"}
    </div>
  );
}
