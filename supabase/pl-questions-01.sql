-- =============================================================================
-- P&L Questions — schema
-- =============================================================================
-- Purpose
--   Site managers flag individual lines from the monthly "Monthly PLDetail"
--   workbook that they don't understand, think are miscategorized, or think are
--   wrong. The RM reviews each flagged line, with a comment thread per line.
--
--   ONLY FLAGGED LINES ARE STORED. The full P&L is never uploaded or stored:
--   the workbook is read in the browser (SheetJS) and only the lines the user
--   ticks are POSTed to the worker.
--
-- File: supabase/pl-questions-01.sql (2026-12-11). Worker: splash-forms
--   src/pl-questions/; pages: apps/web /pl-questions.
--
-- Status: APPLIED 2026-12-11 (live project). Wrapped in a single
--   transaction and is idempotent where reasonable: IF NOT EXISTS / CREATE OR
--   REPLACE / DROP TRIGGER IF EXISTS).
--
-- Access model
--   Cloudflare Workers talk to Supabase with the service key, so RLS is not
--   load-bearing. RLS is enabled on every table with NO policies
--   (deny-by-default for anon/authenticated), and all privileges are revoked
--   from anon and authenticated as a second layer.
--
-- Business rules enforced in the WORKER, not in SQL
--   * Status rollup: a submission (pl_question) becomes 'resolved' when all of
--     its items are 'resolved'.
--   * A site comment on a resolved item reopens it (item -> 'open', and the
--     submission leaves 'resolved' accordingly).
--   * Every status change writes a pl_question_event row.
--   * Dedupe conflicts (see pl_question_item indexes) are turned into a
--     friendly "this line has already been asked about" message, naming the
--     existing question (who / when / status — including drafts).
--
-- Business rules enforced IN SQL (decided 2026-12-11)
--   * Only DRAFT submissions can be deleted (trigger below). Once submitted, a
--     submission can be closed but never deleted, so its comments and audit
--     history are kept.
--   * Drafts untouched for 30 days are purged by
--     public.pl_question_purge_stale_drafts(), called daily by the worker's cron
--     with the service key. This frees lines held by abandoned drafts.
--   * Two genuinely identical lines (same JE, account and amount) collide on the
--     dedupe key. Accepted as rare; revisit (add source_row) only if it occurs.
-- =============================================================================

BEGIN;

-- -----------------------------------------------------------------------------
-- updated_at trigger function (P&L Questions only — deliberately NOT the
-- existing shared public.set_updated_at(), so this script never redefines a
-- function other tables depend on)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pl_question_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- pl_question — one submission (one site, one P&L month)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pl_question (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  location_code      text        NOT NULL,
  pl_month           date        NOT NULL
                       CONSTRAINT pl_question_pl_month_first_chk
                       CHECK (extract(day FROM pl_month) = 1),
  -- Typed manually: site logins are shared accounts, so the auth user does not
  -- identify the person.
  submitted_by_name  text,
  created_by         uuid,
  created_by_email   text,
  status             text        NOT NULL DEFAULT 'draft'
                       CONSTRAINT pl_question_status_chk
                       CHECK (status IN ('draft','submitted','in_review','resolved','closed')),
  submitted_at       timestamptz,
  resolved_at        timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  -- Target for the composite FK on pl_question_item that keeps the
  -- denormalized item.location_code in step with its submission.
  CONSTRAINT pl_question_id_location_key UNIQUE (id, location_code)
);

CREATE INDEX IF NOT EXISTS pl_question_location_month_idx
  ON public.pl_question (location_code, pl_month);
CREATE INDEX IF NOT EXISTS pl_question_status_idx
  ON public.pl_question (status);

DROP TRIGGER IF EXISTS pl_question_set_updated_at ON public.pl_question;
CREATE TRIGGER pl_question_set_updated_at
  BEFORE UPDATE ON public.pl_question
  FOR EACH ROW EXECUTE FUNCTION public.pl_question_touch_updated_at();

-- -----------------------------------------------------------------------------
-- pl_question_item — one flagged P&L detail line
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pl_question_item (
  id                  uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id         uuid          NOT NULL
                        REFERENCES public.pl_question (id) ON DELETE CASCADE,
  -- Denormalized from pl_question so the dedupe index can be enforced per site.
  location_code       text          NOT NULL,

  -- Copied from the PLDetail line (only for flagged lines)
  financial_row       text,
  type_name           text,
  account_no          text          NOT NULL,
  account_name        text,
  trans_type          text,
  transaction_date    date,
  document_no         text          NOT NULL,
  transaction_ref     text,
  vendor_name         text,
  memo                text,
  memo_2              text,
  amount              numeric(14,2) NOT NULL,
  source_sheet        text,
  source_row          int,

  -- Site input
  issue_type          text          NOT NULL
                        CONSTRAINT pl_question_item_issue_type_chk
                        CHECK (issue_type IN ('dont_understand','miscategorized','appears_wrong','other')),
  suggested_category  text,
  expected_amount     numeric(14,2),
  explanation         text,

  -- Review
  status              text          NOT NULL DEFAULT 'open'
                        CONSTRAINT pl_question_item_status_chk
                        CHECK (status IN ('open','answered','needs_info','escalated','resolved')),
  resolution_type     text
                        CONSTRAINT pl_question_item_resolution_type_chk
                        CHECK (resolution_type IN ('explained','reclass_requested','correction_requested','no_change')),
  resolved_at         timestamptz,
  resolved_by         uuid,
  resolved_by_email   text,

  created_at          timestamptz   NOT NULL DEFAULT now(),
  updated_at          timestamptz   NOT NULL DEFAULT now(),

  -- Keeps item.location_code equal to its submission's location_code.
  CONSTRAINT pl_question_item_question_location_fk
    FOREIGN KEY (question_id, location_code)
    REFERENCES public.pl_question (id, location_code) ON DELETE CASCADE,
  -- Target for the composite FKs on comment/event (item must belong to the
  -- same submission).
  CONSTRAINT pl_question_item_id_question_key UNIQUE (id, question_id)
);

-- DEDUPE (hard): the same P&L line may only be asked about once per site.
--   A journal entry (Document No. like JE442778) is posted across MANY accounts,
--   so document_no alone is NOT unique; the line is identified by
--   (location_code, document_no, account_no, amount). The browser builds the
--   matching key as `${document_no}|${account_no}|${amount.toFixed(2)}` and the
--   worker prefixes location_code. This applies across all submissions,
--   including drafts, so a line sitting in a draft blocks the same line in
--   another submission; the worker should report the existing question.
CREATE UNIQUE INDEX IF NOT EXISTS pl_question_item_dedupe_uidx
  ON public.pl_question_item (location_code, document_no, account_no, amount);

-- DEDUPE (soft): "other lines on this JE already have questions" lookup.
--   Not unique — used to warn the user, not to block them.
CREATE INDEX IF NOT EXISTS pl_question_item_location_document_idx
  ON public.pl_question_item (location_code, document_no);

CREATE INDEX IF NOT EXISTS pl_question_item_question_id_idx
  ON public.pl_question_item (question_id);
CREATE INDEX IF NOT EXISTS pl_question_item_status_idx
  ON public.pl_question_item (status);

DROP TRIGGER IF EXISTS pl_question_item_set_updated_at ON public.pl_question_item;
CREATE TRIGGER pl_question_item_set_updated_at
  BEFORE UPDATE ON public.pl_question_item
  FOR EACH ROW EXECUTE FUNCTION public.pl_question_touch_updated_at();

-- -----------------------------------------------------------------------------
-- pl_question_comment — comment thread (per item, or submission-level)
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pl_question_comment (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id     uuid        NOT NULL
                    REFERENCES public.pl_question (id) ON DELETE CASCADE,
  -- NULL = submission-level note
  item_id         uuid
                    REFERENCES public.pl_question_item (id) ON DELETE CASCADE,
  -- Editable display name (site logins are shared accounts)
  author_name     text,
  author_email    text,
  author_user_id  uuid,
  author_role     text
                    CONSTRAINT pl_question_comment_author_role_chk
                    CHECK (author_role IN ('site','rm','rd','admin')),
  body            text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- When item_id is set, it must belong to question_id (MATCH SIMPLE: not
  -- checked when item_id is NULL).
  CONSTRAINT pl_question_comment_item_question_fk
    FOREIGN KEY (item_id, question_id)
    REFERENCES public.pl_question_item (id, question_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS pl_question_comment_question_id_idx
  ON public.pl_question_comment (question_id);
CREATE INDEX IF NOT EXISTS pl_question_comment_item_id_idx
  ON public.pl_question_comment (item_id);

-- -----------------------------------------------------------------------------
-- pl_question_event — audit log
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pl_question_event (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id    uuid        NOT NULL
                   REFERENCES public.pl_question (id) ON DELETE CASCADE,
  item_id        uuid
                   REFERENCES public.pl_question_item (id) ON DELETE CASCADE,
  actor_email    text,
  actor_user_id  uuid,
  event          text        NOT NULL,
  from_status    text,
  to_status      text,
  detail         jsonb,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT pl_question_event_item_question_fk
    FOREIGN KEY (item_id, question_id)
    REFERENCES public.pl_question_item (id, question_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS pl_question_event_question_id_idx
  ON public.pl_question_event (question_id);
CREATE INDEX IF NOT EXISTS pl_question_event_item_id_idx
  ON public.pl_question_event (item_id);

-- -----------------------------------------------------------------------------
-- pl_tab_scan — diagnostic log of workbook sheet names
--   Records ONLY sheet names + hidden state (never cell data) so we can learn
--   whether a tab-name -> location mapping table is ever needed.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.pl_tab_scan (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  location_code     text,
  pl_month          date
                      CONSTRAINT pl_tab_scan_pl_month_first_chk
                      CHECK (pl_month IS NULL OR extract(day FROM pl_month) = 1),
  file_name         text,
  sheet_names       jsonb,       -- array of {"name": text, "hidden": 0|1|2}
  matched_sheet     text,
  matched           boolean     NOT NULL,
  scanned_by_email  text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS pl_tab_scan_location_month_idx
  ON public.pl_tab_scan (location_code, pl_month);

-- -----------------------------------------------------------------------------
-- Only drafts can be deleted
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pl_question_block_non_draft_delete()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.status <> 'draft' THEN
    RAISE EXCEPTION 'P&L question % is %: only drafts can be deleted (close it instead)',
      OLD.id, OLD.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS pl_question_block_non_draft_delete ON public.pl_question;
CREATE TRIGGER pl_question_block_non_draft_delete
  BEFORE DELETE ON public.pl_question
  FOR EACH ROW EXECUTE FUNCTION public.pl_question_block_non_draft_delete();

-- -----------------------------------------------------------------------------
-- Purge abandoned drafts (default: untouched for 30 days)
--   "Touched" = the latest updated_at of the draft itself or any of its items,
--   since editing a line doesn't update the parent row. Returns rows deleted.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.pl_question_purge_stale_drafts(p_days integer DEFAULT 30)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_deleted integer;
BEGIN
  IF p_days IS NULL OR p_days < 1 THEN
    RAISE EXCEPTION 'p_days must be >= 1';
  END IF;

  DELETE FROM public.pl_question q
  WHERE q.status = 'draft'
    AND greatest(
          q.updated_at,
          coalesce((SELECT max(i.updated_at)
                      FROM public.pl_question_item i
                     WHERE i.question_id = q.id), q.updated_at)
        ) < now() - make_interval(days => p_days);

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN v_deleted;
END;
$$;

REVOKE ALL ON FUNCTION public.pl_question_purge_stale_drafts(integer) FROM PUBLIC, anon, authenticated;

-- -----------------------------------------------------------------------------
-- Lock down: RLS on, no policies (deny-by-default); workers use service key
-- -----------------------------------------------------------------------------
ALTER TABLE public.pl_question         ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pl_question_item    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pl_question_comment ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pl_question_event   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pl_tab_scan         ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  public.pl_question,
  public.pl_question_item,
  public.pl_question_comment,
  public.pl_question_event,
  public.pl_tab_scan
FROM anon, authenticated;

-- -----------------------------------------------------------------------------
-- Tool grant: pl_questions
--   Sites, RMs and RDs reach P&L Questions through their email on
--   public.locations (site_email / rm_email / am_email) and need no grant.
--   The grant is for people who are on no location row but review P&L
--   questions for every site (accounting / controller). The worker treats
--   them like admin tier for this feature only.
--   Keep this list in step with VALID_TOOLS in packages/types/src/auth.ts.
-- -----------------------------------------------------------------------------
ALTER TABLE public.user_tool_access DROP CONSTRAINT IF EXISTS user_tool_access_tool_check;
ALTER TABLE public.user_tool_access ADD CONSTRAINT user_tool_access_tool_check
  CHECK (tool = ANY (ARRAY[
    'pricing', 'claims', 'pertrack', 'form_submissions', 'schedule',
    'inventory_view', 'inventory', 'inventory_admin', 'it_issues',
    'it_issues_it', 'supply_orders', 'price_match', 'pl_questions'
  ]::text[]));

-- Email: no outbound_email_routes rows are needed. An unrouted source_kind is
-- delivered by Power Automate (the M365 mailer), which is what these digests
-- want. The kinds used are 'pl-questions-submitted' and 'pl-questions-digest'.

COMMIT;
