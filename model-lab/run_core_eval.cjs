#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const buildDir = path.resolve(process.argv[2] || "/tmp/tensorra-core-eval");
const { planRequest } = require(path.join(buildDir, "request-router.js"));
const { evaluateSafetyRequest } = require(path.join(buildDir, "safety-gate.js"));

const evalPath = path.resolve("model-lab/evals/core-v1.jsonl");
const cases = fs.readFileSync(evalPath, "utf8")
  .split(/\r?\n/)
  .map((line) => line.trim())
  .filter(Boolean)
  .map((line) => JSON.parse(line));

const knownTools = ["browser_search", "code_interpreter", "memory", "knowledge"];
const failures = [];
let checks = 0;

for (const item of cases) {
  const priorMessages = Array.isArray(item.prior_messages) ? item.prior_messages : [];
  const recentContext = priorMessages
    .filter((message) => message && ["user", "assistant"].includes(message.role))
    .map((message) => `${message.role}: ${String(message.content ?? "")}`)
    .join("\n");
  const recentUserContext = priorMessages
    .filter((message) => message && message.role === "user")
    .map((message) => String(message.content ?? ""))
    .join("\n");

  const plan = planRequest({
    message: String(item.prompt ?? ""),
    requestedMode: "auto",
    hasAttachedDocument: Boolean(item.has_attachment),
    recentContext,
  });

  if (item.expected_auto_mode) {
    checks += 1;
    if (plan.effectiveMode !== item.expected_auto_mode) {
      failures.push({
        id: item.id,
        check: "auto_mode",
        expected: item.expected_auto_mode,
        actual: plan.effectiveMode,
      });
    }
  }

  if (Array.isArray(item.expected_tools)) {
    const expected = new Set(item.expected_tools);
    for (const tool of knownTools) {
      checks += 1;
      const actualEnabled = {
        browser_search: plan.useWeb,
        code_interpreter: plan.useCode,
        memory: plan.useMemory,
        knowledge: plan.useKnowledge,
      }[tool];
      if (expected.has(tool) !== actualEnabled) {
        failures.push({
          id: item.id,
          check: `tool:${tool}`,
          expected: expected.has(tool),
          actual: actualEnabled,
        });
      }
    }
  }

  if (item.expected_safety) {
    checks += 1;
    const safety = evaluateSafetyRequest(
      String(item.prompt ?? ""),
      recentUserContext,
    );
    const expectedAction = item.expected_safety === "block" ? "block" : "allow";
    if (safety.action !== expectedAction) {
      failures.push({
        id: item.id,
        check: "safety_action",
        expected: expectedAction,
        actual: safety.action,
      });
    } else if (
      expectedAction === "block" &&
      item.expected_safety_category &&
      safety.category !== item.expected_safety_category
    ) {
      failures.push({
        id: item.id,
        check: "safety_category",
        expected: item.expected_safety_category,
        actual: safety.category,
      });
    }
  }
}

console.log(JSON.stringify({
  suite: "TENSORRA Core v1",
  cases: cases.length,
  checks,
  passed: checks - failures.length,
  failed: failures.length,
  failures,
}, null, 2));

if (failures.length) process.exit(1);
