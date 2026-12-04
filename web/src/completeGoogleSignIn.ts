import { getRedirectResult, signInWithRedirect } from "firebase/auth";
import { auth, ensureAuthPersistence, googleProvider } from "./firebase";
import { googleRedirectUrl } from "./lib/googleRedirect";

export async function completeGoogleSignIn(root: HTMLElement, step: "start" | "return") {
  const original = googleRedirectUrl(location.href, null);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.textContent = step === "start" ? "Opening Google sign-in…" : "Finishing Google sign-in…";
  root.replaceChildren(status);
  try {
    if (step === "start") {
      if (await ensureAuthPersistence() === "none") {
        throw new Error("Allow site storage in this tab to sign in with Google.");
      }
      // Firebase captures the current URL as its return destination. An
      // interrupted return must never launch another sign-in automatically.
      history.replaceState(null, "", googleRedirectUrl(original, "return"));
      await signInWithRedirect(auth, googleProvider);
      return;
    }
    const result = await getRedirectResult(auth);
    if (!result?.user) throw new Error("Google sign-in was interrupted. Please try again.");
    location.replace(original);
  } catch (error) {
    status.textContent = error instanceof Error ? error.message : "Google sign-in could not finish.";
    const back = document.createElement("a");
    back.href = original;
    back.textContent = "Return to portal sign-in";
    root.append(back);
  }
}
