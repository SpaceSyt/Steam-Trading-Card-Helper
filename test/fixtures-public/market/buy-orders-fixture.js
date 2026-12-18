export function buyOrdersPage({ data }, { account = "76561198000000001", page = 0 } = {}) {
  const query = { queryKey: ["buyorders", { bCountOnly: false }, page, 50], state: { status: "success", data } };
  const envelope = { UserConfig: { logged_in: true, steamid: account }, renderContext: { queryData: JSON.stringify({ queries: [query] }) } };
  return `<script id="valve-ssr-data" type="application/json">${JSON.stringify(envelope)}</script>`;
}
