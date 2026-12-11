import { describe, expect, it } from "vitest";

import { itemLineKey } from "./db.js";
import { parseMonth, rollupQuestionStatus, siteReplyStatus } from "./rules.js";

describe("rollupQuestionStatus", () => {
  it("resolves a submission when every item is resolved", () => {
    expect(rollupQuestionStatus("in_review", ["resolved", "resolved"])).toBe("resolved");
    expect(rollupQuestionStatus("submitted", ["resolved"])).toBe("resolved");
  });

  it("falls back to in_review when a resolved submission's item reopens", () => {
    expect(rollupQuestionStatus("resolved", ["resolved", "open"])).toBe("in_review");
  });

  it("moves submitted to in_review only when the reviewer acted", () => {
    expect(rollupQuestionStatus("submitted", ["open", "answered"])).toBe("submitted");
    expect(rollupQuestionStatus("submitted", ["open", "answered"], true)).toBe("in_review");
  });

  it("never touches drafts or closed submissions", () => {
    expect(rollupQuestionStatus("draft", ["resolved"])).toBe("draft");
    expect(rollupQuestionStatus("closed", ["open"], true)).toBe("closed");
  });

  it("does not resolve a submission with no items", () => {
    expect(rollupQuestionStatus("in_review", [])).toBe("in_review");
  });
});

describe("siteReplyStatus", () => {
  it("hands answered / waiting / resolved items back to the RM", () => {
    expect(siteReplyStatus("answered")).toBe("open");
    expect(siteReplyStatus("needs_info")).toBe("open");
    expect(siteReplyStatus("resolved")).toBe("open");
  });

  it("leaves open and escalated items alone", () => {
    expect(siteReplyStatus("open")).toBe("open");
    expect(siteReplyStatus("escalated")).toBe("escalated");
  });
});

describe("parseMonth", () => {
  it("accepts the month picker's value and the stored form", () => {
    expect(parseMonth("2026-11")).toBe("2026-11-01");
    expect(parseMonth("2026-11-01")).toBe("2026-11-01");
  });

  it("refuses anything that is not the first of a real month", () => {
    expect(parseMonth("2026-11-15")).toBeNull();
    expect(parseMonth("2026-13")).toBeNull();
    expect(parseMonth("11/2026")).toBeNull();
    expect(parseMonth(202611)).toBeNull();
  });
});

describe("itemLineKey", () => {
  // Must equal @splash/pl-detail's lineKey, which the browser uses to match a
  // sheet's lines against the flagged ones. PostgREST returns numeric as a
  // number or a string depending on the value, so both must give "x.xx".
  it("matches the browser's document|account|amount(2dp) key", () => {
    expect(itemLineKey({ document_no: "JE442778", account_no: "4030", amount: 1234.5 })).toBe(
      "JE442778|4030|1234.50"
    );
    expect(itemLineKey({ document_no: "JE1", account_no: "7107", amount: "-12.00" })).toBe("JE1|7107|-12.00");
  });
});
