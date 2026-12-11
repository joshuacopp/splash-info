// Splash Sysadmin Worker.
//
// Super_admin-only mutations for user management. Read-paths (admin shell,
// user list, drawer detail) move to apps/web in Step 7 (server-fetched via
// @splash/db-supabase). This worker keeps the 5 mutation endpoints, plus a
// thin email-search read added in Brief 18 to back the apps/web UserPicker
// and a pricing_simple bulk-insert added in Brief 24 (Add Location).
//
// Owned routes (Step 7 — production):
//   POST  /sysadmin/api/grant-tool       — grant a tool to a user
//   POST  /sysadmin/api/revoke-tool      — revoke a tool from a user
//   POST  /sysadmin/api/set-role         — set / clear role on user_permissions.
//                                          Body: { user_id, role,
//                                          location_codes? } — array shape
//                                          mirrors the dc-role endpoint; the
//                                          legacy `location_code` scalar is
//                                          still accepted. location_admin
//                                          grants are ADDITIVE: the codes you
//                                          pass are added to what the user
//                                          already has. Only a role change
//                                          (location_admin <-> super_admin)
//                                          replaces the row set. Removal is a
//                                          separate endpoint — see
//                                          /sysadmin/api/remove-location.
//   POST  /sysadmin/api/users/{id}/access — Brief 173 unified access editor.
//                                          Takes DESIRED state and diffs it
//                                          against live DB state; absent
//                                          domain key = leave alone, empty
//                                          array = remove all. Covers all
//                                          four domains: tools, role +
//                                          locations, dc_role +
//                                          dc_locations, promo_role.
//   POST  /sysadmin/api/reset-password   — admin-triggered password reset
//                                          (FLIPS must_change_password = true
//                                          per Josh's password-set policy —
//                                          see @splash/auth/index.ts)
//   GET   /sysadmin/api/users/{id}/mfa-factors — factor status for the Reset
//                                          MFA card (enrolled/none). Read-only.
//   POST  /sysadmin/api/reset-mfa        — lost-device recovery: deletes ALL
//                                          of a user's MFA factors so the
//                                          enrollment countdown re-catches them
//                                          on next login. super_admin only.
//   POST  /sysadmin/api/create-user      — invite + initial permissions row
//                                          (must_change_password defaults TRUE
//                                          on the new user_permissions row —
//                                          policy default in
//                                          createUserPermissionsRow)
//   POST  /sysadmin/api/pricing-simple/create-location
//                                        — Brief 24. Insert N pricing_simple
//                                          rows (one per package) for a brand-
//                                          new location. Atomic via Supabase
//                                          REST array POST (all rows or none).
//                                          Hardcodes pricing = 'full'.
//                                          Brief 29: also INSERTs a single
//                                          row into `locations` first (so the
//                                          locations editor / triggers can
//                                          find the new location) and accepts
//                                          a new `address` field that lands
//                                          in locations.location +
//                                          pricing_simple.address. Best-
//                                          effort rollback DELETE of the
//                                          locations row on pricing_simple
//                                          insert failure.
//   PATCH /sysadmin/api/pricing-simple/package
//                                        — Brief 26. Update one pricing_simple
//                                          row by composite PK
//                                          (location_code, pkg). Editable
//                                          fields only — denormalized columns
//                                          (am_email/site/etc.) are rejected
//                                          400 because the locations->
//                                          pricing_simple sync trigger would
//                                          revert any direct edit.
//   PATCH /sysadmin/api/locations        — Brief 27. Update one locations row
//                                          (selected by `id` or `site_number`).
//                                          Editable fields are the denormalized
//                                          ones (am_email/rm_email/site_email/
//                                          area_manager/regional_manager/
//                                          location/hrt_email/rm_group/site).
//                                          Two DB triggers cascade outward:
//                                          locations->pricing_simple sync, and
//                                          pricing_simple->user_permissions.
//                                          Editing locations is the ONLY
//                                          supported way to change these
//                                          fields anywhere in the system.
//   GET   /sysadmin/api/users?q=...      — email-substring search backing
//                                          the UserPicker typeahead (Brief 18).
//                                          Empty q -> []. Limit 20.
//   GET   /sysadmin/api/pricing-simple/search?q=...
//                                        — Brief 26. ilike substring match
//                                          across location_code,
//                                          location_pretty, site. Returns up
//                                          to 50 rows. Empty q -> [].
//   GET   /sysadmin/api/pricing-simple/regions[?role=&name=]
//                                        — Grant-by-region. No params returns
//                                          the RD/RM roster with site counts;
//                                          role+name returns that region's
//                                          locations in typeahead row shape.
//   GET   /sysadmin/api/pricing-simple/locations?q=...
//                                        — Brief 39. Distinct (location_code,
//                                          location_pretty, site) tuples for
//                                          the Set Role location-picker. ilike
//                                          substring match on the same three
//                                          fields as /pricing-simple/search,
//                                          but deduped to one row per
//                                          location_code. Returns up to 50
//                                          distinct entries. Empty q -> [].
//   GET   /sysadmin/api/locations/search?q=...
//                                        — Brief 27. ilike substring match
//                                          across site, location, area_manager,
//                                          regional_manager (plus site_number
//                                          .eq when q is numeric). Up to 50
//                                          rows. Empty q -> [].
//   POST  /sysadmin/api/users/{userId}/dc-role
//                                        — Brief 61. Set/clear a user's
//                                          dc_role + dc_locations atomically.
//                                          Body: { role, location_codes? }.
//                                          super_admin gate. Writes both
//                                          damage_claim_user_roles and
//                                          damage_claim_user_locations; for
//                                          super_admin/admin the locations
//                                          write is skipped (those roles
//                                          bypass scoping). Audit action
//                                          set_dc_role; target_type
//                                          damage_claim_user_roles.
//   POST  /sysadmin/api/users/{userId}/promo-role
//                                        — Brief 159. Set/clear a user's
//                                          promo_role atomically. Body:
//                                          { role }. super_admin gate.
//                                          Writes promo_user_roles (single-
//                                          scalar table — no companion
//                                          locations table). Audit action
//                                          set_promo_role; target_type
//                                          promo_user_roles.
//   GET   /sysadmin/api/audit-log        — Brief 30. Filtered read of
//                                          sysadmin_audit_log. Filters: actor
//                                          (ilike substring), action (exact;
//                                          allowed list), table (exact;
//                                          allowed target_type list), user_id
//                                          (UUID — pins target_type to
//                                          user-related rows), location_code
//                                          (pins target_type to
//                                          pricing_simple/locations and
//                                          matches target_id eq or `code/%`),
//                                          since/until (ISO-8601), limit
//                                          (default 50, max 200), offset.
//                                          Response: { rows, total_estimate,
//                                          next_offset }.
//
// AUTH GATE POSITION:
//   ALL endpoints — single authenticate() + super_admin check at the top
//   of fetch(), then dispatch on path/method. Performance-worker uses a
//   tool-grant variant (checkToolAccess); this worker is super_admin-only
//   so the gate is straight isSuperAdmin without any user_tool_access read.
//
// AUDIT LOG: every successful mutation writes a sysadmin_audit_log row via
// logSysadminAudit (best-effort — failures are logged + swallowed; mutation
// must not be reported as failed because audit failed).

import {
  adminCreateUser,
  adminGetUser,
  adminListFactors,
  adminResetMfa,
  adminResetPassword,
  authenticate,
  isValidPassword,
  PASSWORD_POLICY_MESSAGE
} from "@splash/auth";
import {
  clearRole,
  createServiceClient,
  createUserPermissionsRow,
  grantTool,
  logSysadminAudit,
  revokeTool,
  searchUsersByEmail,
  setDcRole,
  setPromoRole,
  setRole,
  type DcRole,
  type PromoRole,
  type SupabaseEnv
} from "@splash/db-supabase";
import { isOriginAllowed, json, jsonError, secureHandler } from "@splash/http";
import type { ToolName, UserRole } from "@splash/types/auth";
import { handleImpersonation, IMPERSONATION_PATH_RE } from "./impersonation";

type Env = SupabaseEnv;

// Keep in sync with VALID_TOOLS in packages/types/src/auth.ts and the DB's
// user_tool_access_tool_check constraint. inventory_view/inventory_admin are
// the read-only and admin tiers of the chemical-inventory grant.
const VALID_TOOLS: ReadonlySet<ToolName> = new Set([
  "pricing",
  "claims",
  "pertrack",
  "form_submissions",
  "schedule",
  "inventory_view",
  "inventory",
  "inventory_admin",
  // IT Issue Tracker beta gate (2026-11-04). Super admins have it implicitly.
  "it_issues",
  // IT support in the tracker (2026-11-05): every site, actions count as IT's.
  "it_issues_it",
  // Supply Orders (2026-11-13): Kleen-Rite ordering.
  "supply_orders",
  // Price Match (2026-11-14): NCS price-match request emails.
  "price_match",
  // P&L Questions (2026-12-11): review questions for every site.
  "pl_questions"
]);
const VALID_ROLES: ReadonlySet<UserRole> = new Set(["super_admin", "location_admin"]);
const VALID_DC_ROLES: ReadonlySet<DcRole> = new Set(["gm", "rm", "admin", "super_admin"]);
const VALID_PROMO_ROLES: ReadonlySet<PromoRole> = new Set([
  "super_admin",
  "it",
  "marketing",
  "ops"
]);

const DC_ROLE_MAX_LOCATIONS = 50;
// Same ceiling as DC_ROLE_MAX_LOCATIONS, for set-role's location_codes array.
// Separate constant because the two endpoints write different tables and may
// diverge; nothing about the limit is shared beyond the current value.
const SET_ROLE_MAX_LOCATIONS = 50;
const DC_ROLE_PATH_RE = /^\/sysadmin\/api\/users\/([^/]+)\/dc-role$/;
// Brief 159 — second dynamic-path endpoint, sibling to DC_ROLE_PATH_RE.
const PROMO_ROLE_PATH_RE = /^\/sysadmin\/api\/users\/([^/]+)\/promo-role$/;
// Permissions viewer — dynamic GET /sysadmin/api/users/{userId}/permissions.
// Backs apps/web's PermissionsViewer card (friendly read of auth_unified for
// one user). Sibling to DC_ROLE_PATH_RE / PROMO_ROLE_PATH_RE but GET, not POST.
const USER_PERMS_PATH_RE = /^\/sysadmin\/api\/users\/([^/]+)\/permissions$/;
// MFA reset (lost-device recovery) — dynamic GET for factor status, backing
// the sysadmin "Reset MFA" card's enrolled/none line. Sibling to
// USER_PERMS_PATH_RE (GET, read-only). The destructive reset itself is a
// static POST /sysadmin/api/reset-mfa (OWNED_POST_PATHS), mirroring
// reset-password.
const MFA_FACTORS_PATH_RE = /^\/sysadmin\/api\/users\/([^/]+)\/mfa-factors$/;
// Brief 173 — unified access editor. POST /sysadmin/api/users/{userId}/access
// takes DESIRED state, not a delta: the handler reads the user's current
// access and computes adds/removes itself. Every domain key is optional and
// an ABSENT key means "leave that domain alone" (distinct from an empty
// array, which means "remove everything in that domain"). Phase 1 ships the
// `tools` key only; pricing role/locations, DC role/locations and promo role
// land in phase 2 behind the same endpoint.
const USER_ACCESS_PATH_RE = /^\/sysadmin\/api\/users\/([^/]+)\/access$/;

const OWNED_POST_PATHS = new Set([
  "/sysadmin/api/grant-tool",
  "/sysadmin/api/revoke-tool",
  "/sysadmin/api/set-role",
  "/sysadmin/api/reset-password",
  // Lost-device recovery — deletes all of a user's MFA factors. super_admin
  // gate (top of fetch) covers it, same as every other path here.
  "/sysadmin/api/reset-mfa",
  "/sysadmin/api/create-user",
  "/sysadmin/api/pricing-simple/create-location",
  // Permissions viewer inline action — delete one user_permissions location row.
  "/sysadmin/api/remove-location"
]);

const OWNED_PATCH_PATHS = new Set([
  "/sysadmin/api/pricing-simple/package",
  "/sysadmin/api/pricing-simple/packages-bulk",
  "/sysadmin/api/locations",
  // Personnel placements (PLAN_FORMS_PERSONNEL.md phase 1).
  "/sysadmin/api/personnel"
]);

const OWNED_GET_PATHS = new Set([
  "/sysadmin/api/users",
  "/sysadmin/api/pricing-simple/search",
  "/sysadmin/api/pricing-simple/locations",
  "/sysadmin/api/pricing-simple/regions",
  "/sysadmin/api/locations/search",
  "/sysadmin/api/personnel/search",
  "/sysadmin/api/audit-log",
  // Tags any form currently carries -- what there is to grant. Sourced from
  // the forms themselves, so tagging a form is the only step needed to make a
  // new tag appear in the console.
  "/sysadmin/api/form-access-tags"
]);

export default secureHandler({
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const method = request.method;

    // Impersonation start / mode / stop. AHEAD of the single gate below on
    // purpose: that gate answers as the impersonated TARGET (never a
    // super_admin), so it would 403 "stop" and strand the operator. These
    // authenticate with ownIdentity themselves -- see ./impersonation.ts.
    const impersonationMatch = IMPERSONATION_PATH_RE.exec(path);
    if (impersonationMatch) {
      try {
        return await handleImpersonation(
          request,
          env,
          impersonationMatch[1] as "start" | "mode" | "stop"
        );
      } catch (err) {
        console.error("sysadmin impersonation failed:", path, err);
        return jsonError(500, "Internal error");
      }
    }

    const isOwnedPost = OWNED_POST_PATHS.has(path);
    const isOwnedPatch = OWNED_PATCH_PATHS.has(path);
    const isOwnedGet = OWNED_GET_PATHS.has(path);
    // Brief 61 — dynamic POST /sysadmin/api/users/{userId}/dc-role.
    const dcRolePathMatch = DC_ROLE_PATH_RE.exec(path);
    const isOwnedDcRolePost = dcRolePathMatch !== null;
    // Brief 159 — dynamic POST /sysadmin/api/users/{userId}/promo-role.
    const promoRolePathMatch = PROMO_ROLE_PATH_RE.exec(path);
    const isOwnedPromoRolePost = promoRolePathMatch !== null;
    // Brief 173 — dynamic POST /sysadmin/api/users/{userId}/access.
    const accessPathMatch = USER_ACCESS_PATH_RE.exec(path);
    const isOwnedAccessPost = accessPathMatch !== null;
    // Permissions viewer — dynamic GET /sysadmin/api/users/{userId}/permissions.
    const userPermsPathMatch = USER_PERMS_PATH_RE.exec(path);
    const isOwnedUserPermsGet = userPermsPathMatch !== null;
    // MFA factor status — dynamic GET /sysadmin/api/users/{userId}/mfa-factors.
    const mfaFactorsPathMatch = MFA_FACTORS_PATH_RE.exec(path);
    const isOwnedMfaFactorsGet = mfaFactorsPathMatch !== null;
    if (
      !isOwnedPost &&
      !isOwnedPatch &&
      !isOwnedGet &&
      !isOwnedDcRolePost &&
      !isOwnedPromoRolePost &&
      !isOwnedAccessPost &&
      !isOwnedUserPermsGet &&
      !isOwnedMfaFactorsGet
    ) {
      return new Response("Not found", { status: 404 });
    }

    if (
      (isOwnedPost || isOwnedDcRolePost || isOwnedPromoRolePost || isOwnedAccessPost) &&
      method !== "POST"
    ) {
      return jsonError(405, "POST required");
    }
    if (isOwnedPatch && method !== "PATCH") {
      return jsonError(405, "PATCH required");
    }
    if ((isOwnedGet || isOwnedUserPermsGet || isOwnedMfaFactorsGet) && method !== "GET") {
      return jsonError(405, "GET required");
    }

    // CSRF defense-in-depth — state-changing endpoints only (POST + PATCH).
    // Per Brief 11b's sweep, GET endpoints don't carry the gate (browsers
    // omit Origin on same-origin GETs and the read is not state-changing).
    if ((method === "POST" || method === "PATCH") && !isOriginAllowed(request)) {
      return jsonError(403, "bad origin");
    }

    // Single auth gate before any handler logic.
    const auth = await authenticate(request, env);
    if (auth.status !== "authenticated") return jsonError(401, "unauthorized");
    if (auth.session.role !== "super_admin") return jsonError(403, "forbidden");
    const actor = { id: auth.session.userId, email: auth.session.email };

    try {
      if (isOwnedGet) {
        if (path === "/sysadmin/api/users") {
          return await handleSearchUsers(env, url);
        }
        if (path === "/sysadmin/api/pricing-simple/search") {
          return await handleSearchPricingSimple(env, url);
        }
        if (path === "/sysadmin/api/pricing-simple/locations") {
          return await handleSearchPricingSimpleLocations(env, url);
        }
        if (path === "/sysadmin/api/pricing-simple/regions") {
          return await handleRegions(env, url);
        }
        if (path === "/sysadmin/api/locations/search") {
          return await handleSearchLocations(env, url);
        }
        if (path === "/sysadmin/api/audit-log") {
          return await handleSearchAuditLog(env, url);
        }
        if (path === "/sysadmin/api/personnel/search") {
          return await handleSearchPersonnel(env, url);
        }
        if (path === "/sysadmin/api/form-access-tags") {
          // Fail-soft: an empty list renders as "no tags yet", which is the
          // honest state before any form is tagged. Failing the whole request
          // would break the Create user card over an optional field.
          try {
            return json({ tags: await fetchGrantableFormAccessTags(env) });
          } catch (err) {
            console.error("[sysadmin] form access tag list failed", err);
            return json({ tags: [] });
          }
        }
      }

      // Permissions viewer read — dynamic GET, no body. Handled before the
      // JSON body parse below (GET carries none).
      if (isOwnedUserPermsGet && userPermsPathMatch) {
        const userId = decodeURIComponent(userPermsPathMatch[1] ?? "");
        return await handleGetUserPermissions(env, userId);
      }

      // MFA factor status read — dynamic GET, no body. Same pre-parse slot as
      // the permissions viewer above.
      if (isOwnedMfaFactorsGet && mfaFactorsPathMatch) {
        const userId = decodeURIComponent(mfaFactorsPathMatch[1] ?? "");
        return await handleGetMfaFactors(env, userId);
      }

      let body: Record<string, unknown>;
      try {
        body = (await request.json()) as Record<string, unknown>;
      } catch {
        return jsonError(400, "Invalid JSON");
      }

      if (isOwnedDcRolePost && dcRolePathMatch) {
        const userId = decodeURIComponent(dcRolePathMatch[1] ?? "");
        return await handleSetDcRole(env, userId, body, actor);
      }

      if (isOwnedPromoRolePost && promoRolePathMatch) {
        const userId = decodeURIComponent(promoRolePathMatch[1] ?? "");
        return await handleSetPromoRole(env, userId, body, actor);
      }

      if (isOwnedAccessPost && accessPathMatch) {
        const userId = decodeURIComponent(accessPathMatch[1] ?? "");
        return await handleSetUserAccess(env, userId, body, actor);
      }

      switch (path) {
        case "/sysadmin/api/grant-tool":
          return await handleGrantTool(env, body, actor);
        case "/sysadmin/api/revoke-tool":
          return await handleRevokeTool(env, body, actor);
        case "/sysadmin/api/set-role":
          return await handleSetRole(env, body, actor);
        case "/sysadmin/api/reset-password":
          return await handleResetPassword(env, body, actor);
        case "/sysadmin/api/reset-mfa":
          return await handleResetMfa(env, body, actor);
        case "/sysadmin/api/create-user":
          return await handleCreateUser(env, body, actor);
        case "/sysadmin/api/pricing-simple/create-location":
          return await handleCreateLocation(env, body, actor);
        case "/sysadmin/api/remove-location":
          return await handleRemoveLocation(env, body, actor);
        case "/sysadmin/api/pricing-simple/package":
          return await handleUpdatePackage(env, body, actor);
        case "/sysadmin/api/pricing-simple/packages-bulk":
          return await handleUpdatePackagesBulk(env, body, actor);
        case "/sysadmin/api/locations":
          return await handleUpdateLocation(env, body, actor);
        case "/sysadmin/api/personnel":
          return await handleUpdatePlacement(env, body, actor);
      }
    } catch (err) {
      console.error("sysadmin handler failed:", path, err);
      return jsonError(500, err instanceof Error ? err.message : "Internal error");
    }

    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>);

/* ============================================================
 * Handlers
 * ============================================================ */

async function handleGrantTool(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  const tool = stringOrNull(body.tool);
  if (!userId || !tool) return jsonError(400, "user_id and tool required");
  if (!VALID_TOOLS.has(tool as ToolName)) return jsonError(400, `Invalid tool: ${tool}`);

  const sb = createServiceClient(env);
  const result = await grantTool(sb, {
    userId,
    tool: tool as ToolName,
    grantedBy: actor.id,
    notes: "Granted via Splash Admin"
  });

  // Brief 20: distinguish state-change from no-op so the UI can render a
  // distinct message ("Granted X" vs. "Already had X (no change)") and the
  // audit log shows attempted-but-no-op cases for super_admin review.
  if (result.was_new) {
    await logSysadminAudit(sb, {
      actor,
      action: "grant_tool",
      target_type: "user_tool_access",
      target_id: `${userId}|${tool}`,
      before: null,
      after: { user_id: userId, tool, granted_by: actor.id }
    });
  } else {
    await logSysadminAudit(sb, {
      actor,
      action: "grant_tool_noop",
      target_type: "user_tool_access",
      target_id: `${userId}|${tool}`,
      before: { user_id: userId, tool },
      after: { user_id: userId, tool },
      notes: "Grant attempted; tool was already granted (no change)"
    });
  }
  return json({ ok: true, changed: result.was_new });
}

async function handleRevokeTool(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  const tool = stringOrNull(body.tool);
  if (!userId || !tool) return jsonError(400, "user_id and tool required");
  if (!VALID_TOOLS.has(tool as ToolName)) return jsonError(400, `Invalid tool: ${tool}`);

  const sb = createServiceClient(env);
  const result = await revokeTool(sb, { userId, tool: tool as ToolName });

  // Brief 20: see comment on handleGrantTool. Symmetric no-op handling.
  if (result.was_present) {
    await logSysadminAudit(sb, {
      actor,
      action: "revoke_tool",
      target_type: "user_tool_access",
      target_id: `${userId}|${tool}`,
      before: result.before,
      after: null
    });
  } else {
    await logSysadminAudit(sb, {
      actor,
      action: "revoke_tool_noop",
      target_type: "user_tool_access",
      target_id: `${userId}|${tool}`,
      before: null,
      after: null,
      notes: "Revoke attempted; tool was not granted (no change)"
    });
  }
  return json({ ok: true, changed: result.was_present });
}

async function handleSetRole(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  const role = stringOrNull(body.role);
  if (!userId) return jsonError(400, "user_id required");
  if (role && !VALID_ROLES.has(role as UserRole)) {
    return jsonError(400, `Invalid role: ${role}`);
  }

  // Locations arrive as `location_codes: string[]` (mirrors the dc-role
  // endpoint). The pre-array `location_code: string` scalar is still
  // accepted so any caller predating the multi-select keeps working.
  const scalarCode = stringOrNull(body.location_code);
  const rawCodes: unknown[] = Array.isArray(body.location_codes)
    ? body.location_codes
    : scalarCode !== null
      ? [scalarCode]
      : [];

  const locationCodes: string[] = [];
  if (rawCodes.length > SET_ROLE_MAX_LOCATIONS) {
    return jsonError(
      400,
      `location_codes may contain at most ${SET_ROLE_MAX_LOCATIONS} entries`
    );
  }
  for (const entry of rawCodes) {
    if (typeof entry !== "string") {
      return jsonError(400, "location_codes entries must be strings");
    }
    const trimmed = entry.trim();
    if (!LOCATION_CODE_RE.test(trimmed)) {
      return jsonError(400, `Invalid location_code: ${entry}`);
    }
    locationCodes.push(trimmed);
  }

  // Brief 18 guard — flagged in Brief 7 outcome. Without this check
  // location_admin rows could be inserted with location_code = NULL,
  // producing a functionally-misconfigured permissions row.
  if (role === "location_admin" && locationCodes.length === 0) {
    return jsonError(400, "location_codes is required when role is location_admin");
  }

  const sb = createServiceClient(env);

  if (!role) {
    // Clear all roles.
    const before = await clearRole(sb, userId);
    await logSysadminAudit(sb, {
      actor,
      action: "clear_role",
      target_type: "user_permissions",
      target_id: userId,
      before,
      after: null
    });
    return json({ ok: true, cleared: true });
  }

  // Resolve email — user_permissions.email is NOT NULL.
  const userObj = await adminGetUser(env, userId);
  if (!userObj.email) return jsonError(400, "User has no email on file");

  // setRole is additive for location_admin -> location_admin grants: it adds
  // a row per new location and leaves the existing ones alone, replacing only
  // on a role transition. It returns both snapshots so the audit log can
  // record a real before-state instead of null.
  const { before, after } = await setRole(sb, {
    userId,
    email: userObj.email,
    role: role as UserRole,
    locationCodes
  });
  await logSysadminAudit(sb, {
    actor,
    action: role === "super_admin" ? "set_role_super_admin" : "set_role_location_admin",
    target_type: "user_permissions",
    target_id: userId,
    before,
    after
  });
  return json({ ok: true, after });
}

/**
 * Brief 61 — POST /sysadmin/api/users/{userId}/dc-role.
 *
 * Sets / clears a user's dc_role + dc_locations atomically. The user's
 * email is resolved from the auth admin API and passed to the setDcRole
 * helper for audit-log purposes only — `damage_claim_user_roles` is
 * `(user_id, dc_role)` and the `email` column does not exist on it
 * (see Brief 64). The setDcRole helper writes both
 * damage_claim_user_roles and damage_claim_user_locations and returns
 * before/after snapshots for the audit log.
 *
 * For role === "super_admin" | "admin" | null, location_codes is ignored.
 * For role === "gm" | "rm", location_codes is required and each entry
 * must match LOCATION_CODE_RE; max DC_ROLE_MAX_LOCATIONS entries.
 */
async function handleSetDcRole(
  env: Env,
  userId: string,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  if (!UUID_RE.test(userId)) {
    return jsonError(400, "Invalid user_id in path");
  }

  const roleRaw = body.role;
  if (roleRaw !== null && typeof roleRaw !== "string") {
    return jsonError(400, "role must be a string or null");
  }
  let role: DcRole | null;
  if (roleRaw === null) {
    role = null;
  } else if (VALID_DC_ROLES.has(roleRaw as DcRole)) {
    role = roleRaw as DcRole;
  } else {
    return jsonError(400, `Invalid role: ${roleRaw}`);
  }

  // location_codes is required for gm/rm; ignored otherwise.
  let locationCodes: string[] = [];
  if (role === "gm" || role === "rm") {
    const raw = body.location_codes;
    if (!Array.isArray(raw) || raw.length === 0) {
      return jsonError(
        400,
        "location_codes is required and must be a non-empty array for role gm/rm"
      );
    }
    if (raw.length > DC_ROLE_MAX_LOCATIONS) {
      return jsonError(
        400,
        `location_codes may contain at most ${DC_ROLE_MAX_LOCATIONS} entries`
      );
    }
    const codes: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== "string") {
        return jsonError(400, "location_codes entries must be strings");
      }
      const trimmed = entry.trim();
      if (!LOCATION_CODE_RE.test(trimmed)) {
        return jsonError(400, `Invalid location_code: ${entry}`);
      }
      codes.push(trimmed);
    }
    locationCodes = codes;
  }

  // Resolve email for the audit-log path. The setDcRole helper accepts
  // it on its signature but does NOT write it to damage_claim_user_roles
  // (the column does not exist on that table — see Brief 64).
  const userObj = await adminGetUser(env, userId);
  if (!userObj.email) return jsonError(400, "User has no email on file");

  const sb = createServiceClient(env);
  const { before, after } = await setDcRole(sb, {
    userId,
    email: userObj.email,
    role,
    locationCodes
  });

  await logSysadminAudit(sb, {
    actor,
    action: "set_dc_role",
    target_type: "damage_claim_user_roles",
    target_id: userId,
    before,
    after
  });

  return json({
    ok: true,
    user_id: userId,
    role: after.role,
    location_codes: after.location_codes
  });
}

/**
 * Brief 159 — POST /sysadmin/api/users/{userId}/promo-role.
 *
 * Sets / clears a user's promo_role. promo_user_roles is a single-scalar
 * table — no companion locations table (promo_role is feature-level, not
 * per-location). Setting role=null deletes the row, revoking all
 * /admin/promotions access.
 *
 * super_admin-only; the gate is at the top of fetch(). Audit action
 * `set_promo_role`; target_type `promo_user_roles`.
 *
 * Cookie refresh: the new promo_role does NOT surface on the user's
 * Session.promoRole until they sign out and back in. Same constraint as
 * Set DC Role and Set Role — the session is sourced from the
 * access-token cookie set at login.
 */
async function handleSetPromoRole(
  env: Env,
  userId: string,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  if (!UUID_RE.test(userId)) {
    return jsonError(400, "Invalid user_id in path");
  }

  const roleRaw = body.role;
  if (roleRaw !== null && typeof roleRaw !== "string") {
    return jsonError(400, "role must be a string or null");
  }
  let role: PromoRole | null;
  if (roleRaw === null) {
    role = null;
  } else if (VALID_PROMO_ROLES.has(roleRaw as PromoRole)) {
    role = roleRaw as PromoRole;
  } else {
    return jsonError(400, `Invalid role: ${roleRaw}`);
  }

  // Defense in depth — confirm the user exists before writing. Mirrors
  // handleSetDcRole's adminGetUser call (which doubles as the audit-log
  // email source for that handler; we don't need the email here because
  // promo_user_roles doesn't carry an email column).
  const userObj = await adminGetUser(env, userId);
  if (!userObj.email) return jsonError(400, "User has no email on file");

  const sb = createServiceClient(env);
  const { before, after } = await setPromoRole(sb, {
    userId,
    role,
    createdBy: actor.id
  });

  await logSysadminAudit(sb, {
    actor,
    action: "set_promo_role",
    target_type: "promo_user_roles",
    target_id: userId,
    before,
    after
  });

  return json({
    ok: true,
    user_id: userId,
    role: after.role
  });
}

async function handleResetPassword(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  const newPassword = stringOrNull(body.new_password);
  if (!userId || !newPassword) return jsonError(400, "user_id and new_password required");
  if (!isValidPassword(newPassword)) return jsonError(400, PASSWORD_POLICY_MESSAGE);

  // adminResetPassword sets must_change_password = true FIRST, then sets the
  // password — see ordering rationale in @splash/auth/admin.ts. This is the
  // only sanctioned admin-side password mutation; do NOT call the legacy
  // raw "PUT /auth/v1/admin/users/{id}" path here.
  await adminResetPassword(env, userId, newPassword);

  const sb = createServiceClient(env);
  await logSysadminAudit(sb, {
    actor,
    action: "reset_password",
    target_type: "auth.users",
    target_id: userId,
    before: null,
    after: null,
    notes: "Password reset by super_admin (must_change_password set to true)"
  });
  return json({ ok: true });
}

/**
 * Read a user's MFA factors (service_role). Backs the "Reset MFA" card's
 * enrolled/none status line — no mutation, so no audit entry (a read, like
 * handleGetUserPermissions). Returns the enrolled state plus the raw factor
 * list so the UI can show how many will be cleared.
 */
/* ============================================================
 * POST /sysadmin/api/users/{userId}/access   (Brief 173)
 *
 * The unified access editor's single write surface. Body carries DESIRED
 * state, not a delta:
 *
 *   {
 *     tools?: ToolName[],
 *     role?: UserRole | null,       locations?:    string[],
 *     dc_role?: DcRole | null,      dc_locations?: string[],
 *     promo_role?: PromoRole | null,
 *     expect?: { ...any of the above... }
 *   }
 *
 * Key semantics — an ABSENT domain key means "don't touch that domain"; an
 * empty array means "remove everything in that domain". A domain is claimed
 * by its ROLE key: `locations` is only read when `role` is present, and
 * `dc_locations` only when `dc_role` is present. That keeps a partial submit
 * (phase 1's tools-only card, phase 3's presets) from silently clearing a
 * domain the form wasn't showing.
 *
 * Per-domain write strategy, which is the asymmetry this endpoint exists to
 * hide: setDcRole and setPromoRole already reconcile — they wipe and
 * re-insert on every call, so this handler just forwards desired state and
 * skips the call entirely when nothing differs (they'd otherwise churn rows
 * and write a no-change audit row). Pricing is the odd one out: setRole is
 * additive by design, so removals are computed here and issued as
 * per-location deletes.
 *
 * Why the handler diffs instead of the caller: set-role deliberately has no
 * replace path (adding one location to a seven-site admin must not leave them
 * with one), so a reconciling UI has to compute removals somewhere. Doing it
 * here means the diff is taken against live DB state at write time rather
 * than against whatever the operator's tab loaded minutes ago.
 *
 * Adds run before removes. Matters once phase 2 writes user_permissions:
 * create-user derives must_change_password from an empty pre-write row set,
 * so removing first could momentarily empty a user's rows and flip a
 * mid-reset user's flag. Order is fixed here for every domain so the rule
 * doesn't have to be re-derived per domain later.
 *
 * Optimistic concurrency: `expect` is an optional snapshot of what the
 * operator's form was rendered from. Any domain present in `expect` is
 * compared (as a set) against live state before any write; a mismatch is a
 * 409 carrying the current state, and NOTHING is written. This is what
 * catches the pricing_simple -> user_permissions email trigger firing
 * between page load and submit.
 *
 * Audit: one row per actually-changed domain (per changed tool and per removed
 * location, since those are per-row operations), reusing the existing action
 * names — grant_tool, revoke_tool, set_role_*, clear_role, remove_location,
 * set_dc_role, set_promo_role — so ALLOWED_AUDIT_ACTIONS and the audit-log
 * filters need no edit. Unlike the single-purpose cards this does NOT write
 * *_noop rows: a desired-state submit necessarily re-sends everything the
 * user already has, and logging that as an attempted grant would bury the
 * real changes.
 *
 * NOT atomic. Supabase JS exposes no transactions, so a mid-flight failure
 * leaves earlier writes applied — the same trade setDcRole and setRole
 * already make internally. Everything that can be validated is validated
 * before the first write for exactly this reason.
 *
 * super_admin gate + isOriginAllowed both enforced at the top of fetch().
 * ============================================================ */

async function handleSetUserAccess(
  env: Env,
  userId: string,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  if (!userId) return jsonError(400, "user_id required");

  const supplied = (key: string) => Object.prototype.hasOwnProperty.call(body, key);
  const wantsTools = supplied("tools");
  const wantsPricing = supplied("role");
  const wantsDc = supplied("dc_role");
  const wantsPromo = supplied("promo_role");
  const wantsFormAccess = supplied("form_access_tags");
  if (!wantsTools && !wantsPricing && !wantsDc && !wantsPromo && !wantsFormAccess) {
    return jsonError(400, "no access domain supplied");
  }

  /* ---- desired form access tags ---- */
  let desiredFormTags: string[] = [];
  if (wantsFormAccess) {
    if (!Array.isArray(body.form_access_tags)) {
      return jsonError(400, "form_access_tags must be an array");
    }
    if (body.form_access_tags.length > MAX_FORM_ACCESS_TAGS) {
      return jsonError(400, "too many form_access_tags");
    }
    const seen = new Set<string>();
    for (const raw of body.form_access_tags) {
      if (typeof raw !== "string" || !FORM_ACCESS_TAG_RE.test(raw)) {
        return jsonError(400, `Invalid form access tag: ${String(raw)}`);
      }
      seen.add(raw);
    }
    // NOT validated against the grantable list on purpose: a grant for a tag
    // no form carries yet is inert and starts working when a form is tagged.
    // Rejecting it would make ordering matter (grant before tag vs tag before
    // grant) for no safety benefit -- an unmatched tag grants nothing.
    desiredFormTags = [...seen].sort();
  }

  /* ---- desired tools ---- */
  let desiredTools: ToolName[] = [];
  if (wantsTools) {
    if (!Array.isArray(body.tools)) return jsonError(400, "tools must be an array");
    const parsed = parseToolList(body.tools);
    if (parsed === null) return jsonError(400, "tools contains an unknown tool");
    desiredTools = parsed;
  }

  /* ---- desired pricing role + locations ---- */
  let desiredRole: UserRole | null = null;
  let desiredLocations: string[] = [];
  if (wantsPricing) {
    const raw = body.role;
    if (raw !== null) {
      if (typeof raw !== "string" || !VALID_ROLES.has(raw as UserRole)) {
        return jsonError(400, `Invalid role: ${String(raw)}`);
      }
      desiredRole = raw as UserRole;
    }
    const locs = parseLocationCodes(body.locations, SET_ROLE_MAX_LOCATIONS);
    if (typeof locs === "string") return jsonError(400, locs);
    desiredLocations = locs;
    // Decision (Josh, 2026-08-18): clearing the last location off a
    // location_admin is a mis-click, not a request to strip the role. Block
    // it and make the operator say "no role" out loud. setRole would throw on
    // the empty array anyway; this turns a 500-shaped failure into guidance.
    if (desiredRole === "location_admin" && desiredLocations.length === 0) {
      return jsonError(
        400,
        "A location_admin needs at least one location. To take all of their access away, set the role to none instead."
      );
    }
    // super_admin rows carry location_code = NULL, so any locations sent
    // alongside it are meaningless. Drop them rather than 400 — the UI hides
    // the picker on super_admin and the stale array is its leftovers.
    if (desiredRole === "super_admin") desiredLocations = [];
  }

  /* ---- desired DC role + locations ---- */
  let desiredDcRole: DcRole | null = null;
  let desiredDcLocations: string[] = [];
  if (wantsDc) {
    const raw = body.dc_role;
    if (raw !== null) {
      if (typeof raw !== "string" || !VALID_DC_ROLES.has(raw as DcRole)) {
        return jsonError(400, `Invalid dc_role: ${String(raw)}`);
      }
      desiredDcRole = raw as DcRole;
    }
    const locs = parseLocationCodes(body.dc_locations, DC_ROLE_MAX_LOCATIONS);
    if (typeof locs === "string") return jsonError(400, locs);
    desiredDcLocations = locs;
    if ((desiredDcRole === "gm" || desiredDcRole === "rm") && desiredDcLocations.length === 0) {
      return jsonError(400, "dc_locations is required when dc_role is gm or rm");
    }
    // admin / super_admin bypass location scoping; setDcRole wipes the rows
    // either way, so don't pretend the array meant something.
    if (desiredDcRole === "admin" || desiredDcRole === "super_admin") desiredDcLocations = [];
  }

  /* ---- desired promo role ---- */
  let desiredPromoRole: PromoRole | null = null;
  if (wantsPromo) {
    const raw = body.promo_role;
    if (raw !== null) {
      if (typeof raw !== "string" || !VALID_PROMO_ROLES.has(raw as PromoRole)) {
        return jsonError(400, `Invalid promo_role: ${String(raw)}`);
      }
      desiredPromoRole = raw as PromoRole;
    }
  }

  /* ---- live snapshot ---- */
  const before = await fetchAuthUnifiedRow(env, userId);
  if (before === null) return jsonError(404, "user not found");
  const current = {
    role: stringOrNull(before.role),
    locations: parseTextArray(before.locations),
    tools: parseTextArray(before.tools),
    dc_role: stringOrNull(before.dc_role),
    dc_locations: parseTextArray(before.dc_locations),
    promo_role: stringOrNull(before.promo_role)
  };

  // Read separately rather than from auth_unified: form_access_grants is not
  // on that view, and widening the view would touch every other consumer of it
  // for one caller's benefit. Skipped entirely when the domain wasn't supplied.
  let currentFormTags: string[] = [];
  if (wantsFormAccess) {
    try {
      currentFormTags = await fetchFormAccessTags(env, userId);
    } catch (err) {
      console.error("[sysadmin] form access read failed", err);
      return jsonError(500, "could not read current form access");
    }
  }

  /* ---- optimistic concurrency ---- */
  if (isRecord(body.expect)) {
    const conflict = findAccessConflict(body.expect, current);
    if (conflict !== null) {
      return jsonStatus(
        {
          ok: false,
          error: `This user's ${conflict.label} changed since the form was loaded. Reload to see the current state before submitting.`,
          conflict,
          permissions: before
        },
        409
      );
    }
  }

  /* ---- diffs ---- */
  const toolsAdded = wantsTools
    ? desiredTools.filter((t) => !current.tools.includes(t))
    : [];
  const toolsRemoved = wantsTools
    ? current.tools.filter(
        (t): t is ToolName =>
          VALID_TOOLS.has(t as ToolName) && !desiredTools.includes(t as ToolName)
      )
    : [];
  const formTagsAdded = wantsFormAccess
    ? desiredFormTags.filter((t) => !currentFormTags.includes(t))
    : [];
  const formTagsRemoved = wantsFormAccess
    ? currentFormTags.filter((t) => !desiredFormTags.includes(t))
    : [];

  const roleChanged = wantsPricing && desiredRole !== current.role;
  // Location adds/removes only mean something for a location_admin. On
  // super_admin setRole collapses the row set itself, and on a clear
  // clearRole takes everything — per-location deletes would be redundant.
  const locationsAdded =
    wantsPricing && desiredRole === "location_admin"
      ? desiredLocations.filter((c) => !current.locations.includes(c))
      : [];
  const locationsRemoved =
    wantsPricing && desiredRole === "location_admin"
      ? current.locations.filter((c) => !desiredLocations.includes(c))
      : [];

  const dcChanged =
    wantsDc &&
    (desiredDcRole !== current.dc_role ||
      !sameSet(desiredDcLocations, current.dc_locations));
  const promoChanged = wantsPromo && desiredPromoRole !== current.promo_role;

  // user_permissions.email is NOT NULL, so a pricing write needs an email in
  // hand. Fail before the first write rather than halfway through — this
  // endpoint has no transaction to roll back (Supabase JS exposes none).
  const email = stringOrNull(before.email);
  if (wantsPricing && desiredRole !== null && email === null) {
    return jsonError(400, "User has no email on file");
  }

  const sb = createServiceClient(env);

  /* ---- phase A: adds and upgrades (see ordering note above) ---- */
  for (const tool of toolsAdded) {
    const result = await grantTool(sb, {
      userId,
      tool,
      grantedBy: actor.id,
      notes: "Granted via Splash Admin (access editor)"
    });
    if (result.was_new) {
      await logSysadminAudit(sb, {
        actor,
        action: "grant_tool",
        target_type: "user_tool_access",
        target_id: `${userId}|${tool}`,
        before: null,
        after: { user_id: userId, tool, granted_by: actor.id }
      });
    }
  }

  for (const tag of formTagsAdded) {
    await insertFormAccessGrant(env, userId, tag, actor.id);
    await logSysadminAudit(sb, {
      actor,
      action: "grant_form_access",
      target_type: "form_access_grants",
      target_id: `${userId}|${tag}`,
      before: null,
      after: { user_id: userId, tag, granted_by: actor.id }
    });
  }

  for (const tag of formTagsRemoved) {
    await deleteFormAccessGrant(env, userId, tag);
    await logSysadminAudit(sb, {
      actor,
      action: "revoke_form_access",
      target_type: "form_access_grants",
      target_id: `${userId}|${tag}`,
      before: { user_id: userId, tag },
      after: null
    });
  }

  if (desiredRole !== null && (roleChanged || locationsAdded.length > 0)) {
    // setRole is additive within location_admin and replaces on a role
    // transition. Passing the FULL desired set is right for both: additive
    // filters out what's already held, replace collapses to exactly this set.
    const { before: roleBefore, after: roleAfter } = await setRole(sb, {
      userId,
      email: email ?? "",
      role: desiredRole,
      locationCodes: desiredLocations
    });
    await logSysadminAudit(sb, {
      actor,
      action:
        desiredRole === "super_admin" ? "set_role_super_admin" : "set_role_location_admin",
      target_type: "user_permissions",
      target_id: userId,
      before: roleBefore,
      after: roleAfter
    });
  }

  if (dcChanged && desiredDcRole !== null) {
    const { before: dcBefore, after: dcAfter } = await setDcRole(sb, {
      userId,
      email: email ?? "",
      role: desiredDcRole,
      locationCodes: desiredDcLocations
    });
    await logSysadminAudit(sb, {
      actor,
      action: "set_dc_role",
      target_type: "damage_claim_user_roles",
      target_id: userId,
      before: dcBefore,
      after: dcAfter
    });
  }

  if (promoChanged && desiredPromoRole !== null) {
    const { before: promoBefore, after: promoAfter } = await setPromoRole(sb, {
      userId,
      role: desiredPromoRole,
      createdBy: actor.id
    });
    await logSysadminAudit(sb, {
      actor,
      action: "set_promo_role",
      target_type: "promo_user_roles",
      target_id: userId,
      before: promoBefore,
      after: promoAfter
    });
  }

  /* ---- phase B: removals ---- */
  for (const code of locationsRemoved) {
    const deleted = await deleteUserPermissionLocation(env, userId, code);
    if (deleted !== null) {
      await logSysadminAudit(sb, {
        actor,
        action: "remove_location",
        target_type: "user_permissions",
        target_id: `${userId}|${code}`,
        before: deleted,
        after: null
      });
    }
  }

  const roleCleared =
    wantsPricing &&
    desiredRole === null &&
    (current.role !== null || current.locations.length > 0);
  if (roleCleared) {
    const cleared = await clearRole(sb, userId);
    await logSysadminAudit(sb, {
      actor,
      action: "clear_role",
      target_type: "user_permissions",
      target_id: userId,
      before: cleared,
      after: null
    });
  }

  if (dcChanged && desiredDcRole === null) {
    const { before: dcBefore, after: dcAfter } = await setDcRole(sb, {
      userId,
      email: email ?? "",
      role: null
    });
    await logSysadminAudit(sb, {
      actor,
      action: "set_dc_role",
      target_type: "damage_claim_user_roles",
      target_id: userId,
      before: dcBefore,
      after: dcAfter
    });
  }

  if (promoChanged && desiredPromoRole === null) {
    const { before: promoBefore, after: promoAfter } = await setPromoRole(sb, {
      userId,
      role: null,
      createdBy: actor.id
    });
    await logSysadminAudit(sb, {
      actor,
      action: "set_promo_role",
      target_type: "promo_user_roles",
      target_id: userId,
      before: promoBefore,
      after: promoAfter
    });
  }

  for (const tool of toolsRemoved) {
    const result = await revokeTool(sb, { userId, tool });
    if (result.was_present) {
      await logSysadminAudit(sb, {
        actor,
        action: "revoke_tool",
        target_type: "user_tool_access",
        target_id: `${userId}|${tool}`,
        before: result.before,
        after: null
      });
    }
  }

  const changed =
    toolsAdded.length > 0 ||
    toolsRemoved.length > 0 ||
    locationsAdded.length > 0 ||
    locationsRemoved.length > 0 ||
    roleChanged ||
    dcChanged ||
    promoChanged;

  const after = changed ? await fetchAuthUnifiedRow(env, userId) : before;

  return json({
    ok: true,
    changed,
    tools: { added: toolsAdded, removed: toolsRemoved },
    locations: { added: locationsAdded, removed: locationsRemoved },
    role: roleChanged ? { from: current.role, to: desiredRole } : null,
    dc_role: dcChanged ? { from: current.dc_role, to: desiredDcRole } : null,
    promo_role: promoChanged ? { from: current.promo_role, to: desiredPromoRole } : null,
    permissions: after ?? before
  });
}

/** Validate a raw locations array. Returns the trimmed codes, or an error
 *  string the caller turns into a 400. Same rules as set-role / dc-role. */
function parseLocationCodes(raw: unknown, max: number): string[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "location arrays must be arrays of codes";
  if (raw.length > max) return `location arrays may contain at most ${max} entries`;
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return "location codes must be strings";
    const trimmed = entry.trim();
    if (!LOCATION_CODE_RE.test(trimmed)) return `Invalid location_code: ${entry}`;
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

/** Compare the caller's `expect` snapshot against live state. Only keys the
 *  caller actually sent are checked, so a form that edits one domain doesn't
 *  409 on drift in a domain it wasn't showing. */
function findAccessConflict(
  expect: Record<string, unknown>,
  current: {
    role: string | null;
    locations: string[];
    tools: string[];
    dc_role: string | null;
    dc_locations: string[];
    promo_role: string | null;
  }
): { domain: string; label: string; expected: unknown; current: unknown } | null {
  const scalars: Array<[string, string, string | null]> = [
    ["role", "role", current.role],
    ["dc_role", "DC role", current.dc_role],
    ["promo_role", "promo role", current.promo_role]
  ];
  for (const [key, label, live] of scalars) {
    if (!Object.prototype.hasOwnProperty.call(expect, key)) continue;
    const want = expect[key] === null ? null : stringOrNull(expect[key]);
    if (want !== live) return { domain: key, label, expected: want, current: live };
  }

  const sets: Array<[string, string, string[]]> = [
    ["tools", "tool access", current.tools],
    ["locations", "locations", current.locations],
    ["dc_locations", "DC locations", current.dc_locations]
  ];
  for (const [key, label, live] of sets) {
    const want = expect[key];
    if (!Array.isArray(want)) continue;
    const wantStrings = want.filter((v): v is string => typeof v === "string");
    if (!sameSet(wantStrings, live)) {
      return { domain: key, label, expected: wantStrings, current: live };
    }
  }
  return null;
}

/** Delete one (user_id, location_code) row from user_permissions. Returns the
 *  deleted row, or null when there was nothing to delete. Shared by the
 *  access editor's removal phase and POST /sysadmin/api/remove-location. */
async function deleteUserPermissionLocation(
  env: Env,
  userId: string,
  locationCode: string
): Promise<unknown | null> {
  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/user_permissions` +
    `?user_id=eq.${encodeURIComponent(userId)}` +
    `&location_code=eq.${encodeURIComponent(locationCode)}`;

  const resp = await fetch(restUrl, {
    method: "DELETE",
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      Prefer: "return=representation"
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`Remove failed: ${resp.status} ${errText}`);
  }
  const deleted = (await resp.json().catch(() => [])) as unknown[];
  return Array.isArray(deleted) && deleted.length > 0 ? (deleted[0] ?? null) : null;
}

/** Validate a raw array into deduped ToolNames. null = contains an unknown. */
function parseToolList(raw: unknown[]): ToolName[] | null {
  const out: ToolName[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !VALID_TOOLS.has(value as ToolName)) return null;
    if (!out.includes(value as ToolName)) out.push(value as ToolName);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** auth_unified's array columns come back as a real array or text-encoded
 *  JSON depending on the column. Same defensive parse apps/web does. */
function parseTextArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string" && value.trim().length > 0) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) {
        return parsed.filter((v): v is string => typeof v === "string");
      }
    } catch {
      /* fall through */
    }
  }
  return [];
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

/** JSON response with an explicit status. @splash/http's json() is 200-only
 *  by contract here; the access editor needs 409 to carry a body. */
function jsonStatus(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

/** One user's row from the auth_unified view (all four permission domains),
 *  or null when the user has no row. Shared by the permissions read and the
 *  access editor's pre-write snapshot. */
async function fetchAuthUnifiedRow(
  env: Env,
  userId: string
): Promise<Record<string, unknown> | null> {
  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/auth_unified` +
    `?user_id=eq.${encodeURIComponent(userId)}` +
    `&limit=1`;

  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`auth_unified lookup failed: ${resp.status} ${errText}`);
  }
  const rows = (await resp.json().catch(() => [])) as unknown[];
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0];
  return isRecord(row) ? row : null;
}

async function handleGetMfaFactors(env: Env, userId: string): Promise<Response> {
  if (!userId) return jsonError(400, "user_id required");
  const factors = await adminListFactors(env, userId);
  return json({
    ok: true,
    enrolled: factors.some((f) => f.status === "verified"),
    count: factors.length,
    factors
  });
}

/**
 * Lost-device recovery — delete ALL of a user's MFA factors (service_role).
 * After this the user has no verified factor, so the enrollment countdown
 * forces a fresh enroll on next login. super_admin gate is the single check
 * at the top of fetch(); no per-handler role recheck (mirrors the others).
 */
async function handleResetMfa(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  if (!userId) return jsonError(400, "user_id required");

  const { deleted } = await adminResetMfa(env, userId);

  const sb = createServiceClient(env);
  await logSysadminAudit(sb, {
    actor,
    action: "reset_mfa",
    target_type: "auth.users",
    target_id: userId,
    before: null,
    after: null,
    notes: `MFA reset by super_admin (${deleted} factor(s) deleted)`
  });
  return json({ ok: true, deleted });
}

async function handleCreateUser(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const email = stringOrNull(body.email);
  const password = stringOrNull(body.password);
  const role = stringOrNull(body.role);
  const tools = Array.isArray(body.tools)
    ? body.tools.filter((t): t is ToolName => typeof t === "string" && VALID_TOOLS.has(t as ToolName))
    : [];

  // Locations arrive as `location_codes: string[]`, mirroring handleSetRole.
  // The pre-array `location_code` scalar is still accepted so any caller
  // predating the multi-select keeps working.
  //
  // Why this went multi (2026-08-17): the create form accepted exactly one
  // location, so onboarding anyone with several sites forced the operator
  // down Create-without-role → Set role. That path wrote
  // must_change_password = false, because setRole derived the flag from a row
  // set that did not exist yet. The flag bug is fixed in @splash/db-supabase;
  // this removes the reason operators were pushed down that path at all.
  const scalarCode = stringOrNull(body.location_code);
  const rawCodes: unknown[] = Array.isArray(body.location_codes)
    ? body.location_codes
    : scalarCode !== null
      ? [scalarCode]
      : [];

  if (rawCodes.length > SET_ROLE_MAX_LOCATIONS) {
    return jsonError(
      400,
      `location_codes may contain at most ${SET_ROLE_MAX_LOCATIONS} entries`
    );
  }
  const locationCodes: string[] = [];
  for (const entry of rawCodes) {
    if (typeof entry !== "string") {
      return jsonError(400, "location_codes entries must be strings");
    }
    const trimmed = entry.trim();
    if (!LOCATION_CODE_RE.test(trimmed)) {
      return jsonError(400, `Invalid location_code: ${entry}`);
    }
    if (!locationCodes.includes(trimmed)) locationCodes.push(trimmed);
  }

  if (!email || !password) return jsonError(400, "email and password required");
  if (!isValidPassword(password)) return jsonError(400, PASSWORD_POLICY_MESSAGE);
  if (role && !VALID_ROLES.has(role as UserRole)) {
    return jsonError(400, `Invalid role: ${role}`);
  }
  // Brief 18 guard — symmetric with handleSetRole. A location_admin row
  // without a location is misconfigured; reject at the boundary.
  if (role === "location_admin" && locationCodes.length === 0) {
    return jsonError(400, "location_codes is required when role is location_admin");
  }

  // 1) Create auth user.
  const created = await adminCreateUser(env, { email, password });
  const newUserId = created.id;

  const sb = createServiceClient(env);

  // 2) Insert user_permissions if a role was specified.
  //    must_change_password defaults to TRUE in createUserPermissionsRow —
  //    closes the legacy bug where admin-known default passwords stayed
  //    valid until the user proactively changed them.
  //    Brief 18: forward location_code when role = location_admin (was
  //    hardcoded null until now, requiring a two-step Create + Set role
  //    workflow to attach a location).
  //    2026-08-17: one row per location for location_admin. super_admin and
  //    any other role still get exactly one row with location_code = null.
  //    A throw partway through leaves the user with a subset of their
  //    locations — recoverable with the Set role card, which is additive.
  //    Unlike an orphaned auth.users row, that is not a dead end.
  if (role) {
    const codesToWrite = role === "location_admin" ? locationCodes : [null];
    for (const code of codesToWrite) {
      await createUserPermissionsRow(sb, {
        userId: newUserId,
        email: created.email,
        role: role as UserRole,
        locationCode: code
      });
    }
  }

  // 3) Insert tool grants.
  for (const tool of tools) {
    await grantTool(sb, {
      userId: newUserId,
      tool,
      grantedBy: actor.id,
      notes: "Initial grant on user creation"
    });
  }

  // 4) Audit.
  await logSysadminAudit(sb, {
    actor,
    action: "create_user",
    target_type: "auth.users",
    target_id: newUserId,
    before: null,
    after: {
      email: created.email,
      role: role ?? null,
      // 2026-08-17: locations are now plural. Recorded so the audit row
      // shows what scope the user was actually born with — previously the
      // single location_code was omitted entirely and the grant was
      // invisible in the log.
      location_codes: role === "location_admin" ? locationCodes : [],
      tools
    }
  });

  return json({ ok: true, user_id: newUserId, email: created.email });
}

/* ============================================================
 * POST /sysadmin/api/pricing-simple/create-location  (Brief 24)
 *
 * Insert one pricing_simple row per package for a brand-new location.
 * Atomic — Supabase REST POST with a JSON array commits all rows or none.
 * Hardcodes `pricing: 'full'` for new locations (server-side; not
 * caller-controllable). The composite primary key is (location_code, pkg);
 * we pre-check uniqueness on location_code via a SELECT 1.
 *
 * `pkg$` is the literal column name (CLAUDE.md critical constraint #2).
 * The JSON body MUST use the literal key "pkg$"; bracket notation in TS
 * (`row["pkg$"]`) is the only way to read/write it.
 *
 * Email validation is intentionally permissive — we just check shape so
 * obvious typos surface; the worker doesn't try to verify deliverability.
 *
 * TODO (cross-worker cache invalidation): the signup-worker caches the
 * pricing_simple_resolved view for 5 minutes (caches.default in
 * apps/signup-worker). Adding a brand-new location won't take effect on
 * the customer signup form until that cache expires (or the operator
 * triggers a manual invalidation). A future brief will add a manual
 * "Clear pricing cache" button on /admin/sysadmin and/or wire the
 * signup-worker to invalidate on a sysadmin-emitted message.
 * ============================================================ */

interface CreatePackageInput {
  pkg: string;
  /** Literal column name — see comment above. */
  "pkg$": number;
  single: number;
  flash2: number;
  flash5: number;
  sort?: number | null;
}

interface PricingSimpleInsertRow {
  location_code: string;
  location_pretty: string;
  pkg: string;
  "pkg$": number;
  single: number;
  flash2: number;
  flash5: number;
  sort: number | null;
  pricing: "full";
  site: string | null;
  area_manager: string | null;
  regional_manager: string | null;
  site_email: string | null;
  am_email: string | null;
  rm_email: string | null;
  address: string | null;
}

interface LocationsInsertRow {
  site_number: number;
  site: string;
  location: string | null;
  area_manager: string | null;
  regional_manager: string | null;
  am_email: string | null;
  rm_email: string | null;
  site_email: string | null;
}

const LOCATION_CODE_RE = /^[a-z0-9_]+$/;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

async function handleCreateLocation(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const locationPretty = stringOrNull(body.location_pretty);
  const locationCode = stringOrNull(body.location_code);
  if (!locationPretty) return jsonError(400, "location_pretty is required");
  if (!locationCode) return jsonError(400, "location_code is required");
  if (!LOCATION_CODE_RE.test(locationCode)) {
    return jsonError(
      400,
      "location_code must contain only lowercase letters, numbers, and underscores"
    );
  }

  const site = stringOrNull(body.site);
  const areaManager = stringOrNull(body.area_manager);
  const regionalManager = stringOrNull(body.regional_manager);
  const siteEmail = stringOrNull(body.site_email);
  const amEmail = stringOrNull(body.am_email);
  const rmEmail = stringOrNull(body.rm_email);
  const address = stringOrNull(body.address);

  // Brief 29 — `site` is now required because we derive locations.site_number
  // from it and the locations row is inserted unconditionally.
  if (!site) {
    return jsonError(400, "Site number required (used as locations.site_number)");
  }
  const siteNumber = Number(site);
  if (!Number.isInteger(siteNumber) || siteNumber <= 0) {
    return jsonError(400, "Site number must be a positive integer");
  }

  for (const [field, value] of [
    ["site_email", siteEmail],
    ["am_email", amEmail],
    ["rm_email", rmEmail]
  ] as const) {
    if (value !== null && !EMAIL_RE.test(value)) {
      return jsonError(400, `${field} is not a valid email address`);
    }
  }

  if (!Array.isArray(body.packages)) {
    return jsonError(400, "packages must be an array");
  }
  if (body.packages.length < 1) {
    return jsonError(400, "At least one package is required");
  }

  const seenPkgs = new Set<string>();
  const packages: CreatePackageInput[] = [];
  for (let i = 0; i < body.packages.length; i++) {
    const raw = body.packages[i];
    if (!raw || typeof raw !== "object") {
      return jsonError(400, `packages[${i}] must be an object`);
    }
    const r = raw as Record<string, unknown>;
    const pkg = stringOrNull(r.pkg);
    if (!pkg) return jsonError(400, `packages[${i}].pkg is required`);
    if (seenPkgs.has(pkg)) {
      return jsonError(400, `Duplicate package: ${pkg}`);
    }
    seenPkgs.add(pkg);

    const pkgPrice = nonNegativeNumber(r["pkg$"]);
    if (pkgPrice === null) {
      return jsonError(400, `packages[${i}].pkg$ must be a non-negative number`);
    }
    const single = nonNegativeNumber(r.single);
    if (single === null) {
      return jsonError(400, `packages[${i}].single must be a non-negative number`);
    }
    const flash2 = nonNegativeNumber(r.flash2);
    if (flash2 === null) {
      return jsonError(400, `packages[${i}].flash2 must be a non-negative number`);
    }
    const flash5 = nonNegativeNumber(r.flash5);
    if (flash5 === null) {
      return jsonError(400, `packages[${i}].flash5 must be a non-negative number`);
    }

    let sort: number | null = null;
    if (r.sort !== undefined && r.sort !== null && r.sort !== "") {
      const sortNum = typeof r.sort === "number" ? r.sort : Number(r.sort);
      if (!Number.isInteger(sortNum) || sortNum < 1) {
        return jsonError(400, `packages[${i}].sort must be a positive integer`);
      }
      sort = sortNum;
    }

    packages.push({
      pkg,
      "pkg$": pkgPrice,
      single,
      flash2,
      flash5,
      sort
    });
  }

  // Pre-check uniqueness on location_code via Supabase REST. The composite
  // PK is (location_code, pkg); duplicate-code inserts fail at the DB level,
  // but a 409 ahead of the round-trip gives the UI a friendlier error.
  const existsResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/pricing_simple?location_code=eq.${encodeURIComponent(
      locationCode
    )}&select=location_code&limit=1`,
    {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
      }
    }
  );
  if (!existsResp.ok) {
    const errText = await existsResp.text().catch(() => "");
    return jsonError(
      500,
      `Pre-check failed: ${existsResp.status} ${errText}`
    );
  }
  const existing = (await existsResp.json().catch(() => [])) as unknown[];
  if (Array.isArray(existing) && existing.length > 0) {
    return jsonError(409, "Location code already in use");
  }

  const svcHeaders = {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
  };

  // 2026-10-23 — ATTACH. A location can be registered before it sells
  // memberships: inventory's Admin > Sites writes a locations row carrying
  // `location_code` so the site can take chemicals before it opens (or while
  // an acquired site is still on its old systems). Moving that site onto the
  // signup system is this endpoint with the SAME code, so find that row and
  // hang the pricing rows off it instead of inserting a second one and 409ing
  // on the site number. Inventory history is filed under the code, which is
  // why the code has to match rather than merely the site number.
  //
  // A failed lookup (e.g. supabase/locations-location-code.sql not applied,
  // so the column doesn't exist) falls through to the original create path.
  let attached: Record<string, unknown> | null = null;
  const byCodeResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/locations?location_code=eq.${encodeURIComponent(
      locationCode
    )}&select=*&limit=1`,
    { headers: svcHeaders }
  );
  if (byCodeResp.ok) {
    const found = (await byCodeResp.json().catch(() => [])) as Array<Record<string, unknown>>;
    attached = Array.isArray(found) && found.length > 0 ? found[0]! : null;
  } else {
    console.warn(
      `[sysadmin.create-location] location_code lookup failed (${byCodeResp.status}); creating a new locations row`
    );
  }
  if (attached && Number(attached.site_number) !== siteNumber) {
    const registered = String(attached.site_number);
    return jsonError(
      409,
      `Location code "${locationCode}" is already registered to site ${registered}, not ${siteNumber}. ` +
        `Use site ${registered}, or correct it in Update Location first.`
    );
  }

  let insertedLocationId: number | string | null = null;
  if (attached) {
    insertedLocationId = (attached.id as number | string | undefined) ?? null;
  } else {
    // Brief 29 — pre-check uniqueness on locations.site_number. Older rows
    // carry no location_code, so site_number is the collision key there.
    const locExistsResp = await fetch(
      `${env.SUPABASE_URL}/rest/v1/locations?site_number=eq.${siteNumber}&select=*&limit=1`,
      { headers: svcHeaders }
    );
    if (!locExistsResp.ok) {
      const errText = await locExistsResp.text().catch(() => "");
      return jsonError(500, `Locations pre-check failed: ${locExistsResp.status} ${errText}`);
    }
    const locExisting = (await locExistsResp.json().catch(() => [])) as Array<
      Record<string, unknown>
    >;
    if (Array.isArray(locExisting) && locExisting.length > 0) {
      // Point at the right code when the clash is a site set up in Inventory
      // first under a different code than the one typed here.
      const otherCode = stringOrNull(locExisting[0]!.location_code);
      return jsonError(
        409,
        otherCode
          ? `Site ${siteNumber} is already registered with location code "${otherCode}" (set up in ` +
              `Inventory before it moved to the signup system). Use that code to move it onto the signup system.`
          : "Location already exists in locations table"
      );
    }

    // Brief 29 — INSERT locations row FIRST. The trg_sync_pricing_simple
    // trigger fires `ON locations AFTER UPDATE` (not INSERT), so we don't
    // rely on the trigger to populate pricing_simple's denormalized columns
    // here — the pricing_simple INSERT below carries them directly.
    const locInsertRow: LocationsInsertRow = {
      site_number: siteNumber,
      site: locationPretty,
      location: address,
      area_manager: areaManager,
      regional_manager: regionalManager,
      am_email: amEmail,
      rm_email: rmEmail,
      site_email: siteEmail
    };
    const locInsertResp = await fetch(`${env.SUPABASE_URL}/rest/v1/locations`, {
      method: "POST",
      headers: {
        ...svcHeaders,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify(locInsertRow)
    });
    if (!locInsertResp.ok) {
      const errText = await locInsertResp.text().catch(() => "");
      return jsonError(500, `Locations insert failed: ${locInsertResp.status} ${errText}`);
    }
    const locInsertedRows = (await locInsertResp.json().catch(() => [])) as Array<{
      id?: number | string;
    }>;
    insertedLocationId =
      Array.isArray(locInsertedRows) && locInsertedRows.length > 0
        ? locInsertedRows[0]!.id ?? null
        : null;
  }

  // On attach the registry row is authoritative for the denormalized columns
  // (trg_sync_pricing_simple keeps pricing_simple in step with it from here
  // on), so prefer what is already on it and fall back to the form.
  const fromRegistry = (k: string, fallback: string | null) =>
    attached ? stringOrNull(attached[k]) ?? fallback : fallback;
  const pAreaManager = fromRegistry("area_manager", areaManager);
  const pRegionalManager = fromRegistry("regional_manager", regionalManager);
  const pSiteEmail = fromRegistry("site_email", siteEmail);
  const pAmEmail = fromRegistry("am_email", amEmail);
  const pRmEmail = fromRegistry("rm_email", rmEmail);
  const pAddress = fromRegistry("location", address);

  // Build the pricing_simple row array and POST atomically.
  const rows: PricingSimpleInsertRow[] = packages.map((p) => ({
    location_code: locationCode,
    location_pretty: locationPretty,
    pkg: p.pkg,
    "pkg$": p["pkg$"],
    single: p.single,
    flash2: p.flash2,
    flash5: p.flash5,
    sort: p.sort ?? null,
    pricing: "full",
    site,
    area_manager: pAreaManager,
    regional_manager: pRegionalManager,
    site_email: pSiteEmail,
    am_email: pAmEmail,
    rm_email: pRmEmail,
    address: pAddress
  }));

  const insertResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/pricing_simple`,
    {
      method: "POST",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify(rows)
    }
  );

  if (!insertResp.ok) {
    const errText = await insertResp.text().catch(() => "");

    // Brief 29 — best-effort rollback of the just-inserted locations row.
    // If the DELETE fails, surface BOTH errors and flag the audit log so
    // the operator knows manual cleanup is required. Never on attach: that
    // row predates this request and still belongs to the inventory site.
    let cleanupNote = "";
    let needsManualCleanup = false;
    if (insertedLocationId !== null && !attached) {
      const cleanupResp = await fetch(
        `${env.SUPABASE_URL}/rest/v1/locations?id=eq.${encodeURIComponent(
          String(insertedLocationId)
        )}`,
        {
          method: "DELETE",
          headers: {
            apikey: env.SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
          }
        }
      ).catch((err) => {
        cleanupNote = ` Cleanup DELETE threw: ${err instanceof Error ? err.message : String(err)}.`;
        return null;
      });
      if (cleanupResp && !cleanupResp.ok) {
        const cleanupText = await cleanupResp.text().catch(() => "");
        cleanupNote = ` Cleanup DELETE failed: ${cleanupResp.status} ${cleanupText}.`;
        needsManualCleanup = true;
      } else if (!cleanupResp) {
        needsManualCleanup = true;
      }
    }

    if (needsManualCleanup) {
      // Best-effort audit entry flagging the orphan.
      try {
        const sb = createServiceClient(env);
        await logSysadminAudit(sb, {
          actor,
          action: "create_location_failed",
          target_type: "locations",
          target_id: String(insertedLocationId ?? "unknown"),
          before: null,
          after: {
            location_code: locationCode,
            site_number: siteNumber,
            needs_manual_cleanup: true,
            orphan_location_id: insertedLocationId
          },
          notes: "pricing_simple insert failed AND rollback DELETE on locations failed; manual cleanup required"
        });
      } catch {
        // swallow; audit best-effort
      }
    }

    return jsonError(
      500,
      `Supabase insert failed: ${insertResp.status} ${errText}.${cleanupNote}`
    );
  }

  // Audit log — mirror the existing logSysadminAudit shape.
  const sb = createServiceClient(env);
  await logSysadminAudit(sb, {
    actor,
    action: "create_location",
    target_type: "pricing_simple",
    target_id: locationCode,
    before: null,
    after: {
      location_code: locationCode,
      location_pretty: locationPretty,
      location_id: insertedLocationId,
      site_number: siteNumber,
      address: pAddress,
      package_count: packages.length,
      attached_to_existing_location: attached !== null
    },
    notes: attached
      ? "Attached to a locations row registered before the site moved to the signup system"
      : undefined
  });

  return json({
    ok: true,
    location_code: locationCode,
    location_id: insertedLocationId,
    site_number: siteNumber,
    package_count: packages.length,
    attached_to_existing_location: attached !== null
  });
}

/* ============================================================
 * GET /sysadmin/api/users/{userId}/permissions
 *
 * Friendly single-user permissions read backing apps/web's
 * PermissionsViewer card. Returns the full `auth_unified` row for one
 * user (role + locations + tools + dc_role + dc_locations + promo_role),
 * so the UI can render one human-readable panel instead of the operator
 * eyeballing the raw view. Direct Supabase REST (same posture as
 * handleSearchPricingSimple) — apps/web has no direct-Supabase client.
 *
 * auth_unified is a VIEW; its JSON-ish array columns (locations, tools,
 * dc_locations) come back as text-encoded JSON arrays, which the client
 * parses. 404 if no row (unknown / never-provisioned user_id).
 *
 * Auth gate is super_admin (single gate at the top of fetch()). No
 * isOriginAllowed gate per Brief 11b convention (read, non-state-changing).
 * ============================================================ */

async function handleGetUserPermissions(env: Env, userId: string): Promise<Response> {
  if (!userId) return jsonError(400, "user_id required");

  // Brief 173 — the raw fetch moved to fetchAuthUnifiedRow() so the access
  // editor's pre-write snapshot reads exactly what this endpoint returns.
  // A failed lookup now throws and lands on fetch()'s catch as a 500, same
  // status as the inline check it replaced.
  const row = await fetchAuthUnifiedRow(env, userId);
  if (row === null) return jsonError(404, "user not found");

  // Form access rides along rather than getting its own endpoint: the access
  // editor already fetches this once per selected user, and a second round
  // trip for two small arrays would just be latency. Both reads are fail-soft
  // -- losing them must not cost the operator the whole permissions panel,
  // which is the only view of the other four domains.
  //
  // `form_access_tags` is what this user holds; `grantable_form_access_tags`
  // is what any form currently carries, i.e. what there is to tick. The second
  // is deliberately sourced from the forms themselves, so tagging a form is
  // the only step needed to make a new tag appear here.
  let formAccessTags: string[] = [];
  let grantableFormAccessTags: string[] = [];
  try {
    [formAccessTags, grantableFormAccessTags] = await Promise.all([
      fetchFormAccessTags(env, userId),
      fetchGrantableFormAccessTags(env)
    ]);
  } catch (err) {
    console.error("[sysadmin] form access read failed", err);
  }

  // Last login comes from the Auth Admin API rather than auth_unified: the
  // view is in `public`, and widening it with auth.users timestamps would
  // expose them to anything else that reads the view. Fail-soft like the
  // form access read -- null means "unknown", which the card shows as such.
  //
  // last_sign_in_at moves on a PASSWORD login only. The sliding-session
  // refresh (supabaseRefreshSession) does not touch it, so a user who stays
  // signed in shows the last time they typed a password, not last activity.
  //
  // The same user record carries the password-change stamp (app_metadata,
  // written by @splash/auth setSupabasePassword since 2026-11-11 -- earlier
  // changes were never recorded anywhere) and the MFA factors. Admin resets
  // come from sysadmin_audit_log, which has history from before the stamp.
  let lastSignInAt: string | null = null;
  let accountCreatedAt: string | null = null;
  let signInKnown = false;
  let passwordChangedAt: string | null = null;
  let passwordChangedBy: string | null = null;
  let mfaFactors: Array<{
    status: string;
    factor_type: string;
    friendly_name: string | null;
    enrolled_at: string | null;
    last_used_at: string | null;
  }> = [];
  let securityEvents: Array<{ action: string; at: string; actor_email: string | null }> = [];
  let securityEventsKnown = false;
  const [authResult, eventsResult] = await Promise.allSettled([
    adminGetUser(env, userId),
    fetchSecurityAuditEvents(env, userId)
  ]);
  if (authResult.status === "fulfilled") {
    const authUser = authResult.value;
    lastSignInAt = authUser.last_sign_in_at ?? null;
    accountCreatedAt = authUser.created_at ?? null;
    signInKnown = true;
    const meta = authUser.app_metadata ?? {};
    if (typeof meta.password_changed_at === "string") passwordChangedAt = meta.password_changed_at;
    if (typeof meta.password_changed_by === "string") passwordChangedBy = meta.password_changed_by;
    mfaFactors = (authUser.factors ?? []).map((f) => ({
      status: f.status === "verified" ? "verified" : "unverified",
      factor_type: f.factor_type ?? "totp",
      friendly_name: f.friendly_name ?? null,
      enrolled_at: f.created_at ?? null,
      last_used_at: f.last_challenged_at ?? null
    }));
  } else {
    console.error("[sysadmin] last sign-in read failed", authResult.reason);
  }
  if (eventsResult.status === "fulfilled") {
    securityEvents = eventsResult.value;
    securityEventsKnown = true;
  } else {
    console.error("[sysadmin] security audit read failed", eventsResult.reason);
  }

  return json({
    ...row,
    form_access_tags: formAccessTags,
    grantable_form_access_tags: grantableFormAccessTags,
    last_sign_in_at: lastSignInAt,
    account_created_at: accountCreatedAt,
    sign_in_known: signInKnown,
    password_changed_at: passwordChangedAt,
    password_changed_by: passwordChangedBy,
    mfa_factors: mfaFactors,
    security_events: securityEvents,
    security_events_known: securityEventsKnown
  });
}

/* ============================================================
 * POST /sysadmin/api/remove-location
 *
 * PermissionsViewer inline action — delete ONE user_permissions row
 * identified by (user_id, location_code). This unassigns a single
 * location from a location_admin's pricing/schedule scope. Body:
 * { user_id, location_code }.
 *
 * Semantics mirror handleRevokeTool: idempotent (missing row is a no-op),
 * audit-logged with before/after, and a `changed` flag returned so the UI
 * can distinguish a real removal from a no-op.
 *
 * CAVEAT (operator-visible): if this location was assigned by the
 * pricing_simple -> user_permissions email trigger (site_email match), a
 * future locations/pricing edit can re-insert the row. Manual removal is
 * still the correct affordance for scope the operator granted directly via
 * Set Role; the trigger interplay matches how Set Role already behaves.
 *
 * super_admin gate + isOriginAllowed both enforced at the top of fetch().
 * ============================================================ */

async function handleRemoveLocation(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const userId = stringOrNull(body.user_id);
  const locationCode = stringOrNull(body.location_code);
  if (!userId || !locationCode) {
    return jsonError(400, "user_id and location_code required");
  }
  if (!LOCATION_CODE_RE.test(locationCode)) {
    return jsonError(
      400,
      "location_code must contain only lowercase letters, numbers, and underscores"
    );
  }

  // Brief 173 — the REST delete moved to deleteUserPermissionLocation() so
  // this endpoint and the access editor's removal phase can't drift apart.
  // A failed delete now throws and lands on fetch()'s catch as a 500, same
  // status as the inline check it replaced.
  const deleted = await deleteUserPermissionLocation(env, userId, locationCode);
  const wasPresent = deleted !== null;

  const sb = createServiceClient(env);
  if (wasPresent) {
    await logSysadminAudit(sb, {
      actor,
      action: "remove_location",
      target_type: "user_permissions",
      target_id: `${userId}|${locationCode}`,
      before: deleted,
      after: null
    });
  } else {
    await logSysadminAudit(sb, {
      actor,
      action: "remove_location_noop",
      target_type: "user_permissions",
      target_id: `${userId}|${locationCode}`,
      before: null,
      after: null,
      notes: "Remove attempted; location was not assigned (no change)"
    });
  }
  return json({ ok: true, changed: wasPresent });
}

/* ============================================================
 * GET /sysadmin/api/users?q=<email-substring>  (Brief 18)
 *
 * Email substring typeahead backing apps/web's UserPicker. Empty q -> [].
 * Default limit 20. Auth gate is super_admin (single gate at the top of
 * fetch()).
 * ============================================================ */

async function handleSearchUsers(env: Env, url: URL): Promise<Response> {
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length === 0) return json([]);

  const sb = createServiceClient(env);
  const rows = await searchUsersByEmail(sb, q, 20);
  return json(rows);
}

/* ============================================================
 * GET /sysadmin/api/pricing-simple/search?q=<substring>  (Brief 26)
 *
 * Substring typeahead backing apps/web's PackageSearchPicker on the
 * "Update package" sysadmin card. ilike match against location_code,
 * location_pretty, and site. Returns up to 50 rows (a single location
 * has ~10 packages, so 50 covers ~5 locations of typeahead bandwidth).
 *
 * Empty / whitespace-only q returns [] (don't dump the full table).
 * Sanitize against PostgREST or() separators — drop ',', '(', ')', '*' —
 * and the ILIKE multi-char wildcard '%'. We do NOT strip '_' (single-char
 * wildcard) because dropping it corrupts queries containing literal
 * underscores in location_codes (e.g., batavia_ii). Treating literal '_'
 * as a single-char wildcard is behaviorally equivalent for the operator's
 * intent of substring search (Brief 52 fix to Brief 26's defect).
 *
 * Auth gate is super_admin (single gate at the top of fetch()). No
 * isOriginAllowed gate per Brief 11b convention (browsers omit Origin
 * on same-origin GETs and the read is not state-changing).
 * ============================================================ */

async function handleSearchPricingSimple(env: Env, url: URL): Promise<Response> {
  const raw = (url.searchParams.get("q") ?? "").trim();
  if (raw.length === 0) return json([]);
  const escaped = raw.replace(/[%,()*]/g, "");
  if (escaped.length === 0) return json([]);
  const needle = encodeURIComponent(`%${escaped}%`);

  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
    `?or=(location_code.ilike.${needle},location_pretty.ilike.${needle},site.ilike.${needle})` +
    `&order=location_code.asc,sort.asc,pkg.asc` +
    `&limit=50`;

  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return jsonError(500, `Search failed: ${resp.status} ${errText}`);
  }
  const rows = (await resp.json().catch(() => [])) as unknown[];
  return json(rows);
}

/* ============================================================
 * GET /sysadmin/api/pricing-simple/locations?q=<substring>  (Brief 39)
 *
 * Distinct (location_code, location_pretty, site) typeahead backing
 * apps/web's LocationCodePicker on the "Set role" sysadmin card. Same
 * ilike substring match as `/pricing-simple/search` (across
 * location_code, location_pretty, site) but deduped to one row per
 * location_code so the picker shows one entry per location regardless
 * of how many packages match. PostgREST has no SQL DISTINCT projection,
 * so we fetch up to 200 raw rows ordered by site then dedupe in the
 * worker, returning up to 50 distinct location entries.
 *
 * Empty / whitespace-only q returns []. Sanitize against PostgREST
 * or() separators — drop ',', '(', ')', '*' — and the ILIKE multi-char
 * wildcard '%'. We do NOT strip '_' (single-char wildcard) because
 * dropping it corrupts queries containing literal underscores in
 * location_codes (e.g., batavia_ii). Treating literal '_' as a
 * single-char wildcard is behaviorally equivalent for the operator's
 * intent of substring search (Brief 52 fix; same posture as
 * handleSearchPricingSimple).
 *
 * Auth gate is super_admin (single gate at the top of fetch()). No
 * isOriginAllowed gate per Brief 11b convention.
 * ============================================================ */

interface LocationCodeSearchRow {
  location_code: string;
  location_pretty: string | null;
  site: string | null;
}

async function handleSearchPricingSimpleLocations(
  env: Env,
  url: URL
): Promise<Response> {
  const raw = (url.searchParams.get("q") ?? "").trim();
  if (raw.length === 0) return json([]);
  const escaped = raw.replace(/[%,()*]/g, "");
  if (escaped.length === 0) return json([]);
  const needle = encodeURIComponent(`%${escaped}%`);

  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
    `?select=location_code,location_pretty,site` +
    `&or=(location_code.ilike.${needle},location_pretty.ilike.${needle},site.ilike.${needle})` +
    `&order=site.asc` +
    `&limit=200`;

  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return jsonError(500, `Search failed: ${resp.status} ${errText}`);
  }
  const rawRows = (await resp.json().catch(() => [])) as LocationCodeSearchRow[];

  const seen = new Set<string>();
  const deduped: LocationCodeSearchRow[] = [];
  for (const row of rawRows) {
    if (!row || typeof row.location_code !== "string") continue;
    if (seen.has(row.location_code)) continue;
    seen.add(row.location_code);
    deduped.push({
      location_code: row.location_code,
      location_pretty: row.location_pretty ?? null,
      site: row.site ?? null
    });
    if (deduped.length >= 50) break;
  }

  return json(deduped);
}

/* ============================================================
 * GET /sysadmin/api/pricing-simple/regions
 * GET /sysadmin/api/pricing-simple/regions?role=<col>&name=<manager>
 *
 * Grant-by-region support for the location multi-picker. Onboarding a
 * user scoped to a whole region meant picking thirty locations out of a
 * typeahead one at a time, which is slow and — worse — silently wrong
 * when the operator miscounts.
 *
 * With no params: the roster, as [{ role, name, count }], so the picker
 * can render a dropdown. With role + name: the LocationCodeSearchRow[]
 * for that region, in the exact shape the typeahead already consumes, so
 * the client merges them into its selection with no new row type.
 *
 * NOTE THE COLUMN LABELS. `area_manager` holds the Regional DIRECTOR's
 * name and `regional_manager` holds the Regional Manager's. That
 * divergence is pre-existing and documented in performance-worker's
 * greeter.ts; this endpoint maps to UI-facing labels rather than
 * propagating the confusion, and `role` is the raw column name so the
 * round-trip stays unambiguous.
 *
 * One unfiltered read of pricing_simple (it is ~1k rows) deduped in the
 * worker, because PostgREST has no DISTINCT projection and grouping by
 * two manager columns server-side would need a view.
 *
 * Auth gate is super_admin (single gate at the top of fetch()).
 * ============================================================ */

type RegionRole = "area_manager" | "regional_manager";

const REGION_ROLES: Record<RegionRole, string> = {
  area_manager: "Regional Director",
  regional_manager: "Regional Manager"
};

interface RegionRosterEntry {
  role: RegionRole;
  /** Raw manager name as stored — this is what ?name= must echo back. */
  name: string;
  /** UI-facing role label; see the column-divergence note above. */
  roleLabel: string;
  count: number;
}

interface RegionSourceRow extends LocationCodeSearchRow {
  area_manager: string | null;
  regional_manager: string | null;
}

function isRegionRole(v: string): v is RegionRole {
  return v === "area_manager" || v === "regional_manager";
}

async function handleRegions(env: Env, url: URL): Promise<Response> {
  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
    `?select=location_code,location_pretty,site,area_manager,regional_manager` +
    `&order=site.asc` +
    `&limit=5000`;

  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return jsonError(500, `Region lookup failed: ${resp.status} ${errText}`);
  }
  const rawRows = (await resp.json().catch(() => [])) as RegionSourceRow[];

  // pricing_simple is one row per (location, package), so dedupe to one
  // row per location before anything is counted or returned.
  const byCode = new Map<string, RegionSourceRow>();
  for (const row of rawRows) {
    if (!row || typeof row.location_code !== "string") continue;
    if (!byCode.has(row.location_code)) byCode.set(row.location_code, row);
  }
  const locations = [...byCode.values()];

  const roleParam = (url.searchParams.get("role") ?? "").trim();
  const nameParam = (url.searchParams.get("name") ?? "").trim();

  // Roster mode.
  if (roleParam.length === 0 || nameParam.length === 0) {
    const counts = new Map<string, RegionRosterEntry>();
    for (const row of locations) {
      for (const role of ["area_manager", "regional_manager"] as RegionRole[]) {
        const name = (row[role] ?? "").trim();
        if (name.length === 0) continue;
        const key = `${role}|${name.toLowerCase()}`;
        const existing = counts.get(key);
        if (existing) existing.count += 1;
        else counts.set(key, { role, name, roleLabel: REGION_ROLES[role], count: 1 });
      }
    }
    const roster = [...counts.values()].sort(
      (a, b) => a.roleLabel.localeCompare(b.roleLabel) || a.name.localeCompare(b.name)
    );
    return json(roster);
  }

  // Member mode.
  if (!isRegionRole(roleParam)) return jsonError(400, "role must be area_manager or regional_manager");
  const needle = nameParam.toLowerCase();
  const members = locations
    .filter((row) => (row[roleParam] ?? "").trim().toLowerCase() === needle)
    .map((row) => ({
      location_code: row.location_code,
      location_pretty: row.location_pretty ?? null,
      site: row.site ?? null
    }));

  return json(members);
}

/* ============================================================
 * PATCH /sysadmin/api/pricing-simple/package  (Brief 26)
 *
 * Update one pricing_simple row identified by composite PK
 * (location_code, pkg). Editable fields are limited to per-package
 * pricing values (`pkg$`, `single`, `flash2`, `flash5`, `sort`),
 * the pricing-mode column (`pricing`), the display name
 * (`location_pretty`), and an optional `pkg_new` rename of the
 * composite-PK pkg part.
 *
 * The denormalized columns (am_email, rm_email, site_email, area_manager,
 * regional_manager, address, site) are REJECTED with 400 if present in
 * the body — they're synced FROM locations INTO pricing_simple by the
 * `trg_sync_pricing_simple` trigger, so any direct edit here would be
 * silently reverted on the next locations-side update. Operators edit
 * those via the Update Location editor (Brief 27).
 *
 * Why PATCH semantically: this is a partial update of one row; PATCH
 * matches REST convention for partial updates and the Supabase REST
 * call we issue downstream is also PATCH. The `OWNED_PATCH_PATHS`
 * dispatch in the top-level fetch() routes the method.
 *
 * Brief 36 — DEPRECATED in favor of `/pricing-simple/packages-bulk`
 * (multi-row pricing-only edit). Kept as a one-row fallback for
 * rename/pricing-mode/flash2/flash5/location_pretty edits that the
 * bulk endpoint intentionally drops. No consumer in apps/web today;
 * remove once the operator confirms the bulk flow covers all needs.
 * ============================================================ */

const REJECTED_DENORM_FIELDS = [
  "area_manager",
  "regional_manager",
  "am_email",
  "rm_email",
  "site_email",
  "address"
] as const;

const VALID_PRICING_MODES: ReadonlySet<string> = new Set([
  "full",
  "same",
  "flash5",
  "flash2",
  "special"
]);

interface PricingSimpleSearchRow {
  location_code: string;
  pkg: string;
  [key: string]: unknown;
}

async function handleUpdatePackage(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const locationCode = stringOrNull(body.location_code);
  const pkg = stringOrNull(body.pkg);
  if (!locationCode) return jsonError(400, "location_code is required");
  if (!LOCATION_CODE_RE.test(locationCode)) {
    return jsonError(
      400,
      "location_code must contain only lowercase letters, numbers, and underscores"
    );
  }
  if (!pkg) return jsonError(400, "pkg is required");

  // Reject any denormalized field. Edits to these get reverted by the
  // locations-side sync trigger; surface the misuse loudly instead of
  // silently dropping the field.
  for (const field of REJECTED_DENORM_FIELDS) {
    if (field in body) {
      return jsonError(
        400,
        `${field} cannot be edited here — edit via Update Location (sync trigger reverts changes here).`
      );
    }
  }

  // Build the editable-fields PATCH payload. Only fields present in body
  // are included; missing fields are left alone.
  const patch: Record<string, unknown> = {};

  if ("pkg$" in body) {
    const v = nonNegativeNumber(body["pkg$"]);
    if (v === null) return jsonError(400, "pkg$ must be a non-negative number");
    patch["pkg$"] = v;
  }
  if ("single" in body) {
    if (body.single === null || body.single === "") {
      patch.single = null;
    } else {
      const v = nonNegativeNumber(body.single);
      if (v === null) return jsonError(400, "single must be a non-negative number or null");
      patch.single = v;
    }
  }
  if ("flash2" in body) {
    if (body.flash2 === null || body.flash2 === "") {
      patch.flash2 = null;
    } else {
      const v = nonNegativeNumber(body.flash2);
      if (v === null) return jsonError(400, "flash2 must be a non-negative number or null");
      patch.flash2 = v;
    }
  }
  if ("flash5" in body) {
    if (body.flash5 === null || body.flash5 === "") {
      patch.flash5 = null;
    } else {
      const v = nonNegativeNumber(body.flash5);
      if (v === null) return jsonError(400, "flash5 must be a non-negative number or null");
      patch.flash5 = v;
    }
  }
  if ("sort" in body) {
    if (body.sort === null || body.sort === "") {
      patch.sort = null;
    } else {
      const sortNum = typeof body.sort === "number" ? body.sort : Number(body.sort);
      if (!Number.isInteger(sortNum) || sortNum < 1) {
        return jsonError(400, "sort must be a positive integer or null");
      }
      patch.sort = sortNum;
    }
  }
  if ("pricing" in body) {
    const mode = stringOrNull(body.pricing);
    if (!mode || !VALID_PRICING_MODES.has(mode)) {
      return jsonError(
        400,
        `pricing must be one of: ${[...VALID_PRICING_MODES].join(", ")}`
      );
    }
    patch.pricing = mode;
  }
  if ("location_pretty" in body) {
    const lp = stringOrNull(body.location_pretty);
    if (!lp) return jsonError(400, "location_pretty cannot be empty");
    patch.location_pretty = lp;
  }

  // Optional rename of the pkg composite-PK part. When provided and
  // different from `pkg`, validate uniqueness of (location_code, pkg_new)
  // before issuing the PATCH so the UI can render a friendly 409 instead
  // of letting Supabase return its own constraint violation.
  let pkgNew: string | null = null;
  if ("pkg_new" in body) {
    pkgNew = stringOrNull(body.pkg_new);
    if (!pkgNew) return jsonError(400, "pkg_new cannot be empty");
  }
  const renaming = pkgNew !== null && pkgNew !== pkg;
  if (renaming) {
    patch.pkg = pkgNew;
  }

  if (Object.keys(patch).length === 0) {
    return jsonError(400, "No editable fields supplied");
  }

  // Pre-check existence of the row identified by (location_code, pkg).
  const existsResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
      `?location_code=eq.${encodeURIComponent(locationCode)}` +
      `&pkg=eq.${encodeURIComponent(pkg)}` +
      `&select=*&limit=1`,
    {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
      }
    }
  );
  if (!existsResp.ok) {
    const errText = await existsResp.text().catch(() => "");
    return jsonError(500, `Pre-check failed: ${existsResp.status} ${errText}`);
  }
  const existingRows = (await existsResp.json().catch(() => [])) as PricingSimpleSearchRow[];
  if (!Array.isArray(existingRows) || existingRows.length === 0) {
    return jsonError(404, "Package not found");
  }
  const beforeRow = existingRows[0]!;

  // If renaming the pkg, ensure the target name isn't already taken.
  if (renaming) {
    const collideResp = await fetch(
      `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
        `?location_code=eq.${encodeURIComponent(locationCode)}` +
        `&pkg=eq.${encodeURIComponent(pkgNew!)}` +
        `&select=pkg&limit=1`,
      {
        headers: {
          apikey: env.SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
        }
      }
    );
    if (!collideResp.ok) {
      const errText = await collideResp.text().catch(() => "");
      return jsonError(500, `Rename pre-check failed: ${collideResp.status} ${errText}`);
    }
    const collide = (await collideResp.json().catch(() => [])) as unknown[];
    if (Array.isArray(collide) && collide.length > 0) {
      return jsonError(409, "Target package name already exists");
    }
  }

  // Issue the PATCH. Single atomic call covers any combination of
  // editable-field changes plus the optional rename.
  const patchResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
      `?location_code=eq.${encodeURIComponent(locationCode)}` +
      `&pkg=eq.${encodeURIComponent(pkg)}`,
    {
      method: "PATCH",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify(patch)
    }
  );
  if (!patchResp.ok) {
    const errText = await patchResp.text().catch(() => "");
    return jsonError(500, `Supabase update failed: ${patchResp.status} ${errText}`);
  }
  const updatedRows = (await patchResp.json().catch(() => [])) as PricingSimpleSearchRow[];
  const afterRow = Array.isArray(updatedRows) && updatedRows.length > 0 ? updatedRows[0]! : null;

  // Audit log — capture before + after snapshots.
  const sb = createServiceClient(env);
  const finalPkg = renaming ? pkgNew! : pkg;
  await logSysadminAudit(sb, {
    actor,
    action: "update_package",
    target_type: "pricing_simple",
    target_id: `${locationCode}/${finalPkg}`,
    before: beforeRow,
    after: afterRow
  });

  // TODO (cross-worker cache invalidation): see comment on
  // handleCreateLocation. signup-worker caches pricing_simple_resolved
  // for 5 minutes; package-edit changes won't surface on the customer
  // signup form until that cache expires. Manual cache-clear button
  // planned in a future brief.

  return json({
    ok: true,
    location_code: locationCode,
    pkg: finalPkg,
    updated_at:
      afterRow && typeof afterRow.updated_at === "string" ? afterRow.updated_at : null
  });
}

/* ============================================================
 * PATCH /sysadmin/api/pricing-simple/packages-bulk  (Brief 36)
 *
 * Bulk pricing-only edit: one location, multiple packages, atomic-ish
 * iteration. Replaces the per-row Brief 26 endpoint as the operator's
 * primary editor — the common workflow is "raise every package at this
 * location by $X", which previously required N round-trips.
 *
 * Body shape (worker rejects everything else):
 *   {
 *     location_code: string,        // /^[a-z0-9_]+$/, single location
 *     updates: Array<{              // 1..20 entries
 *       pkg: string,                // composite-PK pkg part
 *       "pkg$"?: number | null,
 *       single?: number | null,
 *       sort?: number | null
 *     }>
 *   }
 *
 * Editable fields are intentionally limited to pkg$/single/sort. Rename
 * (pkg_new), pricing-mode, flash2/flash5, and location_pretty stay on
 * the deprecated single-row endpoint — the multi-select UI doesn't
 * surface them. The denormalized columns from Brief 26 are still
 * rejected here for the same reason (sync trigger reverts them).
 *
 * Per-row partial-success: each pkg is patched independently; failures
 * don't roll back successful peers. The response has per-row results
 * plus updated/failed counts for the UI's success message. Worker-level
 * 500 only when validation/auth/network fails before the loop starts.
 *
 * Audit log: ONE entry per bulk request (action = "update_packages_bulk")
 * with target_id = location_code. before = { location_code, rows: [...] }
 * captures the pre-edit state of the fields the bulk endpoint can touch
 * (pkg, pkg$, single, sort) via a single pkg=in.(...) GET issued before
 * the patch loop. after = { location_code, updates: [...], updated,
 * failed } captures the patch intent + per-row outcome counts. The
 * before-snapshot fetch is fail-soft (catch + before:null fallback) so
 * audit-log degradation never blocks the bulk update itself. Per-row
 * audit entries would spam the log; the bulk entry preserves provenance
 * without flooding.
 * ============================================================ */

const BULK_MAX_UPDATES = 20;

const BULK_REJECTED_FIELDS = [
  // Sync-trigger-reverted denormalized columns (same as Brief 26 list).
  "area_manager",
  "regional_manager",
  "am_email",
  "rm_email",
  "site_email",
  "address",
  // Brief 36 scope decision: single-row endpoint owns these.
  "pkg_new",
  "flash2",
  "flash5",
  "pricing",
  "location_pretty"
] as const;

interface BulkUpdateEntry {
  pkg: string;
  patch: Record<string, unknown>;
}

interface BulkRowResult {
  pkg: string;
  ok: boolean;
  error?: string;
}

interface BulkBeforeRow {
  pkg: string;
  "pkg$": number | null;
  single: number | null;
  sort: number | null;
}

async function handleUpdatePackagesBulk(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const locationCode = stringOrNull(body.location_code);
  if (!locationCode) return jsonError(400, "location_code is required");
  if (!LOCATION_CODE_RE.test(locationCode)) {
    return jsonError(
      400,
      "location_code must contain only lowercase letters, numbers, and underscores"
    );
  }

  const rawUpdates = body.updates;
  if (!Array.isArray(rawUpdates)) {
    return jsonError(400, "updates must be an array");
  }
  if (rawUpdates.length === 0) {
    return jsonError(400, "updates must contain at least one entry");
  }
  if (rawUpdates.length > BULK_MAX_UPDATES) {
    return jsonError(
      400,
      `updates may not exceed ${BULK_MAX_UPDATES} entries per request`
    );
  }

  // Validate every entry up front; reject the whole request on the first
  // bad entry so the client can correct it before any PATCH issues.
  const entries: BulkUpdateEntry[] = [];
  const seenPkgs = new Set<string>();
  for (let i = 0; i < rawUpdates.length; i++) {
    const item = rawUpdates[i];
    if (!item || typeof item !== "object") {
      return jsonError(400, `updates[${i}] must be an object`);
    }
    const entry = item as Record<string, unknown>;

    for (const field of BULK_REJECTED_FIELDS) {
      if (field in entry) {
        return jsonError(
          400,
          `This endpoint only edits pkg$, single, sort. Use Update Package single-row endpoint for other fields, or Update Location for cascading fields. (offending field: ${field})`
        );
      }
    }

    const pkg = stringOrNull(entry.pkg);
    if (!pkg) {
      return jsonError(400, `updates[${i}].pkg is required`);
    }
    if (seenPkgs.has(pkg)) {
      return jsonError(400, `updates[${i}].pkg duplicates a prior entry: ${pkg}`);
    }
    seenPkgs.add(pkg);

    const patch: Record<string, unknown> = {};

    if ("pkg$" in entry) {
      if (entry["pkg$"] === null || entry["pkg$"] === "") {
        return jsonError(400, `updates[${i}]["pkg$"] cannot be null`);
      }
      const v = nonNegativeNumber(entry["pkg$"]);
      if (v === null) {
        return jsonError(400, `updates[${i}]["pkg$"] must be a non-negative number`);
      }
      patch["pkg$"] = v;
    }

    if ("single" in entry) {
      if (entry.single === null || entry.single === "") {
        patch.single = null;
      } else {
        const v = nonNegativeNumber(entry.single);
        if (v === null) {
          return jsonError(
            400,
            `updates[${i}].single must be a non-negative number or null`
          );
        }
        patch.single = v;
      }
    }

    if ("sort" in entry) {
      if (entry.sort === null || entry.sort === "") {
        patch.sort = null;
      } else {
        const sortNum =
          typeof entry.sort === "number" ? entry.sort : Number(entry.sort);
        if (!Number.isInteger(sortNum) || sortNum < 1) {
          return jsonError(400, `updates[${i}].sort must be a positive integer or null`);
        }
        patch.sort = sortNum;
      }
    }

    if (Object.keys(patch).length === 0) {
      return jsonError(
        400,
        `updates[${i}] must include at least one of pkg$, single, sort`
      );
    }

    entries.push({ pkg, patch });
  }

  // Before-snapshot: one GET against pricing_simple covering every pkg
  // about to be patched. Used by the audit-log entry below so the diff
  // panel can render BEFORE/AFTER (Brief 54). Fail-soft — on any error
  // the audit entry falls back to before:null and the bulk update still
  // proceeds normally.
  let beforeSnapshots: BulkBeforeRow[] | null = null;
  try {
    const beforeUrl =
      `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
      `?location_code=eq.${encodeURIComponent(locationCode)}` +
      `&pkg=in.(${entries.map((e) => encodeURIComponent(e.pkg)).join(",")})` +
      `&select=pkg,%22pkg%24%22,single,sort`;
    const beforeResp = await fetch(beforeUrl, {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
      }
    });
    if (beforeResp.ok) {
      const rows = (await beforeResp.json()) as unknown;
      if (Array.isArray(rows)) beforeSnapshots = rows as BulkBeforeRow[];
    }
  } catch {
    // Fail-soft: leave beforeSnapshots as null. The audit-log entry
    // will record before:null in this rare path; the bulk update
    // itself proceeds normally.
  }

  // Per-row PATCH loop. Failures don't abort the rest — the operator
  // sees per-row results in the response. Audit log captures the whole
  // request as one entry regardless of partial failure.
  const results: BulkRowResult[] = [];
  let updated = 0;
  let failed = 0;

  for (const entry of entries) {
    const url =
      `${env.SUPABASE_URL}/rest/v1/pricing_simple` +
      `?location_code=eq.${encodeURIComponent(locationCode)}` +
      `&pkg=eq.${encodeURIComponent(entry.pkg)}`;

    let rowOk = false;
    let rowError: string | undefined;

    try {
      const patchResp = await fetch(url, {
        method: "PATCH",
        headers: {
          apikey: env.SUPABASE_SERVICE_KEY,
          Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=representation"
        },
        body: JSON.stringify(entry.patch)
      });
      if (!patchResp.ok) {
        const errText = await patchResp.text().catch(() => "");
        rowError = `Supabase ${patchResp.status}${errText ? `: ${errText}` : ""}`;
      } else {
        const updatedRows = (await patchResp.json().catch(() => [])) as unknown[];
        if (Array.isArray(updatedRows) && updatedRows.length > 0) {
          rowOk = true;
        } else {
          rowError = "Package not found";
        }
      }
    } catch (err) {
      rowError = err instanceof Error ? err.message : String(err);
    }

    if (rowOk) {
      updated++;
      results.push({ pkg: entry.pkg, ok: true });
    } else {
      failed++;
      results.push({ pkg: entry.pkg, ok: false, error: rowError ?? "Unknown error" });
    }
  }

  // Audit log — one entry covering the whole request. Captures the
  // submitted updates verbatim (including any that failed downstream) so
  // the operator can reconstruct intent from the log even if Supabase
  // partially rejected.
  const sb = createServiceClient(env);
  await logSysadminAudit(sb, {
    actor,
    action: "update_packages_bulk",
    target_type: "pricing_simple",
    target_id: locationCode,
    before:
      beforeSnapshots !== null
        ? {
            location_code: locationCode,
            rows: beforeSnapshots
          }
        : null,
    after: {
      location_code: locationCode,
      updates: entries.map((e) => ({ pkg: e.pkg, ...e.patch })),
      updated,
      failed
    }
  });

  // TODO (cross-worker cache invalidation): see comments on
  // handleCreateLocation / handleUpdatePackage. signup-worker caches
  // pricing_simple_resolved for 5 minutes; bulk-edit changes won't
  // surface on the customer signup form until that cache expires.

  return json({
    ok: true,
    location_code: locationCode,
    results,
    updated,
    failed
  });
}

/* ============================================================
 * GET /sysadmin/api/locations/search?q=<substring>  (Brief 27)
 *
 * Substring typeahead backing apps/web's LocationsSearchPicker on the
 * "Update location" sysadmin card. ilike match against site, location,
 * area_manager, and regional_manager. When q is purely numeric, also
 * adds a site_number.eq.{q} clause so operators can type a site number
 * directly. Returns up to 50 rows.
 *
 * Empty / whitespace-only q returns [] (don't dump the full table).
 * Sanitize against PostgREST or() separators — drop ',', '(', ')', '*',
 * '%', '_' — same posture as handleSearchPricingSimple (Brief 26).
 *
 * Auth gate is super_admin (single gate at the top of fetch()). No
 * isOriginAllowed gate per Brief 11b convention (browsers omit Origin
 * on same-origin GETs and the read is not state-changing).
 *
 * The select uses select=* so the worker passes through the entire
 * locations row to the picker — apps/web is the source of truth for
 * which columns it actually consumes.
 * ============================================================ */

async function handleSearchLocations(env: Env, url: URL): Promise<Response> {
  const raw = (url.searchParams.get("q") ?? "").trim();
  if (raw.length === 0) return json([]);
  const escaped = raw.replace(/[%_,()*]/g, "");
  if (escaped.length === 0) return json([]);
  const needle = encodeURIComponent(`%${escaped}%`);

  const orClauses = [
    `site.ilike.${needle}`,
    `location.ilike.${needle}`,
    `area_manager.ilike.${needle}`,
    `regional_manager.ilike.${needle}`
  ];
  // If q is a plain integer, also match by exact site_number — ilike
  // can't apply to integer columns so this needs its own arm.
  if (/^\d+$/.test(escaped)) {
    orClauses.push(`site_number.eq.${escaped}`);
  }

  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/locations` +
    `?or=(${orClauses.join(",")})` +
    `&order=site_number.asc` +
    `&limit=50` +
    `&select=*`;

  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return jsonError(500, `Search failed: ${resp.status} ${errText}`);
  }
  const rows = (await resp.json().catch(() => [])) as unknown[];
  return json(rows);
}

/* ============================================================
 * PATCH /sysadmin/api/locations  (Brief 27)
 *
 * Update one row of the `locations` table identified by either `id` or
 * `site_number` (exactly one). Editable fields are the denormalized
 * columns the rest of the system consumes:
 *   - site                (display name, e.g. "Binghamton")
 *   - location            (postal address — cascades to
 *                          pricing_simple.address via trigger)
 *   - area_manager        (cascades to pricing_simple)
 *   - regional_manager    (cascades to pricing_simple)
 *   - am_email            (cascades to pricing_simple AND grants
 *                          permission via trg_sync_user_permissions)
 *   - rm_email            (cascades — same)
 *   - site_email          (cascades — same)
 *   - hrt_email           (locations-only; no cascade)
 *   - rm_group            (locations-only; no cascade)
 *
 * Two DB triggers fire on a successful update:
 *   1. trg_sync_pricing_simple ON locations AFTER UPDATE — copies the
 *      denormalized fields into pricing_simple.
 *   2. trg_sync_user_permissions ON pricing_simple AFTER UPDATE —
 *      propagates email-based permissions into user_permissions.
 *
 * This editor is the ONLY supported way to change these denormalized
 * fields. Brief 26's Update Package endpoint rejects them at the
 * pricing_simple level for the same reason.
 *
 * Selector validation: exactly one of `id` or `site_number` must be
 * present. Both/neither -> 400.
 *
 * Audit fields (`created_at`, `updated_at`) and PK fields not used as
 * selector are rejected with 400 if present in the body.
 * ============================================================ */

const LOCATION_EDITABLE_FIELDS = [
  "site",
  "location",
  "area_manager",
  "regional_manager",
  "am_email",
  "rm_email",
  "site_email",
  "hrt_email",
  "rm_group"
] as const;

const LOCATION_EMAIL_FIELDS: ReadonlySet<string> = new Set([
  "am_email",
  "rm_email",
  "site_email",
  "hrt_email"
]);

const LOCATION_REJECTED_FIELDS = ["created_at", "updated_at"] as const;

interface LocationsRow {
  id?: number | string;
  site_number?: number | null;
  [key: string]: unknown;
}

async function handleUpdateLocation(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  // Selector — exactly one of `id` or `site_number`.
  const hasId = "id" in body && body.id !== null && body.id !== "";
  const hasSiteNumber =
    "site_number" in body && body.site_number !== null && body.site_number !== "";
  if (hasId === hasSiteNumber) {
    return jsonError(
      400,
      "Selector required: exactly one of `id` or `site_number` must be present"
    );
  }

  let selectorKind: "id" | "site_number";
  let selectorValue: string;
  if (hasId) {
    selectorKind = "id";
    const idNum =
      typeof body.id === "number" ? body.id : Number(String(body.id).trim());
    if (!Number.isFinite(idNum)) {
      return jsonError(400, "`id` must be a number");
    }
    selectorValue = String(idNum);
  } else {
    selectorKind = "site_number";
    const snNum =
      typeof body.site_number === "number"
        ? body.site_number
        : Number(String(body.site_number).trim());
    if (!Number.isInteger(snNum)) {
      return jsonError(400, "`site_number` must be an integer");
    }
    selectorValue = String(snNum);
  }

  // Reject auto-managed audit columns if present.
  for (const field of LOCATION_REJECTED_FIELDS) {
    if (field in body) {
      return jsonError(400, `${field} cannot be edited (auto-managed by the database)`);
    }
  }

  // Build the editable-fields PATCH payload. Only fields explicitly
  // present in body are included; missing fields are left alone.
  const patch: Record<string, unknown> = {};

  for (const field of LOCATION_EDITABLE_FIELDS) {
    if (!(field in body)) continue;
    const raw = body[field];
    // Trim text fields. Empty after trim coerces to null (clears the field).
    let val: string | null;
    if (raw === null) {
      val = null;
    } else if (typeof raw === "string") {
      const t = raw.trim();
      val = t.length > 0 ? t : null;
    } else {
      return jsonError(400, `${field} must be a string or null`);
    }
    if (val !== null && LOCATION_EMAIL_FIELDS.has(field) && !EMAIL_RE.test(val)) {
      return jsonError(400, `${field} is not a valid email address`);
    }
    patch[field] = val;
  }

  if (Object.keys(patch).length === 0) {
    return jsonError(400, "No editable fields supplied");
  }

  // Pre-check existence + capture the before snapshot for the audit log.
  const selectorParam = `${selectorKind}=eq.${encodeURIComponent(selectorValue)}`;
  const existsResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/locations?${selectorParam}&select=*&limit=1`,
    {
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
      }
    }
  );
  if (!existsResp.ok) {
    const errText = await existsResp.text().catch(() => "");
    return jsonError(500, `Pre-check failed: ${existsResp.status} ${errText}`);
  }
  const existingRows = (await existsResp.json().catch(() => [])) as LocationsRow[];
  if (!Array.isArray(existingRows) || existingRows.length === 0) {
    return jsonError(404, "Location not found");
  }
  const beforeRow = existingRows[0]!;

  // Issue the PATCH.
  const patchResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/locations?${selectorParam}`,
    {
      method: "PATCH",
      headers: {
        apikey: env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "return=representation"
      },
      body: JSON.stringify(patch)
    }
  );
  if (!patchResp.ok) {
    const errText = await patchResp.text().catch(() => "");
    return jsonError(500, `Supabase update failed: ${patchResp.status} ${errText}`);
  }
  const updatedRows = (await patchResp.json().catch(() => [])) as LocationsRow[];
  const afterRow =
    Array.isArray(updatedRows) && updatedRows.length > 0 ? updatedRows[0]! : null;

  // Audit log — capture before + after snapshots. target_id favours the id
  // column (the actual PK) when available, falling back to site_number.
  const sb = createServiceClient(env);
  const auditId =
    beforeRow.id !== undefined && beforeRow.id !== null
      ? String(beforeRow.id)
      : selectorValue;
  await logSysadminAudit(sb, {
    actor,
    action: "update_location",
    target_type: "locations",
    target_id: auditId,
    before: beforeRow,
    after: afterRow
  });

  // TODO (cross-worker cache invalidation): see comments on
  // handleCreateLocation / handleUpdatePackage. signup-worker caches
  // pricing_simple_resolved for 5 minutes; a locations-side email or
  // manager edit cascades into pricing_simple via trg_sync_pricing_simple
  // but the cache won't bust for up to 5 minutes. Cross-worker
  // invalidation is still not wired — flagged in BRIEFS/INDEX.md as a
  // future brief. (Third confirmation that this gap needs its own brief.)

  const updatedAt =
    afterRow && typeof afterRow.updated_at === "string"
      ? (afterRow.updated_at as string)
      : null;

  return json({
    ok: true,
    id: beforeRow.id ?? null,
    site_number: beforeRow.site_number ?? null,
    updated_at: updatedAt,
    cascade_note:
      "pricing_simple + user_permissions updated by triggers"
  });
}

/* ============================================================
 * GET /sysadmin/api/audit-log  (Brief 30)
 *
 * Filtered read of sysadmin_audit_log. All filters AND-combined; missing
 * filters apply no constraint. Ordered occurred_at.desc. Default limit 50,
 * max 200. Offset pagination (no smart cursor; this is observation
 * tooling, not a feed).
 *
 * Filter sanitization:
 *   - actor (ilike substring): drop `,`, `(`, `)`, `*`, `%`, `_` per the
 *     existing search pattern (same posture as handleSearchUsers).
 *   - action / target_type: exact-match; validated against an allow-list
 *     so the URL space stays tight (unknown values 400).
 *   - user_id: UUID-shape regex; rejects on shape mismatch.
 *   - location_code: lowercase letters/numbers/underscore only.
 *   - since / until: Date.parse must yield a finite number; rejects on
 *     shape mismatch.
 *
 * Counting strategy: send `Prefer: count=estimated` so PostgREST returns
 * a Content-Range header like `0-49/12345`. The trailing number is the
 * estimate; we surface it as `total_estimate` (nullable on miss). Exact
 * counts would require count=exact which is more expensive at scale —
 * the audit log can grow indefinitely so estimated is the right default.
 *
 * No audit-log entry for the audit-log read itself — reading the log is
 * a read-only super_admin observation; logging reads would create a
 * feedback loop and add noise.
 * ============================================================ */

/* ============================================================
 * Form access tags (form_access_grants).
 *
 * A tag on a form grants ORG-WIDE sight of that form's submissions to whoever
 * holds the matching grant -- the queue case that location scoping cannot
 * express. See supabase/form-access-grants-01.sql.
 *
 * Written from HERE rather than forms-worker, which owns the table, because
 * this is a permission change and permission changes belong in
 * sysadmin_audit_log. That is the same call already made for
 * damage_claim_user_roles and promo_user_roles, both of which are other
 * domains' tables written by this worker for the same reason.
 * ============================================================ */

const FORM_ACCESS_TAG_RE = /^[a-z][a-z0-9_]*$/;
const MAX_FORM_ACCESS_TAGS = 20;

/** Tags a user currently holds. */
/** Admin-side security actions taken ON this user (password resets, MFA
 *  resets), newest first. These rows go back to when the actions were first
 *  audited, so they cover history the app_metadata stamp can't. */
async function fetchSecurityAuditEvents(
  env: Env,
  userId: string
): Promise<Array<{ action: string; at: string; actor_email: string | null }>> {
  const url = new URL("/rest/v1/sysadmin_audit_log", env.SUPABASE_URL);
  url.searchParams.set("target_id", `eq.${userId}`);
  url.searchParams.set("action", "in.(reset_password,reset_mfa)");
  url.searchParams.set("select", "action,occurred_at,actor_email");
  url.searchParams.set("order", "occurred_at.desc");
  url.searchParams.set("limit", "10");
  const resp = await fetch(url.toString(), {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) throw new Error(`fetchSecurityAuditEvents: ${resp.status}`);
  const rows = (await resp.json()) as Array<{
    action: string;
    occurred_at: string;
    actor_email: string | null;
  }>;
  return rows.map((r) => ({ action: r.action, at: r.occurred_at, actor_email: r.actor_email }));
}

async function fetchFormAccessTags(
  env: Env,
  userId: string
): Promise<string[]> {
  const url = new URL("/rest/v1/form_access_grants", env.SUPABASE_URL);
  url.searchParams.set("user_id", `eq.${userId}`);
  url.searchParams.set("select", "tag");
  const resp = await fetch(url.toString(), {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
    }
  });
  if (!resp.ok) {
    throw new Error(`fetchFormAccessTags: ${resp.status}`);
  }
  const rows = (await resp.json()) as { tag: string }[];
  return rows.map((r) => r.tag).filter((t) => typeof t === "string").sort();
}

/** Distinct tags in use on forms AND JotForms — what the operator may grant.
 *  Sourced from the forms themselves so tagging a form is the ONLY step needed
 *  to make a new tag grantable: no migration, no code change.
 *
 *  jotform_forms joined the list for the Golden Ticket queue
 *  (golden-ticket-01.sql): one tag table, one checkbox list. That read is
 *  fail-soft on its own -- before that migration the column does not exist,
 *  and a missing JotForm tag must not hide the custom-form ones. */
/**
 * Access tags that belong to a FEATURE rather than to a form, so no forms row
 * carries them and they would otherwise never be offered here. Granted the
 * same way (form_access_grants) and checked by the feature's own worker code.
 *   giveaways -- /admin/giveaways (apps/forms-worker/src/giveaways/admin.ts)
 */
const FEATURE_ACCESS_TAGS: readonly string[] = ["giveaways"];

async function fetchGrantableFormAccessTags(env: Env): Promise<string[]> {
  const headers = {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`
  };
  const tagUrl = (table: string) => {
    const url = new URL(`/rest/v1/${table}`, env.SUPABASE_URL);
    url.searchParams.set("access_tag", "not.is.null");
    url.searchParams.set("select", "access_tag");
    return url.toString();
  };
  const [resp, jotResp] = await Promise.all([
    fetch(tagUrl("forms"), { headers }),
    fetch(tagUrl("jotform_forms"), { headers }).catch(() => null)
  ]);
  if (!resp.ok) throw new Error(`fetchGrantableFormAccessTags: ${resp.status}`);
  const rows = (await resp.json()) as { access_tag: string | null }[];
  if (jotResp && jotResp.ok) {
    rows.push(...((await jotResp.json()) as { access_tag: string | null }[]));
  } else {
    console.warn("[sysadmin] jotform_forms access_tag read failed", jotResp?.status);
  }
  const set = new Set<string>(FEATURE_ACCESS_TAGS);
  for (const r of rows) if (r.access_tag) set.add(r.access_tag);
  return [...set].sort();
}

async function insertFormAccessGrant(
  env: Env,
  userId: string,
  tag: string,
  grantedBy: string
): Promise<void> {
  const url = new URL("/rest/v1/form_access_grants", env.SUPABASE_URL);
  // on_conflict + ignore-duplicates: re-granting what someone already holds is
  // a no-op, not a 409. A desired-state submit necessarily re-sends everything.
  url.searchParams.set("on_conflict", "user_id,tag");
  const resp = await fetch(url.toString(), {
    method: "POST",
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=ignore-duplicates,return=minimal"
    },
    body: JSON.stringify({ user_id: userId, tag, granted_by: grantedBy })
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`insertFormAccessGrant: ${resp.status}: ${t}`);
  }
}

async function deleteFormAccessGrant(
  env: Env,
  userId: string,
  tag: string
): Promise<void> {
  const url = new URL("/rest/v1/form_access_grants", env.SUPABASE_URL);
  url.searchParams.set("user_id", `eq.${userId}`);
  url.searchParams.set("tag", `eq.${tag}`);
  const resp = await fetch(url.toString(), {
    method: "DELETE",
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      Prefer: "return=minimal"
    }
  });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    throw new Error(`deleteFormAccessGrant: ${resp.status}: ${t}`);
  }
}

const ALLOWED_AUDIT_ACTIONS: ReadonlySet<string> = new Set([
  "create_user",
  "set_role_super_admin",
  "set_role_location_admin",
  "clear_role",
  "set_dc_role",
  "set_promo_role",
  "grant_tool",
  "grant_tool_noop",
  "grant_form_access",
  "revoke_form_access",
  "revoke_tool",
  "revoke_tool_noop",
  "reset_password",
  "reset_mfa",
  "create_location",
  "update_package",
  "update_packages_bulk",
  "update_location",
  "update_personnel_placement",
  "impersonation_start",
  "impersonation_mode",
  "impersonation_stop"
]);

const ALLOWED_AUDIT_TARGET_TYPES: ReadonlySet<string> = new Set([
  "user_permissions",
  "user_tool_access",
  "auth.users",
  "damage_claim_user_roles",
  "promo_user_roles",
  "form_access_grants",
  "auth_impersonation",
  "pricing_simple",
  "locations",
  "personnel_placements"
]);

// auth_impersonation rows carry the TARGET's user id in target_id, so
// filtering the log by a user shows every time someone viewed as them.
const USER_TARGET_TYPES_CSV =
  "user_permissions,user_tool_access,auth.users,damage_claim_user_roles,promo_user_roles,form_access_grants,auth_impersonation";
const LOCATION_TARGET_TYPES_CSV = "pricing_simple,locations";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

interface AuditLogResponse {
  rows: unknown[];
  total_estimate: number | null;
  next_offset: number | null;
}

async function handleSearchAuditLog(env: Env, url: URL): Promise<Response> {
  // limit / offset
  const limitRaw = url.searchParams.get("limit");
  let limit = 50;
  if (limitRaw !== null) {
    const n = Number(limitRaw);
    if (!Number.isInteger(n) || n < 1) {
      return jsonError(400, "limit must be a positive integer");
    }
    limit = Math.min(n, 200);
  }
  const offsetRaw = url.searchParams.get("offset");
  let offset = 0;
  if (offsetRaw !== null) {
    const n = Number(offsetRaw);
    if (!Number.isInteger(n) || n < 0) {
      return jsonError(400, "offset must be a non-negative integer");
    }
    offset = n;
  }

  const params: string[] = [];

  // actor — substring ilike on actor_email
  const actorRaw = (url.searchParams.get("actor") ?? "").trim();
  if (actorRaw.length > 0) {
    const actorEsc = actorRaw.replace(/[%_,()*]/g, "");
    if (actorEsc.length > 0) {
      params.push(`actor_email=ilike.${encodeURIComponent(`%${actorEsc}%`)}`);
    }
  }

  // action — exact match against allow-list
  const actionRaw = (url.searchParams.get("action") ?? "").trim();
  if (actionRaw.length > 0) {
    if (!ALLOWED_AUDIT_ACTIONS.has(actionRaw)) {
      return jsonError(400, `Unknown action: ${actionRaw}`);
    }
    params.push(`action=eq.${encodeURIComponent(actionRaw)}`);
  }

  // table — exact match against allow-list of target_type values
  const tableRaw = (url.searchParams.get("table") ?? "").trim();
  if (tableRaw.length > 0) {
    if (!ALLOWED_AUDIT_TARGET_TYPES.has(tableRaw)) {
      return jsonError(400, `Unknown table: ${tableRaw}`);
    }
    params.push(`target_type=eq.${encodeURIComponent(tableRaw)}`);
  }

  // user_id — UUID, pins target_type to user-related rows
  const userIdRaw = (url.searchParams.get("user_id") ?? "").trim();
  if (userIdRaw.length > 0) {
    if (!UUID_RE.test(userIdRaw)) {
      return jsonError(400, "user_id must be a UUID");
    }
    // AND of two constraints; PostgREST AND's repeated top-level params.
    params.push(`target_type=in.(${USER_TARGET_TYPES_CSV})`);
    params.push(`target_id=eq.${encodeURIComponent(userIdRaw)}`);
  }

  // location_code — pins target_type to pricing_simple/locations,
  // matches target_id eq or `code/%`
  const locRaw = (url.searchParams.get("location_code") ?? "").trim();
  if (locRaw.length > 0) {
    if (!LOCATION_CODE_RE.test(locRaw)) {
      return jsonError(
        400,
        "location_code must contain only lowercase letters, numbers, and underscores"
      );
    }
    params.push(`target_type=in.(${LOCATION_TARGET_TYPES_CSV})`);
    const eqArm = `target_id.eq.${locRaw}`;
    const ilikeArm = `target_id.ilike.${encodeURIComponent(`${locRaw}/%`)}`;
    params.push(`or=(${eqArm},${ilikeArm})`);
  }

  // since / until — ISO-8601, Date.parse-validated
  const sinceRaw = (url.searchParams.get("since") ?? "").trim();
  if (sinceRaw.length > 0) {
    if (!Number.isFinite(Date.parse(sinceRaw))) {
      return jsonError(400, "since must be a valid ISO-8601 timestamp");
    }
    params.push(`occurred_at=gte.${encodeURIComponent(sinceRaw)}`);
  }
  const untilRaw = (url.searchParams.get("until") ?? "").trim();
  if (untilRaw.length > 0) {
    if (!Number.isFinite(Date.parse(untilRaw))) {
      return jsonError(400, "until must be a valid ISO-8601 timestamp");
    }
    params.push(`occurred_at=lte.${encodeURIComponent(untilRaw)}`);
  }

  params.push("order=occurred_at.desc");
  params.push(`limit=${limit}`);
  if (offset > 0) {
    params.push(`offset=${offset}`);
  }
  params.push("select=*");

  const restUrl = `${env.SUPABASE_URL}/rest/v1/sysadmin_audit_log?${params.join("&")}`;
  const resp = await fetch(restUrl, {
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      Prefer: "count=estimated"
    }
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    return jsonError(500, `Audit-log fetch failed: ${resp.status} ${errText}`);
  }
  const rows = (await resp.json().catch(() => [])) as unknown[];
  const safeRows = Array.isArray(rows) ? rows : [];

  // Parse Content-Range: "0-49/12345" or "*/12345" — trailing number is total.
  let totalEstimate: number | null = null;
  const cr = resp.headers.get("Content-Range");
  if (cr) {
    const m = /\/(\d+)$/.exec(cr);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) totalEstimate = n;
    }
  }

  const nextOffset = safeRows.length < limit ? null : offset + safeRows.length;

  const body: AuditLogResponse = {
    rows: safeRows,
    total_estimate: totalEstimate,
    next_offset: nextOffset
  };
  return json(body);
}

/* ============================================================
 * Worker-local helpers
 * ============================================================ */

function stringOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t.length > 0 ? t : null;
}

/**
 * Brief 24 — coerce a JSON-body value to a non-negative finite number.
 * Accepts numbers and numeric strings; returns null for null/undefined,
 * non-finite (NaN/Infinity), or negative values. Caller uses null as
 * "validation failed; reject with a 400".
 */
function nonNegativeNumber(v: unknown): number | null {
  let n: number;
  if (typeof v === "number") {
    n = v;
  } else if (typeof v === "string" && v.trim().length > 0) {
    n = Number(v);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/* ============================================================
 * Personnel placements (PLAN_FORMS_PERSONNEL.md phase 1)
 *
 * GET   /sysadmin/api/personnel/search?q=<name>
 * PATCH /sysadmin/api/personnel
 *
 * A placement overrides what personnel_effective works out from the
 * Beekeeper title: org level (1-8), department, and where the person really
 * works (Beekeeper files office staff at sites). Level grants nothing on its
 * own -- it decides who sits above whom for confidential forms.
 *
 * Search reads personnel_effective, skips suspended people and anyone the
 * Beekeeper sync has not touched in 2 days (the sync never deletes, so a
 * stale row is someone who has left), and names their Beekeeper locations.
 * Saving with every field empty deletes the placement, so the person falls
 * back to their title's level.
 * ============================================================ */

const PLACEMENT_DEPARTMENTS: ReadonlySet<string> = new Set([
  "Executive", "HR", "Finance", "CRD", "IT", "Maintenance", "Marketing",
  "Retail", "Incidents", "Legal", "Site Operations", "Other"
]);
const PLACEMENT_WORKS_AT: ReadonlySet<string> = new Set([
  "site", "office_011", "office_101", "regional", "left"
]);

function sbHeaders(env: Env, extra: Record<string, string> = {}): Record<string, string> {
  return {
    apikey: env.SUPABASE_SERVICE_KEY,
    Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
    ...extra
  };
}

interface PersonnelEffectiveRow {
  beekeeper_user_id: string;
  display_name: string | null;
  position: string | null;
  level: number;
  level_source: "placement" | "title" | "default";
  department: string | null;
  works_at: string;
  org_unit_ids: string[] | null;
}

interface PlacementRow {
  beekeeper_user_id: string;
  level: number | null;
  department: string | null;
  works_at: string | null;
  notes: string | null;
  updated_at?: string;
  updated_by?: string | null;
}

async function handleSearchPersonnel(env: Env, url: URL): Promise<Response> {
  const raw = (url.searchParams.get("q") ?? "").trim();
  const escaped = raw.replace(/[%_,()*]/g, "");
  if (escaped.length < 2) return json([]);

  const freshSince = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const restUrl =
    `${env.SUPABASE_URL}/rest/v1/personnel_effective` +
    `?display_name=ilike.${encodeURIComponent(`*${escaped}*`)}` +
    `&suspended=is.false` +
    `&synced_at=gte.${encodeURIComponent(freshSince)}` +
    `&order=display_name.asc&limit=25` +
    `&select=beekeeper_user_id,display_name,position,level,level_source,department,works_at,org_unit_ids`;
  const resp = await fetch(restUrl, { headers: sbHeaders(env) });
  if (!resp.ok) {
    const t = await resp.text().catch(() => "");
    return jsonError(500, `Search failed: ${resp.status} ${t}`);
  }
  const rows = (await resp.json().catch(() => [])) as PersonnelEffectiveRow[];
  if (rows.length === 0) return json([]);

  const ids = rows.map((r) => r.beekeeper_user_id);
  const ouIds = [...new Set(rows.flatMap((r) => r.org_unit_ids ?? []))];

  const [placementsResp, locationsResp] = await Promise.all([
    fetch(
      `${env.SUPABASE_URL}/rest/v1/personnel_placements?beekeeper_user_id=in.(${ids.join(",")})&select=*`,
      { headers: sbHeaders(env) }
    ),
    ouIds.length
      ? fetch(
          `${env.SUPABASE_URL}/rest/v1/beekeeper_locations?org_unit_id=in.(${ouIds.join(",")})&select=org_unit_id,name,site_number`,
          { headers: sbHeaders(env) }
        )
      : Promise.resolve(null)
  ]);
  const placements = placementsResp.ok
    ? ((await placementsResp.json().catch(() => [])) as PlacementRow[])
    : [];
  const locs =
    locationsResp && locationsResp.ok
      ? ((await locationsResp.json().catch(() => [])) as {
          org_unit_id: string;
          name: string | null;
          site_number: number | null;
        }[])
      : [];
  const locName = new Map(
    locs.map((l) => [
      l.org_unit_id,
      l.site_number != null
        ? `${String(l.site_number).padStart(3, "0")} ${l.name ?? ""}`.trim()
        : (l.name ?? "Unnamed location")
    ])
  );
  const placementById = new Map(placements.map((p) => [p.beekeeper_user_id, p]));

  return json(
    rows.map((r) => ({
      beekeeper_user_id: r.beekeeper_user_id,
      display_name: r.display_name,
      position: r.position,
      level: r.level,
      level_source: r.level_source,
      department: r.department,
      works_at: r.works_at,
      locations: (r.org_unit_ids ?? []).map((id) => locName.get(id) ?? "Unnamed location"),
      placement: placementById.get(r.beekeeper_user_id) ?? null
    }))
  );
}

async function handleUpdatePlacement(
  env: Env,
  body: Record<string, unknown>,
  actor: { id: string; email: string }
): Promise<Response> {
  const id = stringOrNull(body.beekeeper_user_id);
  if (!id || !UUID_RE.test(id)) return jsonError(400, "beekeeper_user_id must be a UUID");

  let level: number | null = null;
  if (body.level !== null && body.level !== undefined && body.level !== "") {
    const n = Number(body.level);
    if (!Number.isInteger(n) || n < 1 || n > 8) return jsonError(400, "Level must be 1-8 or empty");
    level = n;
  }
  const department = stringOrNull(body.department);
  if (department && !PLACEMENT_DEPARTMENTS.has(department)) {
    return jsonError(400, `Unknown department: ${department}`);
  }
  const worksAt = stringOrNull(body.works_at);
  if (worksAt && !PLACEMENT_WORKS_AT.has(worksAt)) {
    return jsonError(400, `Unknown "works at" value: ${worksAt}`);
  }
  const notesRaw = stringOrNull(body.notes);
  const notes = notesRaw ? notesRaw.slice(0, 1000) : null;

  // The person must exist in the Beekeeper cache -- stops a bad id from
  // creating a placement nobody can ever see.
  const personResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/beekeeper_users?id=eq.${id}&select=id,display_name`,
    { headers: sbHeaders(env) }
  );
  const person = personResp.ok
    ? (((await personResp.json().catch(() => [])) as { id: string; display_name: string | null }[])[0] ?? null)
    : null;
  if (!person) return jsonError(404, "No Beekeeper employee with that id");

  const beforeResp = await fetch(
    `${env.SUPABASE_URL}/rest/v1/personnel_placements?beekeeper_user_id=eq.${id}&select=*`,
    { headers: sbHeaders(env) }
  );
  if (!beforeResp.ok) {
    const t = await beforeResp.text().catch(() => "");
    return jsonError(500, `Read failed: ${beforeResp.status} ${t}`);
  }
  const before = ((await beforeResp.json().catch(() => [])) as PlacementRow[])[0] ?? null;

  const sb = createServiceClient(env);
  const allEmpty = level === null && !department && !worksAt && !notes;

  if (allEmpty) {
    if (before) {
      const del = await fetch(
        `${env.SUPABASE_URL}/rest/v1/personnel_placements?beekeeper_user_id=eq.${id}`,
        { method: "DELETE", headers: sbHeaders(env) }
      );
      if (!del.ok) {
        const t = await del.text().catch(() => "");
        return jsonError(500, `Delete failed: ${del.status} ${t}`);
      }
      await logSysadminAudit(sb, {
        actor,
        action: "update_personnel_placement",
        target_type: "personnel_placements",
        target_id: id,
        before,
        after: null,
        notes: `Cleared placement for ${person.display_name ?? id}`
      });
    }
    return json({ ok: true, cleared: true, changed: before !== null });
  }

  const row = {
    beekeeper_user_id: id,
    level,
    department: department || null,
    works_at: worksAt || null,
    notes,
    updated_at: new Date().toISOString(),
    updated_by: actor.email
  };
  const up = await fetch(
    `${env.SUPABASE_URL}/rest/v1/personnel_placements?on_conflict=beekeeper_user_id`,
    {
      method: "POST",
      headers: sbHeaders(env, {
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=representation"
      }),
      body: JSON.stringify(row)
    }
  );
  if (!up.ok) {
    const t = await up.text().catch(() => "");
    return jsonError(500, `Save failed: ${up.status} ${t}`);
  }
  const after = ((await up.json().catch(() => [])) as PlacementRow[])[0] ?? row;
  await logSysadminAudit(sb, {
    actor,
    action: "update_personnel_placement",
    target_type: "personnel_placements",
    target_id: id,
    before,
    after,
    notes: `Placement for ${person.display_name ?? id}`
  });
  return json({ ok: true, cleared: false, placement: after });
}
