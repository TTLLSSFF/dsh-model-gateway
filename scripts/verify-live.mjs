#!/usr/bin/env node
/**
 * 实机验收：一条命令验完网关对外承诺的能力。
 *
 * 单元测试（`npm test`）验的是代码路径；这个脚本验的是**跑着的那个进程**：
 * 端口、密钥、响应形状、分组限制，都是真实 HTTP 调用。
 *
 *   node scripts/verify-live.mjs --key=sk-dshgw-xxxx
 *   node scripts/verify-live.mjs --key=... --base=http://127.0.0.1:59500
 *   node scripts/verify-live.mjs --key=... --media        # 加测生图/生视频（会消耗额度）
 *
 * 退出码：0 全通过，1 有失败。没有密钥时只跑不需要密钥的检查（应当被 401 拒绝）。
 */
const args = Object.fromEntries(process.argv.slice(2).map((a) => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/);
  return m ? [m[1], m[2] === undefined ? 'true' : m[2]] : [a, 'true'];
}));
const BASE = (args.base || process.env.MC_GW_BASE || 'http://127.0.0.1:59500').replace(/\/+$/, '');
const KEY = args.key || process.env.MC_GW_KEY || '';
const MEDIA = args.media !== undefined;
const IMAGE_MODEL = args.imageModel || 'yyyy-i_gpt-image-2.6-sunburst';
const VIDEO_MODEL = args.videoModel || 'yyyy-v_doubao-seedance-2-0-mini-260615';
const CHAT_MODEL = args.chatModel || 'yyyy_deepseek-v4-1-flash-261017';

let pass = 0; const fails = [];
function check(name, cond, detail) {
  if (cond) { pass += 1; console.log('ok   - ' + name); }
  else { fails.push(name + (detail ? '  :: ' + detail : '')); console.log('FAIL - ' + name + (detail ? '  :: ' + detail : '')); }
}
const auth = (k) => (k ? { authorization: 'Bearer ' + k } : {});
async function call(method, path, { key = KEY, body, headers = {}, timeoutMs = 60000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: Object.assign({ 'content-type': 'application/json' }, auth(key), headers),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { _raw: text.slice(0, 200) }; }
    return { status: res.status, json, headers: res.headers };
  } finally { clearTimeout(timer); }
}

(async () => {
  console.log(`网关实机验收 → ${BASE}${KEY ? '（已提供密钥）' : '（未提供密钥）'}\n`);

  /* 1. 无密钥必须被拒：鉴权是默认状态，不是可选项。 */
  {
    const r = await call('GET', '/v1/models', { key: null });
    check('无密钥访问 /v1/models 被拒（401）', r.status === 401, 'status=' + r.status);
  }

  if (!KEY) {
    console.log('\n未提供 --key，只完成了「无密钥被拒」这一项。');
    console.log('用法：node scripts/verify-live.mjs --key=sk-dshgw-xxxx [--media]');
    process.exit(0);
  }

  /* 2. 模型列表。 */
  let models = [];
  {
    const r = await call('GET', '/v1/models');
    models = ((r.json || {}).data) || [];
    check('有密钥访问 /v1/models（200）', r.status === 200, 'status=' + r.status);
    check('/v1/models 返回非空模型列表', Array.isArray(models) && models.length > 0, 'count=' + models.length);
    check('/v1/models 每项带 id/object/owned_by',
      models.every((m) => typeof m.id === 'string' && m.object === 'model' && typeof m.owned_by === 'string'),
      'item shape');
  }
  const has = (id) => models.some((m) => m.id === id);

  /* 3. 对话补全。 */
  if (has(CHAT_MODEL)) {
    const r = await call('POST', '/v1/chat/completions', {
      body: { model: CHAT_MODEL, messages: [{ role: 'user', content: '只回两个字：收到' }], max_tokens: 32 },
    });
    const choice = ((r.json || {}).choices || [])[0] || {};
    check('chat/completions 返回 200', r.status === 200, 'status=' + r.status);
    check('chat/completions 结构正确',
      r.json.object === 'chat.completion' && choice.message && typeof choice.message.content === 'string',
      JSON.stringify(choice).slice(0, 120));
    check('chat/completions 有用量统计',
      r.json.usage && typeof r.json.usage.total_tokens === 'number', JSON.stringify(r.json.usage));
  } else {
    console.log(`skip - chat/completions（模型 ${CHAT_MODEL} 不在列表里）`);
  }

  /* 4. Responses 模式：同一套路由的另一种说法。 */
  if (has(CHAT_MODEL)) {
    const r = await call('POST', '/v1/responses', {
      body: { model: CHAT_MODEL, input: '只回两个字：完成', instructions: '回答要极简。' },
    });
    const out = (r.json || {}).output || [];
    check('responses 返回 200', r.status === 200, 'status=' + r.status);
    check('responses 形状正确（object/status/output）',
      r.json.object === 'response' && r.json.status === 'completed' && Array.isArray(out) && out.length > 0,
      JSON.stringify(r.json).slice(0, 150));
    check('responses 提供 output_text 与 usage',
      typeof r.json.output_text === 'string' && r.json.output_text.length > 0 && r.json.usage && typeof r.json.usage.total_tokens === 'number',
      'output_text=' + JSON.stringify(r.json.output_text));
  } else {
    console.log('skip - responses（模型不在列表里）');
  }

  /* 5. 生图。只在显式要求时跑：会真的消耗额度。 */
  if (MEDIA && has(IMAGE_MODEL)) {
    const r = await call('POST', '/v1/images/generations', {
      body: { model: IMAGE_MODEL, prompt: 'a small blue ceramic cup on a wooden table', n: 1 }, timeoutMs: 240000,
    });
    const item = ((r.json || {}).data || [])[0] || {};
    check('images/generations 返回 200', r.status === 200, 'status=' + r.status + ' ' + JSON.stringify(r.json).slice(0, 120));
    check('images/generations 返回图片地址',
      typeof item.url === 'string' && /^https?:/.test(item.url), JSON.stringify(item).slice(0, 120));
  } else if (MEDIA) {
    console.log(`skip - images/generations（模型 ${IMAGE_MODEL} 不在列表里）`);
  } else {
    console.log('skip - images/generations（加 --media 才跑，会消耗额度）');
  }

  /* 6. 生视频：提交 → 轮询到终态。 */
  if (MEDIA && has(VIDEO_MODEL)) {
    const sub = await call('POST', '/v1/video/generations', {
      body: { model: VIDEO_MODEL, prompt: 'a paper plane gliding', duration: 5 }, timeoutMs: 240000,
    });
    const id = (sub.json || {}).task_id || (sub.json || {}).id;
    check('video/generations 提交成功', sub.status === 200 && typeof id === 'string' && id.length > 0,
      'status=' + sub.status + ' ' + JSON.stringify(sub.json).slice(0, 120));
    if (id) {
      let last = {};
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5000));
        const poll = await call('GET', '/v1/video/generations/' + encodeURIComponent(id), { timeoutMs: 60000 });
        last = poll.json || {};
        if (last.status === 'success' || last.status === 'failure') break;
      }
      check('video 轮询到 success 且带地址',
        last.status === 'success' && typeof last.url === 'string' && last.url.length > 0,
        'status=' + last.status + ' url=' + String(last.url || '').slice(0, 60));
    }
  } else if (MEDIA) {
    console.log(`skip - video/generations（模型 ${VIDEO_MODEL} 不在列表里）`);
  } else {
    console.log('skip - video/generations（加 --media 才跑，会消耗额度）');
  }

  const total = pass + fails.length;
  console.log(`\n实机验收：${pass}/${total} 通过`);
  if (fails.length) { console.log('\n失败清单：'); fails.forEach((f) => console.log('  ' + f)); process.exit(1); }
  console.log('网关对外承诺的能力均可用。');
})();
