// "Email site links" -- server wrapper: loads the site list + send history and
// mounts the checklist.

import { SiteLinkMailer } from "./SiteLinkMailer";
import { getSiteLinkState, type SiteLinkSource } from "./worker-fetch";

export async function SiteLinksPanel({ sourceType, sourceId }: { sourceType: SiteLinkSource; sourceId: string }) {
  const r = await getSiteLinkState(sourceType, sourceId);
  if ("error" in r) {
    return <p className="rounded-splash-sm bg-red-50 px-3 py-2 text-sm text-red-800">Couldn&rsquo;t load the site list: {r.error}</p>;
  }
  return <SiteLinkMailer sourceType={sourceType} sourceId={sourceId} state={r.data} />;
}
