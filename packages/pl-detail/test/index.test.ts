import { describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import {
  checkMonth,
  listSheets,
  normalizeDate,
  normalizeName,
  parseAmount,
  parseSheet,
  pickSheet,
  type PlLine,
  type SheetInfo,
} from '../src/index';

// -----------------------------------------------------------------------------
// Fixture helpers
// -----------------------------------------------------------------------------

const HEADER = [
  'Financial Row',
  'Type Name',
  'Account',
  'Trans. Type',
  'Transaction Date',
  'Document No.',
  'Transaction Ref.',
  'Vendor Name',
  'Memo',
  'Memo (2)',
  'Sum of Amount',
];

type Cell = string | number | Date | null;

/** Excel serial (1900 system) for a calendar date. */
function serial(y: number, m: number, d: number): number {
  return (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86_400_000;
}

/** Prefix three empty columns (A–C) so the table starts in column D. */
function offset(row: Cell[]): Cell[] {
  return [null, null, null, ...row];
}

/** Title rows 1–3, header on row 4 (column D), then the given data rows from row 5. */
function plSheet(rows: Cell[][]): XLSX.WorkSheet {
  const aoa: Cell[][] = [
    offset(['Splash Car Wash']),
    offset(['Monthly PLDetail']),
    offset(['November 2026']),
    offset(HEADER),
    ...rows.map(offset),
  ];
  return XLSX.utils.aoa_to_sheet(aoa);
}

// Data rows (Excel row numbers in comments)
const MAIN_ROWS: Cell[][] = [
  /* 5 */ ['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE442778', '(blank)', '(blank)', 'Revenue 11-2026', '(blank)', 98765.43],
  /* 6 */ [null, null, '4030 - Car Wash Total', null, null, null, null, null, null, null, 98765.43],
  /* 7 */ [],
  /* 8 */ [null, null, '4900 - Refunds', 'Journal', serial(2026, 11, 3), 'JE442206', '(blank)', null, 'Refunds 11-2026', null, -25],
  /* 9 */ [null, null, null, 'Journal', serial(2026, 11, 10), 'JE442634', '(blank)', null, 'Refunds 11-2026', null, '-40.00'],
  /* 10 */ [null, null, null, 'Journal', '11/20/2026', 'JE442728', '(blank)', null, 'Refunds 11-2026', null, '$-15.00'],
  /* 11 */ [null, null, null, 'Journal', '11/30/2026', 'JE442778', '(blank)', null, 'Revenue 11-2026', null, -12.5],
  /* 12 */ [null, null, null, 'Journal', '2026-10-31', 'JE442874', '(blank)', null, 'Refunds 10-2026', null, '($30.00)'],
  /* 13 */ [null, null, '4900 - Refunds Total', null, null, null, null, null, null, null, -122.5],
  /* 14 */ [null, 'Income Total', null, null, null, null, null, null, null, null, 98642.93],
  /* 15 */ ['Cost of Goods Sold', 'Cost of Goods Sold', '5030 - Chemical - Car Wash', 'Bill', '11/15/2026', 'VB1563', 'Bill: 1563', 'Car Wash Solutions', 'Chemicals Nov', '(blank)', 2345.67],
  /* 16 */ [null, null, null, 'Journal', '11/30/2026', 'JE442800', '(blank)', '(blank)', 'Chem accrual', null, 500],
  /* 17 */ [null, null, '5030 - Chemical - Car Wash Total', null, null, null, null, null, null, null, 2845.67],
  /* 18 */ [null, 'Cost of Goods Sold Total', null, null, null, null, null, null, null, null, 2845.67],
  /* 19 */ ['Expense', 'Expense', '7107 - Payroll Wages', 'Journal', serial(2026, 11, 28), 'JE442900', null, null, 'Payroll 11/28', null, '(1,234.50)'],
  /* 20 */ [null, null, '7107 - Payroll Wages Total', null, null, null, null, null, null, null, -1234.5],
  /* 21 */ ['Grand Total', null, null, null, null, null, null, null, null, null, 100253.1],
];

function toBuffer(wb: XLSX.WorkBook): ArrayBuffer {
  return XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
}

function singleSheetBook(name: string, ws: XLSX.WorkSheet): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, name);
  return toBuffer(wb);
}

const MAIN_BUF = singleSheetBook('Splash Binghamton-101', plSheet(MAIN_ROWS));
const MAIN = parseSheet(MAIN_BUF, 'Splash Binghamton-101');
const byRow = (row: number): PlLine => {
  const l = MAIN.lines.find((x) => x.source_row === row);
  if (!l) throw new Error(`no line for row ${row}`);
  return l;
};

/** 3-sheet workbook: one visible site tab, two hidden tabs from other sites. */
function threeSheetBook(): ArrayBuffer {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, plSheet(MAIN_ROWS), 'Splash Binghamton-101');
  XLSX.utils.book_append_sheet(
    wb,
    plSheet([['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE999999', null, null, 'SECRET OTHER SITE', null, 111.11]]),
    'Elmira Heights',
  );
  XLSX.utils.book_append_sheet(
    wb,
    plSheet([['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE888888', null, null, 'SECRET VESTAL', null, 222.22]]),
    'Vestal',
  );
  wb.Workbook = {
    Sheets: [
      { name: 'Splash Binghamton-101', Hidden: 0 },
      { name: 'Elmira Heights', Hidden: 1 },
      { name: 'Vestal', Hidden: 2 },
    ],
  };
  return toBuffer(wb);
}

// -----------------------------------------------------------------------------
// parseSheet
// -----------------------------------------------------------------------------

describe('parseSheet — layout', () => {
  it('finds the header row at an offset column (D4) and returns all detail lines', () => {
    expect(MAIN.lines.map((l) => l.source_row)).toEqual([5, 8, 9, 10, 11, 12, 15, 16, 19]);
    expect(MAIN.warnings).toEqual([]);
  });

  it('skips subtotal, spacer and Grand Total rows (no Document No.)', () => {
    for (const row of [6, 7, 13, 14, 17, 18, 20, 21]) {
      expect(MAIN.lines.find((l) => l.source_row === row)).toBeUndefined();
    }
  });

  it('fills down Financial Row, Type Name and Account within a group', () => {
    for (const row of [8, 9, 10, 11, 12]) {
      const l = byRow(row);
      expect(l.financial_row).toBe('Income');
      expect(l.type_name).toBe('Income');
      expect(l.account_no).toBe('4900');
      expect(l.account_name).toBe('Refunds');
    }
    const accrual = byRow(16);
    expect(accrual.financial_row).toBe('Cost of Goods Sold');
    expect(accrual.type_name).toBe('Cost of Goods Sold');
    expect(accrual.account_no).toBe('5030');
  });

  it('does not carry " Total" values forward', () => {
    // After "4030 - Car Wash Total", a detail row with a blank Account must NOT
    // inherit "4030 - Car Wash" (nor the Total) — it is skipped with a warning.
    const buf = singleSheetBook(
      'S',
      plSheet([
        ['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE1', null, null, null, null, 10],
        [null, null, '4030 - Car Wash Total', null, null, null, null, null, null, null, 10],
        [null, null, null, 'Journal', '11/30/2026', 'JE2', null, null, null, null, 5],
        [null, 'Income Total', null, null, null, null, null, null, null, null, 15],
        [null, null, '4900 - Refunds', 'Journal', '11/30/2026', 'JE3', null, null, null, null, -1],
      ]),
    );
    const { lines, warnings } = parseSheet(buf, 'S');
    expect(lines.map((l) => l.document_no)).toEqual(['JE1', 'JE3']);
    expect(warnings).toEqual([expect.stringContaining('Row 7')]);
    // Type Name "Income Total" resets Type Name; Financial Row keeps carrying.
    const je3 = lines[1]!;
    expect(je3.type_name).toBeNull();
    expect(je3.financial_row).toBe('Income');
    expect(je3.account_no).toBe('4900');
  });

  it('converts literal "(blank)" to null', () => {
    const l = byRow(5);
    expect(l.transaction_ref).toBeNull();
    expect(l.vendor_name).toBeNull();
    expect(l.memo_2).toBeNull();
    expect(l.memo).toBe('Revenue 11-2026');
  });

  it('splits Account into account_no / account_name', () => {
    expect(byRow(5)).toMatchObject({ account_no: '4030', account_name: 'Car Wash' });
    expect(byRow(15)).toMatchObject({ account_no: '5030', account_name: 'Chemical - Car Wash' });
    expect(byRow(19)).toMatchObject({ account_no: '7107', account_name: 'Payroll Wages' });
  });

  it('keeps an unsplittable Account whole and warns', () => {
    const buf = singleSheetBook('S', plSheet([['X', 'Y', 'Misc', 'Journal', '11/30/2026', 'JE1', null, null, null, null, 1]]));
    const { lines, warnings } = parseSheet(buf, 'S');
    expect(lines[0]).toMatchObject({ account_no: 'Misc', account_name: null, line_key: 'JE1|Misc|1.00' });
    expect(warnings).toEqual([expect.stringContaining('Misc')]);
  });

  it('copies Bill fields', () => {
    expect(byRow(15)).toMatchObject({
      trans_type: 'Bill',
      document_no: 'VB1563',
      transaction_ref: 'Bill: 1563',
      vendor_name: 'Car Wash Solutions',
      memo: 'Chemicals Nov',
      amount: 2345.67,
      source_sheet: 'Splash Binghamton-101',
    });
  });

  it('normalizes dates from strings and Excel serials', () => {
    expect(byRow(5).transaction_date).toBe('2026-11-30'); // "11/30/2026"
    expect(byRow(8).transaction_date).toBe('2026-11-03'); // serial
    expect(byRow(12).transaction_date).toBe('2026-10-31'); // ISO string
    expect(byRow(19).transaction_date).toBe('2026-11-28'); // serial
  });

  it('parses amounts incl. $, commas and parentheses', () => {
    expect(byRow(5).amount).toBe(98765.43);
    expect(byRow(9).amount).toBe(-40);
    expect(byRow(10).amount).toBe(-15);
    expect(byRow(12).amount).toBe(-30);
    expect(byRow(19).amount).toBe(-1234.5);
  });

  it('skips rows with unparseable amounts and warns with the source row', () => {
    const buf = singleSheetBook(
      'S',
      plSheet([
        ['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE1', null, null, null, null, 'n/a'],
        [null, null, null, 'Journal', '11/30/2026', 'JE2', null, null, null, null, null],
        [null, null, null, 'Journal', '11/30/2026', 'JE3', null, null, null, null, 7],
      ]),
    );
    const { lines, warnings } = parseSheet(buf, 'S');
    expect(lines.map((l) => l.document_no)).toEqual(['JE3']);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^Row 5:.*JE1/);
    expect(warnings[1]).toMatch(/^Row 6:.*JE2/);
  });

  it('builds line_key as doc|account|amount(2dp)', () => {
    expect(byRow(5).line_key).toBe('JE442778|4030|98765.43');
    expect(byRow(9).line_key).toBe('JE442634|4900|-40.00');
    expect(byRow(19).line_key).toBe('JE442900|7107|-1234.50');
  });

  it('gives the same JE under different accounts distinct line_keys', () => {
    const je = MAIN.lines.filter((l) => l.document_no === 'JE442778');
    expect(je).toHaveLength(2);
    expect(new Set(je.map((l) => l.line_key)).size).toBe(2);
    expect(je.map((l) => l.account_no).sort()).toEqual(['4030', '4900']);
  });

  it('throws a clear error when the header row is missing', () => {
    const ws = XLSX.utils.aoa_to_sheet([['Some report'], ['Account', 'Amount'], ['4030 - Car Wash', 1]]);
    const buf = singleSheetBook('S', ws);
    expect(() => parseSheet(buf, 'S')).toThrow(/Document No\./);
  });

  it('ignores a "Document No." header below row 30', () => {
    const aoa: Cell[][] = Array.from({ length: 30 }, () => ['filler']);
    aoa.push(HEADER);
    const buf = singleSheetBook('S', XLSX.utils.aoa_to_sheet(aoa));
    expect(() => parseSheet(buf, 'S')).toThrow(/first 30 rows/);
  });

  it('matches headers case- and space-insensitively', () => {
    const header = HEADER.map((h) => `  ${h.toUpperCase().replace(/ /g, '  ')} `);
    const ws = XLSX.utils.aoa_to_sheet([header, ['Income', 'Income', '4030 - Car Wash', 'Journal', '11/30/2026', 'JE1', null, null, null, null, 3]]);
    const { lines } = parseSheet(singleSheetBook('S', ws), 'S');
    expect(lines[0]).toMatchObject({ document_no: 'JE1', account_no: '4030', amount: 3, source_row: 2 });
  });

  it('throws when the requested sheet does not exist', () => {
    expect(() => parseSheet(MAIN_BUF, 'Nope')).toThrow(/not found/);
  });
});

describe('parseSheet — multi-sheet workbook with hidden tabs', () => {
  const buf = threeSheetBook();

  it('rejects legacy .xls and CSV, where SheetJS would parse every sheet', () => {
    const wb = XLSX.read(buf, { type: 'array' });
    const xls = XLSX.write(wb, { type: 'array', bookType: 'biff8' }) as ArrayBuffer;
    const csv = XLSX.write(wb, { type: 'array', bookType: 'csv' }) as ArrayBuffer;
    for (const b of [xls, csv]) {
      expect(() => parseSheet(b, 'Splash Binghamton-101')).toThrow(/Unsupported file type/);
      expect(() => listSheets(b)).toThrow(/Unsupported file type/);
    }
  });

  it('returns only the requested sheet\'s data', () => {
    const { lines } = parseSheet(buf, 'Splash Binghamton-101');
    expect(lines).toHaveLength(MAIN.lines.length);
    expect(lines.every((l) => l.source_sheet === 'Splash Binghamton-101')).toBe(true);
    const docs = lines.map((l) => l.document_no);
    expect(docs).not.toContain('JE999999');
    expect(docs).not.toContain('JE888888');
  });

  it('can parse a hidden sheet when explicitly asked', () => {
    const { lines } = parseSheet(buf, 'Elmira Heights');
    expect(lines.map((l) => l.document_no)).toEqual(['JE999999']);
  });

  it('(guard) SheetJS `sheets` option leaves other sheets unparsed', () => {
    const wb = XLSX.read(buf, { type: 'array', sheets: 'Splash Binghamton-101' });
    for (const other of ['Elmira Heights', 'Vestal']) {
      const ws = wb.Sheets[other];
      const cells = ws ? Object.keys(ws).filter((k) => !k.startsWith('!')) : [];
      expect(cells).toEqual([]);
    }
  });
});

// -----------------------------------------------------------------------------
// listSheets / normalizeName / pickSheet
// -----------------------------------------------------------------------------

describe('listSheets', () => {
  it('lists names with hidden flags', () => {
    expect(listSheets(threeSheetBook())).toEqual([
      { name: 'Splash Binghamton-101', hidden: 0 },
      { name: 'Elmira Heights', hidden: 1 },
      { name: 'Vestal', hidden: 2 },
    ]);
  });

  it('(guard) the read it uses parses no worksheet cells but keeps hidden flags', () => {
    const wb = XLSX.read(threeSheetBook(), { type: 'array', sheets: [] });
    expect(Object.keys(wb.Sheets)).toEqual([]);
    expect(wb.Workbook?.Sheets?.map((x) => x.Hidden)).toEqual([0, 1, 2]);
  });

  it('works for .xlsb too', () => {
    const wb = XLSX.read(threeSheetBook(), { type: 'array' });
    const xlsb = XLSX.write(wb, { type: 'array', bookType: 'xlsb' }) as ArrayBuffer;
    expect(listSheets(xlsb).map((x) => x.hidden)).toEqual([0, 1, 2]);
    expect(parseSheet(xlsb, 'Splash Binghamton-101').lines).toHaveLength(MAIN.lines.length);
  });

  it('defaults hidden to 0', () => {
    expect(listSheets(MAIN_BUF)).toEqual([{ name: 'Splash Binghamton-101', hidden: 0 }]);
  });
});

describe('normalizeName', () => {
  it.each([
    ['Splash Leray-148', 'leray'],
    ['Elmira Heights', 'elmiraheights'],
    ['Splash Elmira', 'elmira'],
    ['Johnson City', 'johnsoncity'],
    ['SPLASH  Johnson City - 12 ', 'johnsoncity'],
    ['Splash-Vestal', 'vestal'],
    ['Splashdown', 'splashdown'],
  ])('%s -> %s', (input, out) => {
    expect(normalizeName(input)).toBe(out);
  });
});

describe('pickSheet', () => {
  const s = (...names: string[]): SheetInfo[] => names.map((name) => ({ name, hidden: 0 }));

  it('single sheet -> that sheet, regardless of name', () => {
    expect(pickSheet(s('Sheet1'), ['Elmira Heights'])).toEqual({ sheet: 'Sheet1', reason: 'single' });
  });

  it('matched via an alternate name', () => {
    expect(pickSheet(s('Splash Elmira', 'Vestal', 'Splash Leray-148'), ['Elmira Heights', 'Splash Elmira'])).toEqual({
      sheet: 'Splash Elmira',
      reason: 'matched',
    });
  });

  it('matched with site-number suffix', () => {
    expect(pickSheet(s('Splash Leray-148', 'Vestal'), ['LeRay'])).toEqual({ sheet: 'Splash Leray-148', reason: 'matched' });
  });

  it('no_match never falls back to the first sheet', () => {
    expect(pickSheet(s('Vestal', 'Johnson City'), ['Elmira Heights', 'Splash Elmira'])).toEqual({ sheet: null, reason: 'no_match' });
  });

  it('ambiguous when several sheets match', () => {
    expect(pickSheet(s('Elmira Heights', 'Splash Elmira', 'Vestal'), ['Elmira Heights', 'Splash Elmira'])).toEqual({
      sheet: null,
      reason: 'ambiguous',
    });
  });

  it('empty workbook -> no_match', () => {
    expect(pickSheet([], ['Vestal'])).toEqual({ sheet: null, reason: 'no_match' });
  });
});

// -----------------------------------------------------------------------------
// checkMonth and value helpers
// -----------------------------------------------------------------------------

describe('checkMonth', () => {
  it('returns lines dated outside the P&L month', () => {
    const out = checkMonth(MAIN.lines, '2026-11-01');
    expect(out.map((l) => l.document_no)).toEqual(['JE442874']);
  });

  it('ignores lines with no date', () => {
    const l = { ...MAIN.lines[0]!, transaction_date: null };
    expect(checkMonth([l], '2026-11-01')).toEqual([]);
  });

  it('rejects a malformed month', () => {
    expect(() => checkMonth([], '2026-11')).toThrow();
    expect(() => checkMonth([], '2026-11-15')).toThrow();
  });
});

describe('parseAmount', () => {
  it.each<[unknown, number | null]>([
    [12.345, 12.35],
    ['1,234.50', 1234.5],
    ['$1,234.50', 1234.5],
    ['(1,234.50)', -1234.5],
    ['($30.00)', -30],
    ['-$15', -15],
    ['$-15', -15],
    [' 7 ', 7],
    ['.5', 0.5],
    [-0.001, 0],
    ['', null],
    ['abc', null],
    ['1.2.3', null],
    ['(-5)', null],
    [null, null],
    [undefined, null],
    [Number.NaN, null],
  ])('%j -> %j', (input, out) => {
    expect(parseAmount(input)).toBe(out);
  });
});

describe('normalizeDate', () => {
  it('handles serials (1900 and 1904 systems)', () => {
    expect(normalizeDate(serial(2026, 11, 30))).toBe('2026-11-30');
    expect(normalizeDate(serial(2026, 11, 30) + 0.75)).toBe('2026-11-30'); // time part ignored
    expect(normalizeDate(serial(2026, 11, 30) - 1462, true)).toBe('2026-11-30');
  });

  it('handles JS Dates at UTC midnight and at local midnight without drift', () => {
    expect(normalizeDate(new Date(Date.UTC(2026, 10, 30)))).toBe('2026-11-30');
    expect(normalizeDate(new Date(2026, 10, 30))).toBe('2026-11-30');
    expect(normalizeDate(new Date(2026, 0, 1))).toBe('2026-01-01');
  });

  it('handles strings', () => {
    expect(normalizeDate('11/30/2026')).toBe('2026-11-30');
    expect(normalizeDate('1/5/2026')).toBe('2026-01-05');
    expect(normalizeDate('1/5/26')).toBe('2026-01-05');
    expect(normalizeDate('2026-11-30')).toBe('2026-11-30');
    expect(normalizeDate('2/30/2026')).toBeNull();
    expect(normalizeDate('Nov 30')).toBeNull();
    expect(normalizeDate('')).toBeNull();
  });
});

describe('buildWorkbook', () => {
  it('round-trips text and numbers, never as formulas', async () => {
    const { buildWorkbook } = await import('../src/index');
    const bytes = buildWorkbook({
      sheetName: 'P&L: lines/2026',
      headers: ['Memo', 'Amount'],
      rows: [['=HYPERLINK("x")', -39348.47], [null, 12]],
    });
    const XLSX = await import('xlsx');
    const wb = XLSX.read(bytes, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]!]!;
    expect(wb.SheetNames[0]).toBe('P&L  lines 2026');
    expect(ws['A2'].t).toBe('s');
    expect(ws['A2'].f).toBeUndefined();
    expect(ws['A2'].v).toBe('=HYPERLINK("x")');
    expect(ws['B2'].t).toBe('n');
    expect(ws['B2'].v).toBe(-39348.47);
  });
});
