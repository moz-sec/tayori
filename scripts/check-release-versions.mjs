import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const version = read(".release-please-manifest.json")["."];
assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
const lock = read("package-lock.json");
assert.equal(lock.version, version, "package-lock.json");
for (const [path, entry] of Object.entries(lock.packages)) {
  if (path.split("/").includes("node_modules")) continue;
  const file = path ? `${path}/package.json` : "package.json";
  const pkg = read(file);
  assert.equal(pkg.version, version, file);
  assert.equal(entry.version, version, `package-lock.json: ${path}`);
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (!name.startsWith("@tayori/")) continue;
    assert.equal(range, version, `${file}: ${name}`);
    assert.equal(entry.dependencies?.[name], version, `package-lock.json: ${path} → ${name}`);
  }
}
