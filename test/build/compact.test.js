import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { compactBundle } from "../../scripts/compact.mjs";

test("static packing preserves keys, templates and calls with dynamic code disabled", async () => {
  const source = `(() => {
    const item = { longSteamPropertyName: 3, getPrice() { return this.longSteamPropertyName; } };
    const { longSteamPropertyName: price } = item;
    const proto = { inherited: 7 };
    const label = "Repeated Steam label |~^$+@!?&*%#";
    const raw = String.raw\`Repeated Steam label |~^$+@!?&*%#\\n\${price}\`;
    window.result = JSON.stringify([
      { __proto__: proto }.inherited, price, item?.longSteamPropertyName, item.getPrice?.(),
      item["longSteamPropertyName"], Object.keys(item), label, raw,
      "String with a separator \\0 and a reserved token \\u0100",
      \`Repeated Steam label |~^$+@!?&*%#\${price}Repeated Steam label |~^$+@!?&*%#\`,
    ]);
  })();`;
  const run = code => {
    const window = {};
    runInNewContext(code, { window, document: {}, URLSearchParams }, {
      contextCodeGeneration: { strings: false, wasm: false },
    });
    return JSON.parse(window.result);
  };
  assert.deepEqual(run(await compactBundle(source)), run(source));
});
