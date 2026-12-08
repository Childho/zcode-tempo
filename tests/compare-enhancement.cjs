"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { parseArgs } = require("node:util");
const { generateEnhancement } = require("../src/enhance-request.cjs");
const { ENHANCEMENT_PROMPT } = require("../src/enhancement-prompt.cjs");
const { findMissingProtectedText } = require("../src/enhancement-fidelity.cjs");

async function runVariant({ generate, systemPrompt, checkFidelity }, target, { draft, previousReply }) {
  const started = performance.now();
  const result = await generate({ ...target, text: draft, previousReply }, systemPrompt);
  const latencyMs = performance.now() - started;
  if (!result.ok) return {
    ok: false, kind: result.kind, latencyMs, writeStatus: "request-failed", wouldWrite: false, effectiveText: draft,
  };
  const missing = findMissingProtectedText(draft, result.text);
  const rejected = checkFidelity && missing.length > 0;
  const unchanged = result.text.trim() === draft.trim();
  const writeStatus = rejected ? "fidelity-rejected" : unchanged ? "unchanged" : "written";
  return {
    ok: true,
    text: result.text,
    serverModel: result.serverModel,
    latencyMs,
    usage: result.usage,
    missing,
    writeStatus,
    wouldWrite: writeStatus === "written",
    effectiveText: writeStatus === "written" ? result.text : draft,
  };
}

async function main() {
  const { values } = parseArgs({ options: {
    provider: { type: "string" }, model: { type: "string" }, resources: { type: "string" },
    output: { type: "string" }, concurrency: { type: "string", default: "3" },
    suite: { type: "string", default: "fidelity" }, "baseline-dir": { type: "string" }, cases: { type: "string" },
  } });
  const providerId = values.provider;
  const modelId = values.model;
  const concurrency = Number(values.concurrency);
  assert.ok(providerId && modelId && values.output, "需要 --provider、--model 和 --output");
  assert.ok(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 6, "--concurrency 需为 1–6");
  const suite = values.suite;
  const baselineDir = values["baseline-dir"] && path.resolve(values["baseline-dir"]);
  assert.ok(suite === "fidelity" || suite === "depth", "--suite 需为 fidelity 或 depth");
  assert.ok(suite !== "depth" || baselineDir, "--suite depth 需要 --baseline-dir 指向改动前的运行文件目录");
  const cases = values.cases ? JSON.parse(await fs.readFile(values.cases, "utf8")) :
    suite === "depth" ? require("./fixtures/enhancement-depth-cases.json") : require("./fixtures/enhancement-cases.json");
  assert.ok(cases.length > 0 && new Set(cases.map((item) => item.id)).size === cases.length, "草稿用例不能为空或重复");
  const variants = {
    old: baselineDir ? {
      generate: require(path.join(baselineDir, "enhance-request.cjs")).generateEnhancement,
      systemPrompt: require(path.join(baselineDir, "enhancement-prompt.cjs")).ENHANCEMENT_PROMPT,
      checkFidelity: true,
    } : { generate: generateEnhancement, checkFidelity: false },
    new: { generate: generateEnhancement, systemPrompt: ENHANCEMENT_PROMPT, checkFidelity: true },
  };
  if (baselineDir) {
    assert.ok(typeof variants.old.generate === "function" && typeof variants.old.systemPrompt === "string" &&
      variants.old.systemPrompt.trim(), "--baseline-dir 需要包含可用的旧版增强请求与提示词");
  }
  const target = { providerId, modelId, resourcesPath: values.resources };
  const results = new Array(cases.length);
  let nextIndex = 0;
  let completed = 0;

  async function worker() {
    while (nextIndex < cases.length) {
      const index = nextIndex++;
      const item = cases[index];
      const first = index % 2 === 0 ? "old" : "new";
      const second = first === "old" ? "new" : "old";
      const runs = {
        [first]: await runVariant(variants[first], target, item),
        [second]: await runVariant(variants[second], target, item),
      };
      results[index] = { ...item, previousReply: item.previousReply ?? null, old: runs.old, new: runs.new };
      completed++;
      console.log(`${completed}/${cases.length} ${item.id} old=${runs.old.kind || runs.old.writeStatus} new=${runs.new.kind || runs.new.writeStatus}`);
    }
  }

  await Promise.all(Array.from({ length: concurrency }, worker));
  const models = [...new Set(results.flatMap(({ old, new: next }) => [old.serverModel, next.serverModel].filter(Boolean)))];
  const failed = results.filter(({ old, new: next }) => !old.ok || !next.ok).length;
  await fs.writeFile(values.output, JSON.stringify({
    suite, variants: { old: baselineDir || "ByteRax v1.5.23", new: "workspace src" },
    modelId, serverModels: models, pairedCases: cases.length, failedPairs: failed, results,
  }, null, 2) + "\n", "utf8");
  if (models.length !== 1 || failed) {
    console.error(`对照存在 ${failed} 个失败配对，响应模型数为 ${models.length}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
