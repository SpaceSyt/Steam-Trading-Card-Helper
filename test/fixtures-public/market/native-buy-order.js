import assert from "node:assert/strict";

export function listingPage(appid, hash, { owner = "76561198000000001", buckets = [hash] } = {}) {
  const query = { queryKey: ["market", "description", appid, hash], state: { status: "success", data: {
    appid, market_hash_name: hash, market_bucket_id: "B100-1",
  } } };
  const envelope = {
    UserConfig: { logged_in: true, steamid: owner },
    loaderData: [
      JSON.stringify({ steamid: owner }), JSON.stringify({ marketEligibility: { bEligible: true } }), "true",
      JSON.stringify({ success: true, appid, buckets: buckets.map(bucket_id => ({ bucket_id })),
        initialSelectedBucketID: buckets[0], listingQuery: { appid, strItemName: hash } }),
    ],
    renderContext: { queryData: JSON.stringify({ queries: [query] }) },
  };
  return `<script type="application/json" id="valve-ssr-data">${JSON.stringify(envelope)}</script>`;
}

export function billingResponse(overrides = {}) {
  return Response.json({ data: { success: true, country_code: "CN", require_billing_info: false,
    wallet_info: { wallet_currency: 23, wallet_market_minimum: "1", wallet_currency_increment: "1" },
    tax_rate: { tradefee_addtax: false, tradefee_taxrate: 0 }, ...overrides } });
}

export function readOrderMutation(input, init) {
  assert.equal(new URL(input).pathname, "/market/actions");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "include");
  assert.equal(init.redirect, "manual");
  const headers = new Headers(init.headers);
  assert.match(headers.get("content-type"), /^application\/json\b/);
  assert.equal(headers.get("x-valve-request-type"), "mutationAction");
  const body = JSON.parse(init.body);
  assert.equal(body.m, "CreateBuyOrder");
  assert.equal(body.mp.length, 1);
  return body.mp[0];
}
