import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";

const root = fileURLToPath(new URL("../../", import.meta.url));
const selectors = ["trade_offer_your_sum", "trade_offer_their_sum", "your_slots_count", "their_slots_count", "es_faq_cards", "svelte-"];
const names = new Set();

function bundleContent(source) {
  const wrapper = parse(source, { ecmaVersion: "latest" }).body[0].expression;
  const decoder = wrapper.arguments[0];
  const decode = runInNewContext(source.slice(decoder.start, decoder.end), {}, {
    contextCodeGeneration: { strings: false, wasm: false },
  });
  const main = wrapper.callee.body.body[0].expression;
  const strings = [];
  function visit(node) {
    if (node.type === "CallExpression" && node.callee.name === wrapper.callee.params[0].name) {
      const arg = node.arguments[0];
      if (arg?.type === "Literal") strings.push(decode(arg.value));
      else if (arg?.type === "TemplateLiteral" && !arg.expressions.length) strings.push(decode(arg.quasis[0].value.cooked));
    }
    for (const child of Object.values(node)) {
      if (child?.type) visit(child);
      else if (Array.isArray(child)) for (const item of child) if (item?.type) visit(item);
    }
  }
  visit(main);
  assert.equal(strings.at(-1).split("\0").length, main.callee.params.length);
  return source.slice(main.start, main.end) + "\n" + strings.join("\n");
}

for (const plus of [false, true]) {
  for (const compatibility of plus ? [false, true] : [false]) {
    for (const english of [false, true]) {
      const standalone = plus && !compatibility;
      const filename = `steam-trading-card-helper${standalone ? "-standalone" : ""}${english ? "-en" : ""}.user.js`;
      const directory = compatibility ? "" : "build/";
      test(`${filename}: language, feature scope, and compatibility exclusion`, () => {
        const source = readFileSync(new URL(`../../${directory}${filename}`, import.meta.url), "utf8");
        const content = bundleContent(source);
        const version = source.match(/^\/\/ @version\s+([^\s]+)$/m)?.[1];
        const footerVersion = content.match(/<div class="stch-footer">\s*<span class="stch-label">V([^<]+)<\/span>/)?.[1];
        assert.ok(version);
        assert.equal(footerVersion, version, "Panel footer must show the installed script version");
        const name = source.match(/^\/\/ @name\s+(.+)$/m)?.[1];
        assert.ok(name);
        assert.equal(names.has(name), false, "Variant metadata name must be distinct");
        names.add(name);
        assert.equal(name.includes("Standard"), !plus);
        assert.equal(name.includes("English"), english);
        assert.equal(name.includes("Standalone"), standalone);
        assert.equal(/^\/\/ @name:zh-CN/m.test(source), !english);
        assert.equal(source.includes("https://steamcommunity.com/tradeoffer/*"), plus);
        assert.equal(content.includes("stch-trade-comparison"), plus);
        for (const selector of selectors) assert.equal(content.includes(selector), compatibility, selector);
        if (plus) {
          assert.equal(content.includes("对方估值高"), !english);
          assert.equal(content.includes("you_cantready"), true, "Positioning belongs to both Plus variants");
        }
      });
    }
  }
}

test("unsupported standalone and misspelled flags fail without silently building another variant", () => {
  for (const flags of [["--standalone"], ["--en", "--standalone"], ["--compat"], ["--plsu"]]) {
    const result = spawnSync(process.execPath, ["scripts/build.mjs", ...flags], { cwd: root, encoding: "utf8" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Standalone requires --plus|Unknown build option/);
  }
});
