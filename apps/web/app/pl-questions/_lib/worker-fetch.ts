// SSR + server-action calls into splash-forms for P&L Questions.
// Service-binding-first with a URL fallback for `next dev` (Brief 17 pattern),
// same shape as app/action-items/_lib/worker-fetch.ts.

import { cookies, headers } from "next/headers";
import { getCloudflareContext } from "@opennextjs/cloudflare";

import type { FlaggedLine, PlContext, QuestionDetail, QuestionListRow } from "./types";

const BASE = "/forms/api/pl-questions";

async function workerUrl(path: string): Promise<string> {
  const base = process.env.NEXT_PUBLIC_FORMS_WORKER_URL;
  if (base) return `${base}${path}`;
  const h = await headers();
  const host = h.get("host") ?? "localhost:3000";
  const proto = h.get("x-forwarded-proto") ?? "https";
  return `${proto}://${host}${path}`;
}

async function callForms(path: string, method = "GET", jsonBody?: unknown): Promise<Response> {
  const cookieStore = await cookies();
  const hdrs = new Headers();
  hdrs.set("Cookie", cookieStore.toString());
  const init: RequestInit = { method };
  if (jsonBody !== undefined) {
    hdrs.set("Content-Type", "application/json");
    init.body = JSON.stringify(jsonBody);
  }
  try {
    const { env } = await getCloudflareContext({ async: true });
    const binding = env.FORMS_WORKER;
    if (binding) {
      const internalUrl = `https://internal${path}`;
      if (method !== "GET") hdrs.set("Origin", new URL(internalUrl).origin);
      return await binding.fetch(new Request(internalUrl, { ...init, headers: hdrs }));
    }
  } catch {
    // fall through to the URL path (next dev)
  }
  const url = await workerUrl(path);
  if (method !== "GET") hdrs.set("Origin", new URL(url).origin);
  return await fetch(url, { ...init, headers: hdrs, cache: "no-store" });
}

export type WriteResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

async function write<T>(path: string, method: string, body?: unknown): Promise<WriteResult<T>> {
  const resp = await callForms(path, method, body);
  const text = await resp.text().catch(() => "");
  if (!resp.ok) {
    let code = text;
    try {
      code = (JSON.parse(text) as { error?: string }).error ?? text;
    } catch {
      // not JSON
    }
    return { ok: false, status: resp.status, error: code || String(resp.status) };
  }
  return { ok: true, data: (text ? JSON.parse(text) : {}) as T };
}

/** null = the worker refused (not signed in / no sites). */
export async function getPlContext(): Promise<PlContext | null> {
  const resp = await callForms(`${BASE}/context`);
  if (!resp.ok) return null;
  return (await resp.json()) as PlContext;
}

export async function listQuestions(params: {
  status?: string;
  location?: string;
  month?: string;
}): Promise<QuestionListRow[] | null> {
  const qs = new URLSearchParams();
  if (params.status) qs.set("status", params.status);
  if (params.location) qs.set("location", params.location);
  if (params.month) qs.set("month", params.month);
  const suffix = qs.toString() ? `?${qs}` : "";
  const resp = await callForms(`${BASE}${suffix}`);
  if (!resp.ok) return null;
  return ((await resp.json()) as { questions: QuestionListRow[] }).questions;
}

/** null = missing, or not the caller's to see (the worker doesn't say which). */
export async function getQuestionDetail(id: string): Promise<QuestionDetail | null> {
  const resp = await callForms(`${BASE}/${encodeURIComponent(id)}`);
  if (!resp.ok) return null;
  return (await resp.json()) as QuestionDetail;
}

export async function getFlagged(location: string): Promise<FlaggedLine[] | null> {
  const resp = await callForms(`${BASE}/flagged?location=${encodeURIComponent(location)}`);
  if (!resp.ok) return null;
  return ((await resp.json()) as { lines: FlaggedLine[] }).lines;
}

export function plWrite<T>(subPath: string, method: string, body?: unknown): Promise<WriteResult<T>> {
  return write<T>(`${BASE}${subPath}`, method, body);
}
