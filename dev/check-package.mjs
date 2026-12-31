#!/usr/bin/env node
// Dependency-free package check: root package.json matches sidechat/plugin.toml and ships every plugin file.
// Usage: node dev/check-package.mjs
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fail = (message) => {
  console.error("check-package: " + message);
  process.exit(1);
};
const posix = (p) => p.split(path.sep).join("/");

let pkg;
try {
  pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
} catch (e) {
  fail("package.json: " + e.message);
}
if (pkg.name !== "rune-sidechat") fail("package.json name is not rune-sidechat: " + pkg.name);
if (!pkg.license) fail("package.json has no license");

const manifestPath = path.join(root, "sidechat", "plugin.toml");
if (!existsSync(manifestPath)) fail("sidechat/plugin.toml is missing");
const manifest = readFileSync(manifestPath, "utf8");
const version = (/^\s*version\s*=\s*"([^"]+)"/m.exec(manifest) || [])[1];
if (!version) fail("plugin.toml has no version");
if (pkg.version !== version) fail("package.json version " + pkg.version + " differs from plugin.toml " + version);
if (!/^\s*id\s*=\s*"sidechat"/m.test(manifest)) fail("plugin.toml id is not sidechat");

const exp = pkg.exports || {};
const gui = exp["./gui-experimental"];
if (typeof gui !== "string" || !gui) fail("package.json exports[\"./gui-experimental\"] is missing");
if (path.basename(gui) !== "plugin.toml") fail("exports[\"./gui-experimental\"] does not point to plugin.toml: " + gui);
const guiTarget = path.resolve(root, gui);
if (!existsSync(guiTarget) || !statSync(guiTarget).isFile()) fail("exports[\"./gui-experimental\"] target is missing: " + gui);
for (const [key, target] of Object.entries(exp)) {
  if (typeof target !== "string" || !target) fail("exports[" + JSON.stringify(key) + "] is not a file path");
  const resolved = path.resolve(root, target);
  if (!resolved.startsWith(root + path.sep)) fail("exports[" + JSON.stringify(key) + "] points outside the repository");
  if (!existsSync(resolved)) fail("exports[" + JSON.stringify(key) + "] target is missing: " + target);
}
if (!Array.isArray(pkg.files) || pkg.files.length === 0) fail("package.json has no files list");

const toRegex = (pattern) => {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (c === "*") {
      out += "[^/]*";
    } else {
      out += c.replace(/[.+?^$(){}|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp("^" + out + "$");
};
const patterns = pkg.files.map((entry) => {
  const clean = String(entry).replace(/^\.\//, "").replace(/\/$/, "");
  if (clean.startsWith("/") || clean.includes("..")) fail("files entry leaves the repository: " + entry);
  if (!clean.includes("*") && !existsSync(path.join(root, clean))) fail("files entry does not exist: " + entry);
  return toRegex(clean);
});
const listed = (rel) => patterns.some((re) => re.test(rel));

const walk = (dir, base = dir) => {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...walk(full, base));
    else out.push(posix(path.relative(base, full)));
  }
  return out;
};
const pluginFiles = walk(path.join(root, "sidechat"));
for (const rel of pluginFiles) {
  if (rel.startsWith("test/")) continue; // tests stay in the repository, not in the package
  if (!listed("sidechat/" + rel)) fail("sidechat/" + rel + " is not covered by package.json files");
}

console.log("ok: " + pkg.name + " " + version + " (" + pluginFiles.length + " plugin files)");
