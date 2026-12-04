import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { runAcceptance, looksLooping, buildHaystack } from '../lib/accept.mjs';
import { fakeServer, sendJson } from './setup-helpers.mjs';
import { makeRig } from './helpers.mjs';

// 一个「跑对了」的假模型：认工具、认思考开关、能在长文里找暗号、会写中文
function smartReply(body, { loop = false, brokenOff = false } = {}) {
  const last = String(body.messages.at(-1).content);
  const off = body.reasoning_effort === 'off';
  const msg = { role: 'assistant', content: '' };
  if (body.tools?.length) { msg.content = null; msg.tool_calls = [{ id: 'c1', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ city: '杭州' }) } }]; return msg; }
  if (!off || brokenOff) msg.reasoning_content = '先算 17×20=340，再加 17×3=51，一共 391。';
  if (/暗号/.test(last)) { msg.content = last.match(/secret code is (BLUE-\d+)/)?.[1] || '不知道'; return msg; }
  if (/17 乘以 23/.test(last)) { msg.content = '391'; return msg; }
  if (/西湖/.test(last)) { msg.content = loop ? '西湖很美。'.repeat(30) : '西湖位于杭州城西，三面环山，湖光山色相映成趣。苏堤和白堤横卧湖上，春天桃柳夹岸。断桥残雪、雷峰夕照都是有名的景致。四季来游，各有风味。'; return msg; }
  msg.content = '因为大气对蓝光的散射更强。';
  return msg;
}

let srv; const opts = { loop: false, brokenOff: false };
before(async () => {
  srv = await fakeServer({
    'POST /v1/chat/completions': async (req, res) => {
      if (req.headers.authorization !== 'Bearer k') return sendJson(res, { error: { message: 'bad key' } }, 401);
      const chunks = []; for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      sendJson(res, { choices: [{ index: 0, message: smartReply(body, opts), finish_reason: 'stop' }], usage: { prompt_tokens: Math.round(JSON.stringify(body).length / 4), completion_tokens: 20 } });
    },
  });
});
after(() => srv.close());

const model = { id: 'm', launch: { ctx: 131072 }, thinking: { template: 'qwen38' }, maxOut: 32768 };

test('跑对了的模型：五题全过，逐题回调', async () => {
  const steps = [];
  const r = await runAcceptance(model, { routerUrl: `${srv.base}/v1`, key: 'k', onStep: (s) => steps.push(`${s.id}:${s.state}`) });
  assert.equal(r.pass, true, JSON.stringify(r.results));
  assert.deepEqual(r.results.map((x) => x.id), ['tool', 'think-off', 'think-on', 'needle', 'writing']);
  assert.ok(r.results.every((x) => typeof x.ms === 'number' && x.note));
  assert.equal(steps.length, 10);
});

test('思考关不掉、写作复读：对应的题不过，说清现象', async () => {
  opts.brokenOff = true; opts.loop = true;
  try {
    const r = await runAcceptance(model, { routerUrl: `${srv.base}/v1`, key: 'k' });
    assert.equal(r.pass, false);
    assert.match(r.results.find((x) => x.id === 'think-off').note, /关了思考还在想/);
    assert.match(r.results.find((x) => x.id === 'writing').note, /复读/);
    assert.equal(r.results.find((x) => x.id === 'tool').pass, true);
  } finally { opts.brokenOff = false; opts.loop = false; }
});

test('上下文小：长文按上下文的六成缩；gpt-oss 这类关不掉思考的跳过「关掉思考」', async () => {
  const r = await runAcceptance({ ...model, launch: { ctx: 8192 }, thinking: { template: 'reasoning_effort' } }, { routerUrl: `${srv.base}/v1`, key: 'k', only: ['needle', 'think-off'] });
  assert.match(r.results.find((x) => x.id === 'needle').note, /上下文只有 8k/);
  assert.match(r.results.find((x) => x.id === 'think-off').note, /关不掉/);
});

test('可中止：中止后不再跑后面的题；钥匙不对报请求出错', async () => {
  const ac = new AbortController();
  const r = await runAcceptance(model, { routerUrl: `${srv.base}/v1`, key: 'k', signal: ac.signal, onStep: (s) => { if (s.id === 'tool' && s.state === 'done') ac.abort(); } });
  assert.equal(r.aborted, true); assert.equal(r.pass, false); assert.equal(r.results.length, 1);
  const bad = await runAcceptance(model, { routerUrl: `${srv.base}/v1`, key: 'wrong', only: ['writing'] });
  assert.match(bad.results[0].note, /请求出错/);
});

test('复读检测与长文生成', () => {
  assert.equal(looksLooping('好的好的好的好的好的好的好的好的好的好的好的好的好的好的好的好的好的'), true);
  assert.equal(looksLooping('哈哈哈，好的。'), false);
  assert.equal(looksLooping('Potential issue: okay. Potential issue: okay. Potential issue: okay. Potential issue: okay. Potential issue: okay.'), true);
  assert.equal(looksLooping('第一句话。第二句话不一样。第三句也不同。'), false);
  const h = buildHaystack(2000, 'BLUE-1234');
  assert.ok(h.length >= 8000 && h.includes('secret code is BLUE-1234'));
  assert.ok(h.indexOf('BLUE-1234') > h.length * 0.5);
});

test('经 C1 的路由 + 假引擎跑一遍（流程通：五题都有结果；假引擎不会思考、工具参数是空的，所以这两题不过）', { timeout: 60000 }, async () => {
  const rig = await makeRig({ models: [{ id: 'fake', loadMs: 200 }] });
  try {
    const m = rig.registry.model('fake');
    const r = await runAcceptance(m, { routerUrl: `${rig.base}/v1`, key: rig.key, needleTokens: 2000 });
    assert.equal(r.results.length, 5);
    const by = Object.fromEntries(r.results.map((x) => [x.id, x]));
    assert.equal(by.tool.pass, false); assert.match(by.tool.note, /城市参数不对/);
    assert.equal(by['think-off'].pass, true);
    assert.equal(by['think-on'].pass, false);
    assert.equal(by.writing.pass, true);
    assert.equal(r.pass, false);
  } finally { await rig.close(); }
});
