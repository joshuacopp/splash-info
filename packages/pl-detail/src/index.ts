/**
 * plDetail — browser-safe reader for the "Monthly PLDetail" workbook.
 *
 * ArrayBuffer in, plain objects out. No DOM, no Node APIs; the only dependency
 * is SheetJS (`xlsx`). The full P&L never leaves the browser: callers parse a
 * single sheet here, let the user tick lines, and POST only the ticked lines.
 */
import * as XLSX from 'xlsx';

export interface SheetInfo {
  name: string;
  /** 0 = visible, 1 = hidden, 2 = "very hidden" */
  hidden: 0 | 1 | 2;
}

export type PickReason = 'single' | 'matched' | 'no_match' | 'ambiguous';

export interface PickResult {
  sheet: string | null;
  reason: PickReason;
}

export interface PlLine {
  financial_row: string | null;
  type_name: string | null;
  account_no: string;
  account_name: string | null;
  trans_type: string | null;
  /** ISO "YYYY-MM-DD", or null if blank/unparseable */
  transaction_date: string | null;
  document_no: string;
  transaction_ref: string | null;
  vendor_name: string | null;
  memo: string | null;
  memo_2: string | null;
  amount: number;
  source_sheet: string;
  /** 1-based Excel row number */
  source_row: number;
  /** `${document_no}|${account_no}|${amount.toFixed(2)}` — server prefixes location_code */
  line_key: string;
}

export interface ParseResult {
  lines: PlLine[];
  warnings: string[];
}

// -----------------------------------------------------------------------------
// Header mapping
// -----------------------------------------------------------------------------

type Field =
  | 'financial_row'
  | 'type_name'
  | 'account'
  | 'trans_type'
  | 'transaction_date'
  | 'document_no'
  | 'transaction_ref'
  | 'vendor_name'
  | 'memo'
  | 'memo_2'
  | 'amount';

/** Header text (normalized with normHeader) -> field. */
const HEADER_MAP: Record<string, Field> = {
  'financialrow': 'financial_row',
  'typename': 'type_name',
  'account': 'account',
  'trans.type': 'trans_type',
  'transtype': 'trans_type',
  'transactiondate': 'transaction_date',
  'documentno.': 'document_no',
  'documentno': 'document_no',
  'transactionref.': 'transaction_ref',
  'transactionref': 'transaction_ref',
  'vendorname': 'vendor_name',
  'memo': 'memo',
  'memo(2)': 'memo_2',
  'memo2': 'memo_2',
  'sumofamount': 'amount',
};

const REQUIRED_FIELDS: Field[] = ['document_no', 'account', 'amount'];
const OPTIONAL_FIELDS: Field[] = [
  'financial_row',
  'type_name',
  'trans_type',
  'transaction_date',
  'transaction_ref',
  'vendor_name',
  'memo',
  'memo_2',
];
/** Pivot-style group columns, outermost first. Filled down; " Total" rows reset. */
const FILL_DOWN: Field[] = ['financial_row', 'type_name', 'account'];

const HEADER_SCAN_ROWS = 30;
const DOC_NO_HEADER = normHeader('Document No.');

function normHeader(s: string): string {
  return s.toLowerCase().replace(/\s+/g, '');
}

// -----------------------------------------------------------------------------
// Public API
// -----------------------------------------------------------------------------

/**
 * Sheet names + hidden state, without parsing any worksheet cells.
 *
 * Note: `{ bookSheets: true }` would be the obvious option, but SheetJS then
 * omits `wb.Workbook.Sheets`, so the hidden flags are lost. `{ sheets: [] }`
 * reads only the workbook part (names + visibility) and skips every worksheet
 * for ZIP-based workbooks (see assertZipWorkbook).
 */
export function listSheets(data: ArrayBuffer): SheetInfo[] {
  assertZipWorkbook(data);
  const wb = XLSX.read(data, { type: 'array', sheets: [] });
  return wb.SheetNames.map((name, i) => {
    const h = wb.Workbook?.Sheets?.[i]?.Hidden ?? 0;
    const hidden: 0 | 1 | 2 = h === 1 ? 1 : h === 2 ? 2 : 0;
    return { name, hidden };
  });
}

/**
 * Normalize a sheet or location name for matching:
 * lowercase, strip a leading "splash", strip a trailing "-123" site-number
 * suffix, remove all non-alphanumerics.
 *   "Splash Leray-148" -> "leray", "Elmira Heights" -> "elmiraheights"
 */
export function normalizeName(s: string): string {
  return s
    .toLowerCase()
    .trim()
    .replace(/^splash(?![a-z0-9])[^a-z0-9]*/, '')
    .replace(/\s*-\s*\d+\s*$/, '')
    .replace(/[^a-z0-9]/g, '');
}

/**
 * Choose the sheet for a location. Never falls back to "first sheet" when the
 * workbook has several.
 */
export function pickSheet(sheets: SheetInfo[], candidateNames: string[]): PickResult {
  if (sheets.length === 1) return { sheet: sheets[0]!.name, reason: 'single' };

  const wanted = new Set(candidateNames.map(normalizeName).filter((n) => n !== ''));
  const matches = sheets.filter((s) => {
    const n = normalizeName(s.name);
    return n !== '' && wanted.has(n);
  });

  if (matches.length === 1) return { sheet: matches[0]!.name, reason: 'matched' };
  if (matches.length === 0) return { sheet: null, reason: 'no_match' };
  return { sheet: null, reason: 'ambiguous' };
}

/**
 * Parse ONE sheet of the PLDetail workbook. Other sheets are never parsed
 * (`sheets` read option), since workbooks may carry other sites' hidden tabs.
 */
export function parseSheet(data: ArrayBuffer, sheetName: string): ParseResult {
  assertZipWorkbook(data);
  const wb = XLSX.read(data, {
    type: 'array',
    sheets: sheetName,
    cellDates: false,
    cellFormula: false,
    cellHTML: false,
    cellText: false,
  });
  const ws = wb.Sheets[sheetName];
  if (!ws || !wb.SheetNames.includes(sheetName)) {
    throw new Error(`Sheet "${sheetName}" was not found in the workbook.`);
  }
  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const warnings: string[] = [];
  const lines: PlLine[] = [];

  if (!ws['!ref']) {
    throw new Error(`Sheet "${sheetName}" is empty; could not find the "Document No." header row.`);
  }
  const range = XLSX.utils.decode_range(ws['!ref']);
  const cellValue = (r: number, c: number): unknown => ws[XLSX.utils.encode_cell({ r, c })]?.v;

  // --- locate header row (first 30 rows of the sheet) ---
  let headerRow = -1;
  const scanEnd = Math.min(range.e.r, HEADER_SCAN_ROWS - 1);
  outer: for (let r = Math.max(0, range.s.r); r <= scanEnd; r++) {
    for (let c = range.s.c; c <= range.e.c; c++) {
      const v = cellValue(r, c);
      if (typeof v === 'string' && normHeader(v.trim()) === DOC_NO_HEADER) {
        headerRow = r;
        break outer;
      }
    }
  }
  if (headerRow < 0) {
    throw new Error(
      `Could not find the "Document No." header row in the first ${HEADER_SCAN_ROWS} rows of sheet "${sheetName}". ` +
        'Is this the Monthly PLDetail workbook?',
    );
  }

  // --- map columns by header text ---
  const col: Partial<Record<Field, number>> = {};
  for (let c = range.s.c; c <= range.e.c; c++) {
    const v = cellValue(headerRow, c);
    if (typeof v !== 'string') continue;
    const field = HEADER_MAP[normHeader(v.trim())];
    if (field && col[field] === undefined) col[field] = c;
  }
  const missingRequired = REQUIRED_FIELDS.filter((f) => col[f] === undefined);
  if (missingRequired.length) {
    throw new Error(
      `Sheet "${sheetName}" header row ${headerRow + 1} is missing required column(s): ${missingRequired
        .map(fieldLabel)
        .join(', ')}.`,
    );
  }
  for (const f of OPTIONAL_FIELDS) {
    if (col[f] === undefined) warnings.push(`Column "${fieldLabel(f)}" not found; values will be empty.`);
  }

  const raw = (r: number, f: Field): unknown => (col[f] === undefined ? undefined : cellValue(r, col[f]!));

  // --- walk data rows ---
  const carry: Partial<Record<Field, string | null>> = {};
  for (let r = headerRow + 1; r <= range.e.r; r++) {
    const excelRow = r + 1;

    // Fill-down for the pivot group columns (applies to every row, including
    // subtotal/spacer rows). A new value at one level resets inner levels.
    FILL_DOWN.forEach((f, level) => {
      const v = raw(r, f);
      if (isEmpty(v)) return; // blank -> keep carrying
      const s = cleanText(v); // "(blank)" -> null
      const isTotal = s !== null && /\sTotal$/i.test(s);
      carry[f] = isTotal ? null : s;
      for (const inner of FILL_DOWN.slice(level + 1)) carry[inner] = null;
    });

    const documentNo = cleanText(raw(r, 'document_no'));
    if (documentNo === null) continue; // subtotal / spacer row

    const account = carry.account ?? null;
    if (account === null) {
      warnings.push(`Row ${excelRow}: no Account for document ${documentNo}; row skipped.`);
      continue;
    }

    const amount = parseAmount(raw(r, 'amount'));
    if (amount === null) {
      warnings.push(
        `Row ${excelRow}: could not read amount ${JSON.stringify(raw(r, 'amount') ?? '')} for document ${documentNo}; row skipped.`,
      );
      continue;
    }

    let accountNo: string;
    let accountName: string | null;
    const m = /^(\d+)\s*-\s*(.+)$/.exec(account);
    if (m) {
      accountNo = m[1]!;
      accountName = m[2]!.trim();
    } else {
      accountNo = account;
      accountName = null;
      warnings.push(`Row ${excelRow}: account "${account}" is not in "#### - Name" form; using it as the account number.`);
    }

    const rawDate = raw(r, 'transaction_date');
    const transactionDate = normalizeDate(rawDate, date1904);
    if (transactionDate === null && !isEmpty(rawDate) && cleanText(rawDate) !== null) {
      warnings.push(`Row ${excelRow}: could not read transaction date ${JSON.stringify(rawDate)}.`);
    }

    lines.push({
      financial_row: carry.financial_row ?? null,
      type_name: carry.type_name ?? null,
      account_no: accountNo,
      account_name: accountName,
      trans_type: cleanText(raw(r, 'trans_type')),
      transaction_date: transactionDate,
      document_no: documentNo,
      transaction_ref: cleanText(raw(r, 'transaction_ref')),
      vendor_name: cleanText(raw(r, 'vendor_name')),
      memo: cleanText(raw(r, 'memo')),
      memo_2: cleanText(raw(r, 'memo_2')),
      amount,
      source_sheet: sheetName,
      source_row: excelRow,
      line_key: lineKey(documentNo, accountNo, amount),
    });
  }

  return { lines, warnings };
}

/**
 * Lines whose transaction_date falls outside the given P&L month
 * ("YYYY-MM-01"). Lines with no date are not returned (can't tell).
 */
export function checkMonth(lines: PlLine[], plMonth: string): PlLine[] {
  const m = /^(\d{4})-(\d{2})-01$/.exec(plMonth);
  if (!m) throw new Error(`plMonth must look like YYYY-MM-01, got "${plMonth}".`);
  const prefix = `${m[1]}-${m[2]}-`;
  return lines.filter((l) => l.transaction_date !== null && !l.transaction_date.startsWith(prefix));
}

/**
 * Only ZIP-based workbooks (.xlsx / .xlsm / .xlsb) are accepted. SheetJS
 * honours the `sheets` read option for these, so other tabs are never parsed.
 * For legacy .xls (BIFF) and CSV/HTML it parses EVERY sheet regardless, which
 * would load other sites' hidden tabs into memory — so we refuse them.
 */
function assertZipWorkbook(data: ArrayBuffer): void {
  const b = new Uint8Array(data, 0, Math.min(4, data.byteLength));
  if (!(b.length === 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04)) {
    throw new Error('Unsupported file type: please use the .xlsx (Excel Workbook) version of the PLDetail file ' +
        '(legacy .xls, CSV and password-protected workbooks are not supported).');
  }
}

// -----------------------------------------------------------------------------
// Value helpers (exported for tests / reuse)
// -----------------------------------------------------------------------------

export function lineKey(documentNo: string, accountNo: string, amount: number): string {
  return `${documentNo}|${accountNo}|${amount.toFixed(2)}`;
}

/**
 * Number, or string with $, commas, spaces, leading "-" or (parentheses) for
 * negatives -> number rounded to cents. null if unparseable.
 */
export function parseAmount(v: unknown): number | null {
  let n: number;
  if (typeof v === 'number') {
    n = v;
  } else if (typeof v === 'string') {
    let s = v.trim();
    let negative = false;
    const paren = /^\((.*)\)$/.exec(s);
    if (paren) {
      negative = true;
      s = paren[1]!.trim();
    }
    s = s.replace(/[$,\s]/g, '');
    if (s.startsWith('-')) {
      if (negative) return null; // "(-5)" is nonsense
      negative = true;
      s = s.slice(1);
    }
    if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
    n = Number(s);
    if (negative) n = -n;
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  const rounded = Number(n.toFixed(2));
  return Object.is(rounded, -0) ? 0 : rounded;
}

const MS_PER_DAY = 86_400_000;

/**
 * Excel serial, JS Date, or "M/D/YYYY" / "YYYY-MM-DD" string -> "YYYY-MM-DD".
 * Uses UTC arithmetic throughout so the result never drifts with the browser's
 * timezone. A Date is rounded to the nearest UTC midnight, so both UTC-midnight
 * Dates and SheetJS-style local-midnight Dates map to the intended day for any
 * UTC offset up to ±12h. (parseSheet reads with cellDates:false, so workbook
 * dates arrive as serials and never take the Date path.)
 */
export function normalizeDate(v: unknown, date1904 = false): string | null {
  if (v instanceof Date) {
    const t = v.getTime();
    if (Number.isNaN(t)) return null;
    return isoFromUtcMs(Math.round(t / MS_PER_DAY) * MS_PER_DAY);
  }
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    const days = Math.floor(v);
    let epoch: number;
    if (date1904) epoch = Date.UTC(1904, 0, 1);
    else if (days >= 61) epoch = Date.UTC(1899, 11, 30); // after Excel's fake 1900-02-29
    else epoch = Date.UTC(1899, 11, 31);
    return isoFromUtcMs(epoch + days * MS_PER_DAY);
  }
  if (typeof v === 'string') {
    const s = v.trim();
    let y: number, mo: number, d: number;
    let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
    if (m) {
      mo = Number(m[1]);
      d = Number(m[2]);
      y = Number(m[3]);
      if (m[3]!.length === 2) y += 2000;
    } else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/.exec(s))) {
      y = Number(m[1]);
      mo = Number(m[2]);
      d = Number(m[3]);
    } else {
      return null;
    }
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return isoFromUtcMs(dt.getTime());
  }
  return null;
}

function isoFromUtcMs(ms: number): string {
  const d = new Date(ms);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isEmpty(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

/** Trimmed string; empty or literal "(blank)" -> null. */
function cleanText(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  const s = (v instanceof Date ? (normalizeDate(v) ?? '') : String(v)).trim();
  if (s === '' || s.toLowerCase() === '(blank)') return null;
  return s;
}

function fieldLabel(f: Field): string {
  switch (f) {
    case 'financial_row': return 'Financial Row';
    case 'type_name': return 'Type Name';
    case 'account': return 'Account';
    case 'trans_type': return 'Trans. Type';
    case 'transaction_date': return 'Transaction Date';
    case 'document_no': return 'Document No.';
    case 'transaction_ref': return 'Transaction Ref.';
    case 'vendor_name': return 'Vendor Name';
    case 'memo': return 'Memo';
    case 'memo_2': return 'Memo (2)';
    case 'amount': return 'Sum of Amount';
  }
}

// ---------------------------------------------------------------------------
// Writing: a plain one-sheet workbook (used to export flagged lines so they
// can be emailed to people outside Splash, e.g. a vendor for an invoice).
// ---------------------------------------------------------------------------

export type ExportCell = string | number | null;

export interface ExportSheet {
  sheetName: string;
  headers: string[];
  rows: ExportCell[][];
  /** Column widths in characters, one per header (optional). */
  widths?: number[];
}

/**
 * Build an .xlsx file. Text cells are written as TEXT (type "s"), never as
 * formulas, so a memo that starts with "=" cannot run anything when the file
 * is opened. Numbers stay numbers so totals and filters work.
 */
export function buildWorkbook(sheet: ExportSheet): ArrayBuffer {
  const aoa: ExportCell[][] = [sheet.headers, ...sheet.rows];
  const ws = XLSX.utils.aoa_to_sheet(aoa.map((r) => r.map((c) => (c === null ? '' : c))));
  if (sheet.widths) ws['!cols'] = sheet.widths.map((wch) => ({ wch }));
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: aoa.length - 1, c: sheet.headers.length - 1 } }),
  };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, sheet.sheetName.replace(/[\/?*[\]:]/g, ' ').slice(0, 31) || 'Sheet1');
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}
