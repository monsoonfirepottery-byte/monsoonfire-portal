const flowParameter = "mfGoogleSignIn";

// Only the live Namecheap portal hosts these Firebase helpers. Other providers
// keep their independently registered callback domains.
export function googleRedirectStep(url: URL) {
  if (url.origin !== "https://portal.monsoonfire.com") return null;
  const step = url.searchParams.get(flowParameter);
  return step === "start" || step === "return" ? step : null;
}

export function googleRedirectUrl(href: string, step: "start" | "return" | null) {
  const url = new URL(href);
  if (step) url.searchParams.set(flowParameter, step);
  else url.searchParams.delete(flowParameter);
  return url.href;
}

export function isAppleMobileBrowser(browser: Pick<Navigator, "userAgent" | "maxTouchPoints">) {
  return /iPhone|iPad|iPod/i.test(browser.userAgent) ||
    (/Macintosh/i.test(browser.userAgent) && browser.maxTouchPoints > 1);
}
