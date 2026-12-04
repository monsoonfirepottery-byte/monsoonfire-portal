import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

// Firebase's documented self-hosted helper set for storage-partitioned browsers.
// Refresh from the project's own Hosting site each time we package a release.
export async function stageFirebaseSignInHelpers(stage) {
  const files = ["auth/handler", "auth/handler.js", "auth/iframe", "auth/iframe.js",
    "auth/experiments.js", "auth/links", "auth/links.js", "firebase/init.json"];
  await Promise.all(files.map(async (file) => {
    const response = await fetch("https://monsoonfire-portal.firebaseapp.com/__/" + file,
      { redirect: "error", signal: AbortSignal.timeout(30000) });
    const expected = file.endsWith(".json") ? "json" : file.endsWith(".js") ? "javascript" : "html";
    if (!response.ok || !response.headers.get("content-type")?.includes(expected)) {
      throw new Error(`Could not stage Firebase ${file} (HTTP ${response.status}).`);
    }
    const path = join(stage, "__", file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, Buffer.from(await response.arrayBuffer()));
  }));
}
