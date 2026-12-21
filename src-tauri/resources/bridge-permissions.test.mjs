import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("every page bridge command has a generated or explicit permission and a remote capability", () => {
  const aclTests = readFileSync(new URL("../src/ipc_acl_tests.rs", import.meta.url), "utf8");
  const commands = /const PAGE_COMMANDS:.*?=\s*&\[([\s\S]*?)\];/.exec(aclTests);
  assert.ok(commands, "page command inventory is present");
  const build = readFileSync(new URL("../build.rs", import.meta.url), "utf8");
  const explicit = readFileSync(new URL("../permissions/app.toml", import.meta.url), "utf8");
  const remote = JSON.parse(readFileSync(new URL("../capabilities/main-remote.json", import.meta.url), "utf8"));
  for (const [, name] of commands[1].matchAll(/"([a-z0-9_]+)"/g)) {
    const quoted = `"${name}"`;
    const permission = `allow-${name.replaceAll("_", "-")}`;
    const custom = explicit.split("[[permission]]").some(block => block.includes(`identifier = "${permission}"`) && block.includes(quoted));
    assert.ok(build.includes(quoted) || custom, `${name} has an app permission`);
    assert.ok(remote.permissions.includes(permission), `${name} is granted to the WhatsApp page`);
  }
});
