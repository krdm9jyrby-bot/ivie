// 端到端测试：在 iPhone 尺寸的 Chromium 里驱动真实界面，API 由 tests/servers.mjs 模拟。
// 运行：node tests/e2e.cjs   （需要全局可用的 playwright）
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = 'http://127.0.0.1:8080/';
const MOCK = 'http://127.0.0.1:8081';
const WORKER = 'http://127.0.0.1:8082';
const OUT = path.join(__dirname, '.out');
const SHOTS = process.env.SHOTS === '1';

let servers = [];
async function ensureServers() {
  try { await fetch(MOCK + '/__requests'); return; } catch { /* 未启动 */ }
  const m = await import('./servers.mjs');
  servers = [m.staticServer(), m.mockAnthropic(), m.workerServer()];
  await new Promise((r) => setTimeout(r, 300));
}

// 本机发出的请求里 system 是带缓存断点的文字块数组：还原成完整文本放在 body.system，原样保留在 body.systemBlocks
const reqs = async () => (await (await fetch(MOCK + '/__requests')).json()).map((x) => {
  if (Array.isArray(x.body.system)) { x.body.systemBlocks = x.body.system; x.body.system = x.body.system.map((b) => b.text || '').join(''); }
  return x;
});
const clearReqs = () => fetch(MOCK + '/__requests', { method: 'DELETE' });
const lastReq = async () => (await reqs()).at(-1);
const flat = (m) => m.content.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('|');

let step = 0;
const ok = (name) => console.log(`  ✓ ${String(++step).padStart(2, '0')} ${name}`);

(async () => {
  await ensureServers();
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

  const top = () => page.locator('#stack > .page:not(.leave)').last();
  const back = async () => { await top().locator('.bar-btn[aria-label="返回"]').click(); await page.waitForTimeout(280); };
  const row = (label) => top().locator('.row', { hasText: label }).first();
  const setField = async (label, value) => { const i = row(label).locator('input, textarea').first(); await i.fill(value); await i.blur(); };
  const toggle = async (label) => row(label).locator('.switch').click();
  const sheet = (label) => page.locator('.overlay.show .sheet-item').getByText(label, { exact: true }).click();
  const shot = async (name) => { if (SHOTS) await page.screenshot({ path: path.join(OUT, name + '.png') }); };
  const send = async (text) => {
    await top().locator('.composer-input').fill(text);
    await top().locator('.send').click();
  };
  const settled = async () => { await top().locator('.send:not(.busy)').waitFor(); await page.waitForTimeout(150); };
  const openSettings = async (sub) => { await page.locator('.app-icon[data-app="settings"]').click(); if (sub) await top().locator('.row-nav', { hasText: sub }).click(); await page.waitForTimeout(260); };
  const home = async () => { while (await page.locator('#stack > .page:not(.leave)').count()) await back(); };
  const idb = (fn, arg) => page.evaluate(fn, arg);

  const setSetting = (path, value) => page.evaluate(async ([p, v]) => (await import('./js/settings.js')).S.set(p, v), [path, value]);

  await page.goto(APP);
  await clearReqs();
  await page.locator('.app-icon').first().waitFor();
  await setSetting('memory.every', 500); // 先关掉自动提取的触发，最后单独测试

  // ---- 主页 ----
  await page.locator('.app-icon').first().waitFor();
  assert.deepEqual(await page.locator('.app-name').allTextContents(), ['聊天', 'Notion', '用量', '念头', '设置']);
  await shot('01-home');
  ok('主页只有「聊天」「Notion」「用量」「念头」和「设置」');

  // 还没有填写唤醒服务时，Notion App 给出说明并可直达设置
  await page.locator('.app-icon[data-app="notion"]').click();
  await top().locator('.empty', { hasText: '还没有连接 Notion' }).waitFor();
  await top().getByText('打开 Notion 设置').click();
  await row('服务地址').waitFor();
  await top().getByText('检查 Notion 连接').waitFor();
  await home();
  ok('Notion App：未连接时说明原因，并可直接进入「设置 → Notion」');

  // ---- API 设置 ----
  await openSettings('API');
  await setField('API Key', 'sk-ant-test');
  await setField('API 地址', MOCK);
  await top().getByText('测试连接并刷新模型列表').click();
  await page.locator('#toast.show', { hasText: '连接正常，共 2 个模型' }).waitFor();
  assert.equal(await row('模型').locator('select').inputValue(), 'claude-opus-5-5');
  await shot('02-settings-api');
  await home();
  ok('API Key / 地址保存，模型列表可刷新');

  // ---- System Prompt 默认为空 ----
  await openSettings('提示词与上下文');
  assert.equal(await row('自定义 System Prompt').locator('textarea').inputValue(), '');
  await home();
  ok('System Prompt 默认留空');

  // ---- 第一条消息：流式回复 ----
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().getByText('开始对话').click();
  await page.waitForTimeout(260);
  await send('你好');
  await top().locator('.bubble-model strong', { hasText: '模拟回复' }).waitFor();
  await settled();
  let r = await lastReq();
  assert.equal(r.headers['x-api-key'], 'sk-ant-test');
  assert.equal(r.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(r.body.stream, true);
  assert.equal(r.body.model, 'claude-opus-5-5');
  assert.equal(r.body.fallbacks, 'default');
  assert.match(r.headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  assert.ok(!('thinking' in r.body), '默认不发送 thinking 参数');
  assert.match(r.body.system, /用户所在时区：Asia\/Shanghai（UTC\+08:00）/);
  assert.ok(!/人设|角色|扮演|情感|语气/.test(r.body.system), 'system 中不应出现任何人设或情感引导');
  assert.ok(r.body.system.includes('工具调用结束后，若无新内容需要表达，可直接以空文本结束回合，无需复述、总结或交代已完成的操作。'), '提供了工具：客户端说明里有工具调用之后怎么结束回合的那一句');
  assert.equal(r.body.messages.length, 1);
  assert.match(r.body.messages[0].content[0].text, /^<meta time="\d{4}-\d\d-\d\d \d\d:\d\d 星期."\/>$/);
  assert.equal(r.body.messages[0].content[1].text, '你好');
  assert.deepEqual(r.body.tools.map((t) => t.name).sort(), ['read_history', 'save_memory', 'search_history', 'send_message']);
  await shot('03-chat');
  // 提示缓存的断点：最后一个工具定义、system 的每个文字块、以及请求末尾（顶层 cache_control，自动）
  assert.deepEqual(r.body.cache_control, { type: 'ephemeral' });
  assert.deepEqual(r.body.systemBlocks.map((b) => [b.type, b.cache_control]), [['text', { type: 'ephemeral' }]]);
  assert.deepEqual(r.body.tools.map((t) => !!t.cache_control), r.body.tools.map((_, k) => k === r.body.tools.length - 1));
  ok('流式回复、Markdown 渲染、时间感知（时区 + 消息时间标签）');

  // ---- 刷新后历史仍在 ----
  await page.reload();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).click();
  await top().locator('.bubble-user', { hasText: '你好' }).waitFor();
  await top().locator('.bubble-model', { hasText: '模拟回复' }).waitFor();
  ok('聊天记录持久化（刷新后仍在）');

  // ---- 多轮 ----
  await send('第二条');
  await settled();
  r = await lastReq();
  assert.deepEqual(r.body.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.match(r.body.messages[2].content[0].text, /since_last_message="不到 1 分钟"/);
  ok('多轮对话携带完整历史与时间间隔');

  // ---- 图片输入 ----
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAFUlEQVR4nGP8z8Dwn4EIwDiqEC8AAL8sAv2sLq4AAAAAAElFTkSuQmCC', 'base64');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), top().locator('.attach[aria-label="添加图片"]').click()]);
  await chooser.setFiles({ name: 'a.png', mimeType: 'image/png', buffer: png });
  await top().locator('.preview img').waitFor();
  await send('看图');
  await settled();
  r = await lastReq();
  const imgBlock = r.body.messages.at(-1).content.find((b) => b.type === 'image');
  assert.equal(imgBlock.source.type, 'base64');
  assert.equal(imgBlock.source.media_type, 'image/jpeg');
  await top().locator('.msg-images img').waitFor();
  ok('图片输入');

  // ---- 工具循环：模型预约唤醒 ----
  await home();
  await openSettings('主动消息');
  await toggle('启用');
  await row('默认唤醒间隔').waitFor();
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv').first().click();
  await page.waitForTimeout(260);
  await clearReqs();
  await send('请预约一下');
  await top().locator('.bubble-model', { hasText: '工具已执行完毕' }).waitFor();
  await settled();
  let all = await reqs();
  assert.equal(all.length, 2, '模型带了 continue: true：执行后带着结果再调用一次');
  assert.ok(all[0].body.tools.some((t) => t.name === 'schedule_wake'));
  assert.equal(all[1].body.messages.at(-2).content.at(-1).input.continue, true);
  const schedDef = all[0].body.tools.find((t) => t.name === 'schedule_wake');
  assert.match(schedDef.input_schema.properties.continue.description, /一次响应只调用 send_message、send_sticker、schedule_wake 时，本回合到此结束；设为 true，客户端会带着工具结果再调用你一次。/);
  assert.equal(schedDef.input_schema.properties.continue.type, 'boolean');
  const loopAsst = all[1].body.messages.at(-2);
  assert.deepEqual(loopAsst.content.map((b) => [b.type, b.name || '']), [['thinking', ''], ['tool_use', 'send_message'], ['tool_use', 'schedule_wake']], '工具循环内 thinking 块原样回传');
  assert.equal(loopAsst.content[0].signature, 'sig_mock_123');
  assert.match(all[1].body.messages.at(-1).content.at(-1).content, /已预约：将在/);
  assert.equal(all[1].body.system, all[0].body.system, '循环内 system 不变');
  await top().locator('.bar-sub', { hasText: '下次唤醒' }).waitFor();
  await top().locator('.chip', { hasText: 'schedule_wake' }).waitFor();
  const wake = await idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('wake'); g.onsuccess = () => res(g.result); }; }));
  assert.equal(wake.by, 'model');
  assert.equal(wake.note, '到点提醒');
  assert.ok(Math.abs(wake.dueAt - Date.now() - 30 * 60000) < 15000);
  // 说了一句再预约、没有带 continue：结果只有「已预约」，不为了把它交回去再调用一次；结果随下一次请求带上
  await clearReqs();
  await send('预约完就好');
  await top().locator('.bubble-model', { hasText: '约好了。' }).waitFor();
  await settled();
  all = await reqs();
  assert.equal(all.length, 1, '已有展示给用户的内容、只调用了 schedule_wake：回合到此结束');
  assert.equal((await idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('wake'); g.onsuccess = () => res(g.result); }; }))).note, '回头看看', '预约照常生效');
  await top().locator('.bubble-model', { hasText: '约好了。' }).last().click();
  await sheet('详情');
  await page.locator('.dialog-pre', { hasText: '之后没有再次调用模型：这一次调用的工具只有发消息 / 发表情 / 预约唤醒，都已成功，也没有带 continue: true' }).waitFor();
  assert.match(await page.locator('.dialog-pre').textContent(), /\[2\] schedule_wake\n参数：\{"delay_minutes":20,"note":"回头看看"\}\n结果：已预约：将在 /);
  await page.locator('.dialog .btn-primary').click();
  // 一个字没说、只预约：这次响应里没有展示给用户的内容，照常把结果交回去（否则用户什么都看不到）
  await clearReqs();
  await send('只预约');
  await top().locator('.bubble-model', { hasText: '工具已执行完毕' }).last().waitFor();
  await settled();
  all = await reqs();
  assert.equal(all.length, 2);
  assert.deepEqual(all[1].body.messages.at(-1).content.map((b) => [b.type, String(b.content).slice(0, 3)]), [['tool_result', '已预约']]);
  // 上一个回合没有交回去的结果：排在下一条用户消息的最前面，请求仍然合法
  const pending = all[0].body.messages.at(-1).content;
  assert.deepEqual([pending[0].type, String(pending[0].content).slice(0, 3), pending.at(-1).text], ['tool_result', '已预约', '只预约']);
  // 写了普通文本再预约，但没有发出消息：普通文本不展示，不算可见内容，照常把结果交回去
  await clearReqs();
  await send('预约但不发');
  await top().locator('.chip', { hasText: '普通文本（未发送）' }).waitFor();
  await top().locator('.bubble-model', { hasText: '工具已执行完毕' }).last().waitFor();
  await settled();
  all = await reqs();
  assert.equal(all.length, 2, '普通文本不算展示给用户的内容：照常回调');
  assert.equal(await top().locator('.bubble-model', { hasText: '这句不会发出去' }).count(), 0, '普通文本不显示成气泡');
  ok('原生 Tool Use 循环：schedule_wake 由模型调用并生效；已发出消息时不再续轮，带 continue: true 或没有发出任何内容时照常续轮');

  // ---- 之后的回合不回传 thinking ----
  await send('继续');
  await settled();
  r = await lastReq();
  assert.ok(!JSON.stringify(r.body.messages).includes('"thinking"'), '已完成的轮次不回传 thinking');
  assert.match(r.body.system, /<system_event> 是客户端产生的事件/);
  ok('已完成回合的 thinking 块不再回传');

  // ---- 模型写入长期记忆 ----
  await send('请记住我喜欢乌龙茶');
  await top().locator('.chip', { hasText: 'save_memory' }).waitFor();
  await settled();
  const beforeSave = (await reqs()).at(-2); // 这个回合的第一次请求（调用工具之前）
  await send('好的');
  await settled();
  r = await lastReq();
  // 缓存还有效：刚保存的这条就在对话记录里（模型自己的调用和结果），先不放进 system——否则后面的历史要整段重新写入缓存
  assert.equal(r.body.system, beforeSave.body.system, '下一回合的 system 逐字不变');
  assert.ok(!r.body.system.includes('<long_term_memory>'));
  const saved = r.body.messages.flatMap((m) => m.content).filter((b) => (b.type === 'tool_use' && b.name === 'save_memory') || (b.type === 'tool_result' && /^已保存（id: /.test(b.content)));
  assert.deepEqual(saved.map((b) => b.type === 'tool_use' ? b.input.content : 'result'), ['用户喜欢喝乌龙茶', 'result'], '内容就在请求的对话记录里');
  assert.deepEqual(r.body.messages.slice(0, beforeSave.body.messages.length), beforeSave.body.messages, '此前的消息仍是前缀');
  // 下面两种情形用「这个会话现在会发出的请求」来核对（buildRequest 只做决定、不保存状态，也不多发消息）
  const preview = (cool) => idb(async (cold) => {
    const { db } = await import('./js/db.js');
    const e = await import('./js/engine.js');
    const { systemText } = await import('./js/context.js');
    const conv = (await e.listConversations())[0];
    const at = conv.ctxWindow.at;
    if (cold) { conv.ctxWindow.at = 0; await db.put('conversations', conv); } // 把上一次请求的时间改到很久以前 = 缓存已过期
    const sys = systemText((await e.buildRequest(conv.id)).body.system);
    if (cold) { const c = await db.get('conversations', conv.id); c.ctxWindow.at = at; await db.put('conversations', c); }
    return sys;
  }, cool);
  assert.ok(!(await preview(false)).includes('<long_term_memory>'), '缓存有效：仍然不放');
  assert.match(await preview(true), /<long_term_memory>[\s\S]*用户喜欢喝乌龙茶/, '缓存过期后本来就要整段重写，这时放进 system');
  // 在设置里手动添加的不在对话记录里：立即生效，连同被推迟的那一条
  const manualId = await idb(async () => (await (await import('./js/memory.js')).saveMemory({ content: '手动加的一条', source: 'manual' })).id);
  assert.match(await preview(false), /用户喜欢喝乌龙茶\n- \[m\w+\] \d{4}-\d\d-\d\d 手动加的一条\n<\/long_term_memory>/);
  await idb(async (id) => (await import('./js/memory.js')).deleteMemory(id), manualId);
  assert.ok(!(await preview(false)).includes('<long_term_memory>'), '删掉之后回到推迟的状态');
  ok('save_memory 写入长期记忆：缓存有效期间不重复放进 system（内容已在对话记录里），缓存重建或有其他变动时提供');

  // ---- 手动总结 + 手动提取 ----
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('总结此对话');
  await page.locator('#toast.show', { hasText: '总结已保存' }).waitFor();
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('提取长期记忆');
  await page.locator('#toast.show', { hasText: '新增 1 条' }).waitFor();
  const counts = await idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const tx = q.result.transaction(['messages', 'summaries', 'memories']); const out = {}; for (const s of ['messages', 'summaries', 'memories']) { const c = tx.objectStore(s).count(); c.onsuccess = () => { out[s] = c.result; }; } tx.oncomplete = () => res(out); }; }));
  assert.equal(counts.summaries, 1);
  assert.equal(counts.memories, 2);
  assert.ok(counts.messages >= 12, '总结不删除原始记录');
  await send('再来');
  await settled();
  r = await lastReq();
  assert.match(r.body.system, /<conversation_summaries>[\s\S]*这是模拟的对话总结/);
  assert.match(r.body.system, /用户养了一只叫团子的猫/);
  ok('手动总结与记忆提取：附加保存，不覆盖原始记录');

  // ---- 记忆可查看 / 编辑 / 删除 ----
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('长期记忆');
  await top().locator('.card', { hasText: '团子' }).click();
  await sheet('编辑');
  await page.locator('.dialog textarea').fill('用户养了一只叫团子的橘猫');
  await page.locator('.dialog .btn-primary').click();
  await top().locator('.card', { hasText: '橘猫' }).waitFor();
  await top().locator('.card', { hasText: '乌龙茶' }).click();
  await sheet('删除');
  await page.locator('.dialog .btn-danger').click();
  await top().locator('.card', { hasText: '乌龙茶' }).waitFor({ state: 'detached' });
  await shot('04-memories');
  await back();
  ok('记忆可查看、编辑、删除');

  // ---- 本机定时唤醒：模型选择发送消息 ----
  await clearReqs();
  const setWakeDue = () => idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const st = q.result.transaction('kv', 'readwrite').objectStore('kv'); const g = st.get('wake'); g.onsuccess = () => { const w = g.result || { by: 'default', setAt: Date.now() - 3600000, note: '', convId: '' }; w.dueAt = Date.now() - 1000; st.put(w, 'wake').onsuccess = () => res(true); }; }; }));
  await setWakeDue();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await top().locator('.event', { hasText: '已发送消息' }).waitFor();
  await top().locator('.bubble-model', { hasText: '这是模型在唤醒时主动发送的消息。' }).waitFor();
  // 唤醒回合是一个工具循环：第一次调用带着通知。这一轮只发了消息并预约，结果只有「已发送」「已预约」，不再调用第二次
  const wakeReqs = (list) => list.filter((x) => (x.body.tools || []).some((t) => t.name === 'send_message'));
  all = wakeReqs(await reqs());
  assert.equal(all.length, 1);
  r = all[0];
  assert.deepEqual(r.body.tools.map((t) => t.name), ['send_message', 'schedule_wake', 'save_memory', 'search_history', 'read_history', 'read_wake_log'], '唤醒回合可以使用平时启用的工具；不含 cancel_wake');
  const notice = r.body.messages.at(-1).content.at(-1).text;
  assert.match(notice, /一轮里调用的工具只有 send_message、schedule_wake 且都成功时，本回合到此结束；其中任一调用带 continue: true 时进入下一轮。是否使用、如何使用由你决定。\n<\/system_event>$/);
  assert.match(notice, /^<system_event type="scheduled_wake">\n当前时间：\d{4}-/);
  assert.match(notice, /距上一条消息：/);
  assert.match(notice, /本次唤醒由你在 .* 通过 schedule_wake 预约。备注：到点提醒/);
  await top().locator('.bar-sub', { hasText: '下次唤醒' }).waitFor();
  await shot('05-wake');
  ok('定时唤醒：模型自主发送消息并预约下一次');

  // ---- 唤醒后模型选择不发送 ----
  await home();
  await openSettings('提示词与上下文');
  await setField('自定义 System Prompt', 'SILENT');
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv').first().click();
  await page.waitForTimeout(260);
  const before = await top().locator('.bubble-model').count();
  await setWakeDue();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await top().locator('.event', { hasText: '未发送消息' }).waitFor();
  assert.equal(await top().locator('.bubble-model').count(), before, '模型不发送时不应出现新消息');
  await send('唤醒之后');
  await settled();
  r = await lastReq();
  assert.equal(r.body.system.split('\n')[0], 'SILENT');
  const joined = r.body.messages.map(flat).join('\n');
  assert.match(joined, /<system_event type="scheduled_wake" time="[^"]+" outcome="message_sent"\/>/);
  assert.match(joined, /<system_event type="scheduled_wake" time="[^"]+" outcome="no_message"\/>/);
  assert.match(joined, /这是模型在唤醒时主动发送的消息。/);
  ok('模型可以选择不发送；唤醒事件以客观标记进入上下文');

  // ---- 不发消息，但模型自己预约了下一次 ----
  await setSetting('systemPrompt', 'SILENT_SCHEDULE');
  const silentBefore = await top().locator('.event', { hasText: '未发送消息' }).count();
  await setWakeDue();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction((n) => document.querySelectorAll('#stack > .page:not(.leave):last-child .event').length > 0 && [...document.querySelectorAll('.event')].filter((e) => e.textContent.includes('未发送消息')).length > n, silentBefore);
  const wq = await idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('wake'); g.onsuccess = () => res(g.result); }; }));
  assert.equal(wq.by, 'model');
  assert.equal(wq.note, '晚点再看');
  assert.ok(Math.abs(wq.dueAt - Date.now() - 90 * 60000) < 20000);
  const wn = wakeReqs(await reqs()).at(-1).body.messages.at(-1).content.at(-1).text; // 只预约的一轮之后不再调用：这是唯一的一次请求
  assert.ok([].concat(wakeReqs(await reqs()).at(-1).body.system).map((b) => (typeof b === 'string' ? b : b.text)).join('').includes('工具调用结束后，若无新内容需要表达，可直接以空文本结束回合，无需复述、总结或交代已完成的操作。'), '唤醒回合同样有那一句');
  assert.match(wn, /之后的唤醒：目前没有预约，客户端也没有设置默认间隔；本回合不预约的话，之后不会再有定时唤醒/);
  assert.match(wn, /可用的操作：send_message 向用户发送消息并触发通知；schedule_wake 预约下一次唤醒；其余工具（save_memory、search_history、read_history、read_wake_log）与普通对话中相同。本回合最多 6 轮：每一轮可以使用多个工具并在下一轮看到结果，最后一轮的工具仍会执行。一轮里调用的工具只有 send_message、schedule_wake 且都成功时，本回合到此结束；其中任一调用带 continue: true 时进入下一轮。是否使用、如何使用由你决定。/);
  assert.ok(!/可以不调用|不必|无需|建议/.test(wn), '唤醒通知不应带有倾向性措辞');
  await top().locator('.bar-sub', { hasText: '下次唤醒' }).waitFor();
  // 模型带了 continue: true：照常进入下一轮，接着发了第二条并预约；第二轮没有带，到此结束
  await setSetting('systemPrompt', 'WAKE_CONTINUE');
  await clearReqs();
  await setWakeDue();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await top().locator('.bubble-model', { hasText: '第二条' }).waitFor();
  all = wakeReqs(await reqs());
  assert.equal(all.length, 2);
  assert.deepEqual(all[1].body.messages.at(-2).content.at(-1).input, { text: '第一条', continue: true });
  assert.equal(all[1].body.messages.at(-1).content[0].content, '已发送。');
  await top().locator('.bubble-model', { hasText: '第一条' }).waitFor();
  await setSetting('systemPrompt', 'SILENT_SCHEDULE');
  ok('模型不发消息时仍可自主预约下一次；通知措辞中立并说明了不预约的后果');

  // ---- 停止生成 ----
  await send('请慢慢说');
  await top().locator('.send.busy').waitFor();
  await page.waitForTimeout(700);
  assert.equal(await top().locator('.bubble-model', { hasText: '第一段' }).count(), 0, '正在接收的普通文本不显示成气泡');
  await top().locator('.send').click();
  await top().locator('.note', { hasText: '已停止' }).waitFor();
  await top().locator('.chip', { hasText: '普通文本（未发送）' }).last().waitFor();
  await settled();
  ok('可中途停止，已收到的普通文本记在详情里');

  // ---- 回复中途断线后重试 ----
  await send('这次会断线');
  await top().locator('.error', { hasText: '重试' }).waitFor({ timeout: 60000 });
  await top().locator('.note', { hasText: '回复不完整' }).waitFor();
  await top().locator('.error .link').click();
  await page.waitForTimeout(300);
  await settled();
  r = await lastReq();
  assert.equal(r.body.messages.at(-1).role, 'user', '重试的请求必须以用户消息结尾');
  assert.equal(r.body.messages.at(-1).content.at(-1).text, '这次会断线');
  assert.equal(await top().locator('.note', { hasText: '回复不完整' }).count(), 0, '重试后半截回复被移除');
  assert.equal(await top().locator('.error').count(), 0);
  ok('回复中断后可重试，半截回复不会残留或被当作预填充发送');

  // ---- 重新生成 ----
  await send('再说一次');
  await settled();
  const nBefore = (await reqs()).length;
  await top().locator('.bubble-model').last().click();
  await sheet('重新生成');
  await page.waitForTimeout(400);
  await settled();
  assert.equal((await reqs()).length, nBefore + 1);
  r = await lastReq();
  assert.equal(r.body.messages.at(-1).content.at(-1).text, '再说一次');
  ok('重新生成');

  // ---- 引用回复 ----
  await top().locator('.bubble-model').last().click();
  await sheet('引用');
  await top().locator('.quote-bar', { hasText: '引用对方' }).waitFor();
  await send('这是带引用的消息');
  await settled();
  r = await lastReq();
  const qc = r.body.messages.at(-1).content;
  assert.match(qc[0].text, /^<meta time=/);
  assert.match(qc[1].text, /^<quote from="assistant" time="[^"]+">你好，这是\*\*模拟回复\*\*。/);
  assert.equal(qc.at(-1).text, '这是带引用的消息');
  assert.match(r.body.system, /<quote> 是用户引用的此前某条消息的摘录/);
  assert.equal(await top().locator('.quote-bar').isVisible(), false, '发送后引用条收起');
  await shot('08-quote');
  await top().locator('.msg-user .quote').last().click();
  await top().locator('.msg.flash').waitFor();
  ok('引用回复：模型收到客观的引用标记，点击引用可定位原消息');

  // ---- 编辑模型的消息 ----
  await top().locator('.bubble-model').last().click();
  await sheet('编辑');
  await page.locator('.dialog textarea').fill('这是被我改过的回复');
  await page.locator('.dialog .btn-primary').click();
  await top().locator('.bubble-model', { hasText: '这是被我改过的回复' }).waitFor();
  await top().locator('.msg-model .note', { hasText: '已编辑' }).last().waitFor();
  await send('编辑之后');
  await settled();
  r = await lastReq();
  assert.equal(r.body.messages.at(-2).content.at(-1).text, '这是被我改过的回复', '之后的请求使用编辑后的内容');
  const kept = await page.evaluate(async () => { const all = await (await import('./js/db.js')).db.all('messages'); const m = all.find((x) => x.edited); return { original: m.original.content.map((b) => b.text).join(''), now: m.content.map((b) => b.text).join('') }; });
  assert.match(kept.original, /模拟回复/, '原始内容被保留');
  assert.equal(kept.now, '这是被我改过的回复');
  ok('编辑消息：之后的上下文使用新内容，原始内容保留可查');

  // ---- 编辑自己的消息并重新生成 ----
  const bubblesBefore = await top().locator('.bubble').count();
  const nReq = (await reqs()).length;
  await top().locator('.bubble-user', { hasText: '编辑之后' }).click();
  await sheet('编辑');
  await page.locator('.dialog textarea').fill('编辑之后（改）');
  await page.locator('.dialog .btn', { hasText: '保存并重新生成' }).click();
  await page.waitForTimeout(400);
  await settled();
  assert.equal((await reqs()).length, nReq + 1);
  r = await lastReq();
  assert.equal(r.body.messages.at(-1).content.at(-1).text, '编辑之后（改）');
  assert.equal(await top().locator('.bubble').count(), bubblesBefore, '旧回复被新回复替换，没有多出来');
  assert.equal(await top().locator('.bubble-user', { hasText: '编辑之后（改）' }).count(), 1);
  ok('编辑自己的消息并重新生成');

  // ---- 会话内搜索并定位 ----
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('搜索聊天记录');
  await page.waitForTimeout(300);
  await top().locator('.search-input').fill('乌龙茶');
  await top().locator('.hit', { hasText: '请记住我喜欢' }).waitFor();
  assert.equal(await top().locator('.hit mark').first().textContent(), '乌龙茶');
  await shot('09-search');
  await top().locator('.search-input').fill('乌龙茶 不存在的词');
  await top().locator('.empty', { hasText: '没有找到相关记录' }).waitFor();
  await top().locator('.search-input').fill('改过的回复');
  await top().locator('.hit', { hasText: '这是被我改过的回复' }).click();
  await page.waitForTimeout(400);
  await top().locator('.msg.flash .bubble-model', { hasText: '这是被我改过的回复' }).waitFor();
  assert.equal(await page.locator('#stack > .page:not(.leave)').count(), 2, '从会话内搜索返回原聊天室，不叠加新页面');
  ok('会话内搜索：多关键词、高亮、定位到原消息（编辑后的内容可被搜到）');

  // ---- 表情包：添加、我发送、模型用工具发送 ----
  await top().locator('.attach[aria-label="表情包"]').click();
  await page.locator('.sticker-empty').waitFor();
  const [fc] = await Promise.all([page.waitForEvent('filechooser'), page.locator('.sticker-panel-actions .btn', { hasText: '添加图片' }).click()]);
  await fc.setFiles([{ name: '开心.png', mimeType: 'image/png', buffer: png }, { name: '点赞.png', mimeType: 'image/png', buffer: png }]);
  await page.locator('.sticker-cell').nth(1).waitFor();
  assert.deepEqual(await page.locator('.sticker-name').allTextContents(), ['开心', '点赞']);
  await page.locator('.sticker-cell', { hasText: '点赞' }).click();
  await top().locator('.msg-user .sticker-msg img[alt="表情：点赞"]').waitFor();
  await settled();
  r = await lastReq();
  const sc = r.body.messages.at(-1).content;
  assert.match(sc[0].text, /^<meta time=/);
  assert.equal(sc[1].text, '<sticker name="点赞"/>');
  assert.equal(sc[2].type, 'image');
  assert.equal(sc[2].source.media_type, 'image/png');
  assert.match(r.body.system, /<stickers>[\s\S]*\n- 开心\n- 点赞\n<\/stickers>/);
  assert.ok(['send_sticker', 'view_sticker'].every((n) => r.body.tools.some((t) => t.name === n)));
  ok('表情包：从相册添加，我发送的表情带名称标记和图片');

  await clearReqs();
  await send('给我发个表情');
  await top().locator('.msg-model .sticker-msg img[alt="表情：开心"]').waitFor();
  await settled();
  all = await reqs();
  assert.equal(all.length, 1, '这一轮只发了表情：不为了返回「已发送」再调用一次模型');
  assert.equal(await top().locator('.chip', { hasText: 'send_sticker' }).count(), 0, '模型发送的表情显示为图片而不是工具标记');
  await shot('10-stickers');
  ok('模型通过 send_sticker 工具发送表情（不依赖回复格式）；只发表情的一轮不再回调');

  await send('发个不存在的表情');
  await top().locator('.chip', { hasText: '不存在的名字（未发送）' }).waitFor();
  await settled();
  all = await reqs();
  assert.equal(all.length, 3);
  // 上一轮表情的结果随这一次请求带上：紧跟在发起调用的助手消息之后，排在新消息的最前面
  assert.deepEqual(all[1].body.messages.at(-2).content.at(-1).input, { name: '开心' });
  assert.equal(all[1].body.messages.at(-1).content[0].content, '已发送。');
  assert.match(flat(all[1].body.messages.at(-1)), /^\[tool_result\]\|<meta time=[^|]+\|发个不存在的表情$/);
  r = all[2];
  const failed = r.body.messages.at(-1).content.at(-1);
  assert.equal(failed.is_error, true);
  assert.match(failed.content, /表情包库里没有名为「不存在的名字」的表情/);
  ok('名称不存在时工具返回错误，界面不显示成已发送');

  const seen = await page.evaluate(async () => (await (await import('./js/tools.js')).runTool({ id: 'v1', name: 'view_sticker', input: { name: '开心' } }, {})).result);
  assert.equal(seen.content[0].type, 'image');
  assert.equal(seen.content[1].text, '表情「开心」');
  ok('view_sticker 把图片返回给模型');

  // 改名后旧消息仍能显示；删除后给出说明；我发过的表情不受影响
  await top().locator('.attach[aria-label="表情包"]').click();
  await page.locator('.sticker-panel-actions .btn', { hasText: '管理' }).click();
  await page.waitForTimeout(300);
  await top().locator('.sticker-cell', { hasText: '开心' }).click();
  await sheet('改名');
  await page.locator('.dialog input').fill('大笑');
  await page.locator('.dialog .btn-primary').click();
  await top().locator('.sticker-cell', { hasText: '大笑' }).waitFor();
  await top().locator('.sticker-cell', { hasText: '点赞' }).click();
  await sheet('改名');
  await page.locator('.dialog input').fill('大笑');
  await page.locator('.dialog .btn-primary').click();
  await page.locator('#toast.show', { hasText: '已有同名的表情' }).waitFor();
  await back();
  await top().locator('.msg-model .sticker-msg img[alt="表情：大笑"]').waitFor();
  await page.evaluate(async () => { const m = await import('./js/stickers.js'); for (const x of [...m.allStickers()]) await m.deleteSticker(x.id); });
  await top().locator('.chip', { hasText: '表情 · 开心（已从库中删除）' }).waitFor();
  await top().locator('.msg-user .sticker-msg img[alt="表情：点赞"]').waitFor();
  await send('库空了之后');
  await settled();
  r = await lastReq();
  assert.ok(!r.body.system.includes('<stickers>'));
  assert.ok(!r.body.tools.some((t) => t.name === 'send_sticker'), '库为空时不提供表情工具');
  assert.ok(JSON.stringify(r.body.messages).includes('"name":"send_sticker"'), '历史里的工具调用照常保留');
  ok('表情改名、重名校验、删除后的显示；库为空时不再提供工具');

  // ---- 新会话能读到记忆、总结与其他会话 ----
  await back();
  await top().locator('.bar-btn[aria-label="新建对话"]').click();
  await page.waitForTimeout(260);
  await send('新会话的第一句');
  await settled();
  r = await lastReq();
  assert.equal(r.body.messages.length, 1);
  assert.match(r.body.messages[0].content[0].text, /since_last_message=/, '新会话也带有距上次交流的间隔');
  assert.match(r.body.system, /<long_term_memory>[\s\S]*橘猫/);
  assert.match(r.body.system, /<conversation_summaries>[\s\S]*会话「你好」[\s\S]*这是模拟的对话总结/);
  assert.match(r.body.system, /<other_conversations>[\s\S]*你好/);
  ok('新会话不是从空白开始：长期记忆、历史总结、会话列表均可读取');

  // ---- 全局搜索：从会话列表搜到另一个会话的消息并打开定位 ----
  await back();
  await top().locator('.bar-btn[aria-label="搜索聊天记录"]').click();
  await page.waitForTimeout(300);
  await top().locator('.search-input').fill('乌龙茶');
  await top().locator('.hit', { hasText: '请记住我喜欢' }).click();
  await page.waitForTimeout(400);
  await top().locator('.msg.flash .bubble-user', { hasText: '请记住我喜欢乌龙茶' }).waitFor();
  assert.equal(await top().locator('.bar-title').textContent(), '你好');
  await back();
  await back();
  ok('全局搜索可跨会话定位');

  // ---- 历史检索工具 ----
  const found = await page.evaluate(async () => {
    const { runTool } = await import('./js/tools.js');
    const a = (await runTool({ id: 't1', name: 'search_history', input: { query: '乌龙茶' } }, {})).result;
    const convId = /会话 (\w+)「/.exec(a.content)[1];
    const b = (await runTool({ id: 't2', name: 'read_history', input: { conversation_id: convId, limit: 3 } }, {})).result;
    return { a: a.content, b: b.content };
  });
  assert.match(found.a, /请记住我喜欢乌龙茶/);
  assert.match(found.b, /会话「你好」/);
  ok('search_history / read_history 可读取其他会话的原始记录');

  // ---- 唤醒服务（Worker）协议：同步 → 服务端唤醒 → 取回 ----
  await home();
  await openSettings('提示词与上下文');
  await setField('自定义 System Prompt', '');
  await home();
  await openSettings('主动消息');
  await row('模式').locator('select').selectOption('server');
  await setField('服务地址', WORKER);
  await setField('访问口令', 'test-token');
  await top().getByText('检查服务状态').click();
  await page.locator('.dialog-pre', { hasText: 'ANTHROPIC_API_KEY：已配置' }).waitFor();
  await page.locator('.dialog .btn-primary').click();
  await clearReqs();
  await top().getByText('立即唤醒一次').click();
  await page.locator('#toast.show', { hasText: '模型发送了消息' }).waitFor();
  r = (await reqs())[0];
  assert.equal((await reqs()).length, 1, '只发了消息并预约：后台唤醒也只调用一次');
  assert.equal(r.body.stream, undefined, '服务端使用非流式请求');
  assert.deepEqual(r.body.tools.map((t) => t.name), ['send_message', 'schedule_wake', 'save_memory', 'read_wake_log'], '后台唤醒只提供唤醒服务能执行的工具');
  assert.ok(!r.body.system.includes('<other_conversations>'), '后台没有 read_history，不列出其他会话');
  assert.equal(r.headers['x-api-key'], 'sk-ant-test');
  assert.ok(!JSON.stringify(r.body).includes('"image"'), '上传到唤醒服务的快照不含图片');
  assert.match(r.body.messages.at(-1).content.at(-1).text, /本次唤醒由用户在客户端手动触发/);
  const st = await (await fetch(WORKER + '/status', { headers: { authorization: 'Bearer test-token' } })).json();
  assert.equal(st.pending, 0, 'outbox 取回后应被确认清空');
  assert.ok(st.job && st.job.by === 'model', '服务端保存了模型预约的下一次唤醒');
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv').first().click();
  await top().locator('.bubble-model', { hasText: '这是模型在唤醒时主动发送的消息。' }).first().waitFor();
  assert.equal((await fetch(WORKER + '/status')).status, 401, '无口令访问被拒绝');
  ok('唤醒服务：同步上下文、服务端唤醒、结果取回并清空');

  // ---- 关闭主动消息后，唤醒服务被通知停止 ----
  await home();
  await openSettings('主动消息');
  await toggle('启用');
  await page.waitForFunction(async (u) => { const s = await (await fetch(u + '/status', { headers: { authorization: 'Bearer test-token' } })).json(); return !s.job && !s.pending; }, WORKER);
  ok('关闭主动消息会清除唤醒服务上的预约与快照');

  // ---- 关掉其余工具后：普通聊天里仍提供 send_message（不再有「分多条发送」开关），照常对话 ----
  await home();
  await setSetting('context.memory', false);
  await setSetting('context.historyTools', false);
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);
  await send('工具都关了');
  await settled();
  r = await lastReq();
  const leftTools = r.body.tools.map((t) => t.name);
  assert.ok(leftTools.includes('send_message') && !leftTools.some((n) => ['save_memory', 'search_history', 'read_history'].includes(n)), '关掉的工具不提供，send_message 始终提供');
  assert.ok(r.body.system.includes('工具调用结束后'), '提供了工具：有工具调用之后怎么结束的那一句');
  await top().locator('.bubble-model', { hasText: '模拟回复' }).last().waitFor();
  await setSetting('context.memory', true);
  await setSetting('context.historyTools', true);
  ok('关掉其余工具后，普通聊天里仍提供 send_message，照常对话');

  // ---- Notion：通过唤醒服务访问，模型按需读写 ----
  const notionCall = async (name, input, extra = {}) => (await fetch(WORKER + '/notion/tool', { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: JSON.stringify({ name, input, raw: true, ...extra }) })).json();
  const setModelDelete = (on) => page.evaluate(async (v) => { await (await import('./js/notion.js')).notionSetAllowDelete(v); await (await import('./js/settings.js')).S.set('notion.allowDelete', v); }, on);
  const notionTrash = async (id) => (await fetch(WORKER + '/notion/trash', { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: JSON.stringify({ page_id: id }) })).json();
  await home();
  await openSettings('Notion');
  assert.equal(await row('服务地址').locator('input').inputValue(), WORKER, '与主动消息共用同一组服务地址');
  await top().getByText('检查 Notion 连接').click();
  await page.locator('.dialog-pre', { hasText: '范围：🗝️ 随笔（数据库）' }).waitFor();
  assert.match(await page.locator('.dialog-pre').textContent(), /其中的页面：2 篇/);
  await page.locator('.dialog .btn-primary').click();
  await toggle('向模型提供 Notion 工具');
  await row('允许模型把页面移入回收站').waitFor();
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);
  await clearReqs();
  await send('列出随笔');
  await top().locator('.chip', { hasText: 'notion_list' }).waitFor();
  await settled();
  all = await reqs();
  const ntools = all[0].body.tools.map((t) => t.name).filter((x) => x.startsWith('notion_'));
  assert.deepEqual(ntools, ['notion_list', 'notion_search', 'notion_read', 'notion_create', 'notion_append', 'notion_edit'], '删除工具默认不提供');
  assert.ok(!all[0].body.system.includes('随笔'), '没读过的随笔不会进入 system');
  assert.match(all[1].body.messages.at(-1).content[0].content, /随笔库「随笔」中的页面：\n- 第二篇随笔（id: [0-9a-f-]{36}，/);

  await send('读一篇');
  await top().locator('.chip', { hasText: 'notion_read' }).waitFor();
  await settled();
  r = await lastReq();
  const readResult = r.body.messages.at(-1).content[0];
  assert.match(readResult.content, /^页面「第二篇随笔」（id: [0-9a-f-]{36}），最后编辑 [^，]+，全文 7 字符。以下是原文：\n\n另一篇的原文。$/);
  const readId = readResult.tool_use_id;
  ok('Notion：检查连接与范围；模型列出并读取随笔原文；没读过的随笔不在 system 里');

  await send('改一处');
  await settled();
  r = await lastReq();
  assert.equal(r.body.messages.at(-1).content[0].content, '页面「第二篇随笔」：正文已修改。');
  const keptRead = r.body.messages.flatMap((m) => m.content).find((b) => b.tool_use_id === readId);
  assert.match(keptRead.content, /另一篇的原文。$/, '紧接着的下一回合里，刚读过的原文仍然完整');
  // 读过的页面保存了一份，从下一回合起放在 system 的最后；没读过的不在其中
  const readPages = () => page.evaluate(async () => (await import('./js/notion.js')).notionReadPages());
  const sysBlock = (req) => (/<notion_pages_read>[\s\S]*<\/notion_pages_read>$/.exec((req.body || req).system || '') || [''])[0];
  assert.match(sysBlock((await reqs()).at(-2)), /^<notion_pages_read>\n你此前读取或新建过的 Notion 随笔库页面[^\n]+\n<notion_page id="[0-9a-f-]{36}" title="第二篇随笔" as_of="[^"]+" last_edited="[^"]+">\n另一篇的原文。\n<\/notion_page>\n<\/notion_pages_read>$/);
  assert.deepEqual((await readPages()).map((x) => [x.title, x.text]), [['第二篇随笔', '另一篇，我改过的原文。']], '模型修改之后，副本是修改后的全文');
  await send('补一句');
  await settled();
  await send('写一篇');
  await top().locator('.chip', { hasText: 'notion_create · 模型写的随笔' }).waitFor();
  await settled();
  const lib = await notionCall('notion_list', {});
  assert.deepEqual(lib.pages.map((x) => x.title).sort(), ['模型写的随笔', '第一篇随笔', '第二篇随笔']);
  const edited = await notionCall('notion_read', { page_id: lib.pages.find((x) => x.title === '第二篇随笔').id });
  assert.equal(edited.markdown, '另一篇，我改过的原文。\n\n后来我又想了想。');
  const written = await notionCall('notion_read', { page_id: lib.pages.find((x) => x.title === '模型写的随笔').id });
  assert.equal(written.markdown, '<p />\n\n# 今天\n\n我想把这件事<b>原样</b>记下来。', '模型写的内容原样进入 Notion');
  r = await lastReq();
  const old = r.body.messages.flatMap((m) => m.content).find((b) => b.tool_use_id === readId);
  assert.match(old.content, /^\[此前在这里读取过页面「第二篇随笔」（id: [0-9a-f-]{36}）；读取结果不在对话记录中重复保留。\]$/, '对话记录里较早的读取结果只保留页面引用');
  assert.deepEqual((await readPages()).map((x) => [x.title, x.text]), [['第二篇随笔', '另一篇，我改过的原文。\n\n后来我又想了想。'], ['模型写的随笔', '<p />\n\n# 今天\n\n我想把这件事<b>原样</b>记下来。']], '追加后的全文、模型自己新建的页面都在副本里');
  assert.ok(JSON.stringify(r.body.messages).includes('随笔库「随笔」中的页面'), '目录这类结果不受影响');
  const local = await page.evaluate(async () => (await (await import('./js/db.js')).db.all('msgtext')).some((x) => x.text.includes('另一篇的原文')));
  assert.equal(local, false, '读到的随笔不进入本地搜索索引（也就不会进入总结与记忆提取）');
  ok('Notion：模型修改、追加、新建；读过和新建的页面保存一份并随之更新');

  await send('删掉它');
  await top().locator('.bubble-model', { hasText: '我没有删除的工具' }).waitFor();
  await settled();
  // 只改本机的开关不够：权限保存在唤醒服务里，由它执行
  await setSetting('notion.allowDelete', true);
  await send('删掉它');
  await top().locator('.chip', { hasText: 'notion_delete' }).waitFor();
  await settled();
  r = await lastReq();
  assert.match(r.body.messages.at(-1).content[0].content, /删除权限没有开启/, '唤醒服务没有开启这项权限时，模型的删除不会执行');
  assert.equal((await notionCall('notion_list', {})).pages.length, 3);
  await setModelDelete(true);
  await send('删掉它');
  await top().locator('.chip', { hasText: 'notion_delete' }).nth(1).waitFor();
  await settled();
  r = await lastReq();
  assert.match(r.body.messages.at(-1).content[0].content, /已把页面「第二篇随笔」移入回收站/);
  assert.deepEqual((await notionCall('notion_list', {})).pages.map((x) => x.title).sort(), ['模型写的随笔', '第一篇随笔']);
  await setModelDelete(false);
  assert.deepEqual((await readPages()).map((x) => x.title), ['模型写的随笔'], '页面移入回收站后，副本一并移除');
  ok('Notion：删除默认不可用；权限由唤醒服务保存并执行，开启后才移入回收站');

  // ---- 读过的 Notion 页面进入之后的对话与新会话 ----
  await send('接着聊');
  await settled();
  r = await lastReq();
  assert.match(sysBlock(r), /title="模型写的随笔"[^>]*>\n<p \/>\n\n# 今天\n\n我想把这件事<b>原样<\/b>记下来。\n<\/notion_page>\n<\/notion_pages_read>$/);
  assert.ok(!sysBlock(r).includes('第一篇随笔') && !sysBlock(r).includes('第二篇随笔'));
  await back();
  await top().locator('.bar-btn[aria-label="新建对话"]').click();
  await page.waitForTimeout(280);
  await send('新会话里也能看到吗');
  await settled();
  r = await lastReq();
  assert.equal(r.body.messages.length, 1);
  assert.match(sysBlock(r), /我想把这件事<b>原样<\/b>记下来。/, '新会话的 system 里同样带着读过的页面');
  // 用户在 Notion App 里打开这一页时，副本更新成当时的内容；没读过的页面不会因此加入
  const mine = (await notionCall('notion_list', {})).pages.find((x) => x.title === '模型写的随笔');
  await notionCall('notion_append', { page_id: mine.id, content: '我在别处加的一句。' });
  await home();
  await page.locator('.app-icon[data-app="notion"]').click();
  await top().locator('.notion-row', { hasText: '模型写的随笔' }).click();
  await top().locator('.nmd-seg', { hasText: '我在别处加的一句。' }).waitFor();
  await page.waitForFunction(async () => (await (await import('./js/notion.js')).notionReadPages()).some((x) => x.text.endsWith('我在别处加的一句。')));
  await back();
  await top().locator('.notion-row', { hasText: '第一篇随笔' }).click();
  await top().locator('.notion-doc').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual((await readPages()).map((x) => x.title), ['模型写的随笔']);
  // 设置里可以看到、可以清空、可以关掉
  await home();
  await openSettings('Notion');
  await row('本机保存的副本').locator('.row-value', { hasText: /^1 页，共 \d+ 字符$/ }).waitFor();
  await home();
  await setSetting('context.notionRead', false);
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '新会话里也能看到吗' }).first().click();
  await page.waitForTimeout(260);
  await send('关掉之后');
  await settled();
  assert.equal(sysBlock(await lastReq()), '', '关掉开关后不再提供');
  await setSetting('context.notionRead', true);
  await home();
  await page.evaluate(async () => { const e = await import('./js/engine.js'); const c = (await e.listConversations()).find((x) => x.title.startsWith('新会话里')); await e.deleteConversation(c.id); });
  await setSetting('notion.enabled', false);
  ok('读过的 Notion 页面：进入之后的对话与新会话；在 Notion App 里打开时更新；可查看、可关闭');

  // ---- 提示缓存：相邻两轮请求的前缀保持不变 ----
  // 记录数超过「携带最近消息条数」之后，窗口跟着缓存走：连着聊的几轮里 messages 的开头不变（否则缓存每轮全部失效）
  await setSetting('notion.enabled', true);
  await setSetting('context.maxMessages', 20);
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);
  await clearReqs();
  for (const t of ['缓存测试一', '缓存测试二', '缓存测试三']) { await send(t); await settled(); }
  all = (await reqs()).filter((x) => x.body.stream && x.body.tools);
  assert.equal(all.length, 3);
  const samePrefix = (a, b) => { let k = 0; while (k < a.length && k < b.length && JSON.stringify(a[k]) === JSON.stringify(b[k])) k++; return k; };
  const steadyPairs = [0, 1].filter((k) => samePrefix(all[k].body.messages, all[k + 1].body.messages) === all[k].body.messages.length);
  assert.equal(steadyPairs.length, 2, '每一对相邻请求：上一轮的全部 messages 都是这一轮的前缀');
  for (const x of all) assert.ok(x.body.messages.length >= 15, '携带的记录不少于设定的条数（合并相邻同角色后）');
  assert.deepEqual([JSON.stringify(all[0].body.tools) === JSON.stringify(all[2].body.tools), all[0].body.system === all[2].body.system], [true, true], '工具定义与 system 逐字不变');
  // 读过的 Notion 页面单独成块，各有断点：它更新时，前面的部分仍可从缓存读取
  assert.deepEqual(all[0].body.systemBlocks.map((b) => [b.cache_control, b.text.includes('<notion_pages_read>')]), [[{ type: 'ephemeral' }, false], [{ type: 'ephemeral' }, true]]);
  assert.ok(all[0].body.systemBlocks[1].text.startsWith('\n\n<notion_pages_read>'), '分块之后拼起来的文字与原来相同');
  await setSetting('context.maxMessages', 80);
  await setSetting('notion.enabled', false);
  await home();
  ok('提示缓存：连着聊时相邻请求前缀不变；工具定义与 system 各有断点');

  // ---- Notion App：用户自己浏览、阅读、编辑；与给模型的开关无关 ----
  const mdOf = async (title) => {
    const hit = (await notionCall('notion_list', { limit: 50 })).pages.find((x) => x.title === title);
    return hit ? (await notionCall('notion_read', { page_id: hit.id, limit: 200000 })).markdown : null;
  };
  const openNotion = async () => { await home(); await page.locator('.app-icon[data-app="notion"]').click(); await top().locator('.notion-row').first().waitFor(); };
  const openDoc = async (title) => { await top().locator('.notion-row', { hasText: title }).click(); await top().locator('.notion-doc').waitFor(); await page.waitForTimeout(260); };
  const seg = (text) => top().locator('.nmd-seg', { hasText: text });
  const editor = () => top().locator('.notion-editor-text');
  const save = async () => { await top().locator('.bar-text').click(); await page.locator('.notion-editor:not(.leave)').waitFor({ state: 'detached' }); await page.waitForTimeout(120); };
  const toastText = () => page.locator('#toast.show').textContent();
  assert.equal(await page.evaluate(async () => (await import('./js/settings.js')).S.get('notion.enabled')), false);
  await clearReqs();
  await openNotion();
  assert.equal(await top().locator('.bar-title').textContent(), '🗝️ 随笔');
  assert.deepEqual((await top().locator('.notion-row .conv-title').allTextContents()).sort(), ['🗝️ 模型写的随笔', '🗝️ 第一篇随笔']);
  await page.waitForTimeout(260);
  assert.ok(!(await top().textContent()).includes('null'));
  await shot('12-notion-list');
  await openDoc('第一篇随笔');
  assert.equal(await top().locator('.notion-title').textContent(), '🗝️ 第一篇随笔');
  assert.equal(await top().locator('.nmd strong').first().textContent(), '很高兴');
  assert.ok(!(await top().locator('.nmd').textContent()).includes('<b>'), '标记被渲染而不是显示成文字');
  assert.match(await top().locator('.notion-meta').textContent(), /^创建 .+ · 最后编辑 .+$/);
  await shot('13-notion-reader');
  ok('Notion App：列出范围内的页面，阅读页按原文渲染');

  // 点一段 → 只替换这一段
  const mdBefore = await mdOf('第一篇随笔');
  await seg('这是第二段。').click();
  await sheet('编辑这一段');
  await page.waitForTimeout(280);
  assert.equal(await editor().inputValue(), '这是第二段。', '编辑器里是这一段的原文');
  await editor().fill('这是我改过的第二段，带<b>粗体</b>。');
  assert.ok(!(await top().locator('.page-body').textContent()).includes('null'));
  await shot('14-notion-edit');
  await save();
  await seg('这是我改过的第二段，带粗体。').waitFor();
  assert.equal(await mdOf('第一篇随笔'), mdBefore.replace('这是第二段。', '这是我改过的第二段，带<b>粗体</b>。'), '只有这一段变了，其余逐字不变');
  ok('Notion App：点一段进行定点替换，页面其余内容不变');

  // 末尾追加；同样的文字出现两次时，改的是点中的那一处
  await top().getByText('在末尾追加').click();
  await page.waitForTimeout(280);
  await editor().fill('重复的一段\n\n重复的一段');
  await save();
  await seg('重复的一段').nth(1).waitFor();
  await seg('重复的一段').nth(1).click();
  await sheet('编辑这一段');
  await page.waitForTimeout(280);
  await editor().fill('第二处已改');
  await save();
  await seg('第二处已改').waitFor();
  assert.ok((await mdOf('第一篇随笔')).endsWith('重复的一段\n\n第二处已改'), '改的是后一处');
  ok('Notion App：末尾追加；重复的文字按位置定点替换');

  // 页面在别处被改过：不覆盖，提示并重新读取
  const firstId = (await notionCall('notion_list', {})).pages.find((x) => x.title === '第一篇随笔').id;
  await notionCall('notion_edit', { page_id: firstId, old_text: '第二处已改', new_text: '别处改动过的内容' });
  await seg('第二处已改').click();
  await sheet('编辑这一段');
  await page.waitForTimeout(280);
  await editor().fill('我基于旧内容的修改');
  await top().locator('.bar-text').click();
  await page.locator('#toast.show', { hasText: '对不上' }).waitFor();
  assert.ok((await mdOf('第一篇随笔')).endsWith('别处改动过的内容'), '没有覆盖别处的改动');
  await back();
  await page.locator('.overlay.show .btn-danger', { hasText: '放弃' }).click();
  await page.waitForTimeout(300);
  await seg('别处改动过的内容').waitFor();
  ok('Notion App：原文已变化时不覆盖，提示后重新读取');

  // 改标题、新建、搜索
  await top().locator('.notion-title').click();
  await page.locator('.overlay.show input.input').fill('第一篇随笔（改过标题）');
  await page.locator('.overlay.show .btn-primary').click();
  await top().locator('.notion-title', { hasText: '第一篇随笔（改过标题）' }).waitFor();
  await back();
  await top().locator('.notion-row', { hasText: '第一篇随笔（改过标题）' }).waitFor();
  await top().locator('.bar-btn[aria-label="新建页面"]').click();
  await page.waitForTimeout(280);
  await top().locator('.notion-editor-title').fill('我自己写的一页');
  await editor().fill('## 小标题\n\n- 第一项\n- [x] 做完的事\n\n> 一句引用\n\n```js\nconst a = 1;\n```\n\n正文里有[链接](https://example.com/)。');
  await top().locator('.bar-text').click();
  await top().locator('.notion-doc .notion-title', { hasText: '我自己写的一页' }).waitFor();
  assert.equal(await top().locator('.nmd h3').textContent(), '小标题');
  assert.equal(await top().locator('.nmd .nmd-li').count(), 2);
  assert.equal(await top().locator('.nmd blockquote').textContent(), '一句引用');
  assert.equal(await top().locator('.nmd pre code').textContent(), 'const a = 1;');
  assert.equal(await top().locator('.nmd a').getAttribute('href'), 'https://example.com/');
  assert.equal(await top().locator('.nmd a').getAttribute('rel'), 'noopener noreferrer');
  await shot('15-notion-created');
  await back();
  await top().locator('.notion-row').nth(2).waitFor();
  assert.equal(await top().locator('.notion-row').count(), 3);
  await top().locator('.bar-btn[aria-label="按标题搜索"]').click();
  await page.waitForTimeout(320);
  await top().locator('.search-input').fill('自己写');
  await top().locator('.notion-row', { hasText: '我自己写的一页' }).waitFor();
  assert.equal(await top().locator('.notion-row').count(), 1);
  await top().locator('.search-input').fill('不存在的标题');
  await top().locator('.empty', { hasText: '没有标题包含「不存在的标题」的页面' }).waitFor();
  await back();
  ok('Notion App：修改标题、新建页面、按标题搜索');

  // 页面里的标签不会被当成 HTML 执行
  await notionCall('notion_create', { title: '带标签的一页', content: '<img src=x onerror="window.__xss=1"><script>window.__xss=1</script>\n\n[点我](javascript:window.__xss=1)\n\n<callout icon="💡">\n提示\n</callout>' });
  await page.evaluate(() => {
    const body = document.querySelector('#stack > .page:not(.leave):last-child .page-body');
    const t = (type, y) => body.dispatchEvent(new TouchEvent(type, { bubbles: true, touches: type === 'touchend' ? [] : [new Touch({ identifier: 1, target: body, clientX: 100, clientY: y })] }));
    t('touchstart', 200); t('touchmove', 340); t('touchend', 340);
  });
  await top().locator('.notion-row', { hasText: '带标签的一页' }).waitFor();
  await openDoc('带标签的一页');
  assert.equal(await top().locator('.nmd img, .nmd script, .nmd a').count(), 0);
  assert.ok((await top().locator('.nmd').textContent()).includes('<script>window.__xss=1</script>'), '认不出的标签按原文显示');
  assert.equal(await top().locator('.nmd .nmd-t-callout').textContent(), '💡提示');
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  ok('Notion App：下拉刷新；页面里的标签只作为文字显示，不执行');

  // 删除：用户自己的操作，需要确认；与「允许模型把页面移入回收站」无关
  assert.equal(await page.evaluate(async () => (await import('./js/settings.js')).S.get('notion.allowDelete')), false);
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('移入回收站');
  await page.locator('.overlay.show .dialog-text', { hasText: '之后可以在 Notion 的回收站里恢复' }).waitFor();
  await page.locator('.overlay.show .btn', { hasText: '取消' }).click();
  await page.waitForTimeout(220);
  assert.ok(await mdOf('带标签的一页'), '取消后页面还在');
  await top().locator('.bar-btn[aria-label="更多"]').click();
  await sheet('移入回收站');
  await page.locator('.overlay.show .btn-danger').click();
  await page.locator('.notion-reader:not(.leave)').waitFor({ state: 'detached' });
  await page.waitForTimeout(320);
  assert.equal(await top().locator('.notion-row', { hasText: '带标签的一页' }).count(), 0);
  assert.equal(await mdOf('带标签的一页'), null);
  ok('Notion App：移入回收站前需要确认');

  // 分页；连接出错时的说明；全程没有向模型发送任何请求
  for (let k = 0; k < 50; k++) await notionCall('notion_create', { title: `批量 ${k}`, content: '占位' });
  await openNotion();
  assert.equal(await top().locator('.notion-row').count(), 50);
  await top().getByText('加载更多').click();
  await page.waitForFunction(() => document.querySelectorAll('#stack > .page:not(.leave):last-child .notion-row').length === 53);
  assert.equal(await top().getByText('加载更多').count(), 0);
  const gone = (await notionCall('notion_list', { limit: 50 })).pages.find((x) => x.title === '批量 49');
  await notionTrash(gone.id);
  await top().locator('.notion-row', { hasText: '批量 49' }).click();
  await top().locator('.notion-fail', { hasText: '这个页面已在回收站中' }).waitFor();
  await top().getByText('重试').waitFor();
  await top().getByText('打开「设置 → Notion」').waitFor();
  assert.equal((await reqs()).length, 0, 'Notion App 的操作不经过模型');
  ok('Notion App：分页加载；读取失败时给出说明；不向模型发送任何内容');
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);

  // ---- 唤醒回合的工具循环（本机）：读写 Notion、检索记录、保存记忆、发表情、发消息、预约 ----
  const dbAll = (store) => page.evaluate(async (st) => (await import('./js/db.js')).db.all(st), store);
  const wakeMemories = async () => (await dbAll('memories')).filter((m) => m.content === '唤醒时记下的一条');
  const appended = async () => {
    const lib = (await notionCall('notion_list', { limit: 50 })).pages;
    const mds = await Promise.all(lib.map(async (x) => (await notionCall('notion_read', { page_id: x.id, limit: 200000 })).markdown));
    return mds.join('\n').split('唤醒时补的一句。').length - 1;
  };
  await page.evaluate(async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await (await import('./js/stickers.js')).addStickerFromFile(new File([bytes], '晚安.png', { type: 'image/png' }));
  }, png.toString('base64'));
  await setSetting('systemPrompt', 'WAKE_TOOLS');
  await setSetting('notion.enabled', true);
  await setSetting('proactive.mode', 'local');
  await setSetting('proactive.enabled', true);
  await clearReqs();
  await setWakeDue();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await top().locator('.bubble-model', { hasText: '我在随笔里补了一句。' }).waitFor();
  await top().locator('.msg-model .sticker-msg img[alt="表情：晚安"]').waitFor();
  all = wakeReqs(await reqs());
  assert.equal(all.length, 4, '三轮工具调用 + 结束的一轮');
  assert.deepEqual(all[0].body.tools.map((t) => t.name), ['send_message', 'schedule_wake', 'save_memory', 'search_history', 'read_history', 'read_wake_log', 'send_sticker', 'view_sticker',
    'notion_list', 'notion_search', 'notion_read', 'notion_create', 'notion_append', 'notion_edit']);
  assert.match(all[0].body.messages.at(-1).content.at(-1).text, /send_sticker 向用户发送一张表情；其余工具（save_memory、search_history、read_history、read_wake_log、view_sticker、notion_list、notion_search、notion_read、notion_create、notion_append、notion_edit）与普通对话中相同。/);
  assert.ok(!/tool_use|tool_result/.test(JSON.stringify(all[0].body.messages)), '唤醒请求不回传历史里的工具块');
  assert.match(sysBlock(all[0]), /title="模型写的随笔"/, '唤醒的 system 里带着读过的页面');
  assert.deepEqual(all[1].body.messages.at(-2).content[0], { type: 'thinking', thinking: '', signature: 'sig_wake_1' }, '循环内 thinking 块原样回传');
  assert.match(all[1].body.messages.at(-1).content[0].content, /^随笔库「随笔」中的页面：/);
  assert.deepEqual(all[2].body.messages.at(-1).content.map((b) => !!b.is_error), [false, false]);
  assert.match(all[2].body.messages.at(-1).content[0].content, /以下是原文：/);
  assert.deepEqual(all[3].body.messages.at(-1).content.map((b) => String(b.content).slice(0, 3)), ['已追加', '已保存', '已发送', '已发送', '已预约']);
  assert.equal(await appended(), 1, '模型在唤醒时追加的内容进入了 Notion');
  const copies = async () => (await readPages()).map((x) => x.text).join('\n').split('唤醒时补的一句。').length - 1;
  assert.equal(await copies(), 1, '唤醒时读到并追加的页面，副本是追加后的全文');
  assert.equal((await wakeMemories()).length, 1);
  const wk = await idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('wake'); g.onsuccess = () => res(g.result); }; }));
  assert.deepEqual([wk.by, wk.note], ['model', '再回来看看']);
  await top().locator('.event', { hasText: '已发送消息' }).last().click();
  await page.locator('.dialog-pre', { hasText: '期间调用的工具：notion_list、read_wake_log、notion_read、search_history、notion_append、save_memory' }).waitFor();
  const wakeDetail = await page.locator('.dialog-pre').textContent();
  assert.match(wakeDetail, /\nToken 用量：输入 400 · 输出 168 · 缓存读取 120 · 缓存写入 28（4 次调用合计）\n/, '唤醒的 Token 用量：四轮调用合计');
  // 逐轮记录：每一轮的思考摘要与普通文本按顺序列出，没有返回的明确标注
  assert.match(wakeDetail, /\n逐轮记录（按顺序，共 4 轮；普通文本不会展示给用户，发出的消息见对话）：\n【第 1 轮】\n思考摘要：无思考摘要（这一轮有思考，但 API 没有返回摘要文字）\n普通文本：\n先看看随笔。\n调用的工具：notion_list、read_wake_log（见工具调用记录 \[1\]–\[2\]）\n\n【第 2 轮】\n思考摘要：无思考摘要\n普通文本：无普通文本\n调用的工具：notion_read、search_history（见工具调用记录 \[3\]–\[4\]）\n/);
  assert.match(wakeDetail, /【第 4 轮】\n思考摘要：无思考摘要\n普通文本：\n这次就到这里。\n调用的工具：无\n/);
  assert.ok(!wakeDetail.includes('没有保存逐轮记录'));
  // 完整的工具调用记录：顺序、名称、参数、返回结果（全文）
  assert.match(wakeDetail, /工具调用记录（按顺序，共 9 次）：\n\[1\] notion_list\n参数：\{\}\n结果：随笔库「随笔」中的页面：\n- /);
  assert.match(wakeDetail, /\[3\] notion_read\n参数：\{"page_id":"[0-9a-f-]{36}"\}\n结果：页面「[^」]+」（id: [0-9a-f-]{36}），最后编辑 [^\n]+以下是原文：\n/);
  assert.match(wakeDetail, /\[5\] notion_append\n参数：\{"page_id":"[0-9a-f-]{36}","content":"唤醒时补的一句。"\}\n结果：已追加到页面/);
  assert.match(wakeDetail, /\[8\] send_message\n参数：\{"text":"我在随笔里补了一句。"\}\n结果：已发送。\n\n\[9\] schedule_wake\n参数：\{"delay_minutes":120,"note":"再回来看看"\}\n结果：已预约：将在 [^\n]+ 唤醒。$/);
  await page.waitForTimeout(250);
  await shot('17-wake-log');
  await page.locator('.dialog .btn-primary').click();
  await shot('16-wake-tools');
  // 之后的对话：历史里是一条事件标记（记下用过的工具）+ 发出的消息和表情；中间的工具调用没有保存
  await send('唤醒之后再聊');
  await settled();
  r = await lastReq();
  const afterWake = JSON.stringify(r.body.messages);
  assert.match(afterWake, /outcome=\\"message_sent\\" tools=\\"notion_list,read_wake_log,notion_read,search_history,notion_append,save_memory\\"\/>/);
  assert.ok(afterWake.includes('我在随笔里补了一句。') && !afterWake.includes('唤醒时补的一句') && !afterWake.includes('notion_append\\"'));
  assert.ok(r.body.messages.some((m) => m.role === 'assistant' && m.content.some((b) => b.type === 'tool_use' && b.name === 'send_sticker' && b.input.name === '晚安')), '唤醒时发的表情与聊天里发的表情记录形状相同');
  // 模型在普通对话里主动查询唤醒记录：先列表，再看其中一次的完整记录。不查询时这些内容不在上下文里
  assert.ok(!afterWake.includes('先看看随笔') && !afterWake.includes('这次就到这里'), '未发送的文本不会自动进入上下文');
  await send('查唤醒记录');
  await top().locator('.chip', { hasText: 'read_wake_log' }).last().waitFor();
  await settled();
  r = await lastReq();
  assert.match(r.body.messages.at(-1).content[0].content, /^本机保存的唤醒记录（共 \d+ 次，以下是最近 \d+ 次，最近的在前；用 id 查看其中一次的完整记录）：\n- \[e[\w-]+\] [^\n]+ · 来源：模型预约 · 结果：发送了消息 · 工具调用 9 次（notion_list、read_wake_log、notion_read、search_history、notion_append、save_memory、send_sticker、send_message、schedule_wake）\n/);
  assert.match(r.body.messages.at(-1).content[0].content, /结果：没有发送消息 · 没有调用工具\n[\s\S]*工具调用 2 次（send_message、schedule_wake）/, '更早的几次唤醒也在列表里');
  await send('看那一次');
  await top().locator('.chip', { hasText: 'read_wake_log' }).nth(1).waitFor();
  await settled();
  r = await lastReq();
  const logDetail = r.body.messages.at(-1).content[0].content;
  assert.match(logDetail, /^唤醒记录 \[e[\w-]+\]\n时间：[^\n]+\n来源：模型预约[^\n]*\n结果：发送了消息\n当时预约的下一次唤醒：[^\n]+（备注：再回来看看）\n\n没有发送给用户的文本：\n先看看随笔。\n这次就到这里。\n\n工具调用（按顺序，共 9 次）：\n\[1\] notion_list/);
  assert.match(logDetail, /\[5\] notion_append\n参数：\{"page_id":"[0-9a-f-]{36}","content":"唤醒时补的一句。"\}/);
  // 消息详情里的 Token 用量：这一次调用的，以及所在回合（用了工具，共两次调用）的合计
  await top().locator('.bubble-model', { hasText: '工具已执行完毕' }).last().click();
  await sheet('详情');
  const msgDetail = await page.locator('.dialog-pre').textContent();
  assert.match(msgDetail, /\nToken 用量：输入 100 · 输出 42 · 缓存读取 30 · 缓存写入 7\n所在回合合计：输入 200 · 输出 84 · 缓存读取 60 · 缓存写入 14（2 次调用合计）\n/);
  await page.locator('.dialog .btn-primary').click();
  await page.waitForTimeout(200);
  ok('本机唤醒：多步工具循环（Notion、聊天记录、记忆、表情），结果压平为事件标记与消息；完整记录可在事件详情查看，模型可用 read_wake_log 查询');

  // ---- 唤醒回合的工具循环（唤醒服务）：后台执行；记忆暂存后写回本机 ----
  await setSetting('proactive.mode', 'server');
  await clearReqs();
  const bg = await page.evaluate(async () => {
    const p = await import('./js/proactive.js');
    const u = await import('./js/usage.js');
    const wake = async () => (await u.usageSummary()).all.kinds.wake;
    const before = await wake();
    await p.syncServer();
    const run = await p.serverRun();
    const pulled = await p.pullOutbox();
    const again = await p.pullOutbox();
    const after = await wake();
    return { run, pulled, again, spent: after.tokens - before.tokens, first: [after.first.n - before.first.n, after.first.tokens - before.first.tokens], cont: [after.cont.n - before.cont.n, after.cont.tokens - before.cont.tokens], old: after.old.tokens - before.old.tokens };
  });
  assert.deepEqual([bg.run.ran, bg.run.sent, bg.run.error, bg.pulled, bg.again], [true, 2, '', 1, 0]);
  assert.equal(bg.spent, 4 * (100 + 42 + 30 + 7), '后台唤醒的用量在取回结果时记入「用量」，四轮调用各记一次');
  assert.deepEqual([bg.first, bg.cont, bg.old], [[1, 179], [3, 3 * 179], 0], '后台唤醒同样分开：第一轮是首轮，之后三轮是工具续轮');
  all = wakeReqs(await reqs());
  assert.equal(all.length, 4);
  assert.deepEqual(all[0].body.tools.map((t) => t.name), ['send_message', 'schedule_wake', 'save_memory', 'read_wake_log', 'send_sticker', 'notion_list', 'notion_search', 'notion_read', 'notion_create', 'notion_append', 'notion_edit'],
    '后台只提供唤醒服务能执行的工具：没有聊天记录检索，也没有查看表情图片');
  assert.match(all[0].body.system, /表示紧随其后的图片是其中一张。\n- 晚安\n<\/stickers>/);
  assert.ok(!all[0].body.system.includes('view_sticker') && !all[0].body.system.includes('<other_conversations>'));
  assert.ok(sysBlock(all[0]).includes('唤醒时补的一句。'), '后台唤醒的 system 里带着手机上传的已读页面');
  assert.equal(await copies(), 2, '后台唤醒里追加之后的全文，在取回结果时合并进本机的副本');
  assert.ok(!JSON.stringify(all[0].body).includes('"image"') && !/tool_use|tool_result/.test(JSON.stringify(all[0].body.messages)), '上传的快照不含图片和工具块');
  assert.deepEqual(all[3].body.messages.at(-1).content.map((b) => String(b.content).slice(0, 3)), ['已追加', '已保存', '已发送', '已发送', '已预约']);
  assert.equal(await appended(), 2);
  await page.waitForFunction(() => document.querySelectorAll('#stack > .page:not(.leave):last-child .msg-model .sticker-msg img[alt="表情：晚安"]').length === 2);
  assert.equal(await top().locator('.bubble-model', { hasText: '我在随笔里补了一句。' }).count(), 2);
  const mems = await wakeMemories();
  assert.equal(mems.length, 2, '后台保存的记忆在取回结果时写入本机');
  assert.match(mems.map((m) => m.id).sort().at(0), /^m_[\w-]+_1$/);
  assert.match(all[3].body.messages.at(-1).content[1].content, new RegExp(`^已保存（id: ${mems.find((m) => /^m_[\w-]+_1$/.test(m.id)).id}）$`), '服务端告诉模型的 id 与写入本机的一致');
  await top().locator('.event', { hasText: '已发送消息' }).last().click();
  await page.locator('.dialog-pre', { hasText: '期间调用的工具：notion_list、read_wake_log、notion_read、notion_append、save_memory' }).waitFor();
  const bgDetail = await page.locator('.dialog-pre').textContent();
  assert.match(bgDetail, /\nToken 用量：输入 400 · 输出 168 · 缓存读取 120 · 缓存写入 28（4 次调用合计）\n/, '后台唤醒的 Token 用量随结果取回');
  assert.match(bgDetail, /\n逐轮记录（按顺序，共 4 轮；[^\n]*）：\n【第 1 轮】\n思考摘要：无思考摘要（这一轮有思考，但 API 没有返回摘要文字）\n普通文本：\n先看看随笔。\n调用的工具：notion_list、read_wake_log（见工具调用记录 \[1\]–\[2\]）\n/, '后台唤醒的逐轮记录随结果取回');
  assert.match(bgDetail, /【第 4 轮】\n思考摘要：无思考摘要\n普通文本：\n这次就到这里。\n调用的工具：无\n/);
  assert.match(bgDetail, /工具调用记录（按顺序，共 8 次）：\n\[1\] notion_list\n参数：\{\}\n结果：随笔库「随笔」中的页面：/, '后台唤醒的完整调用记录在取回结果时一并写入');
  assert.match(bgDetail, /\[2\] read_wake_log\n参数：\{\}\n结果：唤醒服务保留的最近几次后台唤醒的记录：还没有唤醒记录。\n/, '模型在后台也可以查询（那里只有后台唤醒的记录）');
  assert.match(bgDetail, /\[4\] notion_append\n参数：\{"page_id":"[0-9a-f-]{36}","content":"唤醒时补的一句。"\}\n结果：已追加到页面/);
  await page.locator('.dialog .btn-primary').click();
  // 透明度：唤醒时发送的通知和两种唤醒各自的工具都可以在设置里看到
  await home();
  await openSettings('提示词与上下文');
  await top().getByText('查看定时唤醒时发送的通知与 tools').click();
  const shown = await page.locator('.dialog-pre').textContent();
  assert.match(shown, /<system_event type="scheduled_wake">\n当前时间：/);
  assert.match(shown, /===== 本机唤醒时提供的 tools =====\nsend_message、schedule_wake、save_memory、search_history、read_history、read_wake_log、send_sticker、view_sticker、notion_list、/);
  assert.match(shown, /===== 唤醒服务在后台唤醒时提供的 tools =====\nsend_message、schedule_wake、save_memory、read_wake_log、send_sticker、notion_list、/);
  await page.locator('.dialog .btn-primary').click();
  // 透明度：上下文的 token 明细。本机按字符估算、按类别列出；与最近一次请求 API 返回的实际用量对照（模拟的 API 每次返回 100 + 30 + 7）
  await top().getByText('查看上下文的 token 明细（估算）').click();
  const sized = await page.locator('.dialog-pre').textContent();
  assert.match(sized, /^会话「[^」]*」目前的上下文：下一次请求会带上这些，再加上你新发的消息。\n\n===== 估算（不是 API 的数字） =====\n客户端说明：约 [\d,]+（\d+%）\n长期记忆：约 [\d,]+(（\d+%）)?\n对话总结：约 [\d,]+(（\d+%）)?\n工具定义：约 [\d,]+（\d+%）\n聊天正文：约 [\d,]+（\d+%）\n念头池快照：约 0\n历史工具调用及结果：约 [\d,]+（\d+%）\n/);
  assert.match(sized, /\n合计：约 [\d,]+ tokens\n/);
  assert.match(sized, /===== 与实际用量对照 =====\n最近一次请求（[^）]+）：\n本机估算：约 [\d,]+\nAPI 返回：137（输入 100 \+ 缓存读取 30 \+ 缓存写入 7）\n实际是估算的 \d+\.\d\d 倍。按这个比例折算，上面的合计约为 [\d,]+ tokens。\n/);
  assert.match(sized, /- 实际用量是 API 在每次响应里返回的数字，「用量」App 和消息详情里显示的都是它。/);
  await page.locator('.dialog .btn-primary').click();
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);
  // 复原
  await setSetting('proactive.enabled', false);
  await setSetting('notion.enabled', false);
  await setSetting('systemPrompt', '');
  await page.evaluate(async () => { const m = await import('./js/stickers.js'); for (const x of [...m.allStickers()]) await m.deleteSticker(x.id); });
  ok('唤醒服务：后台执行同样的工具循环；表情与记忆在取回结果时写入本机；通知与工具可在设置里查看');

  // ---- 默认唤醒间隔：修改后立即排上；手动唤醒不丢预约；服务端还没见过的本机预约不被覆盖 ----
  const localWake = () => idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { const g = q.result.transaction('kv').objectStore('kv').get('wake'); g.onsuccess = () => res(g.result || null); }; }));
  const serverStatus = async () => (await fetch(WORKER + '/status', { headers: { authorization: 'Bearer test-token' } })).json();
  const until = async (fn, what) => { for (let k = 0; k < 60; k++) { if (await fn()) return; await page.waitForTimeout(150); } throw new Error('等待超时：' + what); };
  await page.evaluate(async () => (await import('./js/wake-state.js')).clearWake());
  await setSetting('systemPrompt', 'SEND_ONLY'); // 模型发消息，但不预约
  await setSetting('proactive.enabled', true);
  assert.equal(await localWake(), null, '默认间隔为 0、模型没有预约时没有预约');
  await home();
  await openSettings('主动消息');
  assert.equal(await row('下一次唤醒').locator('.row-value').textContent(), '无');
  // 在数字输入框里输入后不让它失去焦点，直接返回（iOS 上点返回就是这样）：值也要保存
  const minutesInput = row('默认唤醒间隔').locator('input');
  await minutesInput.focus();
  await page.keyboard.press('Control+A');
  await page.keyboard.type('5');
  await page.evaluate(() => history.back());
  await until(async () => (await localWake())?.by === 'default', '改了默认间隔后立刻排上预约');
  let dw = await localWake();
  assert.ok(Math.abs(dw.dueAt - Date.now() - 5 * 60000) < 20000);
  await until(async () => { const st2 = await serverStatus(); return st2.job && st2.job.dueAt === dw.dueAt && st2.config.defaultMinutes === 5; }, '默认预约同步到服务端');
  await top().locator('.row-nav', { hasText: '主动消息' }).click();
  await page.waitForTimeout(260);
  assert.match(await row('下一次唤醒').locator('.row-value').textContent(), /· 默认间隔$/);
  await top().getByText('检查服务状态').click();
  const health = await page.locator('.dialog-pre').textContent();
  assert.match(health, /服务端预约：[^\n]+（默认间隔）\n服务端收到的默认唤醒间隔：5 分钟；每日上限：12；免打扰：未设置\n服务端最后一次收到同步：/);
  assert.match(health, /^连接：正常\n版本：本机 (\d+)；唤醒服务 \1\n本机的下一次唤醒：[^\n]+（默认间隔）\n/, '本机与唤醒服务的版本、本机的预约都能看到');
  assert.match(health, /本机预约的最近变动（最近的在前）：\n[^\n]+ 排上（默认间隔，[^）]+） · 设置变更，按默认间隔\n/, '预约是什么时候、因为什么排上的');
  await page.locator('.dialog .btn-primary').click();
  // 手动唤醒（模型发了消息、没有预约）：原有的默认预约还在，本机与服务端一致
  await clearReqs();
  await top().getByText('立即唤醒一次').click();
  await page.locator('#toast.show', { hasText: '模型发送了消息' }).waitFor();
  assert.deepEqual([(await localWake()).dueAt, (await serverStatus()).job.dueAt], [dw.dueAt, dw.dueAt], '手动唤醒之后预约仍在');
  assert.equal((await reqs())[0].body.messages.at(-1).content.at(-1).text.includes('之后的唤醒：已有一条预约'), true);
  // 本机刚排上一条新的预约（还没上传），这时取回了后台结果：服务端的旧状态不能覆盖它
  const fresh = await page.evaluate(async (url) => {
    const ws = await import('./js/wake-state.js');
    const p = await import('./js/proactive.js');
    const w = await ws.setWake({ minutes: 30, note: '本机刚约的', by: 'model' });
    await fetch(url + '/run', { method: 'POST', headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: '{}' }); // 服务端用它手里的旧状态执行了一次
    const pulled = await p.pullOutbox();
    return { w, pulled, after: await ws.getWake() };
  }, WORKER);
  assert.deepEqual([fresh.pulled, fresh.after.note, fresh.after.dueAt], [1, '本机刚约的', fresh.w.dueAt]);
  await until(async () => { const st2 = await serverStatus(); return st2.job && st2.job.by === 'model' && st2.job.dueAt === fresh.w.dueAt; }, '本机的新预约随后上传到服务端');
  // 改回 0：模型的预约不动；没有模型预约时撤掉默认预约
  await setSetting('proactive.defaultMinutes', 0);
  await page.waitForTimeout(300);
  assert.equal((await localWake()).note, '本机刚约的');
  await page.evaluate(async () => (await import('./js/wake-state.js')).clearWake());
  await setSetting('proactive.defaultMinutes', 5);
  await until(async () => (await localWake())?.by === 'default', '重新排上默认预约');
  await setSetting('proactive.defaultMinutes', 0);
  await until(async () => (await localWake()) === null, '改成 0 后撤掉默认预约');
  await until(async () => !(await serverStatus()).job, '服务端的预约也撤掉');
  // 启动时的兜底：本机的预约不见了。服务端有 → 取回；服务端也没有（仅本机模式）→ 按默认间隔重新排上
  const dropLocalWake = () => idb(() => new Promise((res) => { const q = indexedDB.open('ivie'); q.onsuccess = () => { q.result.transaction('kv', 'readwrite').objectStore('kv').delete('wake').onsuccess = () => res(true); }; }));
  await setSetting('proactive.defaultMinutes', 5);
  await until(async () => (await localWake())?.by === 'default', '排上默认预约');
  dw = await localWake();
  await until(async () => (await serverStatus()).job?.dueAt === dw.dueAt, '同步到服务端');
  await dropLocalWake();
  await page.goto(APP);
  await until(async () => (await localWake())?.dueAt === dw.dueAt, '启动时从服务端取回预约');
  await setSetting('proactive.mode', 'local');
  await dropLocalWake();
  await page.goto(APP);
  await until(async () => { const w = await localWake(); return w && w.by === 'default' && w.dueAt !== dw.dueAt; }, '仅本机模式：启动时按默认间隔重新排上');
  await setSetting('proactive.mode', 'server');
  await setSetting('proactive.defaultMinutes', 0);
  await setSetting('proactive.enabled', false);
  await setSetting('systemPrompt', '');
  // 版本可见；线上有新版本时给出更新提示
  await openSettings('关于');
  assert.match(await row('版本').locator('.row-value').textContent(), /^1\.0\.0（构建 \d+）$/);
  await top().getByText('检查更新').click();
  await page.locator('#toast.show', { hasText: /^已是最新（构建 \d+）$/ }).waitFor();
  await page.route('**/js/version.js?t=*', (route) => route.fulfill({ contentType: 'text/javascript', body: "export const BUILD = '9999';" }));
  await page.evaluate(async () => (await import('./js/update.js')).checkUpdate());
  await page.locator('#update-bar', { hasText: '有新版本（构建 9999）· 点此更新' }).waitFor();
  await page.unroute('**/js/version.js?t=*');
  await page.evaluate(() => document.getElementById('update-bar').remove());
  await home();
  await page.locator('.app-icon[data-app="chat"]').click();
  await top().locator('.conv', { hasText: '你好' }).first().click();
  await page.waitForTimeout(260);
  ok('默认唤醒间隔修改后立即生效并同步；手动唤醒不丢预约；服务端未见过的本机预约不被覆盖；启动时兜底；版本可见并能发现新版本');

  // ---- 自动记忆提取 ----
  const memCount = () => page.evaluate(async () => (await (await import('./js/db.js')).db.all('memories')).length);
  const m0 = await memCount();
  await setSetting('memory.every', 2);
  await send('自动提取测试');
  await settled();
  await page.waitForFunction(async (n) => (await (await import('./js/db.js')).db.all('memories')).length > n, m0);
  const ex = (await reqs()).filter((x) => String(x.body.system).includes('记忆整理工具')).at(-1);
  assert.equal(ex.body.output_config.format.type, 'json_schema');
  assert.match(ex.body.messages[0].content, /<existing_memories>[\s\S]*<conversation>/);
  await setSetting('memory.every', 500);
  ok('自动记忆提取（结构化输出）');

  // ---- 备份导出不含密钥；清空后可导入恢复 ----
  await page.evaluate(async (b64) => {
    const { addStickerFromFile } = await import('./js/stickers.js');
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    await addStickerFromFile(new File([bytes], '备份用.png', { type: 'image/png' }), { group: '测试' });
  }, png.toString('base64'));
  const backup = await page.evaluate(async () => (await import('./js/backup.js')).exportData({ includeSecrets: false }));
  assert.equal(backup.stickers.length, 1);
  assert.equal(backup.stickers[0].name, '备份用');
  assert.equal(backup.settings.api.key, '');
  assert.equal(backup.settings.proactive.serverToken, '');
  assert.ok(!JSON.stringify(backup).includes('sk-ant-test'));
  assert.ok(!JSON.stringify(backup).includes('test-token'));
  const total = backup.messages.length;
  await page.evaluate(async () => (await import('./js/backup.js')).wipeAll());
  assert.equal(await page.evaluate(async () => (await (await import('./js/db.js')).db.all('messages')).length), 0);
  const restored = await page.evaluate(async (b) => (await import('./js/backup.js')).importData(b, { mode: 'replace' }), backup);
  assert.equal(restored.messages, total);
  assert.equal(await page.evaluate(async () => (await (await import('./js/db.js')).db.all('messages')).length), total);
  assert.ok(await page.evaluate(async () => (await (await import('./js/db.js')).db.all('msgtext')).length) > 10, '导入后搜索索引已重建');
  assert.deepEqual(await page.evaluate(async () => (await import('./js/stickers.js')).allStickers().map((x) => `${x.group}/${x.name}`)), ['测试/备份用'], '表情包随备份恢复');
  ok('备份导出（不含密钥）/ 清空 / 导入恢复');

  // ---- 外观设置页与截图 ----
  await home();
  await openSettings('外观');
  await row('字号').waitFor();
  await shot('06-settings-appearance');
  await home();
  await openSettings();
  await shot('07-settings');
  await home();

  // 「断线重试」用例里故意掐断的那次响应会被浏览器记一条网络错误，属于预期
  const unexpected = errors.filter((e) => !e.includes('ERR_INCOMPLETE_CHUNKED_ENCODING'));
  assert.deepEqual(unexpected, [], '页面不应有报错：\n' + unexpected.join('\n'));
  ok('全程无页面报错');

  // ---- 删除与关闭之后不留数据；地址只允许 HTTPS；模型的 Notion 删除权限由唤醒服务执行 ----
  // 用一个全新的环境，连接同一个模拟的唤醒服务（主页面此时已经关闭了主动消息，不会再同步）
  {
    const ctx5 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p5 = await ctx5.newPage();
    const errs5 = [];
    p5.on('pageerror', (x) => errs5.push(String(x)));
    await p5.goto(APP);
    await p5.locator('.app-icon[data-app="settings"]').waitFor();
    const set5 = (pairs) => p5.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    const get5 = (k) => p5.evaluate(async (key) => (await import('./js/settings.js')).S.get(key), k);
    const kv5 = (k) => p5.evaluate(async (key) => (await (await import('./js/db.js')).db.get('kv', key)) ?? null, k);
    const top5 = () => p5.locator('#stack > .page:not(.leave)').last();
    const row5 = (label) => top5().locator('.row', { hasText: label }).first();
    const back5 = async () => { await top5().locator('.bar-btn[aria-label="返回"]').click(); await p5.waitForTimeout(280); };
    const toast5 = (text) => p5.locator('#toast.show', { hasText: text }).waitFor();
    const wk = async (method, path, body) => (await fetch(WORKER + path, { method, headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })).json();
    const until = async (fn, what) => { for (let k = 0; k < 60; k++) { if (await fn()) return; await p5.waitForTimeout(100); } assert.fail('等待超时：' + what); };
    await wk('DELETE', '/state');
    await set5([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false], ['proactive.serverUrl', WORKER], ['proactive.serverToken', 'test-token'], ['proactive.mode', 'server'], ['proactive.enabled', true]]);

    // ---- 地址只允许 HTTPS（本机回环地址除外）----
    await p5.locator('.app-icon[data-app="settings"]').click();
    await top5().locator('.row-nav', { hasText: 'API' }).click();
    await p5.waitForTimeout(260);
    const urlInput = row5('API 地址').locator('input');
    await urlInput.fill('http://example.com');
    await urlInput.blur();
    await toast5('API 地址必须以 https:// 开头');
    assert.equal(await urlInput.inputValue(), MOCK, '不合要求的地址不保存，输入框恢复原值');
    assert.equal(await get5('api.baseUrl'), MOCK);
    await urlInput.fill('https://api.anthropic.com/');
    await urlInput.blur();
    await until(async () => (await get5('api.baseUrl')) === 'https://api.anthropic.com/', 'https 地址可以保存');
    await back5(); await back5();
    // 即使设置里已经有一个 http 地址（旧数据、导入的备份），发请求之前也会拦下：不带着密钥发出去
    await set5([['api.baseUrl', 'http://example.com'], ['proactive.serverUrl', 'http://example.com']]);
    await clearReqs();
    const blocked = await p5.evaluate(async () => {
      const msg = (pr) => pr.then(() => '没有拦下', (x) => x.message);
      const e = await import('./js/engine.js');
      const conv = await e.createConversation('');
      await e.addUserMessage(conv.id, { text: '你好' });
      const out = [await msg(e.runTurn(conv.id)), await msg((await import('./js/anthropic.js')).listModels()), await msg((await import('./js/proactive.js')).serverHealth()), await msg((await import('./js/notion.js')).notionStatus())];
      await e.deleteConversation(conv.id);
      return out;
    });
    assert.match(blocked[0], /^API 地址必须以 https:\/\/ 开头/);
    assert.match(blocked[1], /^API 地址必须以 https:\/\/ 开头/);
    assert.match(blocked[2], /^唤醒服务地址必须以 https:\/\/ 开头/);
    assert.match(blocked[3], /^唤醒服务地址必须以 https:\/\/ 开头/);
    assert.equal((await reqs()).length, 0);
    await set5([['api.baseUrl', MOCK], ['proactive.serverUrl', WORKER]]);
    ok('API 地址与唤醒服务地址只接受 HTTPS：设置里不保存，发请求前也会拦下');

    // ---- 删除带工具调用的回复：界面上不显示的工具结果一并删除 ----
    const shape = (id) => p5.evaluate(async (cid) => (await (await import('./js/db.js')).db.convMessages(cid)).map((r) => (r.toolResult ? 'tool_result' : r.role + (r.content.some((b) => b.type === 'tool_use') ? '+tool_use' : ''))), id);
    const convA = await p5.evaluate(async () => {
      const e = await import('./js/engine.js');
      const conv = await e.createConversation('');
      await e.addUserMessage(conv.id, { text: '请记住我喜欢乌龙茶' });
      await e.runTurn(conv.id);
      return conv.id;
    });
    assert.deepEqual(await shape(convA), ['user', 'assistant+tool_use', 'tool_result', 'assistant']);
    await p5.evaluate(async (cid) => {
      const recs = await (await import('./js/db.js')).db.convMessages(cid);
      await (await import('./js/engine.js')).deleteMessage(recs.find((r) => r.role === 'assistant' && r.content.some((b) => b.type === 'tool_use')).id);
    }, convA);
    assert.deepEqual(await shape(convA), ['user', 'assistant'], '工具结果没有留在本机');
    // 删除普通消息不牵连别的记录
    await p5.evaluate(async (cid) => {
      const e = await import('./js/engine.js');
      await e.addUserMessage(cid, { text: '请记住我也喜欢红茶' });
      await e.runTurn(cid);
      const recs = await (await import('./js/db.js')).db.convMessages(cid);
      await e.deleteMessage(recs.at(-1).id);
    }, convA);
    assert.deepEqual(await shape(convA), ['user', 'assistant', 'user', 'assistant+tool_use', 'tool_result']);
    ok('删除带工具调用的回复时，对应的工具结果一并删除');

    // ---- 删除会话：唤醒服务上的上下文快照随即更新 ----
    const serverSees = async () => { await clearReqs(); await wk('POST', '/run', {}); return JSON.stringify((await reqs())[0].body.messages); };
    await p5.evaluate(async (cid) => {
      await (await import('./js/engine.js')).addUserMessage(cid, { text: '只想留在这个会话里的话 DELETE-ME' });
      await (await import('./js/proactive.js')).syncServer();
    }, convA);
    assert.ok((await serverSees()).includes('DELETE-ME'), '删除之前，唤醒服务的快照里有这个会话的消息');
    // serverSees 让唤醒服务在后台真的跑了一次唤醒（模型发了消息）。先把这次的结果取回这个会话：
    // 否则它可能在删除会话之后才被取回（取回的时机由推送触发），会话已经不在，结果会记进一个新会话，下面的断言就成了碰运气
    await p5.evaluate(async (cid) => {
      const { pullOutbox } = await import('./js/proactive.js');
      const { db } = await import('./js/db.js');
      for (let i = 0; i < 100; i++) {
        if ((await db.convMessages(cid)).some((r) => r.role === 'event')) return;
        await pullOutbox();
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('没有取回这次后台唤醒的结果');
    }, convA);
    const left = await p5.evaluate(async (cid) => {
      const { on } = await import('./js/bus.js');
      const e = await import('./js/engine.js');
      const synced = new Promise((r) => on('server-synced', r));
      await e.deleteConversation(cid);
      await synced; // 删除会话本身就会触发同步，不需要再做别的事
      return (await e.listConversations()).length;
    }, convA);
    assert.equal(left, 0, '同步不会凭空新建一个会话');
    const after = await serverSees();
    assert.ok(!after.includes('DELETE-ME') && !after.includes('乌龙茶'), '删除会话之后，唤醒服务的快照里不再有它的消息');
    ok('删除会话后立即与唤醒服务同步，快照里不再保留它的消息');

    // ---- 模型的 Notion 删除权限：开关改的是唤醒服务保存的设置 ----
    await p5.locator('.app-icon[data-app="settings"]').click();
    await top5().locator('.row-nav', { hasText: 'Notion' }).click();
    await p5.waitForTimeout(260);
    await row5('向模型提供 Notion 工具').locator('.switch').click();
    const del = row5('允许模型把页面移入回收站').locator('.switch');
    await del.waitFor();
    assert.equal((await wk('GET', '/notion/status')).allowDelete, false);
    await del.click();
    await until(async () => (await wk('GET', '/notion/status')).allowDelete === true, '唤醒服务收到权限');
    await until(async () => (await get5('notion.allowDelete')) === true, '本机开关随之打开');
    // 连不上唤醒服务时改不了：开关恢复原状并说明原因
    await p5.route(WORKER + '/notion/permissions', (route) => route.abort());
    await del.click();
    await toast5('无法连接唤醒服务');
    assert.equal(await del.isChecked(), true);
    assert.equal(await get5('notion.allowDelete'), true);
    assert.equal((await wk('GET', '/notion/status')).allowDelete, true);
    await p5.unroute(WORKER + '/notion/permissions');
    await p5.locator('#toast.show').waitFor({ state: 'detached', timeout: 8000 }).catch(() => {});
    await del.click();
    await until(async () => (await wk('GET', '/notion/status')).allowDelete === false, '关闭权限');
    await until(async () => (await get5('notion.allowDelete')) === false, '本机开关随之关闭');
    await set5([['notion.enabled', false]]);
    await back5(); await back5();
    ok('Notion 删除权限的开关：先改唤醒服务，成功后才改本机；连不上时不改');

    // ---- 关闭主动消息时连不上唤醒服务：保留记录，之后自动重试，直到清除 ----
    const convB = await p5.evaluate(async () => {
      const e = await import('./js/engine.js');
      const conv = await e.createConversation('');
      await e.addUserMessage(conv.id, { text: '留在服务端的消息' });
      await (await import('./js/proactive.js')).syncServer();
      return conv.id;
    });
    assert.ok((await wk('GET', '/status')).syncedAt > 0);
    assert.equal((await kv5('serverLink')).url, WORKER);
    const cutOff = (route) => (route.request().method() === 'DELETE' ? route.abort() : route.continue());
    await p5.route(WORKER + '/state', cutOff);
    await set5([['proactive.enabled', false]]);
    await toast5('唤醒服务上的数据还没有清除');
    assert.equal((await kv5('serverLink')).url, WORKER, '没能清除时，本机仍然记着这个服务');
    assert.ok((await wk('GET', '/status')).syncedAt > 0);
    await p5.unroute(WORKER + '/state', cutOff);
    await p5.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))); // 回到前台时重试
    await until(async () => (await kv5('serverLink')) === null, '重试成功后才忘掉这个服务');
    const cleared = await wk('GET', '/status');
    assert.deepEqual([cleared.syncedAt, cleared.job, cleared.pending], [0, null, 0], '唤醒服务上的数据已清除');
    // 重新开启、再关闭（这次连得上）：照常立即清除
    await set5([['proactive.enabled', true]]);
    await p5.evaluate(async () => (await import('./js/proactive.js')).syncServer());
    assert.ok((await wk('GET', '/status')).syncedAt > 0);
    await set5([['proactive.enabled', false]]);
    await until(async () => (await wk('GET', '/status')).syncedAt === 0, '关闭后服务端清除');
    await until(async () => (await kv5('serverLink')) === null, '本机忘掉这个服务');
    ok('关闭主动消息时连不上唤醒服务：不丢掉清除的机会，回到前台时重试并清除');

    // ---- 清空全部数据时连不上唤醒服务：先停下来问，不悄悄留下服务端的数据 ----
    await set5([['proactive.enabled', true]]);
    await p5.evaluate(async () => (await import('./js/proactive.js')).syncServer());
    await p5.route(WORKER + '/state', cutOff);
    await p5.locator('.app-icon[data-app="settings"]').click();
    await top5().locator('.row-nav', { hasText: '数据' }).click();
    await p5.waitForTimeout(260);
    await top5().getByText('清空全部数据').click();
    await p5.locator('.overlay.show .btn-danger').click();
    await p5.locator('.overlay.show .dialog-text', { hasText: '现在连不上唤醒服务' }).waitFor();
    assert.equal(await p5.evaluate(async () => (await (await import('./js/engine.js')).listConversations()).length), 1, '还没有清空本机');
    assert.equal(await get5('api.key'), 'sk-ant-test');
    await p5.locator('.overlay.show .btn', { hasText: '取消' }).click();
    await p5.waitForTimeout(240);
    assert.equal((await kv5('serverLink')).url, WORKER);
    // 连得上时：服务端与本机一起清空
    await p5.unroute(WORKER + '/state', cutOff);
    await top5().getByText('清空全部数据').click();
    await p5.locator('.overlay.show .btn-danger').click();
    await toast5('已清空');
    assert.equal(await p5.evaluate(async () => (await (await import('./js/engine.js')).listConversations()).length), 0);
    assert.equal(await get5('api.key'), '');
    assert.equal((await wk('GET', '/status')).syncedAt, 0);
    assert.deepEqual(errs5, [], '不应有页面报错');
    void convB;
    await ctx5.close();
    ok('清空全部数据时连不上唤醒服务：先说明并询问；连得上时服务端与本机一起清空');
  }

  // ---- 聊天不推迟默认唤醒：开关默认关闭；开启后已有的唤醒时间不因聊天改变，上一次唤醒执行完才排下一次 ----
  {
    const ctx9 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p9 = await ctx9.newPage();
    const errs9 = [];
    p9.on('pageerror', (x) => errs9.push(String(x)));
    await p9.goto(APP);
    await p9.locator('.app-icon[data-app="settings"]').waitFor();
    const set9 = (pairs) => p9.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    const wake9 = () => p9.evaluate(async () => (await (await import('./js/wake-state.js')).getWake()) || null);
    const newConv = () => p9.evaluate(async () => (await (await import('./js/engine.js')).createConversation('')).id);
    const chat9 = async (cid, text) => { await p9.evaluate(async ([id, t]) => { const e = await import('./js/engine.js'); await e.addUserMessage(id, { text: t }); await e.runTurn(id); }, [cid, text]); await p9.waitForTimeout(60); };
    const top9 = () => p9.locator('#stack > .page:not(.leave)').last();
    const wk9 = async (method, path) => (await fetch(WORKER + path, { method, headers: { authorization: 'Bearer test-token' } })).json();
    const key = (w) => w && [w.dueAt, w.setAt, w.by];
    const MIN = 60000;
    // SILENT：唤醒时模型不发消息、不预约，下一次只能来自默认间隔
    await set9([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false], ['systemPrompt', 'SILENT'], ['proactive.enabled', true], ['proactive.defaultMinutes', 30]]);
    assert.equal(await p9.evaluate(async () => (await import('./js/settings.js')).S.get('proactive.keepOnChat')), false, '默认关闭');
    const A = await newConv();
    const B = await newConv();

    // 关闭（默认，原来的行为）：每一轮聊天结束后从这时起重新计时
    await chat9(A, '你好');
    const w0 = await wake9();
    assert.deepEqual([w0.by, w0.convId, Math.abs(w0.dueAt - w0.setAt - 30 * MIN) < 5], ['default', A, true]);
    await chat9(A, '再说一句');
    const w1 = await wake9();
    assert.ok(w1.dueAt > w0.dueAt && w1.setAt > w0.setAt, '关闭时：聊天把默认唤醒往后推');

    // 在「设置 → 主动消息」里打开
    await p9.locator('.app-icon[data-app="settings"]').click();
    await top9().locator('.row-nav', { hasText: '主动消息' }).click();
    await p9.waitForTimeout(260);
    await top9().locator('.hint', { hasText: '上一次唤醒执行完之后才按间隔排下一次' }).waitFor();
    await top9().locator('.row', { hasText: '聊天不推迟默认唤醒' }).locator('.switch').click();
    await p9.waitForFunction(async () => (await import('./js/settings.js')).S.get('proactive.keepOnChat') === true);
    assert.deepEqual(key(await wake9()), key(w1), '打开开关本身不改动已有的预约');
    await top9().locator('.bar-btn[aria-label="返回"]').click(); await p9.waitForTimeout(280);
    await top9().locator('.bar-btn[aria-label="返回"]').click(); await p9.waitForTimeout(280);

    // 开启：聊天不改变已有的唤醒时间
    await chat9(A, '开着开关聊一句');
    await chat9(A, '再聊一句');
    assert.deepEqual([...key(await wake9()), (await wake9()).convId], [...key(w1), A]);
    // 换一个会话聊：时间不变，默认唤醒跟到这个会话
    await chat9(B, '在另一个会话里说话');
    assert.deepEqual([...key(await wake9()), (await wake9()).convId], [...key(w1), B]);

    // 模型自己预约的唤醒：一向不受聊天影响，现在也一样（会话也不动）
    const wm = await p9.evaluate(async (cid) => (await import('./js/wake-state.js')).setWake({ minutes: 90, note: '模型约的', convId: cid, by: 'model', why: '测试' }), A);
    await chat9(B, '模型约好之后聊天'); // 注意：聊天内容里不能出现模拟接口的关键词，否则模拟的模型会自己去调用工具
    assert.deepEqual([...key(await wake9()), (await wake9()).convId, (await wake9()).note], [...key(wm), A, '模型约的']);

    // 当前没有任何预约时聊天：仍然按默认间隔排上一条
    await p9.evaluate(async () => (await import('./js/wake-state.js')).clearWake('测试'));
    await chat9(B, '空着的时候聊天');
    let w = await wake9();
    assert.deepEqual([w.by, w.convId, Math.abs(w.dueAt - w.setAt - 30 * MIN) < 5], ['default', B, true]);

    // 上一次唤醒执行完之后才排下一次：把预约拨到已到点，执行这次唤醒，之后的预约是「执行完的时刻 + 间隔」
    await p9.evaluate(async () => { const ws = await import('./js/wake-state.js'); const cur = await ws.getWake(); await ws.putWake({ ...cur, dueAt: Date.now() - 1000 }, '测试：到点'); });
    const t0 = Date.now();
    await p9.evaluate(async () => (await import('./js/proactive.js')).runWake().catch(() => null));
    for (let k = 0; k < 80 && !((await wake9()) && (await wake9()).dueAt > Date.now()); k++) await p9.waitForTimeout(100);
    w = await wake9();
    assert.equal(w.by, 'default');
    assert.ok(w.dueAt >= t0 + 30 * MIN - 50 && w.dueAt <= Date.now() + 30 * MIN, '唤醒执行完之后按间隔排下一次');
    // 之后聊天仍然不动它
    const afterWake = key(w);
    await chat9(B, '唤醒之后聊天');
    assert.deepEqual(key(await wake9()), afterWake);

    // 唤醒服务模式：聊天后的同步不改变服务端的预约
    await wk9('DELETE', '/state');
    await set9([['proactive.serverUrl', WORKER], ['proactive.serverToken', 'test-token'], ['proactive.mode', 'server']]);
    await p9.evaluate(async () => (await import('./js/proactive.js')).syncServer());
    const s1 = (await wk9('GET', '/status')).job;
    assert.equal(s1.dueAt, (await wake9()).dueAt);
    await p9.evaluate(async (cid) => {
      const { on } = await import('./js/bus.js');
      const synced = new Promise((r) => on('server-synced', r));
      const e = await import('./js/engine.js');
      await e.addUserMessage(cid, { text: '唤醒服务模式下聊天' });
      await e.runTurn(cid);
      await synced;
    }, B);
    assert.deepEqual([(await wk9('GET', '/status')).job.dueAt, (await wake9()).dueAt], [s1.dueAt, s1.dueAt], '服务端的预约时间没有被聊天推迟');

    // 关掉开关：恢复原来的行为
    await set9([['proactive.mode', 'local'], ['proactive.keepOnChat', false]]);
    const before = await wake9();
    await chat9(B, '关掉之后聊天');
    assert.ok((await wake9()).setAt > before.setAt && (await wake9()).dueAt > before.dueAt, '关闭后：聊天又会把默认唤醒往后推');
    await wk9('DELETE', '/state');
    assert.deepEqual(errs9, [], '不应有页面报错');
    await ctx9.close();
    ok('聊天不推迟默认唤醒：默认关闭；开启后聊天不改已有的唤醒时间（本机与唤醒服务），唤醒执行完才排下一次；模型的预约照旧');
  }

  // ---- 唤醒的逐轮记录：每一轮返回的普通文本与思考摘要都保存并展示，无论是否发了消息 ----
  {
    const ctx8 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p8 = await ctx8.newPage();
    const errs8 = [];
    p8.on('pageerror', (x) => errs8.push(String(x)));
    await p8.goto(APP);
    await p8.locator('.app-icon[data-app="chat"]').waitFor();
    const set8 = (pairs) => p8.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    await set8([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false], ['proactive.enabled', true], ['api.thinking', 'summarized']]);
    const convId8 = await p8.evaluate(async () => {
      const e = await import('./js/engine.js');
      const conv = await e.createConversation('');
      await e.addUserMessage(conv.id, { text: '你好' });
      await e.runTurn(conv.id);
      return conv.id;
    });
    const wake8 = () => p8.evaluate(async () => { try { await (await import('./js/proactive.js')).runWake({ manual: true }); return ''; } catch (x) { return x.message; } });
    const lastWake = () => p8.evaluate(async (cid) => (await (await import('./js/db.js')).db.convMessages(cid)).filter((r) => r.role === 'event').at(-1).wake, convId8);
    const top8 = () => p8.locator('#stack > .page:not(.leave)').last();
    await p8.locator('.app-icon[data-app="chat"]').click();
    await top8().locator('.conv').first().click();
    await p8.waitForTimeout(260);
    // 打开最后一条唤醒事件的详情
    const detail8 = async () => {
      await top8().locator('.event').last().click();
      const t = await p8.locator('.overlay.show .dialog-pre').textContent();
      await p8.locator('.overlay.show .dialog .btn-primary').click();
      await p8.waitForTimeout(240);
      return t;
    };

    // 一、没有发消息、没有用工具：思考摘要和普通文本都在
    await set8([['systemPrompt', 'SILENT_THINK']]);
    await clearReqs();
    assert.equal(await wake8(), '');
    assert.deepEqual((await reqs())[0].body.thinking, { type: 'adaptive', display: 'summarized' }, '唤醒请求按设置请求思考摘要，没有为此多发请求');
    assert.equal((await reqs()).length, 1);
    await top8().locator('.event', { hasText: '未发送消息' }).waitFor();
    assert.deepEqual((await lastWake()).rounds, [{ thinking: ['这一次先不打扰，看看情况再说。'], text: ['现在不需要发消息。'], thought: true, tools: [] }]);
    let d = await detail8();
    assert.match(d, /结果：未发送消息/);
    assert.match(d, /\n逐轮记录（按顺序，共 1 轮；普通文本不会展示给用户，发出的消息见对话）：\n【第 1 轮】\n思考摘要：\n这一次先不打扰，看看情况再说。\n普通文本：\n现在不需要发消息。\n调用的工具：无$/);
    assert.equal(await top8().locator('.bubble-model', { hasText: '现在不需要发消息' }).count(), 0, '普通文本不作为消息展示');

    // 二、只有普通文本，没有思考：明确标注「无思考摘要」
    await set8([['systemPrompt', 'SILENT']]);
    assert.equal(await wake8(), '');
    d = await detail8();
    assert.match(d, /【第 1 轮】\n思考摘要：无思考摘要\n普通文本：\n现在不需要发消息。\n调用的工具：无$/);

    // 三、发了消息的唤醒：只有一轮（只发了消息并预约，之后不再调用），只有工具调用，标注「无普通文本」
    await set8([['systemPrompt', '']]);
    assert.equal(await wake8(), '');
    await top8().locator('.event', { hasText: '已发送消息' }).waitFor();
    d = await detail8();
    assert.match(d, /逐轮记录（按顺序，共 1 轮；[^\n]*）：\n【第 1 轮】\n思考摘要：无思考摘要\n普通文本：无普通文本\n调用的工具：send_message、schedule_wake（见工具调用记录 \[1\]–\[2\]）\n/);
    assert.ok(!d.includes('【第 2 轮】'));
    assert.match(d, /工具调用记录（按顺序，共 2 次）：\n\[1\] send_message\n/);

    // 四、这些内容不进入之后的上下文
    await clearReqs();
    await p8.evaluate(async (cid) => { const e = await import('./js/engine.js'); await e.addUserMessage(cid, { text: '在吗' }); await e.runTurn(cid); }, convId8);
    const sentBody = JSON.stringify((await reqs())[0].body);
    assert.ok(!sentBody.includes('先不打扰') && !sentBody.includes('现在不需要发消息') && !sentBody.includes('好了。'), '思考摘要与未发送的文本不会发给模型');

    // 五、第一次调用就没有成功：逐轮记录是空的，写明「模型没有返回任何内容」
    await set8([['api.key', '']]);
    assert.match(await wake8(), /尚未配置 API Key/);
    await top8().locator('.event', { hasText: '出错' }).waitFor();
    assert.deepEqual((await lastWake()).rounds, []);
    d = await detail8();
    assert.match(d, /\n逐轮记录：模型没有返回任何内容（第一次调用就没有成功）。$/);
    await set8([['api.key', 'sk-ant-test']]);

    // 六、没有逐轮记录的旧事件（这项记录出现之前的唤醒）：说明是没有保存，而不是没有生成
    await p8.evaluate(async (cid) => {
      const { db } = await import('./js/db.js');
      const rec = (await db.convMessages(cid)).filter((r) => r.role === 'event').at(-1);
      delete rec.wake.rounds; rec.wake.note = '旧记录里合并保存的文本';
      await db.putMessage(rec);
      (await import('./js/bus.js')).emit('message-saved', rec); // 让已经打开的聊天界面拿到改过的记录
    }, convId8);
    d = await detail8();
    assert.match(d, /\n逐轮记录：这次唤醒没有保存逐轮记录（[^\n]*）。思考摘要无从得知。\n模型未发送给用户的文本：\n旧记录里合并保存的文本$/);
    assert.deepEqual(errs8, [], '不应有页面报错');
    await ctx8.close();
    ok('唤醒的逐轮记录：思考摘要与普通文本逐轮保存并展示；没有返回的标注「无思考摘要」「无普通文本」；记录缺失时另有说明；不进入上下文');
  }

  // ---- 历史窗口跟着缓存走：缓存有效时只增不移，过期后裁剪，最多累积到 2 倍；每个会话各自计算 ----
  {
    const ctx7 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p7 = await ctx7.newPage();
    const errs7 = [];
    p7.on('pageerror', (x) => errs7.push(String(x)));
    await p7.goto(APP);
    await p7.locator('.app-icon[data-app="settings"]').waitFor();
    // 携带 6 条：上限就是 12 条
    const convA = await p7.evaluate(async (mock) => {
      const { S } = await import('./js/settings.js');
      for (const [k, v] of [['api.key', 'sk-ant-test'], ['api.baseUrl', mock], ['memory.auto', false], ['context.maxMessages', 6]]) await S.set(k, v);
      return (await (await import('./js/engine.js')).createConversation('')).id;
    }, MOCK);
    const say = async (cid, text) => {
      await clearReqs();
      await p7.evaluate(async ([id, t]) => { const e = await import('./js/engine.js'); await e.addUserMessage(id, { text: t }); await e.runTurn(id); }, [cid, text]);
      return (await reqs())[0].body.messages;
    };
    const first = (msgs) => msgs[0].content.at(-1).text;
    const isPrefix = (a, b) => a.every((m, k) => JSON.stringify(m) === JSON.stringify(b[k]));
    const winOf = (cid) => p7.evaluate(async (id) => (await (await import('./js/db.js')).db.get('conversations', id)).ctxWindow || null, cid);
    // 模拟时间流逝：把「上一次请求发出的时间」往前拨
    const elapse = (cid, ms) => p7.evaluate(async ([id, d]) => { const { db } = await import('./js/db.js'); const c = await db.get('conversations', id); c.ctxWindow.at -= d; await db.put('conversations', c); }, [cid, ms]);
    const MIN = 60000;

    // 连着聊 8 轮（每轮 2 条记录）。超过 6 条之后不裁剪，一直累积；第 7 轮时窗口里有 13 条，超过上限 12，才裁剪回 6 条
    const seen = [];
    for (let k = 1; k <= 8; k++) seen.push(await say(convA, `甲${k}`));
    assert.deepEqual(seen.map(first), ['甲1', '甲1', '甲1', '甲1', '甲1', '甲1', '甲5', '甲5']);
    for (const k of [0, 1, 2, 3, 4, 6]) assert.ok(isPrefix(seen[k], seen[k + 1]), `第 ${k + 1} 轮的全部消息是第 ${k + 2} 轮的前缀（缓存可以读取）`);
    assert.deepEqual([seen[5].length, seen[6].length], [11, 5], '累积到 11 条消息；强制裁剪后从最近 6 条记录里的第一条用户消息开始');
    let w = await winOf(convA);
    assert.deepEqual([w.limit, w.ttl, w.from > 0, Date.now() - w.at < 60000], [6, '5m', true, true], '窗口状态保存在这个会话上');

    // 缓存过期（超过 5 分钟没有请求）：下一条消息本来就要整段重写，这时裁剪回 6 条
    await elapse(convA, 6 * MIN);
    assert.equal(first(await say(convA, '甲9')), '甲7');
    assert.equal(first(await say(convA, '甲10')), '甲7', '之后又是只增不移');

    // 换成 1 小时缓存：切换后的第一条按过期处理；之后隔 6 分钟仍然有效，隔 61 分钟才过期
    await p7.evaluate(async () => (await import('./js/settings.js')).S.set('api.cacheTtl', '1h'));
    assert.equal(first(await say(convA, '甲11')), '甲9');
    assert.equal((await winOf(convA)).ttl, '1h');
    await elapse(convA, 6 * MIN);
    assert.equal(first(await say(convA, '甲12')), '甲9', '1 小时缓存下，隔 6 分钟不裁剪');
    await elapse(convA, 61 * MIN);
    assert.equal(first(await say(convA, '甲13')), '甲11', '隔了一个多小时：裁剪');

    // 每个会话各自计算：另一个会话不受影响，也不影响这一个
    const before = JSON.stringify(await winOf(convA));
    const convB = await p7.evaluate(async () => (await (await import('./js/engine.js')).createConversation('')).id);
    assert.equal(first(await say(convB, '乙1')), '乙1');
    assert.deepEqual([(await winOf(convB)).from, JSON.stringify(await winOf(convA))], [0, before]);

    // 只是查看请求（设置里的预览）不改变窗口状态；定时唤醒不使用这个窗口，也不改变它
    await elapse(convA, 61 * MIN);
    const aged = JSON.stringify(await winOf(convA));
    const peek = await p7.evaluate(async (cid) => {
      const e = await import('./js/engine.js');
      const a = await e.buildRequest(cid);
      const b = await e.buildRequest(cid, { wake: true });
      return [a.window.reason, b.window];
    }, convA);
    assert.deepEqual(peek, ['trim', null]);
    assert.equal(JSON.stringify(await winOf(convA)), aged);
    await clearReqs();
    await p7.evaluate(async () => (await import('./js/proactive.js')).runWake({ manual: true }));
    assert.ok((await reqs()).length >= 1);
    assert.equal(JSON.stringify(await winOf(convA)), aged, '唤醒不改变聊天的窗口状态');
    assert.deepEqual(errs7, [], '不应有页面报错');
    await ctx7.close();
    ok('历史窗口跟着缓存走：缓存有效时只增不移；过期后裁剪回设置的条数；累积到 2 倍才强制裁剪；兼容两种缓存时长；每个会话各自计算');
  }

  // ---- 聊天的缓存时长：可选 1 小时，只影响普通聊天；唤醒、记忆提取不受影响 ----
  {
    const ctx6 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p6 = await ctx6.newPage();
    const errs6 = [];
    p6.on('pageerror', (x) => errs6.push(String(x)));
    await p6.goto(APP);
    await p6.locator('.app-icon[data-app="settings"]').waitFor();
    await p6.evaluate(async (mock) => {
      const { S } = await import('./js/settings.js');
      for (const [k, v] of [['api.key', 'sk-ant-test'], ['api.baseUrl', mock], ['memory.auto', false], ['proactive.enabled', true]]) await S.set(k, v);
    }, MOCK);
    const top6 = () => p6.locator('#stack > .page:not(.leave)').last();
    const marks = (b) => ({ top: b.cache_control, system: (b.systemBlocks || []).map((x) => x.cache_control), tools: (b.tools || []).filter((t) => t.cache_control).map((t) => t.cache_control) });
    const M5 = { type: 'ephemeral' };
    const M1 = { type: 'ephemeral', ttl: '1h' };
    const chat = (text) => p6.evaluate(async (t) => {
      const e = await import('./js/engine.js');
      const conv = (await e.listConversations())[0] || await e.createConversation('');
      await e.addUserMessage(conv.id, { text: t });
      await e.runTurn(conv.id);
      return conv.id;
    }, text);

    // 默认是 5 分钟：请求里不带时长
    assert.equal(await p6.evaluate(async () => (await import('./js/settings.js')).S.get('api.cacheTtl')), '5m');
    await clearReqs();
    const convId6 = await chat('你好');
    assert.deepEqual(marks((await reqs())[0].body), { top: M5, system: [M5], tools: [M5] });

    // 在「设置 → API」里改成 1 小时
    await p6.locator('.app-icon[data-app="settings"]').click();
    await top6().locator('.row-nav', { hasText: 'API' }).click();
    await p6.waitForTimeout(260);
    await top6().locator('.row', { hasText: '聊天的缓存时长' }).locator('select').selectOption('1h');
    await top6().locator('.hint', { hasText: '只影响普通聊天，定时唤醒始终使用 5 分钟' }).waitFor();
    await p6.waitForFunction(async () => (await import('./js/settings.js')).S.get('api.cacheTtl') === '1h');
    await top6().locator('.bar-btn[aria-label="返回"]').click(); await p6.waitForTimeout(280);
    await top6().locator('.bar-btn[aria-label="返回"]').click(); await p6.waitForTimeout(280);

    // 普通聊天（含回合里的工具循环）：顶层、system、工具定义三处断点都是 1 小时——同一个请求里时长必须一致
    await clearReqs();
    await chat('请记住我喜欢乌龙茶');
    let got = await reqs();
    assert.equal(got.length, 2, '用了一次工具，调用两次');
    for (const x of got) assert.deepEqual(marks(x.body), { top: M1, system: [M1], tools: [M1] });
    assert.ok(!JSON.stringify(got[1].body.messages).includes('cache_control'), '消息内容里没有另外的断点');

    // 唤醒（本机）仍然是 5 分钟；上传给唤醒服务的那份也是
    await clearReqs();
    await p6.evaluate(async () => (await import('./js/proactive.js')).runWake({ manual: true }));
    got = await reqs();
    assert.ok(got.length >= 1 && got.every((x) => x.body.tools.some((t) => t.name === 'send_message')));
    for (const x of got) assert.deepEqual(marks(x.body), { top: M5, system: [M5], tools: [M5] }, '唤醒不受这个开关影响');
    const snap = await p6.evaluate(async (cid) => (await (await import('./js/engine.js')).buildRequest(cid, { wake: true, server: true })).body, convId6);
    assert.deepEqual([snap.cache_control, typeof snap.system, snap.tools.some((t) => t.cache_control)], [M5, 'string', false]);

    // 记忆提取、总结这类一次性调用仍然不带缓存
    await clearReqs();
    await p6.evaluate(async (cid) => (await import('./js/memory.js')).summarizeConversation(cid), convId6);
    assert.ok(!JSON.stringify((await reqs())[0].body).includes('cache_control'));

    // 「用量」按时长分开记：1 小时的写入按它自己的价格（输入价的 2 倍）估算
    // （表里的行另按首轮 / 工具续轮分开，这里按类别加起来看）
    const rows = await p6.evaluate(async () => {
      const sum = {};
      for (const r of await (await import('./js/db.js')).db.all('usage')) { const x = (sum[r.kind] ||= [r.kind, 0, 0]); x[1] += r.cw5; x[2] += r.cw1; }
      return Object.values(sum).sort();
    });
    assert.deepEqual(rows, [['chat', 7, 14], ['memory', 7, 0], ['wake', 7 * got.length, 0]].sort(), '聊天：第一轮 5 分钟写入 7，之后两次 1 小时写入各 7；唤醒与总结是 5 分钟');

    // 响应里没有按时长细分写入量时：这次请求用的是 1 小时缓存，就按 1 小时的价格记，不低估
    await chat('这一次的响应不带细分');
    const chatRow = await p6.evaluate(async () => (await (await import('./js/db.js')).db.all('usage')).filter((r) => r.kind === 'chat').reduce((a, r) => [a[0] + r.cw5, a[1] + r.cw1], [0, 0]));
    assert.deepEqual(chatRow, [7, 21], '没有细分的那一次也记成 1 小时的写入');

    // 改回 5 分钟
    await p6.evaluate(async () => (await import('./js/settings.js')).S.set('api.cacheTtl', '5m'));
    await clearReqs();
    await chat('好的');
    assert.deepEqual(marks((await reqs())[0].body), { top: M5, system: [M5], tools: [M5] });
    assert.deepEqual(errs6, [], '不应有页面报错');
    await ctx6.close();
    ok('聊天的缓存时长可选 1 小时：三处断点一致；唤醒、上传给唤醒服务的快照、记忆提取不受影响；用量按时长分开计价');
  }

  // ---- 「用量」App：每一次模型请求入账，按类别与时间范围汇总 ----
  // 用一个全新的环境，数字才是确定的。模拟的 API 每次调用返回：输入 100、输出 42、缓存读取 30、缓存写入 7（中断时没有输出）
  {
    const ctx4 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p4 = await ctx4.newPage();
    const errs4 = [];
    p4.on('pageerror', (x) => errs4.push(String(x)));
    await p4.goto(APP);
    await p4.locator('.app-icon[data-app="usage"]').waitFor();
    await p4.evaluate(async (mock) => {
      const { S } = await import('./js/settings.js');
      await S.set('api.key', 'sk-ant-test'); await S.set('api.baseUrl', mock); await S.set('memory.auto', false);
    }, MOCK);
    const top4 = () => p4.locator('#stack > .page:not(.leave)').last();
    const hero = () => top4().locator('.usage-hero').innerText();
    const kind = (k) => top4().locator(`.row[data-kind="${k}"] .usage-val`).innerText();
    const tok = async () => Promise.all(['in', 'out', 'cr', 'cw'].map((k) => top4().locator(`.row[data-token="${k}"] .usage-num`).innerText()));
    const span = async (id) => { await top4().locator(`.usage-seg [data-span="${id}"]`).click(); await top4().locator(`.usage-seg .on[data-span="${id}"]`).waitFor(); };
    const waitHero = (text) => top4().locator('.usage-hero-sub', { hasText: text }).waitFor();

    await p4.locator('.app-icon[data-app="usage"]').click();
    await waitHero('0 tokens');
    assert.equal(await hero(), '预估费用\n$0.00\n0 tokens');
    assert.match(await top4().locator('.hint').innerText(), /还没有用量记录/);
    assert.deepEqual(await top4().locator('.usage-seg button').allTextContents(), ['今日', '本月', '累计']);
    assert.deepEqual(await top4().locator('.row .row-label').allTextContents(), ['聊天', '首轮请求 · 0 次', '工具续轮 · 0 次', '主动唤醒', '首轮请求 · 0 次', '工具续轮 · 0 次', '记忆与总结', '念头', '输入', '输出', '缓存读取', '缓存写入']);
    // 聊天与主动唤醒各分两行：首轮请求、工具续轮（调用次数、费用、token）
    const part = (k, p) => top4().locator(`.usage-sub[data-of="${k}"][data-phase="${p}"]`).innerText();

    // 聊天：一个回合里用了工具，调用两次，都记在「聊天」。页面开着时自动更新
    const convId = await p4.evaluate(async () => {
      const e = await import('./js/engine.js');
      const conv = await e.createConversation('');
      await e.addUserMessage(conv.id, { text: '请记住我喜欢乌龙茶' });
      await e.runTurn(conv.id);
      return conv.id;
    });
    await waitHero('358 tokens');
    assert.equal(await kind('chat'), '< $0.01\n358 tokens');
    assert.deepEqual([await part('chat', 'first'), await part('chat', 'cont')], ['首轮请求 · 1 次\n< $0.01\n179 tokens', '工具续轮 · 1 次\n< $0.01\n179 tokens'], '把工具结果交回去的那一次记为工具续轮');
    assert.deepEqual(await tok(), ['200', '84', '60', '14']);
    assert.deepEqual([await kind('wake'), await kind('memory')], ['$0.00\n0 tokens', '$0.00\n0 tokens']);

    // 总结 → 「记忆与总结」；本机唤醒（两轮：模型带了 continue: true，第二轮是工具续轮）→ 「主动唤醒」
    await p4.evaluate(async (id) => {
      const { S } = await import('./js/settings.js');
      await (await import('./js/memory.js')).summarizeConversation(id);
      await S.set('systemPrompt', 'WAKE_CONTINUE');
      await (await import('./js/proactive.js')).runWake({ manual: true });
      await S.set('systemPrompt', '');
    }, convId);
    await waitHero('895 tokens');
    assert.deepEqual([await kind('chat'), await kind('wake'), await kind('memory')], ['< $0.01\n358 tokens', '< $0.01\n358 tokens', '< $0.01\n179 tokens']);
    assert.deepEqual([await part('wake', 'first'), await part('wake', 'cont')], ['首轮请求 · 1 次\n< $0.01\n179 tokens', '工具续轮 · 1 次\n< $0.01\n179 tokens'], '唤醒的第一轮是首轮，之后的是工具续轮');
    assert.equal(await top4().locator('.usage-sub[data-phase="old"]').count(), 0, '没有旧记录时不显示「未区分」');

    // 被中断的请求：只有开头给出的输入一侧（100 + 30 + 7），没有输出
    await p4.evaluate(async (id) => {
      const e = await import('./js/engine.js');
      await e.addUserMessage(id, { text: '慢慢说' });
      let stopped = false;
      await e.runTurn(id, { onUpdate: () => { if (!stopped) { stopped = true; e.stop(id); } } }).catch(() => {});
    }, convId);
    await waitHero('1,032 tokens');
    assert.equal(await kind('chat'), '< $0.01\n495 tokens');
    assert.deepEqual([await part('chat', 'first'), await part('chat', 'cont')], ['首轮请求 · 2 次\n< $0.01\n316 tokens', '工具续轮 · 1 次\n< $0.01\n179 tokens'], '被中断的请求也算一次调用');
    assert.deepEqual(await tok(), ['600', '210', '180', '42'], '中断的那次只多了输入一侧，输出不变');

    // 删除会话不影响已经记下的用量
    await p4.evaluate(async (id) => (await import('./js/engine.js')).deleteConversation(id), convId);
    assert.equal((await p4.evaluate(async () => (await (await import('./js/usage.js')).usageSummary()).all.tokens)), 1032);

    // 同一个 key 只入账一次（后台唤醒的结果被重复取回时）；按模型的价格估算，联网搜索并入所在类别
    const twice = await p4.evaluate(async () => {
      const u = await import('./js/usage.js');
      const big = [{ model: 'claude-fable-5-2', big: false, in: 1000000, out: 100000, cr: 0, cw5: 0, cw1: 0, ws: 3 }];
      return [await u.recordUsage('wake', big, { key: 'outbox-1' }), await u.recordUsage('wake', big, { key: 'outbox-1' })];
    });
    assert.deepEqual(twice, [true, false]);
    await waitHero('1,101,032 tokens');
    assert.equal(await kind('wake'), '$12.03\n1,100,358 tokens', 'Fable 5.2：输入 8 美元 + 输出 4 美元 + 3 次搜索 0.03 美元');
    // 没有首轮 / 续轮标记的用量（更新之前的记录、旧版唤醒服务给出的）：计入合计，单列一行，不补录
    assert.equal(await part('wake', 'old'), '更新前（未区分）\n$12.03\n1,100,000 tokens');
    assert.deepEqual([await part('wake', 'first'), await part('wake', 'cont')], ['首轮请求 · 1 次\n< $0.01\n179 tokens', '工具续轮 · 1 次\n< $0.01\n179 tokens']);
    assert.equal(await hero(), '预估费用\n$12.04\n1,101,032 tokens');

    // 没有收录价格的模型：只计 token，不估价，并在说明里注明
    await p4.evaluate(async () => (await import('./js/usage.js')).recordUsage('chat', [{ model: 'mystery-model', big: false, in: 500, out: 0, cr: 0, cw5: 0, cw1: 0, ws: 0 }]));
    await waitHero('1,101,532 tokens');
    assert.equal(await hero(), '预估费用\n$12.04\n1,101,532 tokens');
    assert.match(await top4().locator('.hint').innerText(), /另有 500 tokens 来自没有收录价格的模型，未计入费用。/);

    // 今日 / 本月 / 累计：四十天前的一笔只出现在累计里
    const old = await p4.evaluate(async () => {
      const u = await import('./js/usage.js');
      const ts = Date.now() - 40 * 86400000;
      await u.recordUsage('chat', [{ model: 'claude-opus-5-5', big: false, in: 1000000, out: 0, cr: 0, cw5: 0, cw1: 0, ws: 0 }], { ts });
      return u.dayOf(ts);
    });
    await waitHero('1,101,532 tokens'); // 「今日」不变
    await span('month');
    assert.equal(await hero(), '预估费用\n$12.04\n1,101,532 tokens');
    await span('all');
    assert.equal(await hero(), '预估费用\n$16.04\n2,101,532 tokens');
    assert.equal(await kind('chat'), '$4.00\n1,000,995 tokens');
    assert.ok((await top4().locator('.hint').innerText()).includes(`自 ${old} 起统计。`));
    if (SHOTS) await p4.screenshot({ path: path.join(OUT, '08-usage.png') });

    // 重新打开应用：数据还在
    await p4.reload();
    await p4.locator('.app-icon[data-app="usage"]').click();
    await span('all');
    assert.equal(await hero(), '预估费用\n$16.04\n2,101,532 tokens');
    assert.deepEqual(errs4, [], '「用量」页面不应有报错');
    await ctx4.close();
    ok('「用量」：聊天、唤醒、记忆与总结分别入账；中断的请求、去重、未收录的模型、今日 / 本月 / 累计；重开后仍在');
  }

  // ---- 连续发送与分多条发送 ----
  // 用一个全新的环境：模型一次回复里的多条消息、只发消息 / 表情的一轮不再回调、回复等待时间
  {
    const ctx7 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p7 = await ctx7.newPage();
    const errs7 = [];
    p7.on('pageerror', (x) => errs7.push(String(x)));
    await p7.goto(APP);
    await p7.locator('.app-icon[data-app="chat"]').waitFor();
    const set7 = (k, v) => p7.evaluate(async ([key, val]) => (await import('./js/settings.js')).S.set(key, val), [k, v]);
    await p7.evaluate(async ([mock, b64]) => {
      const { S } = await import('./js/settings.js');
      await S.set('api.key', 'sk-ant-test'); await S.set('api.baseUrl', mock); await S.set('memory.auto', false);
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      await (await import('./js/stickers.js')).addStickerFromFile(new File([bytes], '月亮.png', { type: 'image/png' }));
    }, [MOCK, png.toString('base64')]);
    const top7 = () => p7.locator('#stack > .page:not(.leave)').last();
    const send7 = async (text) => { await top7().locator('.composer-input').fill(text); await top7().locator('.send').click(); };
    const settled7 = async () => { await top7().locator('.send:not(.busy)').waitFor(); await p7.waitForTimeout(150); };
    const waitReqs = async (n) => { for (let i = 0; i < 80 && (await reqs()).length < n; i++) await p7.waitForTimeout(50); return reqs(); };
    // 这个会话的记录（按时间顺序），只留和断言有关的字段
    const recs7 = () => p7.evaluate(async () => {
      const { db } = await import('./js/db.js');
      const conv = (await db.all('conversations'))[0];
      return (await db.convMessages(conv.id)).map((r) => ({
        role: r.toolResult ? 'tool' : r.role, more: !!r.more, usage: !!r.usage, stop: r.stop || '', meta: Object.keys(r.toolMeta || {}).length,
        blocks: (r.content || []).map((b) => (b.type === 'text' ? b.text : b.type === 'tool_use' ? `[${b.name}]` : `[${b.type}]`)),
      }));
    });

    // 普通聊天里始终提供 send_message：每次调用是独立的一条；普通文本不展示，记在详情里
    await p7.locator('.app-icon[data-app="chat"]').click();
    await top7().locator('.bar-btn[aria-label="新建对话"]').click();
    await p7.waitForTimeout(260);
    await clearReqs();
    await send7('分条说说');
    await top7().locator('.bubble-model', { hasText: '第三条' }).waitFor();
    await settled7();
    let got = await reqs();
    assert.equal(got.length, 1, '一次回复分成多条：只有一次模型调用');
    const sm = got[0].body.tools.find((t) => t.name === 'send_message');
    assert.equal(sm.description, '向用户发送一条消息。每次调用生成一个独立气泡，可在同一次响应中多次调用。普通文本不发送给用户。');
    assert.deepEqual(await top7().locator('.msg-model .bubble-model').allTextContents(), ['第一条', '第二条，加粗', '第三条'], '普通文本「先说一句。」不显示成气泡');
    assert.equal(await top7().locator('.msg-model').count(), 3, '每条消息是独立的一条');
    assert.equal(await top7().locator('.msg-model').first().locator('details.thinking').count(), 1, '思考摘要在第一条上');
    assert.equal(await top7().locator('details.thinking').count(), 1, '几条消息共用一个思考摘要');
    // 思考摘要默认展开，可以手动折叠、再展开
    const think7 = top7().locator('details.thinking');
    assert.equal(await think7.evaluate((el) => el.open), true, '思考摘要默认展开');
    assert.equal(await think7.locator('.thinking-body').isVisible(), true);
    assert.equal(await think7.locator('.thinking-body').textContent(), '分成几条来说。');
    await think7.locator('summary').click();
    assert.equal(await think7.evaluate((el) => el.open), false, '可以手动折叠');
    assert.equal(await think7.locator('.thinking-body').isVisible(), false);
    await think7.locator('summary').click();
    assert.equal(await think7.evaluate((el) => el.open), true);
    assert.equal(await top7().locator('.msg-model .bubble-model strong', { hasText: '加粗' }).count(), 1);
    assert.equal(await top7().locator('.chip').count(), 0, '发出的消息不显示成工具标记');
    assert.deepEqual((await recs7()).slice(1), [
      { role: 'assistant', more: true, usage: true, stop: 'tool_use', meta: 0, blocks: ['[thinking]', '第一条'] },
      { role: 'assistant', more: true, usage: false, stop: 'tool_use', meta: 0, blocks: ['第二条，**加粗**'] },
      { role: 'assistant', more: false, usage: false, stop: 'tool_use', meta: 0, blocks: ['第三条'] },
    ], '保存为普通的文字记录，一条消息一条；用量只记一次；没有工具结果记录');
    assert.deepEqual(await p7.evaluate(async () => { const { db } = await import('./js/db.js'); const conv = (await db.all('conversations'))[0]; return (await db.convMessages(conv.id)).filter((r) => r.plain).map((r) => r.plain); }), [['先说一句。']], '普通文本记在这次响应的第一条记录上');
    // 后面几条的详情里也能看到这一次调用的用量
    const detail7 = async (text, nth = 0) => {
      await top7().locator('.bubble-model', { hasText: text }).nth(nth).click();
      await p7.locator('.overlay.show .sheet-item').getByText('详情', { exact: true }).click();
      const t = await p7.locator('.dialog-pre').textContent();
      await p7.locator('.dialog .btn-primary').click();
      await p7.waitForTimeout(200);
      return t;
    };
    const d3 = await detail7('第三条');
    assert.match(d3, /\nToken 用量：输入 100 · 输出 42 · 缓存读取 30 · 缓存写入 7\n/);
    // 详情里有完整的工具调用记录：这一回合模型被调用了几次、每次调用了哪些工具（名称、参数、结果）、回合怎么结束
    assert.match(d3, /\n\n所在回合的模型调用：共 1 次。\n\n【第 1 次】结束原因：tool_use · 保存为 3 条消息\n普通文本（没有发送给用户）：\n先说一句。\n工具调用（按顺序，共 3 次）：\n\[1\] send_message\n参数：\{"text":" 第一条 "\}\n结果：已发送。（显示为一条独立的消息）\n\n\[2\] send_message\n参数：\{"text":"第二条，\*\*加粗\*\*"\}\n结果：已发送。（显示为一条独立的消息）\n\n\[3\] send_message\n参数：\{"text":"第三条"\}\n结果：已发送。（显示为一条独立的消息）\n之后没有再次调用模型：这一次调用的工具只有发消息 \/ 发表情 \/ 预约唤醒，都已成功，也没有带 continue: true，客户端不为了返回结果再调用一次。回合到此结束。$/);
    const tail7 = (t) => t.slice(t.indexOf('所在回合的模型调用'));
    assert.equal(tail7(await detail7('第一条')), tail7(d3), '同一次回复的每一条消息看到的是同一份记录');
    if (SHOTS) await p7.screenshot({ path: path.join(OUT, '30-multi-message.png') });

    // 之后发给模型的历史里是发出的消息（普通文本），没有工具块；没有发出的普通文本不在历史里
    await send7('然后呢');
    await top7().locator('.bubble-model', { hasText: '模拟回复' }).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 2);
    assert.deepEqual(got[1].body.messages.at(-2), { role: 'assistant', content: ['第一条', '第二条，**加粗**', '第三条'].map((text) => ({ type: 'text', text })) });
    assert.ok(!/tool_use|tool_result/.test(JSON.stringify(got[1].body.messages)));
    // 每条都可以单独删除
    await top7().locator('.bubble-model', { hasText: '第二条' }).click();
    await p7.locator('.overlay.show .sheet-item').getByText('删除', { exact: true }).click();
    await p7.locator('.dialog .btn-danger').click();
    await top7().locator('.bubble-model', { hasText: '第二条' }).waitFor({ state: 'detached' });
    assert.equal(await top7().locator('.bubble-model', { hasText: '第一条' }).count(), 1);
    ok('send_message：一次回复里的多条消息各自成条、共用一个思考摘要，只调用一次模型；普通文本不显示、记在详情里；保存为普通文字，可单独操作');

    // 消息与表情穿插：顺序与调用顺序一致；这一轮只有输出型工具，不再回调
    await clearReqs();
    await send7('分条带表情');
    await top7().locator('.bubble-model', { hasText: '就是它' }).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 1, '只发了消息和表情的一轮不再回调');
    assert.deepEqual((await recs7()).slice(-4), [
      { role: 'assistant', more: true, usage: true, stop: 'tool_use', meta: 0, blocks: ['看这个'] },
      { role: 'assistant', more: true, usage: false, stop: 'tool_use', meta: 1, blocks: ['[send_sticker]'] },
      { role: 'tool', more: false, usage: false, stop: '', meta: 0, blocks: ['[tool_result]'] },
      { role: 'assistant', more: false, usage: false, stop: 'tool_use', meta: 0, blocks: ['就是它'] },
    ], '表情的结果紧跟在发表情的那一条之后');
    assert.deepEqual(await top7().locator('.msg-model').evaluateAll((els) => els.slice(-3).map((el) => (el.querySelector('.sticker-msg img') ? '[表情]' : el.querySelector('.bubble')?.textContent))), ['看这个', '[表情]', '就是它']);
    // 消息与其他工具一起用：照常继续工具循环，模型在下一轮看到全部结果
    await clearReqs();
    await send7('分条再记住');
    await top7().locator('.bubble-model', { hasText: '工具已执行完毕' }).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 2, '用了别的工具：照常回调');
    // 上一轮表情的结果随这次请求带上；前后的消息是普通文本
    assert.equal(flat(got[0].body.messages.at(-4)), '看这个|[tool_use]');
    assert.equal(flat(got[0].body.messages.at(-3)), '[tool_result]');
    assert.equal(flat(got[0].body.messages.at(-2)), '就是它');
    assert.equal(flat(got[1].body.messages.at(-2)), '[tool_use]|[tool_use]|[tool_use]', '循环内原样回传这一轮的工具调用');
    assert.deepEqual(got[1].body.messages.at(-1).content.map((b) => b.content), ['已发送。', got[1].body.messages.at(-1).content[1].content, '已发送。']);
    assert.match(got[1].body.messages.at(-1).content[1].content, /^已保存/);
    assert.deepEqual((await recs7()).slice(-5).map((r) => [r.role, r.blocks.join('|')]), [
      ['assistant', '我记一下'], ['assistant', '[save_memory]'], ['tool', '[tool_result]'], ['assistant', '记好了'], ['assistant', '工具已执行完毕。'],
    ]);
    // 详情：两次调用；第一次的三个工具调用按顺序列出，save_memory 的结果取自保存的工具结果
    const dm = await detail7('记好了');
    assert.match(dm, /所在回合的模型调用：共 2 次，这条消息出自第 1 次。\n\n【第 1 次】结束原因：tool_use · 保存为 3 条消息\n工具调用（按顺序，共 3 次）：\n\[1\] send_message\n参数：\{"text":"我记一下"\}\n结果：已发送。（显示为一条独立的消息）\n\n\[2\] save_memory\n参数：\{"content":"分条时记下的一条"\}\n结果：已保存（id: [^）]+）\n\n\[3\] send_message\n参数：\{"text":"记好了"\}\n结果：已发送。（显示为一条独立的消息）\n\n【第 2 次】结束原因：tool_use\n工具调用（按顺序，共 1 次）：\n\[1\] send_message\n参数：\{"text":"工具已执行完毕。"\}\n结果：已发送。（显示为一条独立的消息）\n之后没有再次调用模型：/);
    // 空消息：没有发出，工具返回错误并回调，让模型知道
    await clearReqs();
    await send7('分条空的');
    await top7().locator('.bubble-model', { hasText: '工具已执行完毕' }).nth(1).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 2);
    assert.equal(got[1].body.messages.at(-1).content[0].is_error, true);
    assert.match(got[1].body.messages.at(-1).content[0].content, /text 为空，没有发送/);
    assert.equal(await top7().locator('.chip', { hasText: 'send_message' }).count(), 1, '没有发出的那一次显示为工具标记，不显示成消息');
    ok('send_message：与表情穿插时顺序一致且不再回调；与其他工具一起用时照常循环；空消息返回错误');

    // 中途断线：已经完整收到的那一条留下，没收完的不算；重试时一并清掉
    await clearReqs();
    await send7('分条断线');
    await top7().locator('.error', { hasText: '重试' }).waitFor({ timeout: 60000 });
    assert.deepEqual((await recs7()).slice(-1), [
      { role: 'assistant', more: false, usage: false, stop: 'error', meta: 0, blocks: ['收完的一条'] },
    ], '已经收到的普通文本「先说」记在详情里，不成为一条消息');
    assert.equal(await top7().locator('.note', { hasText: '连接中断，回复不完整' }).count(), 1, '只在最后一条上注明');
    await top7().locator('.error .link', { hasText: '重试' }).click();
    await top7().locator('.bubble-model', { hasText: '第三条' }).last().waitFor();
    await settled7();
    assert.equal(await top7().locator('.bubble-model', { hasText: '收完的一条' }).count(), 0);
    ok('send_message：中途断线时保留已收完的消息，重试时清掉半截回复');

    // 模型带了 continue: true：消息照常成为一条独立的记录，客户端带着结果再调用一次，模型接着说
    await clearReqs();
    await send7('分条后继续');
    await top7().locator('.bubble-model', { hasText: '接着说完了' }).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 2);
    assert.deepEqual(got[1].body.messages.at(-2).content.at(-1).input, { text: '先发一条', continue: true });
    assert.deepEqual(got[1].body.messages.at(-1).content.map((b) => [b.type, b.content]), [['tool_result', '已发送。']]);
    assert.deepEqual((await recs7()).slice(-3).map((x) => [x.role, x.blocks.join('')]), [['user', '分条后继续'], ['assistant', '先发一条'], ['assistant', '接着说完了。']]);
    assert.match(got[0].body.tools.find((t) => t.name === 'send_message').input_schema.properties.continue.description, /一次响应只调用 send_message、send_sticker、schedule_wake 时，本回合到此结束；设为 true，客户端会带着工具结果再调用你一次。/);
    // 拿到 send_message 的结果之后以空文本结束回合：不报错、不出现空气泡；空的回复保存下来，但之后的请求里不带它
    await clearReqs();
    const bubblesBefore = await top7().locator('.msg-model').count();
    await send7('分条后空结束');
    await top7().locator('.bubble-model', { hasText: '发完不再说' }).waitFor();
    await settled7();
    got = await reqs();
    assert.equal(got.length, 2, '带着结果再调用一次，模型什么都没说，回合结束');
    assert.deepEqual(got[1].body.messages.at(-1).content.map((b) => [b.type, b.content]), [['tool_result', '已发送。']]);
    assert.deepEqual((await recs7()).slice(-3).map((x) => [x.role, x.blocks.join('')]), [['user', '分条后空结束'], ['assistant', '发完不再说'], ['assistant', '']]);
    assert.equal(await top7().locator('.msg-model').count(), bubblesBefore + 1, '空的回复不显示');
    assert.equal(await top7().locator('.error, .msg-error').count(), 0, '不算出错');
    await clearReqs();
    await send7('你好');
    await top7().locator('.bubble-model', { hasText: '模拟回复' }).last().waitFor();
    await settled7();
    const next = (await reqs())[0].body.messages;
    assert.ok(next.every((m) => m.content.length > 0), '之后的请求里没有空的消息');
    assert.ok(next.every((m, k) => !k || m.role !== next[k - 1].role), '角色交替');
    // 只写了普通文本就结束、没有发出任何消息：不显示成气泡，留一个入口打开详情；没有工具结果可交回，客户端不再调用；之后的历史里没有它
    await clearReqs();
    const bubbles7 = await top7().locator('.bubble-model').count();
    await send7('只写普通文本');
    await top7().locator('.chip', { hasText: '普通文本（未发送）' }).waitFor();
    await settled7();
    assert.equal((await reqs()).length, 1);
    assert.equal(await top7().locator('.bubble-model').count(), bubbles7, '不显示成气泡');
    await top7().locator('.chip', { hasText: '普通文本（未发送）' }).last().click();
    const dp7 = await p7.locator('.dialog-pre').textContent();
    await p7.locator('.dialog .btn-primary').click();
    await p7.waitForTimeout(200);
    assert.match(dp7, /【第 1 次】结束原因：end_turn\n普通文本（没有发送给用户）：\n这段不会发出去。\n没有调用工具。/);
    await clearReqs();
    await send7('你好');
    await top7().locator('.bubble-model', { hasText: '模拟回复' }).last().waitFor();
    await settled7();
    const after7 = (await reqs())[0].body.messages;
    assert.ok(!JSON.stringify(after7).includes('这段不会发出去'), '普通文本不进入之后的历史');
    assert.ok(after7.every((m, k) => m.content.length > 0 && (!k || m.role !== after7[k - 1].role)));
    // 定时唤醒用同一段描述
    const wakeDesc = await p7.evaluate(async () => (await import('./js/tools.js')).wakeToolDefs().filter((t) => t.name === 'send_message').map((t) => t.description));
    assert.deepEqual(wakeDesc, ['向用户发送一条消息。每次调用生成一个独立气泡，可在同一次响应中多次调用。普通文本不发送给用户。']);
    ok('只写了普通文本：不显示成气泡、记在详情里、不进入之后的历史；定时唤醒用同一段描述');

    // 回复等待时间：发出后先不请求，停顿够了才请求一次，几条消息一起交给模型
    await set7('chat.replyDelay', 1); // 设置页只有 0 / 5 / 10 / 15 秒四档；测试里直接写入 1 秒
    await clearReqs();
    const waitingNow = () => p7.evaluate(async () => (await import('./js/engine.js')).anyRunning());
    await send7('连着发一');
    await p7.waitForTimeout(400);
    assert.equal((await reqs()).length, 0, '等待时间内不请求');
    assert.equal(await waitingNow(), true, '等待期间本机的定时唤醒让路');
    assert.equal(await top7().locator('.send.busy').count(), 0, '等待期间可以继续发送');
    await send7('连着发二');
    await p7.waitForTimeout(600);
    assert.equal((await reqs()).length, 0, '又发了一条：重新计时');
    // 在输入框里打字也重新计时
    await top7().locator('.composer-input').fill('还没打完');
    await p7.waitForTimeout(700);
    assert.equal((await reqs()).length, 0, '输入框有新的输入：重新计时');
    await top7().locator('.send').click();
    got = await waitReqs(1);
    await top7().locator('.bubble-model', { hasText: '模拟回复' }).last().waitFor();
    await settled7();
    assert.equal((await reqs()).length, 1, '三条消息只请求一次');
    assert.match(flat(got[0].body.messages.at(-1)), /<meta time=[^|]+\|连着发一\|<meta time=[^|]+\|连着发二\|<meta time=[^|]+\|还没打完$/, '几条消息各带自己的时间标签，合在同一条用户消息里');
    assert.equal(await waitingNow(), false);
    assert.equal(await top7().locator('.msg-user .bubble-user').evaluateAll((els) => els.slice(-3).map((el) => el.textContent).join('/')), '连着发一/连着发二/还没打完');
    // 还在等待时离开聊天室：立即请求
    await clearReqs();
    await send7('发完就走');
    await top7().locator('.bar-btn[aria-label="返回"]').click();
    got = await waitReqs(1);
    assert.equal(got.length, 1);
    for (let i = 0; i < 80 && (await waitingNow()); i++) await p7.waitForTimeout(50);
    await p7.waitForTimeout(300);
    // 等待期间把刚发的消息删掉：不请求
    await top7().locator('.conv').first().click();
    await p7.waitForTimeout(260);
    await clearReqs();
    await send7('发了又删');
    await top7().locator('.bubble-user', { hasText: '发了又删' }).click();
    await p7.locator('.overlay.show .sheet-item').getByText('删除', { exact: true }).click();
    await p7.locator('.dialog .btn-danger').click();
    await p7.waitForTimeout(1400);
    assert.equal((await reqs()).length, 0, '最后一条不是用户消息时不请求');
    assert.equal(await waitingNow(), false);
    await set7('chat.replyDelay', 0);
    ok('回复等待时间：停顿后才请求一次，几条消息一起发出；再发一条或打字时重新计时；离开时立即请求');

    // 键盘弹出 / 收起：聊天区域的高度跟着可视区域变。原本在底部时继续贴着底部，最新消息保持可见；在看前面的记录时不动
    // （iOS 上由 visualViewport 的变化驱动 --vh，这里直接改 --vh 来模拟）
    const scroll7 = top7().locator('.room-scroll');
    const gap7 = () => scroll7.evaluate((el) => Math.round(el.scrollHeight - el.scrollTop - el.clientHeight));
    const setVh = async (px) => { await p7.evaluate((v) => document.documentElement.style.setProperty('--vh', v + 'px'), px); await p7.waitForTimeout(150); };
    const lastBubbleVisible = () => top7().locator('.messages .msg').last().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const box = el.closest('.room-scroll').getBoundingClientRect();
      return r.bottom <= box.bottom + 1 && r.top >= box.top - 1;
    });
    const full7 = await scroll7.evaluate((el) => el.clientHeight);
    assert.ok(await scroll7.evaluate((el) => el.scrollHeight > el.clientHeight + 300), '记录足够长，可以滚动');
    await scroll7.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await p7.waitForTimeout(100);
    await setVh(500); // 键盘弹出
    assert.ok(await scroll7.evaluate((el) => el.clientHeight) < full7 - 300, '聊天区域随可视区域变小');
    assert.equal(await gap7(), 0, '键盘弹出：原本在底部，继续贴着底部');
    assert.equal(await lastBubbleVisible(), true, '最新的消息没有被挡住');
    await top7().locator('.composer-input').fill('第一行\n第二行\n第三行'); // 输入框变高，聊天区域再变小一点
    await p7.waitForTimeout(150);
    assert.equal(await gap7(), 0, '输入框变高时也保持在底部');
    await top7().locator('.composer-input').fill('');
    await setVh(844); // 键盘收起
    assert.equal(await scroll7.evaluate((el) => el.clientHeight), full7);
    assert.equal(await gap7(), 0, '键盘收起：仍然贴着底部');
    // 正在看前面的记录：高度变化时位置不动
    await scroll7.evaluate((el) => { el.scrollTop = 40; });
    await p7.waitForTimeout(100);
    await setVh(500);
    assert.equal(await scroll7.evaluate((el) => Math.round(el.scrollTop)), 40, '不在底部时不自动滚动');
    await setVh(844);
    assert.equal(await scroll7.evaluate((el) => Math.round(el.scrollTop)), 40);
    await scroll7.evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await p7.waitForTimeout(100);
    ok('键盘弹出 / 收起时：原本在底部就保持最新消息可见，否则位置不动；思考摘要默认展开、可折叠');

    // 设置页：「聊天」里的回复等待时间
    while (await p7.locator('#stack > .page:not(.leave)').count()) { await top7().locator('.bar-btn[aria-label="返回"]').click(); await p7.waitForTimeout(280); }
    await p7.locator('.app-icon[data-app="settings"]').click();
    await top7().locator('.row-nav', { hasText: '聊天' }).click();
    await p7.waitForTimeout(260);
    const sel7 = top7().locator('.row', { hasText: '回复等待时间' }).locator('select');
    assert.deepEqual(await sel7.locator('option').allTextContents(), ['不等待', '5 秒', '10 秒', '15 秒']);
    assert.equal(await sel7.inputValue(), '0');
    await sel7.selectOption('10');
    await p7.waitForTimeout(100);
    assert.equal(Number(await p7.evaluate(async () => (await import('./js/settings.js')).S.get('chat.replyDelay'))), 10);
    await sel7.selectOption('0');
    assert.equal(await top7().locator('.row', { hasText: '分多条发送' }).count(), 0, '没有「分多条发送」开关');
    if (SHOTS) await p7.screenshot({ path: path.join(OUT, '31-settings-chat.png') });
    assert.deepEqual(errs7, [], '页面不应有报错：\n' + errs7.join('\n'));
    await ctx7.close();
    ok('设置 → 聊天：回复等待时间四档，没有分多条发送开关');
  }

  // ---- 「念头」App：念头池与六个维度 ----
  // 用一个全新的环境。念头只由模型通过 thought_pool 写入；客户端保存、计数、衰减，并在之后的请求里提供数值、念头和变化依据
  {
    const ctx8 = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: SHOTS ? 2 : 1, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p8 = await ctx8.newPage();
    const errs8 = [];
    p8.on('pageerror', (x) => errs8.push(String(x)));
    await p8.goto(APP);
    await p8.locator('.app-icon[data-app="mind"]').waitFor();
    const set8 = (pairs) => p8.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    await set8([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false]]);
    const top8 = () => p8.locator('#stack > .page:not(.leave)').last();
    // 发一条消息并等这个回合结束（直接调用引擎；「念头」页面一直开着，看它自己更新）
    const say = (text) => p8.evaluate(async (t) => {
      const e = await import('./js/engine.js');
      const conv = (await e.listConversations())[0] || await e.createConversation('');
      await e.addUserMessage(conv.id, { text: t });
      await e.runTurn(conv.id);
    }, text);
    const vals = () => top8().locator('.mind-drive .mind-val').allTextContents();
    const waitVals = async (want) => { for (let i = 0; i < 60 && JSON.stringify(await vals()) !== JSON.stringify(want); i++) await p8.waitForTimeout(50); assert.deepEqual(await vals(), want); };
    const names = (q) => (q.body.tools || []).map((t) => t.name);
    const texts = (m) => m.content.filter((b) => b.type === 'text').map((b) => b.text);
    const blocksIn = (q) => (JSON.stringify(q.body.messages).match(/<mind time=/g) || []).length;
    const toggle8 = top8;
    await clearReqs();

    // 默认关闭：不提供工具，system 里没有说明，消息上没有状态块
    await say('你好');
    let q = await lastReq();
    assert.ok(!names(q).includes('thought_pool') && !(q.body.system || '').includes('<mind>') && blocksIn(q) === 0);
    await p8.locator('.app-icon[data-app="mind"]').click();
    const sw = () => toggle8().locator('.row', { hasText: '启用念头池' }).locator('.switch');
    assert.equal(await sw().isChecked(), false);
    assert.deepEqual(await top8().locator('.mind-drive .row-label').allTextContents(), ['好奇', '困惑', '不满', '分享欲', '想念', '想要']);
    await waitVals(['0.00', '0.00', '0.00', '0.00', '0.00', '0.00']);
    await top8().locator('.mind-none', { hasText: '念头池是空的' }).waitFor();
    await top8().locator('.mind-none', { hasText: '还没有变化记录' }).waitFor();

    // 开启：提供工具和规则说明；池是空的时候，消息上不附带任何数值
    await sw().click();
    await p8.waitForTimeout(150);
    await say('第二条');
    q = await lastReq();
    assert.ok(names(q).includes('thought_pool'));
    assert.match(q.body.system, /<mind> 由客户端生成，出现在用户消息或唤醒通知里，是念头池在该时刻的状态/);
    assert.equal(blocksIn(q), 0, '没有念头就没有数值可提供');

    // 模型新增一条：结果里带着数值的变化；页面自己更新
    await say('请帮我看看：念头新增');
    let all = await reqs();
    assert.match(all.at(-1).body.messages.at(-1).content[0].content, /^已新增念头 \[t\w+\]。好奇 0\.00 → 0\.40。$/);
    await waitVals(['0.40', '0.00', '0.00', '0.00', '0.00', '0.00']);
    const card = top8().locator('.mind-thought');
    assert.equal(await card.count(), 1);
    assert.match(await card.innerText(), /^想知道她面试的结果\n依据：用户说周五要去面试\n好奇 · 强度 0\.40 · 提及 1 次 · 半衰期 6 小时 · 最近提及 \d\d:\d\d$/);
    assert.deepEqual(await top8().locator('.mind-drive .mind-count').allTextContents(), ['1 条', '0 条', '0 条', '0 条', '0 条', '0 条']);
    assert.match(await top8().locator('.mind-log').first().innerText(), /^\d\d:\d\d · 新增 · 聊天中\n想知道她面试的结果\n好奇 0\.00 → 0\.40\n依据：用户说周五要去面试$/);

    // 下一条消息自动带上：数值、池中的念头、变化及其依据。模型据此修改（改内容和维度）
    await say('念头修改');
    all = await reqs();
    const first = all.at(-2);
    const [meta, block, said] = texts(first.body.messages.at(-1));
    assert.match(meta, /^<meta time=/);
    assert.equal(said, '念头修改');
    assert.match(block, /^<mind time="\d{4}-\d\d-\d\d \d\d:\d\d 星期."\>\n六个维度此刻的数值（0–1）：好奇 0\.40 · 困惑 0\.00 · 不满 0\.00 · 分享欲 0\.00 · 想念 0\.00 · 想要 0\.00\n念头池（方括号内为 id）：\n- \[t\w+\] 好奇 · 强度 0\.40 · 提及 1 次 · 最近提及 [^\n]+：想知道她面试的结果（依据：用户说周五要去面试）\n最近一天的变化：\n- [^\n]+ 新增 \[t\w+\]「想知道她面试的结果」（依据：用户说周五要去面试）：好奇 0\.00 → 0\.40\n数值的其余变化来自各念头的强度随时间衰减。\n<\/mind>$/);
    assert.match(all.at(-1).body.messages.at(-1).content[0].content, /^已修改念头 \[t\w+\]（记为再次提及，共 2 次）。好奇 0\.40 → 0\.00，分享欲 0\.00 → 0\.60。$/);
    await waitVals(['0.00', '0.00', '0.00', '0.60', '0.00', '0.00']);
    assert.match(await card.innerText(), /^面试结果出来了吗\n起因 · 依据：用户说周五要去面试\n最近一次修改 · [^·]+ · 聊天中 · 依据：用户说今天出结果\n分享欲 · 强度 0\.60 · 提及 2 次 · /);
    if (SHOTS) await p8.screenshot({ path: path.join(OUT, '32-mind.png') });

    // 再下一条：只列上次提供之后的变化；此前的消息原样不动（状态块随消息保存，不影响提示缓存的前缀）
    await say('随便说一句');
    q = await lastReq();
    const block2 = texts(q.body.messages.at(-1)).find((t) => t.startsWith('<mind'));
    assert.match(block2, /\n上次提供以来的变化：\n- [^\n]+ 修改 \[t\w+\]「面试结果出来了吗」（依据：用户说今天出结果）：好奇 0\.40 → 0\.00，分享欲 0\.00 → 0\.60\n/);
    assert.match(block2, /：面试结果出来了吗（起因——依据：用户说周五要去面试）（最近一次修改——依据：用户说今天出结果）\n/, '没开念头整理：修改过的念头同样列出起因和最近一次修改的依据，没有消息 id');
    assert.ok(!block2.includes('新增 ['));
    assert.deepEqual(q.body.messages.slice(0, first.body.messages.length - 1), first.body.messages.slice(0, -1));
    assert.deepEqual(texts(q.body.messages[first.body.messages.length - 1]), [meta, block, said], '上一条用户消息连同它的状态块逐字不变');
    assert.equal(blocksIn(q), 2);
    // 什么都没变时不重复附带
    await say('再说一句');
    q = await lastReq();
    assert.ok(!texts(q.body.messages.at(-1)).some((t) => t.startsWith('<mind')));
    assert.equal(blocksIn(q), 2);

    // 历史里的状态块只在缓存重建时清理：缓存有效时两份都在（上面）；缓存过期后只留最新的一份，本地记录一份不删
    const coolCache8 = () => p8.evaluate(async () => {
      const { db } = await import('./js/db.js');
      for (const c of await db.all('conversations')) if (c.ctxWindow) { c.ctxWindow.at = 0; await db.put('conversations', c); }
    });
    const snapshots8 = () => p8.evaluate(async () => (await (await import('./js/db.js')).db.all('messages')).filter((r) => r.mindText).length);
    await coolCache8();
    await say('缓存过期之后');
    q = await lastReq();
    assert.equal(blocksIn(q), 1, '缓存重建：只带最新的一份');
    const kept = q.body.messages.flatMap((m) => m.content).filter((b) => b.type === 'text' && b.text.startsWith('<mind'));
    assert.equal(kept[0].text, block2, '留下的是最新的那一份，逐字不变');
    assert.equal(await snapshots8(), 2, '本地记录里的状态块都还在');
    // 之后缓存有效：前缀不动，仍然只有那一份
    const afterRebuild = q.body.messages;
    await say('接着聊');
    q = await lastReq();
    assert.equal(blocksIn(q), 1);
    assert.deepEqual(q.body.messages.slice(0, afterRebuild.length), afterRebuild, '重建之后前缀保持稳定');
    // 带着最新那份的消息被删掉了：窗口里没有状态块了，池又不是空的——下一条消息上补一份，不等变化或间隔
    await p8.evaluate(async () => {
      const { db } = await import('./js/db.js');
      const e = await import('./js/engine.js');
      const rec = (await db.all('messages')).filter((r) => r.mindText).sort((x, y) => x.ts - y.ts).at(-1);
      await e.deleteMessage(rec.id);
    });
    await say('删掉之后');
    q = await lastReq();
    const forced = texts(q.body.messages.at(-1)).find((t) => t.startsWith('<mind'));
    assert.match(forced, /\n- \[t\w+\] 分享欲 · 强度 0\.\d\d · 提及 2 次 · [^\n]+：面试结果出来了吗（起因——依据：用户说周五要去面试）（最近一次修改——依据：用户说今天出结果）\n/);
    assert.equal(blocksIn(q), 1);

    // 点一个维度只看它名下的念头和变化
    await top8().locator('.mind-drive[data-drive="curiosity"]').click();
    await top8().locator('.mind-none', { hasText: '这个维度下没有念头' }).waitFor();
    assert.equal(await top8().locator('.mind-log').count(), 2, '好奇：新增，以及移到别的维度的那一次修改');
    await top8().locator('.mind-drive[data-drive="share"]').click();
    await top8().locator('.mind-thought', { hasText: '面试结果出来了吗' }).waitFor();
    assert.equal(await top8().locator('.mind-log').count(), 1);
    await top8().locator('.mind-drive[data-drive="share"]').click();
    await p8.waitForTimeout(100);
    assert.equal(await top8().locator('.mind-log').count(), 2);

    // 了却由模型决定：念头移出，数值回落；没有依据的调用不执行
    await say('念头了却');
    all = await reqs();
    assert.match(all.at(-1).body.messages.at(-1).content[0].content, /^已了却念头 \[t\w+\]，它已移出念头池。分享欲 0\.60 → 0\.00。$/);
    await waitVals(['0.00', '0.00', '0.00', '0.00', '0.00', '0.00']);
    await top8().locator('.mind-none', { hasText: '念头池是空的' }).waitFor();
    assert.match(await top8().locator('.mind-log').first().innerText(), /· 了却 · 聊天中\n面试结果出来了吗\n分享欲 0\.60 → 0\.00\n依据：用户说了结果$/);
    await say('念头无据');
    all = await reqs();
    assert.match(texts(all.at(-2).body.messages.at(-1)).find((t) => t.startsWith('<mind')), /\n念头池：空。\n上次提供以来的变化：\n- [^\n]+ 了却 \[t\w+\]「面试结果出来了吗」（依据：用户说了结果）：分享欲 0\.60 → 0\.00\n<\/mind>$/, '池空了，但了却这次变化还没告诉过模型：随下一条消息带一次');
    const refused = all.at(-1).body.messages.at(-1).content[0];
    assert.equal(refused.is_error, true);
    assert.match(refused.content, /^basis 为空，没有执行/);
    assert.equal(await top8().locator('.mind-log').count(), 3);
    assert.equal(await top8().locator('.mind-thought').count(), 0);

    // 本机唤醒：池是空的、上次以来也没有变化，通知里就不带状态块；唤醒回合里同样可以调用工具
    await set8([['systemPrompt', 'MIND_WAKE'], ['proactive.enabled', true]]);
    await clearReqs();
    await p8.evaluate(async () => (await import('./js/proactive.js')).runWake({ manual: true }));
    all = await reqs();
    assert.equal(all.length, 2);
    assert.ok(names(all[0]).includes('thought_pool'));
    assert.equal(blocksIn(all[0]), 0, '唤醒请求不带历史里的状态块（这一次池是空的，通知里也没有）');
    let notice = texts(all[0].body.messages.at(-1)).at(-1);
    assert.ok(!notice.includes('<mind') && /其余工具（[^）]*thought_pool）与普通对话中相同/.test(notice));
    assert.match(all[1].body.messages.at(-1).content[0].content, /^已新增念头 \[t\w+\]。分享欲 0\.00 → 0\.40。$/);
    await waitVals(['0.00', '0.00', '0.00', '0.40', '0.00', '0.00']);
    assert.match(await top8().locator('.mind-log').first().innerText(), /· 新增 · 唤醒时\n想把夜里想到的事告诉她\n分享欲 0\.00 → 0\.40\n依据：唤醒通知里距上一条消息已经很久$/);

    // 唤醒服务：后台唤醒同样提供状态并执行；结果取回时在本机重放，重复取回不会重复生效
    await set8([['proactive.mode', 'server'], ['proactive.serverUrl', WORKER], ['proactive.serverToken', 'test-token']]);
    await clearReqs();
    const bg8 = await p8.evaluate(async () => {
      const pr = await import('./js/proactive.js');
      await pr.syncServer();
      const run = await pr.serverRun();
      return { ran: run.ran, error: run.error, pulled: await pr.pullOutbox(), again: await pr.pullOutbox() };
    });
    assert.deepEqual(bg8, { ran: true, error: '', pulled: 1, again: 0 });
    all = await reqs();
    assert.ok(names(all[0]).includes('thought_pool'), '后台唤醒也提供 thought_pool');
    assert.equal(blocksIn(all[0]), 1, '上传给唤醒服务的快照不带历史里的状态块：只有唤醒通知里此刻的那一份');
    notice = texts(all[0].body.messages.at(-1)).at(-1);
    assert.match(notice, /\n念头池（方括号内为 id）：\n- \[t\w+\] 分享欲 · 强度 0\.40 · 提及 1 次 · [^\n]+：想把夜里想到的事告诉她（依据：唤醒通知里距上一条消息已经很久）\n上次提供以来的变化：\n- [^\n]+ 新增 \[t\w+\]/);
    assert.match(all[1].body.messages.at(-1).content[0].content, /^已新增念头 \[t_[\w-]+_1\]。分享欲 0\.40 → 0\.64。$/);
    await waitVals(['0.00', '0.00', '0.00', '0.64', '0.00', '0.00']);
    assert.equal(await top8().locator('.mind-thought').count(), 2);
    assert.equal(await top8().locator('.mind-log').count(), 5);
    assert.deepEqual(await top8().locator('.mind-drive .mind-count').allTextContents(), ['0 条', '0 条', '0 条', '2 条', '0 条', '0 条']);

    // 透明度：唤醒通知的预览里能看到状态块；备份里有念头池
    while (await p8.locator('#stack > .page:not(.leave)').count()) { await top8().locator('.bar-btn[aria-label="返回"]').click(); await p8.waitForTimeout(280); }
    await p8.locator('.app-icon[data-app="settings"]').click();
    await top8().locator('.row-nav', { hasText: '提示词与上下文' }).click();
    await p8.waitForTimeout(260);
    await top8().getByText('查看定时唤醒时发送的通知与 tools').click();
    assert.match(await p8.locator('.dialog-pre').textContent(), /<mind time="[^"]+">\n六个维度此刻的数值（0–1）：好奇 0\.00 · 困惑 0\.00 · 不满 0\.00 · 分享欲 0\.64 · 想念 0\.00 · 想要 0\.00\n/);
    await p8.locator('.dialog .btn-primary').click();
    while (await p8.locator('#stack > .page:not(.leave)').count()) { await top8().locator('.bar-btn[aria-label="返回"]').click(); await p8.waitForTimeout(280); }
    assert.equal(await p8.evaluate(async () => (await (await import('./js/backup.js')).exportData()).kv.mind.thoughts.length), 2);

    // 关闭：不再提供工具、说明和状态块（已经保存在消息上的也不再发送）；念头留在本机
    await set8([['proactive.enabled', false], ['systemPrompt', '']]);
    await p8.locator('.app-icon[data-app="mind"]').click();
    await sw().click();
    await p8.waitForTimeout(150);
    await say('关掉以后');
    q = await lastReq();
    assert.ok(!names(q).includes('thought_pool') && !(q.body.system || '').includes('<mind>') && blocksIn(q) === 0);
    assert.equal(await top8().locator('.mind-thought').count(), 2);

    // 清空：用户自己的操作，先确认
    await top8().getByText('清空念头池').click();
    await p8.locator('.dialog .btn-danger').click();
    await top8().locator('.mind-none', { hasText: '念头池是空的' }).waitFor();
    await waitVals(['0.00', '0.00', '0.00', '0.00', '0.00', '0.00']);
    assert.equal(await top8().locator('.mind-log').count(), 0);
    assert.equal(await p8.evaluate(async () => (await (await import('./js/db.js')).db.get('kv', 'mind')) ?? null), null);
    assert.deepEqual(errs8, [], '「念头」页面不应有报错：\n' + errs8.join('\n'));
    await ctx8.close();
    ok('「念头」：默认关闭；模型新增 / 修改 / 了却，没有依据的不执行；之后的请求带上数值、念头与变化依据且不重复；本机与后台唤醒均可用；可查看、可关闭、可清空');
  }

  // ---- 念头整理：累计条数后另外调用一次模型整理念头池；增量读取、只认输入里的消息 id、允许没有变化；主模型能看到来源并回查原文 ----
  {
    const ctxA = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const pA = await ctxA.newPage();
    const errsA = [];
    pA.on('pageerror', (x) => errsA.push(String(x)));
    await pA.goto(APP);
    await pA.locator('.app-icon[data-app="mind"]').waitFor();
    const setA = (pairs) => pA.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    await setA([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false]]);
    const topA = () => pA.locator('#stack > .page:not(.leave)').last();
    const say = (text) => pA.evaluate(async (t) => {
      const e = await import('./js/engine.js');
      const conv = (await e.listConversations())[0] || await e.createConversation('');
      await e.addUserMessage(conv.id, { text: t });
      await e.runTurn(conv.id);
    }, text);
    const state = () => pA.evaluate(async () => (await import('./js/mind-agent.js')).mindAgentState());
    const waitRuns = async (n) => { for (let i = 0; i < 100 && (await state()).runs.length < n; i++) await pA.waitForTimeout(50); assert.equal((await state()).runs.length, n); };
    const isAgent = (q) => (q.body.system || '').includes('念头整理工具');
    const section = (text, tag) => (new RegExp(`<${tag}>\\n([\\s\\S]*?)\\n</${tag}>`).exec(text) || [])[1];
    await clearReqs();

    // 开启之前的消息不读：开启的那一刻记为起点
    await say('开启之前的一句');
    assert.equal((await state()).active, false);
    await setA([['mind.enabled', true], ['mind.agent', true], ['mind.agentEvery', 4], ['mind.agentModel', 'claude-haiku-5-5']]);
    for (let i = 0; i < 40 && !(await state()).active; i++) await pA.waitForTimeout(50);
    assert.ok((await state()).since > 0);
    await say('团子今天去看病了');
    assert.equal((await reqs()).filter(isAgent).length, 0, '只有 2 条新消息，不到 4 条');
    await say('医生说要再观察');
    await waitRuns(1);
    let agentQ = (await reqs()).filter(isAgent);
    assert.equal(agentQ.length, 1);
    let q = agentQ[0];
    assert.equal(q.body.model, 'claude-haiku-5-5', '使用单独设置的模型');
    assert.equal(q.body.output_config.format.type, 'json_schema');
    assert.ok(!q.body.tools && !q.body.cache_control);
    let input = q.body.messages[0].content;
    assert.match(input, /^维度：好奇、困惑、不满、分享欲、想念、想要。/);
    assert.match(section(input, 'context'), /^\[u\w+\] \[[^\]]+\] 用户：开启之前的一句\n\[a\w+\] \[[^\]]+\] 模型：/, '开启之前的消息只作为前文');
    // 每条消息以「[id] [时间] 用户 / 模型：」开头（消息里可以有换行）
    const heads = (text) => text.match(/^\[[ua]\w+\] \[[^\]]+\] (用户|模型)：[^\n]*/gm) || [];
    let convLines = heads(section(input, 'conversation'));
    assert.equal(convLines.length, 4);
    assert.match(convLines[0], /^\[u\w+\] \[\d{4}-\d\d-\d\d \d\d:\d\d 星期.\] 用户：团子今天去看病了$/);
    const firstId = convLines[0].slice(1, convLines[0].indexOf(']'));
    let run = (await state()).runs[0];
    assert.deepEqual([run.count, run.proposed, run.applied, run.skipped, run.model, run.error], [4, 2, 1, ['没有有效的原始消息 id'], 'claude-haiku-5-5', undefined]);
    const conv = await pA.evaluate(async () => (await (await import('./js/engine.js')).listConversations())[0]);
    assert.equal(conv.mindCursor, run.to);

    // 念头池里：由念头整理新增，依据里有原话，并关联原始消息 id
    const mind = await pA.evaluate(async () => (await import('./js/db.js')).db.get('kv', 'mind'));
    assert.equal(mind.thoughts.length, 1);
    assert.deepEqual([mind.thoughts[0].by, mind.thoughts[0].refs, mind.thoughts[0].drive, mind.log[0].where], ['agent', [firstId], 'curiosity', 'agent']);
    // 用量：单独记在「念头」
    const usage = await pA.evaluate(async () => (await (await import('./js/usage.js')).usageSummary()).all.kinds);
    assert.ok(usage.mind.tokens > 0 && usage.memory.tokens === 0);

    // 主模型：system 里有说明、提供 read_messages、状态块标出来源和原始消息 id；回查原文
    await clearReqs();
    await say('回查一下');
    let all = await reqs();
    assert.ok(!all.some(isAgent), '这一回合之后只有 2 条新消息');
    q = all[0];
    assert.ok(q.body.tools.some((t) => t.name === 'read_messages'));
    assert.match(q.body.system, /念头有两个来源：你通过 thought_pool 写入的，和念头整理写入的/);
    const block = q.body.messages.at(-1).content.map((b) => b.text || '').find((t) => t.startsWith('<mind'));
    assert.ok(block.includes(` · 由念头整理新增：想知道团子后来怎么样了（依据：用户说「团子今天去看病了」，之后说「医生说要再观察」，还不知道结果；原始消息：${firstId}）`));
    assert.match(block, /\n- [^\n]+ 念头整理新增 \[t\w+\]「想知道团子后来怎么样了」/);
    const looked = all[1].body.messages.at(-1).content[0];
    assert.ok(!looked.is_error);
    assert.match(looked.content, new RegExp(`^会话「[^」]*」（id: c\\w+）\\n\\[a\\w+\\] \\[[^\\]]+\\] 模型：[\\s\\S]+?\\n\\[${firstId}\\] \\[[^\\]]+\\] 用户：团子今天去看病了\\n\\[a\\w+\\] \\[[^\\]]+\\] 模型：[\\s\\S]+?\\n\\n没有找到这些消息（可能已被删除）：不存在的消息$`));

    // 增量：第二次只读上次之后的新消息（之前的只作为前文）；没有变化也推进游标并记下这一次
    await say('再聊一句');
    await waitRuns(2);
    agentQ = (await reqs()).filter(isAgent);
    assert.equal(agentQ.length, 1);
    input = agentQ[0].body.messages[0].content;
    convLines = heads(section(input, 'conversation'));
    assert.equal(convLines.length, 4);
    assert.match(convLines[0], /用户：回查一下$/);
    assert.ok(!section(input, 'conversation').includes('团子今天去看病了') && section(input, 'context').includes('团子今天去看病了'));
    assert.match(section(input, 'thought_pool'), / · 由念头整理新增于 [^：]+：想知道团子后来怎么样了（起因——依据：/);
    assert.match(section(input, 'pool_changes'), /念头整理新增 \[t\w+\]「想知道团子后来怎么样了」/);
    run = (await state()).runs[1];
    assert.deepEqual([run.count, run.proposed, run.applied, run.skipped], [4, 0, 0, []]);
    assert.equal((await pA.evaluate(async () => (await (await import('./js/engine.js')).listConversations())[0])).mindCursor, run.to);
    assert.equal((await pA.evaluate(async () => (await import('./js/db.js')).db.get('kv', 'mind'))).thoughts.length, 1);

    // 「念头」App：来源、原始消息 id；「念头整理」页面：运行记录、手动整理
    await pA.locator('.app-icon[data-app="mind"]').click();
    await topA().locator('.mind-thought').waitFor();
    assert.match(await topA().locator('.mind-thought').innerText(), /^想知道团子后来怎么样了\n依据：[^\n]+；原始消息：\w+\n好奇 · 强度 [\d.]+ · 提及 1 次 · 半衰期 6 小时 · 最近提及 [^\n]+ · 由念头整理新增$/);
    assert.match(await topA().locator('.mind-log').first().innerText(), /^\d\d:\d\d · 新增 · 念头整理\n想知道团子后来怎么样了\n好奇 0\.00 → 0\.40\n依据：[^\n]+；原始消息：\w+$/);
    await topA().locator('.row-nav', { hasText: '念头整理' }).locator('.row-value', { hasText: '已开启' }).waitFor();
    await topA().locator('.row-nav', { hasText: '念头整理' }).click();
    await pA.waitForTimeout(300);
    assert.equal(await topA().locator('.row', { hasText: '启用念头整理' }).locator('.switch').isChecked(), true);
    await topA().locator('.mind-run').nth(1).waitFor();
    assert.match(await topA().locator('.mind-run').first().innerText(), /读了 4 条 · claude-haiku-5-5\n提出 0 个变化，执行了 0 个（没有变化）$/);
    assert.match(await topA().locator('.mind-run').nth(1).innerText(), /\n提出 2 个变化，执行了 1 个；没有执行 1 个：没有有效的原始消息 id$/);
    await topA().getByText('现在整理一次（最近的会话）').click();
    await pA.locator('#toast.show', { hasText: '没有尚未整理的新消息' }).waitFor();
    await topA().getByText('查看上一次整理的输入与输出').click();
    assert.match(await pA.locator('.dialog-pre').textContent(), /^===== system =====\n你是一个念头整理工具[\s\S]+\n===== 输入 =====\n维度：[\s\S]+\n===== 输出 =====\n\{"ops":\[\]\}$/);
    await pA.locator('.dialog .btn-primary').click();
    if (SHOTS) await pA.screenshot({ path: path.join(OUT, '33-mind-agent.png') });

    // 主模型修改念头整理写入的念头：起因不变，另记最近一次修改的依据和调用时会话里最近一条用户消息的 id；状态块和念头整理的输入里两者都列出
    await clearReqs();
    await say('念头修改一下');
    const lastUser = () => pA.evaluate(async () => {
      const { db } = await import('./js/db.js');
      const c = (await (await import('./js/engine.js')).listConversations())[0];
      return (await db.convMessages(c.id)).filter((r) => r.role === 'user' && !r.toolResult).at(-1).id;
    });
    const userId = await lastUser();
    const pool = async () => (await pA.evaluate(async () => (await import('./js/db.js')).db.get('kv', 'mind'))).thoughts;
    let t = (await pool())[0];
    assert.deepEqual([t.text, t.basis, t.refs, t.lastBasis, t.lastRefs, t.lastWhere, t.by, t.hits],
      ['面试结果出来了吗', '用户说「团子今天去看病了」，之后说「医生说要再观察」，还不知道结果', [firstId], '用户说今天出结果', [userId], 'chat', 'agent', 2]);
    assert.deepEqual((await pA.evaluate(async () => (await import('./js/db.js')).db.get('kv', 'mind'))).log.at(-1).refs, [userId]);
    await clearReqs();
    await say('看看');
    await waitRuns(3);
    all = await reqs();
    const block2 = all.find((x) => !isAgent(x)).body.messages.at(-1).content.map((b) => b.text || '').find((x) => x.startsWith('<mind'));
    assert.ok(block2.includes(`：面试结果出来了吗（起因——依据：用户说「团子今天去看病了」，之后说「医生说要再观察」，还不知道结果；原始消息：${firstId}）（最近一次修改——依据：用户说今天出结果；原始消息：${userId}）`), block2);
    input = all.find(isAgent).body.messages[0].content;
    assert.match(section(input, 'thought_pool'), new RegExp(`（最近一次修改：[^）]+ 由模型——依据：用户说今天出结果；原始消息：${userId}）$`));
    await topA().locator('.bar-btn[aria-label="返回"]').click();
    await pA.waitForTimeout(300);
    assert.match(await topA().locator('.mind-thought').innerText(), new RegExp(`^面试结果出来了吗\\n起因 · 依据：[^\\n]+；原始消息：${firstId}\\n最近一次修改 · [^·]+ · 聊天中 · 依据：用户说今天出结果；原始消息：${userId}\\n分享欲 · [^\\n]+ · 提及 2 次 · [^\\n]+ · 由念头整理新增$`));

    // 念头整理返回时，目标念头在它读取之后已被主模型修改或了却：不执行，不覆盖新状态；没被改过的照常执行，同一批里自己先做的修改不算
    const guard = await pA.evaluate(async () => {
      const mm = await import('./js/mind.js');
      const { db } = await import('./js/db.js');
      const read = async () => (await db.get('kv', 'mind')).thoughts;
      const snap = async () => new Map((await read()).map((x) => [x.id, mm.mindSig(x)]));
      const id = (await read())[0].id;
      const op = (action, basis, refs) => ({ action, id, text: '', drive: '', basis, refs });
      const out = {};
      let seen = await snap();
      await mm.mindTool({ action: 'update', id, text: '主模型改过的内容', basis: '主模型后来又提到' }, {});
      out.stale = (await mm.mindAgentApply([{ ...op('update', '旧状态上的修改', ['x']), text: '整理的内容' }, op('settle', '旧状态上的了却', ['x'])], { seen })).map((r) => r.content);
      out.after = (await read()).map((x) => [x.text, x.lastBasis, x.lastWhere]);
      seen = await snap();
      out.fresh = (await mm.mindAgentApply([op('update', '整理：再次提到', ['y']), op('update', '整理：又一次', ['z'])], { seen })).map((r) => r.ok);
      out.mine = (await read()).map((x) => [x.lastBasis, x.lastRefs, x.lastWhere, x.hits]);
      out.unseen = (await mm.mindAgentApply([op('update', '整理', ['y'])], { seen: new Map() })).map((r) => r.content);
      seen = await snap();
      await mm.mindTool({ action: 'settle', id, basis: '主模型了却了' }, {});
      out.gone = (await mm.mindAgentApply([op('update', '整理', ['y'])], { seen })).map((r) => r.content);
      return out;
    });
    assert.deepEqual(guard.stale, ['念头整理读取之后，这条念头已被修改，没有覆盖', '念头整理读取之后，这条念头已被修改，没有覆盖']);
    assert.deepEqual(guard.after, [['主模型改过的内容', '主模型后来又提到', 'chat']]);
    assert.deepEqual(guard.fresh, [true, true]);
    assert.deepEqual(guard.mine, [['整理：又一次', ['z'], 'agent', 5]]);
    assert.deepEqual(guard.unseen, ['这条念头不在念头整理读取的念头池里']);
    assert.deepEqual(guard.gone, ['念头整理读取之后，这条念头已被了却或淡出']);
    await topA().locator('.row-nav', { hasText: '念头整理' }).click();
    await pA.waitForTimeout(300);

    // 关闭念头整理：不再提供 read_messages，system 里没有那段说明；之后不再整理
    await topA().locator('.row', { hasText: '启用念头整理' }).locator('.switch').click();
    await pA.waitForTimeout(150);
    await clearReqs();
    for (const t of ['一', '二']) await say('关掉以后 ' + t);
    all = await reqs();
    assert.ok(!all.some(isAgent) && !all.at(-1).body.tools.some((t) => t.name === 'read_messages') && !all.at(-1).body.system.includes('念头整理'));
    assert.equal((await state()).active, false);
    assert.deepEqual(errsA, [], '「念头整理」不应有报错：\n' + errsA.join('\n'));
    await ctxA.close();
    ok('「念头整理」：默认关闭；从开启时起累计条数触发、可单独设置模型；增量读取；只执行关联了输入里消息 id 的变化；允许没有变化；主模型看到来源并能回查原文；修改过的念头保留起因并列出最近一次修改的依据与消息 id；读取之后被主模型改过的念头不覆盖；用量单独入账');
  }

  // ---- 跨会话上下文：当前会话不足设置的条数时，用其他会话在它之前的最近消息补足 ----
  {
    const ctx9 = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, locale: 'zh-CN', timezoneId: 'Asia/Shanghai', serviceWorkers: 'block' });
    const p9 = await ctx9.newPage();
    const errs9 = [];
    p9.on('pageerror', (x) => errs9.push(String(x)));
    await p9.goto(APP);
    await p9.locator('.app-icon[data-app="settings"]').waitFor();
    const set9 = (pairs) => p9.evaluate(async (list) => { const { S } = await import('./js/settings.js'); for (const [k, v] of list) await S.set(k, v); }, pairs);
    await set9([['api.key', 'sk-ant-test'], ['api.baseUrl', MOCK], ['memory.auto', false], ['context.maxMessages', 20]]);
    const newConv = () => p9.evaluate(async () => (await (await import('./js/engine.js')).createConversation('')).id);
    const say9 = (id, text) => p9.evaluate(async ([cid, t]) => { const e = await import('./js/engine.js'); await e.addUserMessage(cid, { text: t }); await e.runTurn(cid); }, [id, text]);
    const dump9 = () => p9.evaluate(async () => (await (await import('./js/db.js')).db.all('messages')).map((r) => `${r.id}|${r.convId}|${r.ts}`).sort());
    const flat9 = (q) => q.body.messages.map((m) => m.role[0] + ':' + m.content.map((b) => (b.type === 'text' ? b.text.replace(/<meta [^>]*\/>/, '') : `[${b.type}]`)).join('|'));
    const top9 = () => p9.locator('#stack > .page:not(.leave)').last();
    assert.equal(await p9.evaluate(async () => (await import('./js/settings.js')).S.get('context.crossConv')), false, '默认关闭');

    // 会话甲：三轮，并做一次总结；然后开一个新会话乙
    const A = await newConv();
    for (const t of ['甲一', '甲二', '甲三']) await say9(A, t);
    await p9.evaluate(async (id) => (await import('./js/memory.js')).summarizeConversation(id), A);
    const B = await newConv();
    await clearReqs();
    await say9(B, '乙一');
    let q = await lastReq();
    assert.deepEqual(flat9(q), ['u:|乙一'], '关着：新会话只有自己的消息');
    assert.match(q.body.system, /\[会话「甲一」 · 截至 [^\]]+\]\n这是模拟的对话总结。/);
    assert.ok(!q.body.system.includes('<conversation> 标签'));
    const before = await dump9();

    // 打开开关（在设置页里）：会话乙不足 20 条，用会话甲的消息补足，排在前面，每段开头有标记
    await p9.locator('.app-icon[data-app="settings"]').click();
    await top9().locator('.row-nav', { hasText: '提示词与上下文' }).click();
    await p9.waitForTimeout(260);
    await top9().locator('.row', { hasText: '跨会话上下文' }).locator('.switch').click();
    await p9.waitForTimeout(150);
    assert.match(await top9().locator('.form').innerText(), /跨会话上下文：当前会话的消息不足上面的条数时，用其他会话在它开始之前的最近消息补足/);
    await say9(B, '乙二');
    q = await lastReq();
    assert.deepEqual(flat9(q), [
      `u:<conversation id="${A}" title="甲一"/>||甲一`, 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项',
      'u:|甲二', 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项',
      'u:|甲三', 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项',
      `u:<conversation id="${B}" title="乙一" current="true"/>||乙一`, 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项',
      'u:|乙二',
    ]);
    assert.match(q.body.system, /对话记录里的 <conversation> 由客户端添加：当前会话的消息不足设定条数时，用其他会话在此之前的最近消息补足。标签之后的消息属于标签所示的会话，带 current="true" 的是当前会话。/);
    // 摘要去重：会话甲的总结覆盖的消息已经原样带上，不再放进 system
    assert.ok(!q.body.system.includes('这是模拟的对话总结'), '被原文覆盖的总结不重复');
    assert.deepEqual(await dump9().then((d) => d.filter((x) => before.includes(x))), before, '原有的记录一条没动');
    assert.equal((await dump9()).filter((x) => x.includes(`|${B}|`)).length, 4, '没有把会话甲的消息复制进会话乙');

    // 缓存有效：下一轮的请求以上一轮的为前缀（借来的部分不动）
    const prev = q.body.messages;
    await say9(B, '乙三');
    q = await lastReq();
    assert.deepEqual(q.body.messages.slice(0, prev.length), prev);
    assert.equal(flat9(q).length, 11);

    // 会话甲之后又有了新消息：不影响会话乙的前缀（只借它开始之前的消息）
    await say9(A, '甲四');
    await say9(B, '乙四');
    q = await lastReq();
    assert.deepEqual(q.body.messages.slice(0, prev.length), prev);
    assert.ok(!JSON.stringify(q.body.messages).includes('甲四'));

    // 上下文裁剪：条数改小（缓存按重建处理）。会话乙自己已经够数，借来的不再带，标记也没有了；会话甲的总结回到 system
    await set9([['context.maxMessages', 6]]);
    await say9(B, '乙五');
    q = await lastReq();
    assert.deepEqual(flat9(q), ['u:|乙三', 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项', 'u:|乙四', 'a:你好，这是**模拟回复**。\n\n- 列表项 `code`\n- 第二项', 'u:|乙五']);
    assert.ok(q.body.system.includes('这是模拟的对话总结'));
    // 自己不够数时只借差的那几条：新会话丙 1 条 + 借 5 条（窗口从一条用户消息开始，所以开头的助手消息不带）
    const C = await newConv();
    await say9(C, '丙一');
    q = await lastReq();
    assert.deepEqual(flat9(q).map((x) => x.replace(/你好，这是[\s\S]*/, '回复')), [
      `u:<conversation id="${B}" title="乙一"/>||乙四`, 'a:回复', 'u:|乙五', 'a:回复', `u:<conversation id="${C}" title="丙一" current="true"/>||丙一`,
    ]);
    assert.ok(q.body.system.includes('这是模拟的对话总结'), '会话甲的消息没有借进来，它的总结照常提供');

    // 定时唤醒同样补足（本机；上传给唤醒服务的那一份也是）
    await clearReqs();
    await p9.evaluate(async () => (await import('./js/proactive.js')).runWake({ manual: true }));
    q = (await reqs())[0];
    assert.ok(flat9(q)[0].startsWith(`u:<conversation id="${B}" title="乙一"/>`) && flat9(q).some((x) => x.includes(`<conversation id="${C}" title="丙一" current="true"/>`)));
    const snap9 = await p9.evaluate(async (id) => (await (await import('./js/engine.js')).buildRequest(id, { wake: true, server: true, maxMessages: 8 })).body.messages, C); // 会话丙此时有 4 条记录：再借 4 条
    assert.match(JSON.stringify(snap9), new RegExp(`<conversation id=\\\\"${B}\\\\" title=\\\\"乙一\\\\"/>`));

    // 关掉开关：回到只有当前会话；条数为 0（全部）时不起作用
    await set9([['context.crossConv', false]]);
    await say9(C, '丙二');
    q = await lastReq();
    assert.ok(!JSON.stringify(q.body).includes('<conversation id=') && !q.body.system.includes('<conversation> 标签'), '关闭后没有标记，也没有那句说明');
    await set9([['context.crossConv', true], ['context.maxMessages', 0]]);
    await say9(C, '丙三');
    q = await lastReq();
    assert.ok(!JSON.stringify(q.body.messages).includes('<conversation id='));
    assert.deepEqual(errs9, [], '页面不应有报错：\n' + errs9.join('\n'));
    await ctx9.close();
    ok('跨会话上下文：默认关闭；不足时用其他会话之前的最近消息补足并加标记，不复制记录；缓存有效时前缀不动；被原文覆盖的总结不重复；够数后不再带；唤醒同样补足');
  }

  // ---- 旧版数据库（v1，没有搜索索引）升级后，已有消息可被搜到 ----
  const ctx3 = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const p3 = await ctx3.newPage();
  await p3.goto(APP + 'manifest.json');
  await p3.evaluate(() => new Promise((res, rej) => {
    const q = indexedDB.open('ivie', 1);
    q.onupgradeneeded = () => {
      const d = q.result;
      d.createObjectStore('kv');
      d.createObjectStore('conversations', { keyPath: 'id' });
      const m = d.createObjectStore('messages', { keyPath: 'id' });
      m.createIndex('conv', ['convId', 'ts']);
      m.createIndex('ts', 'ts');
      d.createObjectStore('memories', { keyPath: 'id' });
      d.createObjectStore('summaries', { keyPath: 'id' }).createIndex('conv', 'convId');
    };
    q.onsuccess = () => {
      const t = q.result.transaction(['conversations', 'messages'], 'readwrite');
      t.objectStore('conversations').put({ id: 'c_old', title: '旧会话', createdAt: 1, updatedAt: 1, lastMessageAt: 2000 });
      t.objectStore('messages').put({ id: 'u_old', convId: 'c_old', ts: 1000, role: 'user', content: [{ type: 'text', text: '升级前写下的句子' }] });
      t.objectStore('messages').put({ id: 't_old', convId: 'c_old', ts: 1500, role: 'user', toolResult: true, content: [{ type: 'tool_result', tool_use_id: 'x', content: '工具结果里的句子' }] });
      t.objectStore('messages').put({ id: 'a_old', convId: 'c_old', ts: 2000, role: 'assistant', content: [{ type: 'text', text: '升级前的回复' }] });
      t.oncomplete = () => { q.result.close(); res(); };
      t.onerror = () => rej(t.error);
    };
    q.onerror = () => rej(q.error);
  }));
  await p3.goto(APP);
  await p3.locator('.app-icon[data-app="chat"]').click();
  await p3.locator('.bar-btn[aria-label="搜索聊天记录"]').click();
  await p3.locator('.search-input').fill('升级前');
  await p3.locator('.hit').nth(1).waitFor();
  assert.equal(await p3.locator('.hit').count(), 2);
  await p3.locator('.search-input').fill('工具结果');
  await p3.locator('.empty', { hasText: '没有找到相关记录' }).waitFor();
  await ctx3.close();
  ok('数据库从 v1 升级：自动建立搜索索引，原有消息不变');

  // ---- PWA：Service Worker 安装成功，断网后外壳仍可打开 ----
  const ctx2 = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const p2 = await ctx2.newPage();
  await p2.goto(APP);
  await p2.evaluate(() => navigator.serviceWorker.ready.then(() => new Promise((r) => setTimeout(r, 600))));
  const manifest = await (await fetch(APP + 'manifest.json')).json();
  assert.equal(manifest.display, 'standalone');
  for (const ic of manifest.icons) assert.equal((await fetch(APP + ic.src)).status, 200);
  await ctx2.setOffline(true);
  await p2.reload();
  await p2.locator('.app-icon[data-app="chat"]').waitFor();
  await p2.locator('.app-icon[data-app="settings"]').click();
  await p2.locator('.row-nav', { hasText: '外观' }).waitFor();
  await ctx2.close();
  ok('PWA：manifest 与图标可用，Service Worker 离线可打开');

  await browser.close();
  for (const s of servers) s.close();
  console.log(`\ne2e: ${step} 项全部通过`);
  process.exit(0);
})().catch((e) => {
  console.error('\n✗ e2e 失败：', e);
  process.exit(1);
});
