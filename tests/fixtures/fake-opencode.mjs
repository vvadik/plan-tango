#!/usr/bin/env node
// Fake OpenCode CLI for the owned-server tests. It speaks the process and HTTP
// contract of the real `serve --stdio` / `run --server` pair: one readiness line,
// Basic auth with the lease password, and the location in catalog responses.
// Scenario flags and markers live next to this file, because the review environment
// is an allowlist that could not carry them.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const scenario = path.join(here, "scenario");
const flags = new Set((existsSync(scenario) ? readFileSync(scenario, "utf8") : "").split(",").map(item => item.trim()).filter(Boolean));
const args = process.argv.slice(2);
const mark = (name, value) => writeFileSync(path.join(here, name), value);
const basic = password => "Basic " + Buffer.from("opencode:" + password).toString("base64");

if (args[0] === "--version") {
  process.stdout.write("opencode v" + (flags.has("cli_version_mismatch") ? "2.4.1" : "2.3.2") + "\n");
  process.exit(0);
}

if (args[0] === "serve") {
  mark("serve.args", args.join(" ") + "\n");
  if (flags.has("server_exit")) {
    process.stderr.write("PlatformError: PermissionDenied: FileSystem.open (/synthetic/opencode.log)\n" +
      "  [cause]: Error: EPERM: operation not permitted, open '/synthetic/opencode.log'\n");
    process.exit(1);
  }
  if (flags.has("bind_denied")) {
    process.stderr.write("ServeError: \n    at N (/$bunfs/root/chunk-4w17r1gc.js:52:10000)\n" +
      "  [cause]: Error: Failed to start server. Is port 0 in use?\n      at serve (unknown)\n");
    process.exit(1);
  }
  const password = process.env.OPENCODE_PASSWORD;
  mark("serve.env", Object.keys(process.env).sort().join("\n") + "\n");
  mark("serve.home", [process.env.HOME, process.env.XDG_DATA_HOME, process.env.PWD].join("\n") + "\n");
  // The agent list is whatever profile the runner wrote, as the real server would load it.
  const profile = JSON.parse(readFileSync(path.join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json"), "utf8"));
  const agents = Object.entries(profile.agents).map(([name, value]) => ({ name, ...value }));
  if (flags.has("missing_agent")) agents.length = 0;
  if (flags.has("bad_permissions") && agents[0]) {
    agents[0].permissions = [...agents[0].permissions, { action: "edit", effect: "allow", resource: "*" }];
  }
  const models = [{ providerID: "synthetic", id: "model", variants: [{ id: "low" }, { id: "high" }] }];
  if (flags.has("missing_model")) models[0].id = "other";
  if (flags.has("no_variant")) models[0].variants = [];
  const server = createServer((req, res) => {
    const authorized = req.headers.authorization === basic(password);
    appendFileSync(path.join(here, "api.txt"), req.url + " " + (authorized ? "ok" : "unauthorized") + "\n");
    if (!authorized) {
      res.writeHead(401);
      res.end();
      return;
    }
    const requested = decodeURIComponent(req.headers["x-opencode-directory"] || "");
    const directory = flags.has("wrong_location") ? "/elsewhere" : requested;
    const send = (status, body) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.url === "/api/info") return send(200, { version: flags.has("server_version_mismatch") ? "2.4.1" : "2.3.2" });
    if (req.url === "/api/model") return send(200, { location: { directory, project: requested }, data: models });
    if (req.url === "/api/agent") return send(200, { location: { directory, project: requested }, data: agents });
    send(404, {});
  });
  server.listen(0, "127.0.0.1", () => {
    appendFileSync(path.join(here, "serve.pids"), process.pid + "\n");
    process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\n");
  });
  process.stdin.resume();
  process.stdin.on("end", () => server.close(() => process.exit(0)));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
} else if (args[0] === "run") {
  mark("run.txt", JSON.stringify({ args, pwd: process.env.PWD, keys: Object.keys(process.env).sort() }) + "\n");
  const error = message => {
    process.stdout.write(JSON.stringify({ type: "error", timestamp: 0, sessionID: "", error: { type: "unknown", message } }) + "\n");
    process.exit(1);
  };
  const origin = args[args.indexOf("--server") + 1];
  if (flags.has("client_connect_denied")) {
    error("Could not reach server at " + origin + ": EPERM: Was there a typo in the url or port?");
  }
  const status = await new Promise(resolve => {
    const req = httpRequest({ host: "127.0.0.1", port: Number(new URL(origin).port), path: "/api/info",
      headers: { Authorization: basic(process.env.OPENCODE_PASSWORD || "") } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error", () => resolve(0));
    req.end();
  });
  if (status !== 200) error("Server at " + origin + " rejected the password");
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  if (flags.has("hang_run")) {
    setInterval(() => {}, 1000);
  } else {
    mark("prompt.txt", Buffer.concat(chunks).toString("utf8"));
    const prompt = Buffer.concat(chunks).toString("utf8");
    const answer = /Added verification/.test(prompt) || flags.has("allow") ? "ALLOW: Ready."
      : "BLOCK: Fix one issue.\n\n1. [SEVERITY: major] Add verification\n   File/section: Steps\n   Problem: Verification is missing.\n   Suggested fix: Add verification.";
    const sessionID = "ses_fake";
    const part = { sessionID, messageID: "msg_fake" };
    for (const event of [{ type: "step_start", sessionID }, { type: "text", sessionID, part: { ...part, text: answer } },
      { type: "step_finish", sessionID, part: { ...part, reason: "stop" } }]) {
      process.stdout.write(JSON.stringify(event) + "\n");
    }
    process.exit(0);
  }
} else {
  process.stderr.write("fake opencode: unknown command " + args.join(" ") + "\n");
  process.exit(2);
}
