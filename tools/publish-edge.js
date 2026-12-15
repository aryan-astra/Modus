import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function publishEdge(zip, env = process.env, request = fetch, wait = delay) {
  const { EDGE_PRODUCT_ID: product, EDGE_CLIENT_ID: client, EDGE_API_KEY: key } = env;
  if (!client || !key || !/^[a-zA-Z0-9-]+$/.test(product || '')) throw Error('Missing Edge publishing configuration');
  const base = 'https://api.addons.microsoftedge.microsoft.com/v1/products/' + product + '/submissions';
  const auth = { Authorization: 'ApiKey ' + key, 'X-ClientID': client };
  async function send(path, init) {
    const response = await request(base + path, {
      redirect: 'error', signal: AbortSignal.timeout(60000), ...init,
      headers: { ...auth, ...init.headers },
    });
    if (!response.ok) throw Error('Edge ' + init.method + ' failed with HTTP ' + response.status);
    return response;
  }
  async function submit(path, type, body) {
    const result = await send(path, { method: 'POST', headers: { 'Content-Type': type }, body });
    const id = result.headers.get('location')?.split('/').pop();
    if (!id || !/^[a-zA-Z0-9-]+$/.test(id)) throw Error('Missing Edge operation ID');
    for (let attempt = 0; attempt < 90; attempt++) {
      await wait(10000);
      const response = await send(path + '/operations/' + id, { method: 'GET' });
      const { status } = await response.json();
      if (status === 'Succeeded') return;
      if (status !== 'InProgress') throw Error('Edge operation failed. Check Partner Center before retrying.');
    }
    throw Error('Edge operation pending. Check Partner Center before retrying.');
  }
  await submit('/draft/package', 'application/zip', zip);
  console.log('Edge package accepted');
  await submit('', 'text/plain', 'Open chatgpt.com, refresh and use Activity. A free ChatGPT account can test chat selection and export. No Modus login required.');
  console.log('Submitted to Edge for review');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishEdge(await readFile(process.argv[2]));
}
