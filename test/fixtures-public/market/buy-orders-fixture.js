export function buyOrdersPage({ data, queries }, { account = "76561198000000001", page = 0, pageSize = 50 } = {}) {
  queries ??= [{ queryKey: ["buyorders", { bCountOnly: false }, page, pageSize], state: { status: "success", data } }];
  const envelope = { UserConfig: { logged_in: true, steamid: account }, renderContext: { queryData: JSON.stringify({ queries }) } };
  return `<script id="valve-ssr-data" type="application/json">${JSON.stringify(envelope)}</script>`;
}
