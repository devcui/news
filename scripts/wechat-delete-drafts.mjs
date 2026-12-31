const proxyUrl = process.env.WECHAT_PROXY_URL || 'https://aged-resonance-9dd8.devcui.workers.dev';
const appId = process.env.WECHAT_APP_ID;
const appSecret = process.env.WECHAT_APP_SECRET;
const mediaIds = (process.env.MEDIA_IDS || process.argv.slice(2).join(','))
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

if (!appId || !appSecret) {
  console.error('Missing WECHAT_APP_ID or WECHAT_APP_SECRET.');
  process.exit(1);
}
if (mediaIds.length === 0) {
  console.error('No draft media IDs were supplied.');
  process.exit(1);
}

async function callWechat(payload) {
  const response = await fetch(proxyUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`WeChat proxy returned non-JSON (HTTP ${response.status}).`);
  }
  if (!response.ok || data.error) {
    throw new Error(`WeChat proxy request failed (HTTP ${response.status}).`);
  }
  if (data.errcode !== undefined && Number(data.errcode) !== 0) {
    throw new Error(`WeChat API error ${data.errcode}: ${data.errmsg || 'unknown error'}`);
  }
  return data;
}

const tokenData = await callWechat({
  url: 'https://api.weixin.qq.com/cgi-bin/stable_token',
  method: 'POST',
  data: { grant_type: 'client_credential', appid: appId, secret: appSecret },
});
if (!tokenData.access_token) throw new Error('WeChat token response did not include access_token.');

let failed = 0;
for (const mediaId of mediaIds) {
  try {
    const result = await callWechat({
      url: `https://api.weixin.qq.com/cgi-bin/draft/delete?access_token=${encodeURIComponent(tokenData.access_token)}`,
      method: 'POST',
      data: { media_id: mediaId },
    });
    console.log(`Deleted draft ${mediaId}: ${result.errmsg || 'ok'}`);
  } catch (error) {
    failed += 1;
    console.error(`Failed to delete draft ${mediaId}: ${error.message}`);
  }
}
if (failed > 0) process.exit(1);
