import { describe, expect, it } from "vitest";
import { googleRedirectStep, googleRedirectUrl, isAppleMobileBrowser } from "./googleRedirect";

describe("portal Google redirect", () => {
  it("keeps the original portal deep link through start and return", () => {
    const original = "https://portal.monsoonfire.com/pieces?batch=42#history";
    const start = googleRedirectUrl(original, "start");
    const callback = googleRedirectUrl(start, "return");
    expect(googleRedirectStep(new URL(start))).toBe("start");
    expect(googleRedirectStep(new URL(callback))).toBe("return");
    expect(googleRedirectUrl(callback, null)).toBe(original);
    expect(googleRedirectStep(new URL(start.replace("portal.monsoonfire.com", "localhost")))).toBeNull();
  });

  it("recognizes Chrome on iPhone and iPad desktop mode", () => {
    expect(isAppleMobileBrowser({userAgent: "Mozilla/5.0 (iPhone) CriOS/144", maxTouchPoints: 5})).toBe(true);
    expect(isAppleMobileBrowser({userAgent: "Mozilla/5.0 (Macintosh)", maxTouchPoints: 5})).toBe(true);
    expect(isAppleMobileBrowser({userAgent: "Mozilla/5.0 (Macintosh)", maxTouchPoints: 0})).toBe(false);
  });
});
