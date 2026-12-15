// Where the Booked dashboard is, for links from a recording to the post it narrates and for the app switcher.
// Both apps sit under one base domain (audio.<domain> and booked.<domain>), so it is read from this app's own
// address; VITE_BOOKED_URL overrides it. Anywhere else (localhost, a CloudFront hostname) there is no such
// address and the links are left out.
import { readySetCloudServices } from "@readysetcloud/ui";

export function bookedBaseUrl(hostname: string, override?: string): string | undefined {
  if (override && /^https?:\/\//.test(override)) return override.replace(/\/+$/, "");
  return hostname.startsWith("audio.") ? `https://booked.${hostname.slice("audio.".length)}` : undefined;
}

/** The post's page in Booked, where its narration is shown. */
export const bookedPostUrl = (base: string, contentId: string) => `${base}/content/${encodeURIComponent(contentId)}?tab=distribute`;

/** The apps the header's switcher offers: the shared registry, with Booked pointed at this deployment's own. */
export function appServices(base: string | undefined) {
  return readySetCloudServices.map((service) => (service.id === "booked" && base ? { ...service, href: base } : service));
}
