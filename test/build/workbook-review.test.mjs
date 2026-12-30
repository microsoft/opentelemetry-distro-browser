// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../../scripts/check-workbook-review.mjs", import.meta.url));
const template = new URL("../../docs/browser-web-vitals.workbook.json", import.meta.url);

function runChecker(...args) {
  const result = spawnSync(process.execPath, [checker, ...args], { encoding: "utf8" });
  assert.ifError(result.error);
  return result;
}

function checkFixture(t, edit) {
  const workbook = JSON.parse(readFileSync(template, "utf8"));
  edit(workbook.items);
  const directory = mkdtempSync(join(tmpdir(), "workbook-review-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const fixture = join(directory, "workbook.json");
  writeFileSync(fixture, JSON.stringify(workbook));
  return runChecker(fixture);
}

test("accepts the shipped Web Vitals workbook", () => {
  const result = runChecker();
  assert.equal(result.status, 0, result.stderr);
});

test("rejects unexpected link targets inside a group", (t) => {
  const result = checkFixture(t, (items) => {
    const group = items.find((item) => item.name === "scope-help");
    const link = group.content.items.find((item) => item.name === "scope-help-close");
    link.content.links[0].linkTarget = "url";
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Only internal parameter links are allowed/);
});

test("rejects a visualization the workbook does not use", (t) => {
  const result = checkFixture(t, (items) => {
    const query = items.find((item) => item.name === "vital-targets");
    query.content.visualization = "piechart";
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Unexpected visualization/);
});

test("rejects blank Logs queries", (t) => {
  for (const text of ["", " \t\n"]) {
    const result = checkFixture(t, (items) => {
      const query = items.find((item) => item.name === "vital-targets");
      query.content.query = text;
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Expected nonblank Logs query/);
  }
});

test("rejects missing and unsupported visibility comparisons", (t) => {
  for (const comparison of [undefined, "isEqualsTo"]) {
    const result = checkFixture(t, (items) => {
      const group = items.find((item) => item.name === "scope-help");
      group.conditionalVisibility.comparison = comparison;
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Invalid conditional visibility rule/);
  }
});

test("rejects renderer settings that are not objects", (t) => {
  for (const [key, settings] of [
    ["tileSettings", false],
    ["chartSettings", []],
    ["textSettings", null],
  ]) {
    const result = checkFixture(t, (items) => {
      const query = items.find((item) => item.name === "vital-targets");
      query.content[key] = settings;
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /(?:tile|chart|text)Settings: Expected an object/);
  }
});
