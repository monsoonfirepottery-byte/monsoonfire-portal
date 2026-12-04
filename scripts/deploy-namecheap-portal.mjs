#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageFirebaseSignInHelpers } from "./lib/firebase-sign-in-helpers.mjs";
import {
  loadPortalAutomationEnv,
  resolveNamecheapSshKeyPath,
  resolvePortalAutomationEnvPath,
} from "./lib/runtime-secrets.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const repoRoot = resolve(__dirname, "..");
const defaultPortalAutomationEnvPath = resolvePortalAutomationEnvPath();

const defaults = {
  server: process.env.WEBSITE_DEPLOY_SERVER || "monsggbd@66.29.137.142",
  port: Number.parseInt(process.env.WEBSITE_DEPLOY_PORT || "", 10) || 21098,
  key: process.env.WEBSITE_DEPLOY_KEY || "",
  remotePath: process.env.WEBSITE_DEPLOY_REMOTE_PATH || "portal/",
  portalUrl: process.env.PORTAL_DEPLOY_URL || "https://portal.monsoonfire.com",
  noBuild: false,
  verify: false,
  promotionGate: true,
  preflight: true,
  autoRollback: true,
  rollbackVerify: true,
  evidencePack: true,
  verifyArgs: [],
  preflightReport: resolve(repoRoot, "output", "qa", "deploy-preflight.json"),
  cutoverVerifyReport: resolve(repoRoot, "output", "qa", "post-deploy-cutover-verify.json"),
  promotionReport: resolve(repoRoot, "output", "qa", "post-deploy-promotion-gate.json"),
  rollbackReport: resolve(repoRoot, "output", "qa", "post-deploy-rollback.json"),
  rollbackVerifyReport: resolve(repoRoot, "output", "qa", "post-deploy-rollback-verify.json"),
  evidenceJson: resolve(repoRoot, "artifacts", "deploy-evidence-latest.json"),
  evidenceMd: resolve(repoRoot, "artifacts", "deploy-evidence-latest.md"),
};

const options = parseArgs(process.argv.slice(2));
if (options.help) {
  printHelp();
  process.exit(0);
}
if (options.benchmarkProbe) {
  emitBenchmarkProbe(options);
  process.exit(0);
}
const portalEnvLoad = loadPortalAutomationEnv();

const FIREBASE_WEB_APP_ID = "1:667865114946:web:7275b02c9345aa975200db";
const FIREBASE_PROJECT_ID = "monsoonfire-portal";
const FIREBASE_API_KEY_REGEX = /^AIza[0-9A-Za-z_-]{20,}$/;
const FIREBASE_COMPILED_KEY_REGEX = /AIza[0-9A-Za-z_-]{20,}/g;
const FIREBASE_MISSING_KEY_TOKEN = "MISSING_VITE_FIREBASE_API_KEY";

if (!options.server.trim()) {
  fail("Missing --server (or WEBSITE_DEPLOY_SERVER).");
}
if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
  fail(`Invalid --port value: ${options.port}`);
}

const keyResolution = resolveNamecheapSshKeyPath({
  explicitPath: options.key,
  server: options.server,
});
const keyPath = keyResolution.path;
if (!keyResolution.exists) {
  fail(`SSH key not found: ${keyPath}\nChecked source: ${keyResolution.source}`);
}
if (portalEnvLoad.loaded) {
  process.stdout.write(`Loaded portal automation env: ${portalEnvLoad.path}\n`);
}
process.stdout.write(`Using SSH key source: ${keyResolution.source} (${keyPath})\n`);
const remotePathWithSlash = ensureTrailingSlash(options.remotePath);
const remoteTarget = `${options.server}:${options.remotePath}`;
const remoteRollbackPath = buildRemoteRollbackPath(options.remotePath);
const remoteRollbackPathWithSlash = ensureTrailingSlash(remoteRollbackPath);
const remoteUploadDirName = "staging";
const remoteUploadPath = `${remotePathWithSlash}${remoteUploadDirName}`;
assertSafeRemotePath(options.remotePath, "remote deploy path");
assertSafeRemotePath(remoteRollbackPath, "remote rollback path");
assertSafeRemoteName(remoteUploadDirName, "remote upload directory name");

const webDist = resolve(repoRoot, "web", "dist");
const htaccessTemplate = resolve(repoRoot, "web", "deploy", "namecheap", ".htaccess");
const studioBrainBridgeSourceDir = resolve(repoRoot, "web", "deploy", "namecheap", "__studio-brain");
const wellKnownSourceDir = resolve(repoRoot, "website", ".well-known");
const requiredWellKnownFiles = ["apple-app-site-association", "assetlinks.json"];
if (!existsSync(htaccessTemplate)) {
  fail(`Missing template: ${htaccessTemplate}`);
}
if (!existsSync(studioBrainBridgeSourceDir)) {
  fail(`Missing Studio Brain bridge source directory: ${studioBrainBridgeSourceDir}`);
}
if (!existsSync(wellKnownSourceDir)) {
  fail(`Missing well-known source directory: ${wellKnownSourceDir}`);
}
for (const fileName of requiredWellKnownFiles) {
  const sourcePath = resolve(wellKnownSourceDir, fileName);
  if (!existsSync(sourcePath)) {
    fail(`Missing well-known source file: ${sourcePath}`);
  }
}

const stageRoot = mkdtempSync(join(tmpdir(), "mf-namecheap-portal-"));
const stageDir = resolve(stageRoot, "staging");
let deploymentError = null;
let promotionGateFailure = null;
let remoteRollbackSnapshotCreated = false;
let rollbackSummary = {
  status: "not_needed",
  triggeredBy: "",
  rollbackApplied: false,
  rollbackExitCode: 0,
  rollbackVerify: {
    attempted: false,
    exitCode: 0,
  },
  details: "",
};

try {
  if (options.preflight) {
    const preflightArgs = [
      resolve(repoRoot, "scripts", "deploy-preflight.mjs"),
      "--target",
      "namecheap-portal",
      "--json",
      "--report",
      options.preflightReport,
    ];
    if (!options.promotionGate) {
      preflightArgs.push("--skip-promotion-gate");
    }

    run("node", preflightArgs, {
      label: "Running deploy preflight",
    });
  }

  const resolvedFirebaseApiKey = resolveFirebaseWebApiKey();
  const resolvedFirebaseAuthDomain = resolveFirebaseAuthDomain();
  process.stdout.write(`Using Firebase Web API key source: ${resolvedFirebaseApiKey.source}\n`);
  process.stdout.write(
    resolvedFirebaseAuthDomain.domain
      ? `Using Firebase Auth domain source: ${resolvedFirebaseAuthDomain.source} (${resolvedFirebaseAuthDomain.domain})\n`
      : "Using Firebase Auth domain source: default web fallback\n"
  );

  if (!options.noBuild) {
    run("npm", ["--prefix", "web", "run", "build"], {
      label: "Building web/dist",
      env: {
        ...process.env,
        VITE_FIREBASE_API_KEY: resolvedFirebaseApiKey.key,
        ...(resolvedFirebaseAuthDomain.domain ? { VITE_AUTH_DOMAIN: resolvedFirebaseAuthDomain.domain } : {}),
      },
    });
  }

  if (!existsSync(webDist)) {
    fail(`Missing build output: ${webDist}`);
  }
  assertFirebaseApiKeyIsEmbedded(webDist);

  cpSync(webDist, stageDir, { recursive: true });
  await stageFirebaseSignInHelpers(stageDir);
  cpSync(htaccessTemplate, resolve(stageDir, ".htaccess"));
  cpSync(studioBrainBridgeSourceDir, resolve(stageDir, "__studio-brain"), { recursive: true });
  // Use website/.well-known as the single source and mirror both paths for host compatibility.
  cpSync(wellKnownSourceDir, resolve(stageDir, ".well-known"), { recursive: true });
  cpSync(wellKnownSourceDir, resolve(stageDir, "well-known"), { recursive: true });

  run("ssh", [
    "-i",
    keyPath,
    "-p",
    String(options.port),
    "-o",
    "StrictHostKeyChecking=accept-new",
    options.server,
    `mkdir -p ${shellQuote(options.remotePath)}`,
  ], {
    label: "Ensuring remote deploy path exists",
  });

  if (options.autoRollback && options.promotionGate) {
    run("ssh", [
      "-i",
      keyPath,
      "-p",
      String(options.port),
      "-o",
      "StrictHostKeyChecking=accept-new",
      options.server,
      [
        `rm -rf ${shellQuote(remoteRollbackPath)}`,
        `mkdir -p ${shellQuote(remoteRollbackPath)}`,
        `if [ -d ${shellQuote(options.remotePath)} ]; then cp -a ${shellQuote(`${remotePathWithSlash}.`)} ${shellQuote(remoteRollbackPathWithSlash)}; fi`,
      ].join(" && "),
    ], {
      label: "Capturing pre-deploy rollback snapshot",
    });
    remoteRollbackSnapshotCreated = true;
  }

  run(
    "scp",
    [
      "-i",
      keyPath,
      "-P",
      String(options.port),
      "-r",
      stageDir,
      `${options.server}:${options.remotePath}`,
    ],
    { label: `Uploading ${stageDir} -> ${remoteTarget}` }
  );

  // Shared hosting serves static files outside the SSH user's process. scp can
  // preserve an owner-only directory mode, which makes an otherwise complete
  // upload look like a LiteSpeed 404. Keep the deployed tree publicly readable
  // and its directories traversable before promoting it.
  run("ssh", [
    "-i",
    keyPath,
    "-p",
    String(options.port),
    "-o",
    "StrictHostKeyChecking=accept-new",
    options.server,
    `chmod -R u=rwX,g=rX,o=rX ${shellQuote(remoteUploadPath)}`,
  ], {
    label: "Setting public portal file permissions",
  });

  run("ssh", [
    "-i",
    keyPath,
    "-p",
    String(options.port),
    "-o",
    "StrictHostKeyChecking=accept-new",
    options.server,
    [
      `mkdir -p ${shellQuote(options.remotePath)}`,
      `find ${shellQuote(options.remotePath)} -mindepth 1 -maxdepth 1 ! -name ${shellQuote(remoteUploadDirName)} ! -name portal-automation-status.json -exec rm -rf -- {} +`,
      `if [ -d ${shellQuote(remoteUploadPath)} ]; then cp -a ${shellQuote(`${remoteUploadPath}/.`)} ${shellQuote(remotePathWithSlash)} && rm -rf ${shellQuote(remoteUploadPath)}; else exit 1; fi`,
    ].join(" && "),
  ], {
    label: `Promoting uploaded bundle into ${remoteTarget}`,
  });

  if (options.verify) {
    const verifyScript = resolve(repoRoot, "web", "deploy", "namecheap", "verify-cutover.mjs");
    const verifyArgs = [
      "--portal-url",
      options.portalUrl,
      "--report-path",
      options.cutoverVerifyReport,
      ...options.verifyArgs,
    ];
    run("node", [verifyScript, ...verifyArgs], {
      label: "Running cutover verification",
    });
  }

  if (options.promotionGate) {
    const promotionResult = run(
      "node",
      [
        resolve(repoRoot, "scripts", "post-deploy-promotion-gate.mjs"),
        "--base-url",
        options.portalUrl,
        "--report",
        options.promotionReport,
        "--json",
      ],
      {
        label: "Running post-deploy promotion gate",
        allowFailure: true,
      }
    );

    if (!promotionResult.ok) {
      promotionGateFailure = {
        exitCode: promotionResult.status,
      };
      rollbackSummary = {
        status: "required",
        triggeredBy: "promotion-gate-failure",
        rollbackApplied: false,
        rollbackExitCode: 0,
        rollbackVerify: {
          attempted: false,
          exitCode: 0,
        },
        details: "Promotion gate failed after deploy.",
      };

      if (options.autoRollback) {
        const rollbackResult = run(
          "ssh",
          [
            "-i",
            keyPath,
            "-p",
            String(options.port),
            "-o",
            "StrictHostKeyChecking=accept-new",
            options.server,
            [
              `mkdir -p ${shellQuote(options.remotePath)}`,
              `find ${shellQuote(options.remotePath)} -mindepth 1 -maxdepth 1 ! -name portal-automation-status.json -exec rm -rf -- {} +`,
              `if [ -d ${shellQuote(remoteRollbackPath)} ]; then cp -a ${shellQuote(`${remoteRollbackPathWithSlash}.`)} ${shellQuote(remotePathWithSlash)}; fi`,
            ].join(" && "),
          ],
          {
            label: "Auto-rollback: restoring pre-deploy snapshot",
            allowFailure: true,
          }
        );

        rollbackSummary.rollbackApplied = rollbackResult.ok;
        rollbackSummary.rollbackExitCode = rollbackResult.status;
        rollbackSummary.status = rollbackResult.ok ? "rolled_back" : "rollback_failed";
        rollbackSummary.details = rollbackResult.ok
          ? "Rollback applied because promotion gate failed."
          : "Rollback attempted but failed.";

        if (rollbackResult.ok && options.rollbackVerify) {
          rollbackSummary.rollbackVerify.attempted = true;
          const rollbackVerifyScript = resolve(repoRoot, "web", "deploy", "namecheap", "verify-cutover.mjs");
          const rollbackVerifyResult = run(
            "node",
            [
              rollbackVerifyScript,
              "--portal-url",
              options.portalUrl,
              "--report-path",
              options.rollbackVerifyReport,
            ],
            {
              label: "Auto-rollback: running post-rollback verification",
              allowFailure: true,
            }
          );

          rollbackSummary.rollbackVerify.exitCode = rollbackVerifyResult.status;
          if (!rollbackVerifyResult.ok) {
            rollbackSummary.status = "rollback_failed";
            rollbackSummary.details = "Rollback restored files but post-rollback verification failed.";
          }
        }
      } else {
        rollbackSummary.status = "skipped";
        rollbackSummary.details = "Promotion gate failed and auto-rollback is disabled.";
      }

      writeJson(options.rollbackReport, {
        timestampIso: new Date().toISOString(),
        portalUrl: options.portalUrl,
        server: options.server,
        remotePath: options.remotePath,
        promotionGate: promotionGateFailure,
        rollback: rollbackSummary,
      });

      throw new Error(
        rollbackSummary.status === "rolled_back"
          ? "Post-deploy promotion gate failed; auto-rollback has been applied."
          : "Post-deploy promotion gate failed; rollback could not be safely completed."
      );
    }
  }
} catch (error) {
  deploymentError = error instanceof Error ? error : new Error(String(error));
} finally {
  if (options.evidencePack) {
    const evidenceArgs = [
      resolve(repoRoot, "scripts", "deploy-evidence-pack.mjs"),
      "--target",
      "namecheap-portal",
      "--base-url",
      options.portalUrl,
      "--output-json",
      options.evidenceJson,
      "--output-md",
      options.evidenceMd,
      "--json",
    ];
    if (!options.promotionGate) {
      evidenceArgs.push("--skip-promotion-gate");
    }
    if (!options.verify) {
      evidenceArgs.push("--skip-cutover-verify");
    }

    run("node", evidenceArgs, {
      label: "Generating deploy evidence pack",
      allowFailure: true,
    });
  }

  if (remoteRollbackSnapshotCreated) {
    run("ssh", [
      "-i",
      keyPath,
      "-p",
      String(options.port),
      "-o",
      "StrictHostKeyChecking=accept-new",
      options.server,
      `rm -rf ${shellQuote(remoteRollbackPath)}`,
    ], {
      label: "Cleaning remote rollback snapshot",
      allowFailure: true,
    });
  }

  rmSync(stageRoot, { recursive: true, force: true });
}

if (deploymentError) {
  fail(deploymentError.message);
}

process.stdout.write("Namecheap portal deploy complete.\n");

function parseArgs(argv) {
  const parsed = { ...defaults };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--server") {
      parsed.server = readValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--port") {
      parsed.port = Number.parseInt(readValue(argv, i, arg), 10);
      i += 1;
      continue;
    }
    if (arg === "--key") {
      parsed.key = readValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--remote-path") {
      parsed.remotePath = readValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--portal-url") {
      parsed.portalUrl = readValue(argv, i, arg);
      i += 1;
      continue;
    }
    if (arg === "--no-build") {
      parsed.noBuild = true;
      continue;
    }
    if (arg === "--benchmark-probe") {
      parsed.benchmarkProbe = true;
      continue;
    }
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--verify") {
      parsed.verify = true;
      continue;
    }
    if (arg === "--skip-verify") {
      parsed.verify = false;
      continue;
    }
    if (arg === "--promotion-gate") {
      parsed.promotionGate = true;
      continue;
    }
    if (arg === "--skip-promotion-gate") {
      parsed.promotionGate = false;
      continue;
    }
    if (arg === "--preflight") {
      parsed.preflight = true;
      continue;
    }
    if (arg === "--skip-preflight") {
      parsed.preflight = false;
      continue;
    }
    if (arg === "--auto-rollback") {
      parsed.autoRollback = true;
      continue;
    }
    if (arg === "--skip-auto-rollback") {
      parsed.autoRollback = false;
      continue;
    }
    if (arg === "--rollback-verify") {
      parsed.rollbackVerify = true;
      continue;
    }
    if (arg === "--skip-rollback-verify") {
      parsed.rollbackVerify = false;
      continue;
    }
    if (arg === "--evidence-pack") {
      parsed.evidencePack = true;
      continue;
    }
    if (arg === "--skip-evidence-pack") {
      parsed.evidencePack = false;
      continue;
    }
    if (arg === "--preflight-report") {
      parsed.preflightReport = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--cutover-verify-report") {
      parsed.cutoverVerifyReport = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--promotion-report") {
      parsed.promotionReport = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--rollback-report") {
      parsed.rollbackReport = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--rollback-verify-report") {
      parsed.rollbackVerifyReport = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--evidence-json") {
      parsed.evidenceJson = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }
    if (arg === "--evidence-md") {
      parsed.evidenceMd = resolve(process.cwd(), readValue(argv, i, arg));
      i += 1;
      continue;
    }

    parsed.verifyArgs.push(arg);
  }
  return parsed;
}

function emitBenchmarkProbe(options) {
  const payload = {
    schema: "agent-tool-benchmark-probe.v1",
    tool: "deploy-namecheap-portal",
    status: "ok",
    benchmarkProbe: true,
    options: {
      server: String(options.server || ""),
      port: Number(options.port || 0),
      remotePath: String(options.remotePath || ""),
      portalUrl: String(options.portalUrl || ""),
      verify: options.verify === true,
      noBuild: options.noBuild === true,
      preflight: options.preflight === true,
      promotionGate: options.promotionGate === true,
      autoRollback: options.autoRollback === true,
    },
  };
  if (options.json) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }
  process.stdout.write(`benchmark-probe ok: ${payload.tool}\n`);
}

function ensureTrailingSlash(value) {
  const raw = String(value || "");
  return raw.endsWith("/") ? raw : `${raw}/`;
}

function buildRemoteRollbackPath(value) {
  const trimmed = String(value || "").replace(/\/+$/, "");
  return `${trimmed}.__rollback__`;
}

function assertSafeRemotePath(value, label) {
  const raw = String(value || "").trim();
  const normalized = raw.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!normalized || normalized === "/" || normalized === "." || normalized === "./" || normalized === "~" || normalized === "~/") {
    fail(`Unsafe ${label}: ${raw || "(empty)"}`);
  }
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0 || segments.includes("..")) {
    fail(`Unsafe ${label}: ${raw}`);
  }
  if (/[;&|`$<>]/.test(normalized)) {
    fail(`Unsafe ${label} contains shell metacharacters: ${raw}`);
  }
}

function assertSafeRemoteName(value, label) {
  const raw = String(value || "").trim();
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\") || /[;&|`$<>]/.test(raw)) {
    fail(`Unsafe ${label}: ${raw || "(empty)"}`);
  }
}

function toPortableShellPath(value) {
  return process.platform === "win32" ? String(value || "").replace(/\\/g, "/") : String(value || "");
}

function readValue(argv, idx, name) {
  const value = argv[idx + 1];
  if (!value || value.startsWith("--")) {
    fail(`${name} requires a value.`);
  }
  return value;
}

function shellQuote(raw) {
  return `'${String(raw).replace(/'/g, "'\"'\"'")}'`;
}

function resolveCommand(command) {
  if (process.platform !== "win32") {
    return command;
  }
  if (command === "rsync") {
    const candidates = [
      "C:/msys64/usr/bin/rsync.exe",
      "C:/Program Files/Git/usr/bin/rsync.exe",
      "C:/Program Files/Git/bin/rsync.exe",
    ];
    for (const candidate of candidates) {
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return command;
}

function shouldUseShell(command, resolvedCommand) {
  if (process.platform !== "win32") {
    return false;
  }
  if (command === "npm" || command === "npx") {
    return true;
  }
  return /\.(cmd|bat)$/i.test(String(resolvedCommand || ""));
}

function shouldPipeOutput(command, resolvedCommand) {
  if (process.platform !== "win32") {
    return false;
  }
  if (command === "rsync") {
    return true;
  }
  return /(?:^|[\\/])rsync(?:\.exe)?$/i.test(String(resolvedCommand || ""));
}

function run(command, args, options = {}) {
  if (options.label) {
    process.stdout.write(`${options.label}...\n`);
  }
  const resolvedCommand = resolveCommand(command);
  const shell = shouldUseShell(command, resolvedCommand);
  const pipeOutput = shouldPipeOutput(command, resolvedCommand);
  const result = spawnSync(resolvedCommand, args, {
    stdio: pipeOutput ? ["ignore", "pipe", "pipe"] : "inherit",
    shell,
    encoding: pipeOutput ? "utf8" : undefined,
    env: options.env || process.env,
  });

  if (pipeOutput) {
    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
  }

  if (result.error) {
    if (options.allowFailure) {
      return {
        ok: false,
        status: 1,
      };
    }
    throw new Error(`${resolvedCommand} failed: ${result.error.message}`);
  }

  const status = typeof result.status === "number" ? result.status : 1;
  if (status !== 0 && !options.allowFailure) {
    throw new Error(`${resolvedCommand} exited with status ${status}`);
  }

  return {
    ok: status === 0,
    status,
  };
}

function runCapture(command, args, options = {}) {
  const resolvedCommand = resolveCommand(command);
  const shell = shouldUseShell(command, resolvedCommand);
  return spawnSync(resolvedCommand, args, {
    stdio: ["ignore", "pipe", "pipe"],
    shell,
    encoding: "utf8",
    env: options.env || process.env,
    cwd: options.cwd || process.cwd(),
  });
}

function looksLikeFirebaseApiKey(value) {
  return FIREBASE_API_KEY_REGEX.test(String(value || "").trim());
}

function parseJsonObjectFromMixedOutput(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    const firstBrace = raw.indexOf("{");
    const lastBrace = raw.lastIndexOf("}");
    if (firstBrace < 0 || lastBrace <= firstBrace) return null;
    try {
      return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }
}

function resolveFirebaseWebApiKey() {
  const directCandidates = [
    { source: "VITE_FIREBASE_API_KEY", value: process.env.VITE_FIREBASE_API_KEY },
    { source: "PORTAL_FIREBASE_API_KEY", value: process.env.PORTAL_FIREBASE_API_KEY },
    { source: "FIREBASE_WEB_API_KEY", value: process.env.FIREBASE_WEB_API_KEY },
  ];

  for (const candidate of directCandidates) {
    const key = String(candidate.value || "").trim();
    if (looksLikeFirebaseApiKey(key)) {
      return { key, source: candidate.source };
    }
  }

  const sdkConfig = runCapture(
    "npx",
    ["firebase-tools", "apps:sdkconfig", "web", FIREBASE_WEB_APP_ID, "--project", FIREBASE_PROJECT_ID],
    { cwd: repoRoot }
  );
  const payload = parseJsonObjectFromMixedOutput(sdkConfig.stdout);
  const sdkKey = String(payload?.apiKey || "").trim();
  if (sdkConfig.status === 0 && looksLikeFirebaseApiKey(sdkKey)) {
    return { key: sdkKey, source: "firebase-tools-apps:sdkconfig" };
  }

  fail(
    "Unable to resolve a valid Firebase Web API key for portal build.\n" +
      "Set one of VITE_FIREBASE_API_KEY, PORTAL_FIREBASE_API_KEY, or FIREBASE_WEB_API_KEY,\n" +
      "or ensure `firebase-tools apps:sdkconfig` can read project config in this environment."
  );
}

function collectFiles(rootDir, includeFile) {
  const files = [];
  const queue = [rootDir];

  while (queue.length > 0) {
    const current = queue.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const entryPath = resolve(current, entry.name);
      if (entry.isDirectory()) {
        queue.push(entryPath);
        continue;
      }
      if (includeFile(entryPath)) {
        files.push(entryPath);
      }
    }
  }

  return files;
}

function resolveFirebaseAuthDomain() {
  const envCandidates = [
    ["PORTAL_AUTH_DOMAIN", process.env.PORTAL_AUTH_DOMAIN],
    ["VITE_AUTH_DOMAIN", process.env.VITE_AUTH_DOMAIN],
  ];
  for (const [source, value] of envCandidates) {
    const cleaned = String(value || "").trim();
    if (cleaned) {
      return { domain: cleaned, source };
    }
  }

  return { domain: "", source: "default" };
}

function assertFirebaseApiKeyIsEmbedded(distDir) {
  const buildFiles = collectFiles(distDir, (filePath) => filePath.endsWith(".js"));
  const compiledApiKeyFiles = [];
  const placeholderTokenFiles = [];

  for (const filePath of buildFiles) {
    const text = readFileSync(filePath, "utf8");
    if (extractCompiledFirebaseApiKeys(text).length > 0) {
      compiledApiKeyFiles.push(filePath);
    }
    if (text.includes(FIREBASE_MISSING_KEY_TOKEN)) {
      placeholderTokenFiles.push(filePath);
    }
  }

  if (placeholderTokenFiles.length > 0) {
    fail(
      `Build output still contains ${FIREBASE_MISSING_KEY_TOKEN}; refusing deploy.\n` +
        `Affected files:\n - ${placeholderTokenFiles.join("\n - ")}`
    );
  }
  if (compiledApiKeyFiles.length === 0) {
    fail(
      "Build output does not include a compiled Firebase API key value; refusing deploy.\n" +
        "Set VITE_FIREBASE_API_KEY (or ensure web build injects it) before deploy."
    );
  }
}

function extractCompiledFirebaseApiKeys(text) {
  const matches = String(text || "").match(FIREBASE_COMPILED_KEY_REGEX) || [];
  return [...new Set(matches)];
}

function writeJson(path, payload) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function printHelp() {
  process.stdout.write(
    "Usage: node ./scripts/deploy-namecheap-portal.mjs [options]\n" +
      "\n" +
      "Options:\n" +
      "  --server <user@host>       default: monsggbd@66.29.137.142\n" +
      "  --port <ssh-port>          default: 21098\n" +
      "  --key <private-key-path>   default: WEBSITE_DEPLOY_KEY -> ~/.ssh/namecheap-portal -> ~/.ssh/config Host monsoonfire IdentityFile\n" +
      "  --remote-path <path>       default: portal/\n" +
      "  --portal-url <url>         default: https://portal.monsoonfire.com\n" +
      "  --no-build                 skip web build\n" +
      "  --verify                   run cutover verifier after sync\n" +
      "  --skip-verify              skip verifier (default unless --verify passed)\n" +
      "  --promotion-gate           run automated promotion gate after deploy (default)\n" +
      "  --skip-promotion-gate      skip promotion gate automation\n" +
      "  --preflight                run deploy preflight checks (default)\n" +
      "  --skip-preflight           skip deploy preflight checks\n" +
      "  --auto-rollback            restore pre-deploy snapshot if promotion gate fails (default)\n" +
      "  --skip-auto-rollback       disable automatic rollback on promotion-gate failure\n" +
      "  --rollback-verify          verify after rollback (default)\n" +
      "  --skip-rollback-verify     skip rollback verification\n" +
      "  --evidence-pack            generate deploy evidence pack (default)\n" +
      "  --skip-evidence-pack       skip deploy evidence pack generation\n" +
      "  --benchmark-probe          parse deploy inputs and exit without running deploy steps\n" +
      "  --json                     with --benchmark-probe, emit JSON instead of text\n" +
      "  --help                     show this help\n" +
      "\n" +
      "Env auto-load:\n" +
      `  If present, ${defaultPortalAutomationEnvPath} is loaded before preflight/build.\n` +
      "  Override path with PORTAL_AUTOMATION_ENV_PATH.\n" +
      "  Shared runtime fallback lives under ~/secrets/portal/.\n" +
      "  Refresh that shared copy from 1Password with: npm run secrets:portal:sync\n" +
      "  Mirror the shared cache into the current worktree with: npm run secrets:sync:runtime\n" +
      "\n" +
      "Any unknown args are forwarded to verify-cutover when --verify is enabled.\n"
  );
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
