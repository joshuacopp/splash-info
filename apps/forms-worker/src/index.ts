// Splash Forms Worker — Brief 89 scaffolding + Brief 90 public render path
// + Brief 91 public submit + Brief 92 file/signature uploads + Brief 93
// lookup resolve + Brief 94 admin API (CRUD + draft/publish lifecycle +
// assets + lookup-sources).
//
// Routes:
//   GET    /forms/{slug}                              — Brief 90: public form render
//   POST   /forms/api/submit/{slug}                   — Brief 91: public form submit
//   POST   /forms/api/upload/{slug}                   — Brief 92: file upload
//   POST   /forms/api/signature/{slug}                — Brief 92: signature upload
//   POST   /forms/api/lookup/{slug}                   — Brief 93: on-demand lookup resolve
//   GET    /forms/api/visible-to-me                   — Brief 99: credentialed-user index
//   GET    /forms/api/static/*                        — Brief 92: vendored client JS
//   GET    /forms/api/asset/{form_id}/{asset_id}      — Brief 90 followup: public in-form image asset
//   GET    /forms/admin/api/files/*                   — Brief 92: admin-gated R2 serve
//   GET    /forms/admin/api/lookup-sources            — Brief 94: lookup registry
//   GET    /forms/admin/api/pending-approvals         — Brief 121: cross-form "pending for me"
//   GET    /forms/admin/api/my-requests               — Brief 126: cross-form "submitted by me"
//   GET    /forms/admin/api/users/search?q=           — Brief 125: org-directory autosuggest
//   POST   /forms/api/packages/{slug}                 — package names for a price grid
//   POST   /forms/api/employees/{slug}                — roster search for an Employee field
//   GET    /forms/approve/{token}                     — emailed no-sign-in approval page
//   POST   /forms/approve/{token}                     — record an emailed approval/denial
//   GET    /forms/giveaway/{token}                    — giveaway entry page (site tablet)
//   POST   /forms/giveaway/{token}                    — record a giveaway entry
//   *      /forms/admin/api/giveaways[...]            — giveaway setup + entries (src/giveaways/admin.ts)
//   GET/POST /forms/admin/api/site-links/{giveaway|form}/{id} — Email site links (src/site-links/)
//   GET    /forms/admin/api/forms                     — Brief 94: list forms
//   POST   /forms/admin/api/forms                     — Brief 94: create form
//   GET    /forms/admin/api/forms/{id}                — Brief 94: get form detail
//   PATCH  /forms/admin/api/forms/{id}/draft          — Brief 94: save draft
//   POST   /forms/admin/api/forms/{id}/publish        — Brief 94: publish draft
//   POST   /forms/admin/api/forms/{id}/unpublish      — Brief 94: archive
//   POST   /forms/admin/api/forms/{id}/republish      — Brief 94: re-publish from archived
//   POST   /forms/admin/api/forms/{id}/share-email    — 2026-11-13: email the public link
//   POST   /forms/admin/api/forms/{id}/assets         — Brief 94: upload in-form image
//   DELETE /forms/admin/api/forms/{id}/assets/{assetId} — Brief 94: delete in-form image
//   GET    /forms/admin/api/forms/{id}/submissions    — Brief 96: list submissions
//   GET    /forms/admin/api/forms/{id}/submissions.csv — Brief 96: CSV export
//   GET    /forms/admin/api/forms/{id}/submissions/{subId}   — Brief 96: detail
//   PATCH  /forms/admin/api/forms/{id}/submissions/{subId}   — Brief 96: notes/status
//   POST   /forms/admin/api/forms/{id}/submissions/{subId}/transition — Brief 120: workflow stage flip
//   GET    /forms/admin/api/forms/{id}/submissions/{subId}/comments — Brief 174: thread
//   POST   /forms/admin/api/forms/{id}/submissions/{subId}/comments — Brief 174: post
//   GET    /forms/admin/api/forms/{id}/versions       — Brief 96: version history
//   *      /forms/admin/api/forms/{id}/digests[...]   — 2026-11-14: scheduled digests (src/digests/admin.ts)
//   *      /forms/admin/api/forms/{id}/pdf-templates[...] — 2026-11-14: fill an uploaded PDF (src/pdf-templates/admin.ts)
//   POST   /forms/internal/api/email-queue/claim      — Brief 127: PA claims batch
//   POST   /forms/internal/api/email-queue/confirm    — Brief 127: PA confirms send
//   GET    /forms/admin/api/email-queue/list          — Brief 128: admin viewer list
//   GET    /forms/admin/api/email-queue/{id}          — Brief 128: admin viewer detail
//   POST   /forms/admin/api/email-queue/{id}/retry    — Brief 128: reset row
//   POST   /forms/admin/api/email-queue/{id}/abandon  — Brief 128: park row
//
// Audience gating (Brief 90 render path / Brief 91 submit path):
//   public      → no auth; Turnstile widget rendered when site key bound;
//                 Turnstile verification happens at submit time
//   internal    → render-time check for `sb-access-token` cookie presence
//                  (full session validation deferred to submit time per
//                  planning Decision 8b); 302 to /login?next=... on miss;
//                  submit time runs full session validation via @splash/auth
//                  authenticate() — stale cookie returns 401 with structured
//                  `session_expired` JSON.
//   link-only   → slug acts as gate; no further check; submit captures
//                 session if present, anonymous otherwise.

import { ACCESS_TOKEN_COOKIE, IMPERSONATE_COOKIE, authenticate } from "@splash/auth";
import { impersonationBannerHtml } from "./render/impersonation-banner.js";
import { canFillForm, getFillRule, resolveFillCaller } from "./fill-audience.js";
import {
  getFormBySlug,
  getFormById,
  getCurrentVersion,
  getLocationOptionsFromPricingSimple
} from "./db/forms.js";
import type { FormMeta } from "@splash/forms-schema";
import {
  handleSaveDraft,
  getDraftByToken,
  draftExpiredPage,
  maskEmail,
  DRAFT_TOKEN_RE
} from "./drafts/index.js";
import { renderShell } from "./render/shell.js";
import { renderFormBody } from "./render/index.js";
import { handleSubmit } from "./submit/index.js";
import { handleFileUpload } from "./uploads/file.js";
import { handleSignatureUpload } from "./uploads/signature.js";
import { handleFileServe } from "./uploads/serve.js";
import { handlePublicAssetServe } from "./uploads/asset-serve.js";
import { handleStaticAsset } from "./uploads/static.js";
import { handleLookupResolve } from "./lookup/resolve.js";
import { handlePackagesForSite } from "./lookup/packages.js";
import { handleEmployeeSearch } from "./lookup/employees.js";
import {
  handleApprovalLinkFile,
  handleApprovalLinkPage,
  handleApprovalLinkSubmit
} from "./approval-links/handlers.js";
import { handleVisibleToMe } from "./visible-to-me.js";
import {
  handleListForms,
  handleCreateForm,
  handleGetForm,
  handleUpdateDraft,
  handlePublish,
  handleStatusChange
} from "./admin/forms.js";
import { handleAssetUpload, handleAssetDelete } from "./admin/assets.js";
import { handleLookupSources } from "./admin/lookup-sources.js";
import {
  handleListSubmissions,
  handleGetSubmission,
  handlePatchSubmission,
  handleSubmissionsCsv,
  handleSubmissionsReport,
  handleTransition
} from "./admin/submissions.js";
import { handleListVersions } from "./admin/versions.js";
import { handlePendingApprovals } from "./admin/pending-approvals.js";
import { handleOpenSigningPage } from "./approval-links/sign-route.js";
import { handleMyRequests } from "./admin/my-requests.js";
import { handleRequiredTopicsLookup, handleRequiredTopicsAdmin } from "./required-topics/index.js";
import { handleUserSearch } from "./admin/users-search.js";
import { handleShareFormEmail } from "./admin/share-email.js";
import { handleListActionItemQuestions } from "./admin/action-item-questions.js";
import { handleTransitionSignatureUpload } from "./admin/transition-signatures.js";
import {
  handleListComments,
  handleCreateComment
} from "./admin/submission-comments.js";
import { handleReResolveApprovers } from "./admin/reresolve-approvers.js";
import {
  handleSetAccessTag,
  handleListAccessTags,
  handleSetCrdVisible,
  handleUpdateSettings,
  handleSetFillAudience
} from "./admin/forms.js";
import {
  handleListActionItems,
  handlePatchActionItem,
  handleVerifyActionItem,
  handleListActionItemNotes,
  handleCreateActionItemNote,
  handleCreateActionItem
} from "./action-items/handlers.js";
import {
  handleListSds,
  handleCreateSds,
  handlePatchSds,
  handleSdsCandidates,
  handleSeedSds,
  handleReviewSds,
  handlePrintSds,
  handleSdsBinder,
  handleSdsSheetUpload,
  handleSdsSheetServe,
  handleSearchCatalog,
  handleVerifyCatalog,
  handleCreateCatalog,
  handlePatchCatalog,
  handleCatalogSheetUpload,
  handleServeCatalogSheetById,
  handleInventoryProducts,
  handleCatalogFromInventory,
  handleLinkAlias,
  handleUnlinkAlias,
  handleNumberTabs,
  handleDeleteCatalog,
  handleSetHazard,
  handleListSafetyDocs,
  handleServeSafetyDoc,
  handleUploadSafetyDoc,
  handleMergeCatalog
} from "./sds/handlers.js";
import { handleEmailQueueClaim } from "./email-queue/claim.js";
import { handleEmailQueueConfirm } from "./email-queue/confirm.js";
import {
  handleEmailQueueList,
  handleEmailQueueGet,
  handleEmailQueueRetry,
  handleEmailQueueAbandon
} from "./admin/email-queue.js";
import { runDailyCleanup } from "./cron/cleanup.js";
import { handlePlQuestionsApi } from "./pl-questions/handlers.js";
import { purgeStaleDrafts, runPlReplyDigest, runPlReviewerDigest } from "./pl-questions/emails.js";
import { runDailyApprovalDigest } from "./cron/approval-digest.js";
import { runCloudflareEmailDrain } from "./email-queue/cloudflare-drain.js";
import { handleDigestsRoute } from "./digests/admin.js";
import { handlePdfTemplatesRoute } from "./pdf-templates/admin.js";
import { runDueDigests } from "./digests/run.js";
import { handleSiteStatusAdmin } from "./site-status/admin.js";
import {
  handleManagePage,
  handleManagePost,
  handleSiteLinkPage,
  handleSiteLinkPost
} from "./site-status/public.js";
import { runOverdueCheck } from "./site-status/actions.js";
import { handleGiveawayPage, handleGiveawayPost } from "./giveaways/public.js";
import { handleGiveawaysAdmin } from "./giveaways/admin.js";
import { handleSiteLinksAdmin } from "./site-links/admin.js";
import { secureHandler } from "@splash/http";
import { runSecurityHealth } from "./security-health/run.js";

export interface Env {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_KEY: string;
  /** Required for `authenticate()` from @splash/auth — the /auth/v1/user
   *  round-trip uses the anon key. Brief 91 (internal-audience submit) is
   *  the first consumer; Brief 90's render-time check only inspected the
   *  cookie's presence, so the anon key wasn't needed yet. */
  SUPABASE_ANON_KEY: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  FORMS_SUBMISSION_WEBHOOK_URL?: string;
  /** Brief 121 — daily Pending Approvals digest POST target. Optional;
   *  when unbound the cron logs counts but skips the POST (fail-soft,
   *  matches Brief 65 / 101 posture). One PA flow fans out one email per
   *  recipient summarizing all forms with pending items. */
  /** Brief 125 — DEPRECATED as of Brief 127. The outcome / assignment
   *  notification webhook fires were removed in Brief 127's migration to
   *  the `outbound_emails` queue table. The secret is documented as
   *  obsolete in BUILD_STATE.md; operators can unbind at their
   *  convenience. Kept in the Env interface so existing wrangler bindings
   *  don't error at build time. */
  FORMS_OUTCOME_NOTIFICATION_WEBHOOK_URL?: string;
  /** Brief 127 — shared secret PA sends as `X-Email-Queue-Token` when
   *  polling `/forms/internal/api/email-queue/{claim,confirm}`. When
   *  unbound, both endpoints return 503 — workers keep enqueueing rows
   *  safely; the queue idles until PA flow + token are wired. */
  FORMS_EMAIL_QUEUE_TOKEN?: string;
  FORMS_FILES: R2Bucket;
  /** Brief 157 — optional cross-worker R2 binding for promo announcement
   *  attachments. promo-worker enqueues `outbound_emails` rows whose
   *  attachments live in the `splash-promo-files` bucket; the
   *  claim-endpoint inliner (`email-queue/attachments.ts`) dispatches on
   *  `attachment.bucket === "PROMO_FILES"` to read from this binding. When
   *  unbound (forms-worker not yet redeployed with the binding) the
   *  attachment is skipped with a log line; the email still sends without
   *  it. Operator must add an `[[r2_buckets]] binding="PROMO_FILES"
   *  bucket_name="splash-promo-files"` block to forms-worker's
   *  wrangler.toml before promo announcements with attachments land
   *  cleanly. */
  PROMO_FILES?: R2Bucket;
  /** 2026-10-28 — Cloudflare Email Service binding (`[[send_email]]`) for
   *  the outbound_emails pilot drain (email-queue/cloudflare-drain.ts).
   *  Optional: unbound, the drain skips. Only source_kinds routed to
   *  'cloudflare' in outbound_email_routes are ever sent through it. */
  EMAIL?: SendEmail;
  /** Fallback sender for the Cloudflare drain when a route row has no
   *  from_address. Must be on a domain onboarded with
   *  `wrangler email sending enable`. */
  CF_EMAIL_FROM?: string;
  /** 2026-12-07 -- security health check recipients, comma-separated
   *  (src/security-health/). Unset = the check runs but sends nothing. */
  SECURITY_ALERT_TO?: string;
}

export default secureHandler({
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // GET /forms/resume/{token} -- an emailed "continue later" link
    // (2026-11-15, src/drafts/). Must match before /forms/{slug} would, but
    // that pattern is one segment, so order here is for readability.
    const resumeMatch = url.pathname.match(/^\/forms\/resume\/([A-Za-z0-9_-]{20,120})$/);
    if (resumeMatch && resumeMatch[1] && req.method === "GET") {
      return handleResumeDraft(env, req, url, resumeMatch[1]);
    }

    // POST /forms/api/drafts/{slug} -- save a "continue later" draft.
    const draftSaveMatch = url.pathname.match(/^\/forms\/api\/drafts\/([^/]+)$/);
    if (draftSaveMatch && draftSaveMatch[1] && req.method === "POST") {
      return handleSaveDraft(env, req, ctx, draftSaveMatch[1]);
    }

    // GET /forms/{slug} — public form render (Brief 90).
    const renderMatch = url.pathname.match(/^\/forms\/([^/]+)$/);
    if (renderMatch && renderMatch[1] && req.method === "GET") {
      return handleFormRender(env, req, url, renderMatch[1]);
    }

    // POST /forms/api/submit/{slug} — public form submit (Brief 91).
    // ctx is plumbed through so the Brief 97 webhook fire can use
    // ctx.waitUntil after the success response is returned.
    const submitMatch = url.pathname.match(/^\/forms\/api\/submit\/([^/]+)$/);
    if (submitMatch && submitMatch[1] && req.method === "POST") {
      return handleSubmit(env, req, ctx, submitMatch[1]);
    }

    // POST /forms/api/upload/{slug} — file upload (Brief 92).
    const uploadMatch = url.pathname.match(/^\/forms\/api\/upload\/([^/]+)$/);
    if (uploadMatch && uploadMatch[1] && req.method === "POST") {
      return handleFileUpload(env, req, uploadMatch[1]);
    }

    // POST /forms/api/signature/{slug} — signature upload (Brief 92).
    const signatureMatch = url.pathname.match(/^\/forms\/api\/signature\/([^/]+)$/);
    if (signatureMatch && signatureMatch[1] && req.method === "POST") {
      return handleSignatureUpload(env, req, signatureMatch[1]);
    }

    // POST /forms/api/lookup/{slug} — on-demand lookup resolve (Brief 93).
    const lookupMatch = url.pathname.match(/^\/forms\/api\/lookup\/([^/]+)$/);
    if (lookupMatch && lookupMatch[1] && req.method === "POST") {
      return handleLookupResolve(env, req, lookupMatch[1]);
    }

    // POST /forms/api/employees/{slug} — roster search for an Employee field.
    const employeesMatch = url.pathname.match(/^\/forms\/api\/employees\/([^/]+)$/);
    if (employeesMatch && employeesMatch[1] && req.method === "POST") {
      return handleEmployeeSearch(env, req, employeesMatch[1]);
    }

    // POST /forms/api/required-topics/{slug} — this month's committee-set
    // topics for a required_topics field (src/required-topics/).
    const topicsMatch = url.pathname.match(/^\/forms\/api\/required-topics\/([^/]+)$/);
    if (topicsMatch && topicsMatch[1] && req.method === "POST") {
      return handleRequiredTopicsLookup(env, req, topicsMatch[1]);
    }

    // POST /forms/api/packages/{slug} — package names for a price grid.
    const packagesMatch = url.pathname.match(/^\/forms\/api\/packages\/([^/]+)$/);
    if (packagesMatch && packagesMatch[1] && req.method === "POST") {
      return handlePackagesForSite(env, req, packagesMatch[1]);
    }

    // Site open/closed status (2026-11-15, src/site-status/). The emailed
    // manage link must match before the company-wide link pattern.
    const siteManageMatch = url.pathname.match(/^\/forms\/site-status\/manage\/([A-Za-z0-9_-]{20,100})$/);
    if (siteManageMatch && siteManageMatch[1]) {
      if (req.method === "GET") return handleManagePage(env, url, siteManageMatch[1]);
      if (req.method === "POST") return handleManagePost(env, req, url, siteManageMatch[1]);
    }
    const siteLinkMatch = url.pathname.match(/^\/forms\/site-status\/([A-Za-z0-9_-]{20,100})$/);
    if (siteLinkMatch && siteLinkMatch[1]) {
      if (req.method === "GET") return handleSiteLinkPage(env, req, url, siteLinkMatch[1]);
      if (req.method === "POST") return handleSiteLinkPost(env, req, url, siteLinkMatch[1]);
    }
    // Giveaway contests (2026-11-20, src/giveaways/). The public entry page is
    // two segments, so it can't collide with /forms/{slug}.
    const giveawayMatch = url.pathname.match(/^\/forms\/giveaway\/([A-Za-z0-9_-]{20,64})$/);
    if (giveawayMatch && giveawayMatch[1]) {
      if (req.method === "GET") return handleGiveawayPage(env, url, giveawayMatch[1]);
      if (req.method === "POST") return handleGiveawayPost(env, req, url, giveawayMatch[1]);
    }
    if (url.pathname === "/forms/admin/api/giveaways" || url.pathname.startsWith("/forms/admin/api/giveaways/")) {
      const r = await handleGiveawaysAdmin(env, req, url);
      if (r) return r;
    }
    if (url.pathname.startsWith("/forms/admin/api/site-links/")) {
      const r = await handleSiteLinksAdmin(env, req, url);
      if (r) return r;
    }
    if (url.pathname.startsWith("/forms/admin/api/site-status/")) {
      const r = await handleSiteStatusAdmin(env, req, url);
      if (r) return r;
    }

    // GET /forms/approve/{token}/file/{n} — the request's uploads, for the
    // approver, under the same link checks as the page.
    const approveFileMatch = url.pathname.match(
      /^\/forms\/approve\/([A-Za-z0-9_-]{20,100})\/file\/(\d{1,3})$/
    );
    if (approveFileMatch && approveFileMatch[1] && approveFileMatch[2] && req.method === "GET") {
      return handleApprovalLinkFile(env, approveFileMatch[1], Number(approveFileMatch[2]));
    }

    // GET|POST /forms/approve/{token} — emailed no-sign-in approval page.
    const approveMatch = url.pathname.match(/^\/forms\/approve\/([A-Za-z0-9_-]{20,100})$/);
    if (approveMatch && approveMatch[1]) {
      if (req.method === "GET") return handleApprovalLinkPage(env, req, approveMatch[1]);
      if (req.method === "POST") return handleApprovalLinkSubmit(env, req, approveMatch[1], ctx);
    }

    // GET /forms/api/visible-to-me — credentialed-user index endpoint
    // (Brief 99). Returns forms the caller can see; v1 = published+internal.
    if (url.pathname === "/forms/api/visible-to-me" && req.method === "GET") {
      return handleVisibleToMe(env, req);
    }

    // GET /forms/api/static/* — vendored client JS (Brief 92).
    if (url.pathname.startsWith("/forms/api/static/") && req.method === "GET") {
      const asset = handleStaticAsset(env, req, url.pathname);
      if (asset) return asset;
      return notFoundPage();
    }

    // GET /forms/api/asset/{form_id}/{asset_id} — public in-form image asset.
    // Backs the image renderer's <img> URL. Public (no auth) because the
    // form itself is the entitlement gate; scoped (form_id, asset_id) tuple
    // so cross-form URL guesses 404.
    const assetMatch = url.pathname.match(
      /^\/forms\/api\/asset\/([^/]+)\/([^/]+)$/
    );
    if (assetMatch && assetMatch[1] && assetMatch[2] && req.method === "GET") {
      return handlePublicAssetServe(env, req, assetMatch[1], assetMatch[2]);
    }

    // GET /forms/admin/api/files/{r2_key} — admin-gated R2 serve (Brief 92).
    const serveMatch = url.pathname.match(/^\/forms\/admin\/api\/files\/(.+)$/);
    if (serveMatch && serveMatch[1] && req.method === "GET") {
      return handleFileServe(env, req, decodeURIComponent(serveMatch[1]));
    }

    // ---- Brief 127 email queue (PA polls these) -------------------------
    // Path namespace `/forms/internal/api/email-queue/*` is distinct from
    // both the public `/forms/api/*` surface and the operator-facing
    // `/forms/admin/api/*` surface. Auth is shared-secret via
    // `X-Email-Queue-Token`; PA stores the token in its connection
    // config and sends it on every call.

    if (
      url.pathname === "/forms/internal/api/email-queue/claim" &&
      req.method === "POST"
    ) {
      return handleEmailQueueClaim(env, req);
    }

    if (
      url.pathname === "/forms/internal/api/email-queue/confirm" &&
      req.method === "POST"
    ) {
      return handleEmailQueueConfirm(env, req);
    }

    // ---- Brief 128 admin email-queue viewer -----------------------------
    // GET  /forms/admin/api/email-queue/list
    // GET  /forms/admin/api/email-queue/{id}
    // POST /forms/admin/api/email-queue/{id}/retry
    // POST /forms/admin/api/email-queue/{id}/abandon
    //
    // Static `/list` must match before the bare-{id} pattern below so the
    // string "list" doesn't get treated as a UUID. Action routes (retry /
    // abandon) match before the bare-{id} pattern for the same reason.

    if (
      url.pathname === "/forms/admin/api/email-queue/list" &&
      req.method === "GET"
    ) {
      return handleEmailQueueList(env, req);
    }

    const queueRetryMatch = url.pathname.match(
      /^\/forms\/admin\/api\/email-queue\/([^/]+)\/retry$/
    );
    if (queueRetryMatch && queueRetryMatch[1] && req.method === "POST") {
      return handleEmailQueueRetry(env, req, queueRetryMatch[1]);
    }

    const queueAbandonMatch = url.pathname.match(
      /^\/forms\/admin\/api\/email-queue\/([^/]+)\/abandon$/
    );
    if (queueAbandonMatch && queueAbandonMatch[1] && req.method === "POST") {
      return handleEmailQueueAbandon(env, req, queueAbandonMatch[1]);
    }

    const queueDetailMatch = url.pathname.match(
      /^\/forms\/admin\/api\/email-queue\/([^/]+)$/
    );
    if (queueDetailMatch && queueDetailMatch[1] && req.method === "GET") {
      return handleEmailQueueGet(env, req, queueDetailMatch[1]);
    }

    // ---- Brief 94 admin API ---------------------------------------------

    // GET /forms/admin/api/lookup-sources
    if (url.pathname === "/forms/admin/api/lookup-sources" && req.method === "GET") {
      return handleLookupSources(env, req);
    }

    // Brief 131 — POST /forms/admin/api/transition-signatures/{submission_id}
    //   Admin transition-modal canvas-rendered signature upload. R2 lands at
    //   transition-signatures/{submission_id}/{nanoid}.png; the returned
    //   r2_key feeds back into the transition action's `signature_r2_key`.
    const txSigMatch = url.pathname.match(
      /^\/forms\/admin\/api\/transition-signatures\/([^/]+)$/
    );
    if (txSigMatch && txSigMatch[1] && req.method === "POST") {
      return handleTransitionSignatureUpload(env, req, txSigMatch[1]);
    }

    // Brief 121 — GET /forms/admin/api/pending-approvals
    //   Cross-form "pending for me" list. Any-session auth; admin-tier can
    //   pass ?all=1 to widen to every pending approval in the org.
    if (
      url.pathname === "/forms/admin/api/pending-approvals" &&
      req.method === "GET"
    ) {
      return handlePendingApprovals(env, req);
    }

    // GET/PUT /forms/admin/api/required-topics — monthly required topics
    //   (safety committee). Any session reads; admin tier or the list's
    //   access tag edits.
    if (url.pathname === "/forms/admin/api/required-topics") {
      return handleRequiredTopicsAdmin(env, req);
    }

    // Brief 126 — GET /forms/admin/api/my-requests
    //   Cross-form "submitted by me" list. Any-session auth. Mirrors the
    //   Pending Approvals endpoint but scoped by `submitter_email` instead
    //   of `current_approver_emails`.
    if (
      url.pathname === "/forms/admin/api/my-requests" &&
      req.method === "GET"
    ) {
      return handleMyRequests(env, req);
    }

    // Brief 177 — GET /forms/admin/api/action-item-questions
    //   Checklist questions a Parts Directory row can be mapped to, grouped
    //   by form. Published versions only. Admin-tier gate.
    if (
      url.pathname === "/forms/admin/api/action-item-questions" &&
      req.method === "GET"
    ) {
      return handleListActionItemQuestions(env, req);
    }

    // Brief 125 — GET /forms/admin/api/users/search?q=
    //   Org-directory autosuggest for the ApproverPicker. Admin-tier
    //   gate (super_admin OR dcRole admin/super_admin) mirrors the rest
    //   of /forms/admin/api/*.
    if (
      url.pathname === "/forms/admin/api/users/search" &&
      req.method === "GET"
    ) {
      return handleUserSearch(env, req);
    }

    // /forms/admin/api/forms (list / create)
    if (url.pathname === "/forms/admin/api/forms") {
      if (req.method === "GET") return handleListForms(env, req);
      if (req.method === "POST") return handleCreateForm(env, req);
      return new Response("Method Not Allowed", { status: 405 });
    }

    // 2026-11-14 -- form digests (src/digests/admin.ts):
    // /forms/admin/api/forms/{id}/digests[/preview|/test|/{digestId}]
    const digestsMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/digests(\/[^/]+)?$/
    );
    if (digestsMatch && digestsMatch[1]) {
      return handleDigestsRoute(env, req, digestsMatch[1], digestsMatch[2] ?? "");
    }

    // 2026-11-14 -- PDF templates (src/pdf-templates/admin.ts):
    // /forms/admin/api/forms/{id}/pdf-templates[/{tid}[/file|/preview]]
    const pdfTplMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/pdf-templates((?:\/[^/]+){0,2})$/
    );
    if (pdfTplMatch && pdfTplMatch[1]) {
      return handlePdfTemplatesRoute(env, req, pdfTplMatch[1], pdfTplMatch[2] ?? "");
    }

    // /forms/admin/api/forms/{id}
    const detailMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)$/
    );
    if (detailMatch && detailMatch[1]) {
      if (req.method === "GET") return handleGetForm(env, req, detailMatch[1]);
      return new Response("Method Not Allowed", { status: 405 });
    }

    // /forms/admin/api/forms/{id}/draft
    const draftMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/draft$/
    );
    if (draftMatch && draftMatch[1] && req.method === "PATCH") {
      return handleUpdateDraft(env, req, draftMatch[1]);
    }

    // /forms/admin/api/forms/{id}/publish
    const publishMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/publish$/
    );
    if (publishMatch && publishMatch[1] && req.method === "POST") {
      return handlePublish(env, req, publishMatch[1]);
    }

    // /forms/admin/api/forms/{id}/unpublish
    const unpublishMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/unpublish$/
    );
    if (unpublishMatch && unpublishMatch[1] && req.method === "POST") {
      return handleStatusChange(env, req, unpublishMatch[1], "archived");
    }

    // /forms/admin/api/forms/{id}/republish
    const republishMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/republish$/
    );
    if (republishMatch && republishMatch[1] && req.method === "POST") {
      return handleStatusChange(env, req, republishMatch[1], "published");
    }

    // /forms/admin/api/forms/{id}/share-email
    const shareEmailMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/share-email$/
    );
    if (shareEmailMatch && shareEmailMatch[1] && req.method === "POST") {
      return handleShareFormEmail(env, req, shareEmailMatch[1]);
    }

    // /forms/admin/api/forms/{id}/assets
    const assetUploadMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/assets$/
    );
    if (assetUploadMatch && assetUploadMatch[1] && req.method === "POST") {
      return handleAssetUpload(env, req, assetUploadMatch[1]);
    }

    // /forms/admin/api/forms/{id}/assets/{assetId}
    const assetDeleteMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/assets\/([^/]+)$/
    );
    if (
      assetDeleteMatch &&
      assetDeleteMatch[1] &&
      assetDeleteMatch[2] &&
      req.method === "DELETE"
    ) {
      return handleAssetDelete(env, req, assetDeleteMatch[1], assetDeleteMatch[2]);
    }

    // ---- Brief 96 admin submissions / versions --------------------------
    // The `submissions.csv` literal must be matched BEFORE the generic
    // `submissions/{subId}` pattern so the `.csv` suffix doesn't get
    // interpreted as a UUID. Order matters within this block too.

    // GET /forms/admin/api/forms/{id}/submissions.csv
    const subCsvMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\.csv$/
    );
    if (subCsvMatch && subCsvMatch[1] && req.method === "GET") {
      return handleSubmissionsCsv(env, req, subCsvMatch[1]);
    }

    // GET /forms/admin/api/forms/{id}/submissions/report.pdf
    // Must match BEFORE the generic `submissions/{subId}` pattern so
    // `report.pdf` isn't interpreted as a submission id.
    const subReportMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\/report\.pdf$/
    );
    if (subReportMatch && subReportMatch[1] && req.method === "GET") {
      return handleSubmissionsReport(env, req, subReportMatch[1]);
    }

    // GET /forms/admin/api/forms/{id}/submissions
    const subListMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions$/
    );
    if (subListMatch && subListMatch[1] && req.method === "GET") {
      return handleListSubmissions(env, req, subListMatch[1]);
    }

    // GET /forms/admin/api/forms/{id}/submissions/{subId}/sign -- open the
    // signing page for a signed-in approver (queue / submission page). Must
    // match BEFORE the bare-{subId} pattern, like /transition.
    const subSignMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\/([^/]+)\/sign$/
    );
    if (subSignMatch && subSignMatch[1] && subSignMatch[2] && req.method === "GET") {
      return handleOpenSigningPage(env, req, subSignMatch[1], subSignMatch[2]);
    }

    // Brief 120 — POST /forms/admin/api/forms/{id}/submissions/{subId}/transition
    // Must match BEFORE the bare-{subId} pattern so the trailing path segment
    // doesn't get treated as part of the UUID.
    const subTransitionMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\/([^/]+)\/transition$/
    );
    if (
      subTransitionMatch &&
      subTransitionMatch[1] &&
      subTransitionMatch[2] &&
      req.method === "POST"
    ) {
      return handleTransition(
        env,
        req,
        subTransitionMatch[1],
        subTransitionMatch[2],
        ctx
      );
    }

    // P&L Questions (2026-12-11) -- src/pl-questions/. Every path under
    // /forms/api/pl-questions is owned by that dispatcher (null = not ours).
    if (url.pathname.startsWith("/forms/api/pl-questions")) {
      const plResp = await handlePlQuestionsApi(env, req, ctx, url);
      if (plResp) return plResp;
    }

    // Brief 176 — action items. Under /forms/api/ (not /forms/admin/api/)
    // because the audience is sites and RMs, not form administrators.
    //
    // The /verify pattern MUST match before the bare {id} PATCH, or the
    // trailing segment is swallowed as part of the UUID -- the same ordering
    // rule /transition and /comments follow.
    const aiVerifyMatch = url.pathname.match(
      /^\/forms\/api\/action-items\/([^/]+)\/verify$/
    );
    if (aiVerifyMatch && aiVerifyMatch[1] && req.method === "POST") {
      return handleVerifyActionItem(env, req, aiVerifyMatch[1]);
    }

    // /notes, like /verify, MUST match before the bare {id} pattern below or
    // the trailing segment is swallowed as part of the UUID.
    const aiNotesMatch = url.pathname.match(
      /^\/forms\/api\/action-items\/([^/]+)\/notes$/
    );
    if (aiNotesMatch && aiNotesMatch[1]) {
      if (req.method === "GET") {
        return handleListActionItemNotes(env, req, aiNotesMatch[1]);
      }
      if (req.method === "POST") {
        return handleCreateActionItemNote(env, req, aiNotesMatch[1]);
      }
    }

    const aiItemMatch = url.pathname.match(
      /^\/forms\/api\/action-items\/([^/]+)$/
    );
    if (aiItemMatch && aiItemMatch[1] && req.method === "PATCH") {
      return handlePatchActionItem(env, req, aiItemMatch[1]);
    }

    if (url.pathname === "/forms/api/action-items") {
      if (req.method === "GET") return handleListActionItems(env, req);
      if (req.method === "POST") return handleCreateActionItem(env, req);
    }

    // SDS binder index. Under /forms/api/ for the same reason action items are:
    // the audience is sites and RMs, not form administrators, and authority
    // comes from the same email-on-locations answer.
    //
    // The fixed sub-paths MUST match before the bare {id} PATCH, or a trailing
    // segment is swallowed as part of the UUID -- the ordering rule /verify,
    // /notes, /transition and /comments all follow.
    if (url.pathname === "/forms/api/sds/inventory-products" && req.method === "GET") {
      return handleInventoryProducts(env, req);
    }
    if (
      url.pathname === "/forms/api/sds/catalog/from-inventory" &&
      req.method === "POST"
    ) {
      return handleCatalogFromInventory(env, req);
    }
    if (url.pathname === "/forms/api/sds/catalog" && req.method === "POST") {
      return handleCreateCatalog(env, req);
    }
    // Fixed sub-paths before the bare {id} route, per the convention below.
    const sdsHazardMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/hazard$/
    );
    if (sdsHazardMatch && sdsHazardMatch[1] && req.method === "POST") {
      return handleSetHazard(env, req, sdsHazardMatch[1]);
    }
    const sdsAliasMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/aliases$/
    );
    if (sdsAliasMatch && sdsAliasMatch[1] && req.method === "POST") {
      return handleLinkAlias(env, req, sdsAliasMatch[1]);
    }
    const sdsUnaliasMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/aliases\/([^/]+)$/
    );
    if (
      sdsUnaliasMatch &&
      sdsUnaliasMatch[1] &&
      sdsUnaliasMatch[2] &&
      req.method === "DELETE"
    ) {
      return handleUnlinkAlias(env, req, sdsUnaliasMatch[1], sdsUnaliasMatch[2]);
    }
    const sdsMergeMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/merge-into$/
    );
    if (sdsMergeMatch && sdsMergeMatch[1] && req.method === "POST") {
      return handleMergeCatalog(env, req, sdsMergeMatch[1]);
    }
    const sdsCatSheetMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/sheet$/
    );
    if (sdsCatSheetMatch && sdsCatSheetMatch[1] && req.method === "POST") {
      return handleCatalogSheetUpload(env, req, sdsCatSheetMatch[1]);
    }
    if (sdsCatSheetMatch && sdsCatSheetMatch[1] && req.method === "GET") {
      return handleServeCatalogSheetById(env, req, sdsCatSheetMatch[1]);
    }
    const sdsCatMatch = url.pathname.match(/^\/forms\/api\/sds\/catalog\/([^/]+)$/);
    if (sdsCatMatch && sdsCatMatch[1] && req.method === "PATCH") {
      return handlePatchCatalog(env, req, sdsCatMatch[1]);
    }
    if (sdsCatMatch && sdsCatMatch[1] && req.method === "DELETE") {
      return handleDeleteCatalog(env, req, sdsCatMatch[1]);
    }
    if (url.pathname === "/forms/api/sds/catalog" && req.method === "GET") {
      return handleSearchCatalog(env, req);
    }
    const sdsVerifyMatch = url.pathname.match(
      /^\/forms\/api\/sds\/catalog\/([^/]+)\/verify$/
    );
    if (sdsVerifyMatch && sdsVerifyMatch[1] && req.method === "POST") {
      return handleVerifyCatalog(env, req, sdsVerifyMatch[1]);
    }
    if (url.pathname === "/forms/api/sds/binder.pdf" && req.method === "GET") {
      return handleSdsBinder(env, req);
    }
    // /sheet, like every other fixed sub-path here, MUST match before the
    // bare {id} PATCH or the trailing segment is swallowed as part of the UUID.
    const sdsSheetMatch = url.pathname.match(/^\/forms\/api\/sds\/([^/]+)\/sheet$/);
    if (sdsSheetMatch && sdsSheetMatch[1]) {
      if (req.method === "POST") return handleSdsSheetUpload(env, req, sdsSheetMatch[1]);
      if (req.method === "GET") return handleSdsSheetServe(env, req, sdsSheetMatch[1]);
    }
    if (url.pathname === "/forms/api/sds/print.pdf" && req.method === "GET") {
      return handlePrintSds(env, req);
    }
    // Fixed path before the {id} routes above it would otherwise swallow.
    if (url.pathname === "/forms/api/sds/safety-documents" && req.method === "GET") {
      return handleListSafetyDocs(env, req);
    }
    const sdsDocMatch = url.pathname.match(
      /^\/forms\/api\/sds\/safety-documents\/([^/]+)\/file$/
    );
    if (sdsDocMatch && sdsDocMatch[1]) {
      if (req.method === "GET") return handleServeSafetyDoc(env, req, sdsDocMatch[1]);
      if (req.method === "POST") return handleUploadSafetyDoc(env, req, sdsDocMatch[1]);
    }
    if (url.pathname === "/forms/api/sds/candidates" && req.method === "GET") {
      return handleSdsCandidates(env, req);
    }
    if (url.pathname === "/forms/api/sds/number-tabs" && req.method === "POST") {
      return handleNumberTabs(env, req);
    }
    if (url.pathname === "/forms/api/sds/seed" && req.method === "POST") {
      return handleSeedSds(env, req);
    }
    if (url.pathname === "/forms/api/sds/review" && req.method === "POST") {
      return handleReviewSds(env, req);
    }
    const sdsItemMatch = url.pathname.match(/^\/forms\/api\/sds\/([^/]+)$/);
    if (sdsItemMatch && sdsItemMatch[1] && req.method === "PATCH") {
      return handlePatchSds(env, req, sdsItemMatch[1]);
    }
    if (url.pathname === "/forms/api/sds") {
      if (req.method === "GET") return handleListSds(env, req);
      if (req.method === "POST") return handleCreateSds(env, req);
    }

    // GET /forms/admin/api/access-tags
    if (
      url.pathname === "/forms/admin/api/access-tags" &&
      req.method === "GET"
    ) {
      return handleListAccessTags(env, req);
    }

    // PATCH /forms/admin/api/forms/{id}/access-tag
    const accessTagMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/access-tag$/
    );
    if (accessTagMatch && accessTagMatch[1] && req.method === "PATCH") {
      return handleSetAccessTag(env, req, accessTagMatch[1]);
    }

    // PATCH /forms/admin/api/forms/{id}/settings -- 2026-11-14, Settings tab
    const settingsMatch = url.pathname.match(/^\/forms\/admin\/api\/forms\/([^/]+)\/settings$/);
    if (settingsMatch && settingsMatch[1] && req.method === "PATCH") {
      return handleUpdateSettings(env, req, settingsMatch[1]);
    }

    // PATCH /forms/admin/api/forms/{id}/crd-visible
    const crdVisibleMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/crd-visible$/
    );
    if (crdVisibleMatch && crdVisibleMatch[1] && req.method === "PATCH") {
      return handleSetCrdVisible(env, req, crdVisibleMatch[1]);
    }

    // PATCH /forms/admin/api/forms/{id}/fill-audience
    const fillAudienceMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/fill-audience$/
    );
    if (fillAudienceMatch && fillAudienceMatch[1] && req.method === "PATCH") {
      return handleSetFillAudience(env, req, fillAudienceMatch[1]);
    }

    // POST /forms/admin/api/forms/{id}/re-resolve-approvers
    const reResolveMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/re-resolve-approvers$/
    );
    if (reResolveMatch && reResolveMatch[1] && req.method === "POST") {
      return handleReResolveApprovers(env, req, reResolveMatch[1]);
    }

    // Brief 174 — /forms/admin/api/forms/{id}/submissions/{subId}/comments
    // Same ordering requirement as /transition above: this must match BEFORE
    // the bare-{subId} pattern, or "comments" is swallowed as part of the id.
    const subCommentsMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\/([^/]+)\/comments$/
    );
    if (subCommentsMatch && subCommentsMatch[1] && subCommentsMatch[2]) {
      if (req.method === "GET") {
        return handleListComments(env, req, subCommentsMatch[1], subCommentsMatch[2]);
      }
      if (req.method === "POST") {
        return handleCreateComment(env, req, subCommentsMatch[1], subCommentsMatch[2]);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }

    // /forms/admin/api/forms/{id}/submissions/{subId}
    const subDetailMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/submissions\/([^/]+)$/
    );
    if (subDetailMatch && subDetailMatch[1] && subDetailMatch[2]) {
      if (req.method === "GET") {
        return handleGetSubmission(env, req, subDetailMatch[1], subDetailMatch[2]);
      }
      if (req.method === "PATCH") {
        return handlePatchSubmission(env, req, subDetailMatch[1], subDetailMatch[2]);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }

    // GET /forms/admin/api/forms/{id}/versions
    const versionsMatch = url.pathname.match(
      /^\/forms\/admin\/api\/forms\/([^/]+)\/versions$/
    );
    if (versionsMatch && versionsMatch[1] && req.method === "GET") {
      return handleListVersions(env, req, versionsMatch[1]);
    }

    // Unmatched. An API path gets JSON; only a real page request gets the page.
    //
    // This used to return the form-render 404 for everything, so calling an
    // endpoint that did not exist yet -- a route mid-deploy, a typo, a client
    // ahead of the worker -- answered with "Form not found. This form is
    // unavailable." That sends the reader looking at forms, which is not where
    // the problem is, and it took a live debug to work out that a missing route
    // was impersonating a missing form.
    if (
      url.pathname.startsWith("/forms/api/") ||
      url.pathname.startsWith("/forms/internal/api/") ||
      url.pathname.startsWith("/forms/admin/api/")
    ) {
      return new Response(JSON.stringify({ error: "no_such_endpoint" }), {
        status: 404,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
      });
    }
    return notFoundPage();
  },

  // Scheduled-trigger dispatcher. Two crons today, keyed off the
  // `event.cron` literal that Cloudflare passes in:
  //
  //   "0 11 * * *"  — Brief 97 daily R2 orphan cleanup (11:00 UTC)
  //   "0 12 * * *"  — Brief 121 daily Pending Approvals digest (12:00 UTC)
  //   "* * * * *"   — Cloudflare Email Service drain for outbound_emails
  //                   (2026-10-28 pilot). MUST stay an explicit branch: the
  //                   fall-through below would otherwise run the daily R2
  //                   cleanup every minute.
  //
  // The [observability.logs] block from Brief 89 covers scheduled
  // invocations automatically (eventType: scheduled in CF dashboard).
  //
  // When CF passes an unrecognized cron expression (e.g., adding a new
  // trigger without updating this dispatcher), we fall back to the
  // cleanup pass so the worker doesn't silently no-op a scheduled run.
  async scheduled(
    event: ScheduledController,
    env: Env,
    ctx: ExecutionContext
  ): Promise<void> {
    if (event.cron === "* * * * *") {
      ctx.waitUntil(
        runCloudflareEmailDrain(env)
          .then((result) => {
            // Quiet when idle -- this fires 1,440 times a day.
            if (result.claimed > 0) console.log("[forms.email-queue.cloudflare] result", result);
          })
          .catch((err) => console.error("[forms.email-queue.cloudflare] drain failed", err))
      );
      // Site status (2026-11-15): closures past their estimate mail the RD + RM
      // once per estimate (claimed by compare-and-set, so ticks can't double up).
      ctx.waitUntil(
        runOverdueCheck(env)
          .then((r) => {
            if (r.sent > 0) console.log("[site-status.overdue] sent", r);
          })
          .catch((err) => console.error("[site-status.overdue] failed", err))
      );
      // Form digests (2026-11-14): checked every 5th minute. Each digest is
      // due from its Eastern send hour onward on its send day, and
      // form_digest_runs' unique (digest, period) row makes a send happen once.
      // Security health check (2026-12-07): minute 20 of every hour. Hourly
      // alert when something crosses a threshold; daily summary at 12:20 UTC.
      if (new Date(event.scheduledTime).getUTCMinutes() === 20) {
        ctx.waitUntil(
          runSecurityHealth(env, event.scheduledTime)
            .then((r) => console.log("[security-health] result", r))
            .catch((err) => console.error("[security-health] failed", err))
        );
      }
      if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 0) {
        ctx.waitUntil(
          runDueDigests(env)
            .then((r) => {
              if (r.sent.length > 0) console.log("[forms.digest.cron] sent", r);
            })
            .catch((err) => console.error("[forms.digest.cron] failed", err))
        );
      }
      return;
    }
    if (event.cron === "0 12 * * *") {
      ctx.waitUntil(
        runDailyApprovalDigest(env).then((result) => {
          console.log("[forms.approval-digest.cron] result", result);
        })
      );
      // P&L Questions: one email per site listing lines waiting on its reply
      // and lines answered since yesterday (src/pl-questions/emails.ts).
      ctx.waitUntil(
        runPlReplyDigest(env, event.scheduledTime)
          .then((r) => console.log("[pl-questions.digest.cron] result", r))
          .catch((err) => console.error("[pl-questions.digest.cron] failed", err))
      );
      // ...and one per RM / RD listing lines waiting on them (new, site
      // replied, or escalated), across all their sites.
      ctx.waitUntil(
        runPlReviewerDigest(env, event.scheduledTime)
          .then((r) => console.log("[pl-questions.reviewer-digest.cron] result", r))
          .catch((err) => console.error("[pl-questions.reviewer-digest.cron] failed", err))
      );
      return;
    }
    // Default: cleanup pass. Covers the existing "0 11 * * *" cron AND
    // any future cron that hasn't been wired into the dispatcher yet
    // (the cleanup pass is safe to run any time of day).
    ctx.waitUntil(
      runDailyCleanup(env).then((result) => {
        console.log("[forms.cleanup.cron] result", result);
      })
    );
    // P&L Questions: drafts untouched for 30 days. Logged and swallowed until
    // supabase/pl-questions-01.sql is applied (the function won't exist).
    ctx.waitUntil(
      purgeStaleDrafts(env)
        .then((n) => console.log("[pl-questions.purge.cron] deleted", n))
        .catch((err) => console.error("[pl-questions.purge.cron] failed", err))
    );
  }
});

/** GET /forms/resume/{token}: the form, with the saved draft put back. */
async function handleResumeDraft(env: Env, req: Request, url: URL, token: string): Promise<Response> {
  if (!DRAFT_TOKEN_RE.test(token)) return draftExpiredPage();
  const draft = await getDraftByToken(env, token);
  if (!draft) return draftExpiredPage();
  const form = await getFormById(env, draft.form_id);
  if (!form || !form.emailDrafts) return draftExpiredPage();
  return handleFormRender(env, req, url, "", {
    form,
    draft: {
      token,
      values: draft.values ?? {},
      emailMasked: maskEmail(draft.email),
      savedAt: draft.updated_at,
      pendingSubmissionId: draft.pending_submission_id
    }
  });
}

async function handleFormRender(
  env: Env,
  req: Request,
  url: URL,
  slug: string,
  resume?: {
    form: FormMeta;
    draft: {
      token: string;
      values: Record<string, unknown>;
      emailMasked: string;
      savedAt: string;
      pendingSubmissionId: string;
    };
  }
): Promise<Response> {
  const form = resume ? resume.form : await getFormBySlug(env, slug);
  if (!form) return notFoundPage();
  if (form.status !== "published") return notFoundPage();   // draft / archived 404 publicly
  if (!form.currentVersionId) return notFoundPage();         // never published

  // One authenticate() per render, only when something needs it: a restricted
  // internal form, or the impersonation cookie (for the "Viewing as" bar --
  // without it a super admin here has no sign they are impersonating).
  const cookies = req.headers.get("Cookie") ?? "";
  let authOutcome: Awaited<ReturnType<typeof authenticate>> | null = null;
  const getAuth = async () => (authOutcome ??= await authenticate(req, env));
  const banner = async () => {
    if (!cookies.includes(`${IMPERSONATE_COOKIE}=`)) return "";
    const a = await getAuth();
    return impersonationBannerHtml(a.status === "authenticated" ? a.session : null);
  };

  // Audience gate.
  if (form.audience === "internal") {
    if (!cookies.includes(`${ACCESS_TOKEN_COOKIE}=`)) {
      const next = encodeURIComponent(url.pathname + url.search);
      return Response.redirect(`${url.origin}/login?next=${next}`, 302);
    }
    // Who may fill it (forms.fill_audience). Unrestricted forms keep the
    // cookie-presence check above and defer validation to submit; restricted
    // ones need the real session now, or a site login would see the form
    // and only be refused after filling it in.
    const rule = await getFillRule(env, form.id);
    if (!rule) return fillUnavailablePage(503, await banner());
    if (rule.fillAudience.length > 0) {
      const auth = await getAuth();
      if (auth.status !== "authenticated") {
        const next = encodeURIComponent(url.pathname + url.search);
        return Response.redirect(`${url.origin}/login?next=${next}`, 302);
      }
      if (!canFillForm(rule, await resolveFillCaller(env, auth.session))) {
        return fillUnavailablePage(403, await banner());
      }
    }
  }
  // public: Turnstile widget rendered (verification at submit time, Brief 91).
  // link-only: slug acts as gate.

  const version = await getCurrentVersion(env, form.id, form.currentVersionId);
  if (!version) return notFoundPage();

  const hasLocationField = version.schema.fields.some((f) => f.type === "location");
  const locationOptions = hasLocationField
    ? await getLocationOptionsFromPricingSimple(env)
    : [];

  const pendingSubmissionId = resume?.draft.pendingSubmissionId ?? crypto.randomUUID();
  const includeTurnstile = form.audience === "public" && !!env.TURNSTILE_SITE_KEY;

  const bodyHtml = renderFormBody({
    form,
    version,
    locationOptions,
    pendingSubmissionId,
    turnstileSiteKey: includeTurnstile ? env.TURNSTILE_SITE_KEY : undefined,
    urlParams: url.searchParams,
    serverDraft: resume
      ? {
          token: resume.draft.token,
          values: resume.draft.values,
          emailMasked: resume.draft.emailMasked,
          savedAt: resume.draft.savedAt
        }
      : undefined
  });

  const html = renderShell({
    form,
    bodyHtml,
    turnstileSiteKey: includeTurnstile ? env.TURNSTILE_SITE_KEY : undefined,
    bannerHtml: await banner()
  });

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      // A resume URL carries the draft's key: never send it on as a referrer.
      "Referrer-Policy": resume ? "no-referrer" : "same-origin",
      ...(resume ? { "X-Robots-Tag": "noindex" } : {})
    }
  });
}

/** Refusal page for a restricted internal form. 403: not in its audience.
 *  503: the rule couldn't be read -- refused rather than shown, so a blip
 *  can't open a restricted form. */
function fillUnavailablePage(status: 403 | 503, bannerHtml = ""): Response {
  const msg =
    status === 403
      ? "This form isn't available to your account. If you think you should be able to fill it out, ask your manager."
      : "We couldn't check access to this form just now. Please try again in a minute.";
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Form unavailable — Splash</title></head><body style="font-family:sans-serif;margin:0;">${bannerHtml}<div style="padding:48px 16px;text-align:center;"><h1>Form unavailable</h1><p>${msg}</p><p><a href="/forms">Back to Forms</a></p></div></body></html>`,
    {
      status,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }
    }
  );
}

function notFoundPage(): Response {
  return new Response(
    `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Form not found — Splash</title></head><body style="font-family:sans-serif;padding:48px;text-align:center;"><h1>Form not found</h1><p>This form is unavailable.</p></body></html>`,
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}
