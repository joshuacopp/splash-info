"use client";

// Client wrapper that binds the signups report definition to the shared
// ReportTable (Brief 179). Exists because the definition holds functions,
// which the server page cannot pass to a client component.
//
// The trailing "PDF" column links to the signup worker's per-signup PDF
// (/admin/api/locations/{loc}/signups/{id}.pdf). The server page builds the
// URL prefix (it knows whether we're same-origin or on a dev worker URL) and
// passes it down as a string, so this file never reads env vars itself.

import { signupsReport, type SignupsReportRow } from "@splash/report-kit/reports/signups";

import { ReportTable } from "../../../_components/report/ReportTable";

export function SignupsTable({
  rows,
  pdfUrlPrefix
}: {
  rows: SignupsReportRow[];
  /** `{prefix}{id}.pdf` is the signup's PDF. */
  pdfUrlPrefix?: string;
}) {
  return (
    <ReportTable
      def={signupsReport}
      rows={rows}
      totals={["today_price"]}
      initialSort={{ id: "submitted_at", desc: true }}
      emptyText="No signups in this date range."
      extraColumns={
        pdfUrlPrefix
          ? [
              {
                id: "pdf",
                header: "PDF",
                cell: (r) =>
                  r.id == null ? null : (
                    <a
                      href={`${pdfUrlPrefix}${encodeURIComponent(String(r.id))}.pdf`}
                      target="_blank"
                      rel="noopener"
                      className="text-splash-blue hover:underline"
                    >
                      PDF
                    </a>
                  )
              }
            ]
          : []
      }
    />
  );
}
