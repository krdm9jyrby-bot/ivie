// 「设置」App。
import { h, makePage, pushPage, toast, confirmBox, promptBox, viewText, actionSheet, readImage, pickFile, shortTime } from '../ui.js';
import { registerApp } from '../apps.js';
import { on } from '../bus.js';
import { db } from '../db.js';
import { S, secureUrl, DEFAULT_EXTRACT_PROMPT, DEFAULT_SUMMARY_PROMPT } from '../settings.js';
import { group, hint, row, textField, numberField, selectField, toggleField, areaField, colorField, button, navRow } from '../form.js';
import { listModels, describeError } from '../anthropic.js';
import { buildSystem, buildMessages, systemText, tzName, lastMessageTs } from '../context.js';
import { chatToolDefs, wakeToolDefs } from '../tools.js';
import { wakeNotice } from '../wake-core.js';
import { buildRequest, listConversations, lastRequest } from '../engine.js';
import { listMemories } from '../memory.js';
import { openMemories, openSummaries } from '../pages-memory.js';
import { openStickers } from '../pages-stickers.js';
import { notionStatus, notionSetRoot, notionSetAllowDelete, notionTool, notionReadPages, notionReadClear } from '../notion.js';
import { speak, browserVoices } from '../tts.js';
import { mindForWake } from '../mind.js';
import { contextBreakdown, contextReport } from '../tokens.js';
import { getWake, clearWake, wakeTrail } from '../wake-state.js';
import { BUILD } from '../version.js';
import { checkUpdate, applyUpdate } from '../update.js';
import { runWake, enableNotifications, subscribePush, unsubscribePush, serverHealth, serverTestPush, serverWipe, serverRun, syncServer, pullOutbox } from '../proactive.js';
import { applyAppearance } from '../appearance.js';
import { downloadBackup, importData, wipeAll, wipeLegacy, storageEstimate } from '../backup.js';

export const VERSION = '1.0.0';
const KNOWN_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];

const guard = (fn, okMsg) => async (...a) => {
  try { const r = await fn(...a); if (okMsg) toast(typeof okMsg === 'function' ? okMsg(r) : okMsg); return r; } catch (e) { toast(describeError(e), 4500); return null; }
};

// 每个子页面是一个返回节点数组的渲染函数；rerender() 可在选项变化后重绘
function subPage(title, render, { onClose } = {}) {
  const p = makePage({ title });
  const rerender = async () => { p.body.replaceChildren(h('div', { class: 'form' }, await render(rerender))); };
  rerender();
  pushPage(p.el, { onClose });
  return p;
}

// ---------- API ----------

function pageApi() {
  subPage('API', (rerender) => {
    const cached = (S.get('api.models') || []).map((m) => m.id);
    const cur = S.get('api.model');
    const ids = [...new Set([...KNOWN_MODELS, ...cached, cur].filter(Boolean))];
    const names = new Map((S.get('api.models') || []).map((m) => [m.id, m.display_name]));
    return [
      group('Anthropic API',
        textField('api.key', { label: 'API Key', type: 'password', placeholder: 'sk-ant-…' }),
        textField('api.baseUrl', { label: 'API 地址', placeholder: 'https://api.anthropic.com', check: (v) => secureUrl(v, 'API 地址') })),
      hint('Key 只保存在本机浏览器中，请求由浏览器直接发往上面的地址，不经过任何中转。地址只接受 https://，避免 Key 在网络上明文传输。'),
      group('模型',
        selectField('api.model', { label: '模型', options: ids.map((id) => [id, names.get(id) ? `${names.get(id)}（${id}）` : id]) }),
        button('手动输入模型 ID', async () => {
          const v = await promptBox({ title: '模型 ID', value: cur });
          if (v && v.trim()) { await S.set('api.model', v.trim()); rerender(); }
        }),
        button('测试连接并刷新模型列表', guard(async () => {
          const list = await listModels();
          await S.set('api.models', list);
          rerender();
          return list;
        }, (l) => `连接正常，共 ${l.length} 个模型`), { primary: true })),
      group('生成参数',
        numberField('api.maxTokens', { label: '最大输出 tokens', min: 256, max: 128000, step: 1000 }),
        selectField('api.effort', { label: 'Effort', options: [['', '模型默认'], ['low', 'low'], ['medium', 'medium'], ['high', 'high'], ['xhigh', 'xhigh'], ['max', 'max']] }),
        selectField('api.thinking', { label: '思考', options: [['default', '模型默认'], ['adaptive', '自适应'], ['summarized', '自适应并显示摘要']] })),
      hint('这些参数原样传给 API。较旧的模型可能不支持 Effort 或自适应思考，遇到 400 错误时请改回「模型默认」。'),
      group('提示缓存',
        selectField('api.cacheTtl', { label: '聊天的缓存时长', options: [['5m', '5 分钟'], ['1h', '1 小时']] })),
      hint('对话的前面部分会被缓存，下一次请求读取缓存比重新发送便宜得多。5 分钟：写入缓存的价格是输入价的 1.25 倍，超过 5 分钟没有新请求就要整段重写。1 小时：写入价是 2 倍，一小时内都能读取。经常隔几分钟到一小时才回一条时，1 小时更省；连着聊，或者每次都隔一小时以上时，5 分钟更省。只影响普通聊天，定时唤醒始终使用 5 分钟。切换后的第一条消息可能会整段重写一次。'),
      group('可选能力',
        toggleField('api.fallback', { label: '被拒绝时自动回退' }),
        toggleField('api.webSearch', { label: '联网搜索' })),
      hint('自动回退：部分新模型的安全分类器可能拒绝请求，开启后由 Anthropic 服务端改用备用模型重试（beta 功能，仅对支持的模型生效）。联网搜索：Anthropic 的服务端工具，按次另行计费。'),
    ];
  });
}

// ---------- 提示词与上下文 ----------

function pagePrompt() {
  subPage('提示词与上下文', () => [
    group('System Prompt', areaField('systemPrompt', { label: '自定义 System Prompt', rows: 8, placeholder: '默认留空' })),
    hint('留空时不发送任何自定义提示词。客户端不会附加人设、格式要求或行为指令。'),
    group('客户端提供的客观信息',
      toggleField('context.time', { label: '时间感知' }),
      toggleField('context.memory', { label: '长期记忆' }),
      toggleField('context.summaries', { label: '对话总结与会话列表' }),
      toggleField('context.historyTools', { label: '历史检索工具' }),
      toggleField('context.stickers', { label: '表情包' }),
      toggleField('context.notionRead', { label: '读过的 Notion 页面' }),
      numberField('context.notionReadChars', { label: '读过的页面合计上限（字符）', min: 1000, max: 200000, step: 1000 }),
      numberField('context.maxMessages', { label: '携带最近消息条数', min: 0, max: 2000, step: 10 }),
      toggleField('context.crossConv', { label: '跨会话上下文' })),
    hint('时间感知：告知时区，并在每条用户消息前标注真实发送时间和距上一条消息的间隔。长期记忆：把记忆条目放进 system，并提供 save_memory 工具。历史检索工具：search_history / read_history，让模型可以查阅其他会话的原始记录。表情包：把表情包库的名称清单放进 system，并提供 send_sticker / view_sticker 工具；库为空时不提供。「携带最近消息条数」为 0 表示每次发送完整历史；本地记录始终完整保存。 读过的 Notion 页面：模型用 notion_read 读过、或自己新建的页面，会在本机保存一份原文，放在 system 的最后，在之后的对话、新会话和定时唤醒里提供，并标明是什么时候的内容；是否重新读取由模型决定。合计超过上限时，最久没读的整页只留标题。需要已开启 Notion 工具。 携带最近消息条数：历史的开头一变，提示缓存就要整段重写，所以窗口跟着缓存走——缓存还有效时（距上一次请求不到缓存时长）只增不移；缓存过期后的第一条消息本来就要重写，这时才裁剪回这个数；一直连着聊，最多累积到它的 2 倍再裁剪。实际携带的是这个数到它的 2 倍之间，只多不少；0 表示全部携带。每个会话各自计算。定时唤醒仍按条数截取。跨会话上下文：当前会话的消息不足上面的条数时，用其他会话在它开始之前的最近消息补足，排在当前会话的消息前面，每一段开头有一个 <conversation> 标记说明来自哪个会话。只是发送时带上，不复制、不移动任何记录；当前会话自己够数之后不再带。其他会话的总结如果覆盖的消息已经原样带上，就不再重复放进 system。条数为 0 时不起作用。定时唤醒同样补足（使用唤醒服务时，这些消息也在上传的上下文里）。'),
    group('透明度',
      button('查看当前会注入的 system 与 tools', async () => {
        const convs = await listConversations();
        const system = convs.length ? systemText((await buildRequest(convs[0].id)).body.system) : await buildSystem(null, { hasTools: chatToolDefs().length > 0 });
        viewText('当前注入内容', '===== system =====\n' + (system || '（空）') + '\n\n===== tools =====\n' + JSON.stringify(chatToolDefs(), null, 2));
      }),
      button('查看定时唤醒时发送的通知与 tools', async () => {
        const c = S.all.proactive;
        const names = (server) => wakeToolDefs({ server }).map((t) => t.name);
        const notice = wakeNotice({
          now: Date.now(), tz: tzName(), lastMessageAt: await lastMessageTs(), job: (await getWake()) || { by: 'default' },
          defaultMinutes: c.enabled ? c.defaultMinutes : 0, tools: names(c.mode === 'server'),
          mind: await mindForWake(Date.now(), 0), // 念头池开启时的状态块（示例里列出最近一天的变化）
        });
        viewText('定时唤醒', [
          '===== 通知（唤醒时附在历史消息之后，按当前状态生成的示例） =====', notice, '',
          '===== 本机唤醒时提供的 tools =====', names(false).join('、'), '',
          '===== 唤醒服务在后台唤醒时提供的 tools =====', names(true).join('、'), '',
          '唤醒回合里的 send_message 定义见下（普通对话里提供时用的是另一段描述，见上一个按钮），其余工具的定义与普通对话相同。唤醒回合的 system 与普通对话相同（上传给唤醒服务的那一份不含 view_sticker 的说明和其他会话的列表）；历史里的工具调用及其结果不回传。',
          '', '===== send_message =====', JSON.stringify(wakeToolDefs()[0], null, 2),
        ].join('\n'));
      }),
      button('查看上下文的 token 明细（估算）', async () => {
        // 最近的会话目前的上下文（system、工具定义与第一个按钮相同），按类别估算；并与最近一次请求的实际用量对照
        const convs = await listConversations();
        if (!convs.length) { toast('还没有会话'); return; }
        const { body, records, window, marks } = await buildRequest(convs[0].id);
        // buildRequest 给出的 messages 以用户消息结尾（最后一条回复之后还没有新消息时，这条回复不在里面）；
        // 这里要看的是下一次请求会带上的全部历史，所以按同样的窗口和规则重新取一遍，把它也算进去
        const messages = buildMessages(records, { fromTs: window.from, mindFrom: window.mindFrom, marks, stripTools: !(body.tools || []).length, stripFallback: !body.fallbacks });
        const rec = records.filter((r) => r.role === 'assistant' && r.usage && r.ctxEst > 0).at(-1);
        viewText('上下文 token 明细', contextReport(contextBreakdown({ ...body, messages }), {
          title: convs[0].title, last: rec ? { ts: rec.ts, est: rec.ctxEst, usage: rec.usage, images: rec.ctxImages || 0 } : null,
        }));
      }),
      button('查看上一次实际发送的请求', () => {
        if (!lastRequest) { toast('本次启动后还没有发送过请求'); return; }
        const copy = JSON.parse(JSON.stringify(lastRequest, (k, v) => (k === 'data' && typeof v === 'string' && v.length > 200 ? `[base64 ${v.length} 字符]` : v)));
        viewText('上一次请求', JSON.stringify(copy, null, 2));
      })),
  ]);
}

// ---------- 聊天 ----------

function pageChat() {
  subPage('聊天', () => [
    group('我发出的消息',
      selectField('chat.replyDelay', { label: '回复等待时间', options: [['0', '不等待'], ['5', '5 秒'], ['10', '10 秒'], ['15', '15 秒']] })),
    hint('发出消息后先等这么久再请求回复，期间可以接着发，几条消息会一起交给模型。等待时在输入框里打字、或又发出一条，就重新计时；切到后台或离开聊天室时立即请求。「不等待」：每发一条就立即请求回复。模型生成回复期间不能发送。'),
    group('模型发出的消息',
      toggleField('chat.multiMessage', { label: '分多条发送' })),
    hint('开启后，普通聊天里也向模型提供 send_message 工具：模型每调用一次就是一条独立的消息，一次回复可以有多条，条数和断句由模型自己决定；普通文本照常显示，客户端不会自动拆分。一次回复里只发了消息或表情时，不会为了返回「已发送」再调用一次模型。这些消息保存为普通的文字消息，之后发给模型的历史里也是普通文本。关闭后与原来相同：不提供这个工具，发表情之后仍会再调用一次模型。工具的完整定义见「提示词与上下文 → 透明度」。定时唤醒不受这个开关影响。'),
  ]);
}

// ---------- 记忆 ----------

function pageMemory() {
  subPage('记忆', async (rerender) => {
    const count = (await listMemories()).length;
    return [
      group('内容',
        navRow('长期记忆', openMemories, `${count} 条`),
        navRow('对话总结', () => openSummaries(''))),
      hint('记忆与总结都是附加数据，可以随时查看、编辑、删除；原始聊天记录不会被改写。'),
      group('自动提取',
        toggleField('memory.auto', { label: '自动提取长期记忆' }),
        numberField('memory.every', { label: '每累计多少条消息提取一次', min: 2, max: 200 }),
        textField('memory.model', { label: '提取 / 总结使用的模型', placeholder: '与聊天模型相同' })),
      hint('自动提取会在后台额外调用一次 API。也可以在聊天菜单里手动提取或总结。'),
      group('工具提示词',
        areaField('memory.extractPrompt', { label: '记忆提取', rows: 6 }),
        areaField('memory.summaryPrompt', { label: '对话总结', rows: 5 }),
        button('恢复默认提示词', async () => {
          await S.set('memory.extractPrompt', DEFAULT_EXTRACT_PROMPT);
          await S.set('memory.summaryPrompt', DEFAULT_SUMMARY_PROMPT);
          rerender();
        })),
      hint('这两段提示词只用于记忆提取和总结这两个独立的工具调用，不会进入聊天上下文。'),
    ];
  });
}

// ---------- 主动消息 ----------

function pageProactive() {
  let redraw = () => {};
  const off = on('wake-changed', () => redraw());
  subPage('主动消息', async (rerender) => {
    redraw = rerender;
    const c = S.all.proactive;
    const wake = await getWake();
    const perm = typeof Notification === 'undefined' ? '不支持' : { granted: '已允许', denied: '已拒绝', default: '未请求' }[Notification.permission];
    const nodes = [
      group('定时唤醒',
        toggleField('proactive.enabled', { label: '启用', onChange: rerender })),
      hint('启用后，模型获得 schedule_wake 工具，可以自己预约下一次被唤醒的时间。被唤醒时由模型决定是否向你发消息、发什么，也可以什么都不发；它在平时能用的工具（记忆、表情、Notion 等，取决于各自的开关）此时同样可用。客户端不使用任何预生成的消息或话术。每次唤醒的完整记录（没有发给你的文本、按顺序的工具调用及其参数和结果）保存在聊天里的那条唤醒事件上，点开即可查看；模型可以用 read_wake_log 工具查询这些记录，它们不会自动进入上下文。'),
    ];
    if (!c.enabled) return nodes;
    nodes.push(
      group('当前状态',
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, '下一次唤醒'),
          h('span', { class: 'row-value' }, wake ? `${shortTime(wake.dueAt)} · ${wake.by === 'model' ? '模型预约' : '默认间隔'}` : '无')),
        wake && wake.note ? h('div', { class: 'row' }, h('span', { class: 'row-label' }, '备注'), h('span', { class: 'row-value' }, wake.note)) : null,
        wake ? button('取消这次预约', async () => { await clearWake('用户在设置里取消'); }) : null,
        button('立即唤醒一次', guard(async () => {
          toast('正在唤醒…', 60000);
          if (c.mode === 'server' && c.serverUrl) {
            const r = await serverRun(); // 当前的上下文随请求一起送到服务端
            await pullOutbox();
            if (r.error) throw new Error(r.error);
            return { texts: new Array(r.sent || 0).fill('') };
          }
          const r = await runWake({ manual: true });
          if (!r) throw new Error('正在进行另一次对话或唤醒，请稍后再试');
          return r;
        }, (r) => (r.texts.length ? '模型发送了消息' : '模型选择不发送消息')))),
      group('规则',
        numberField('proactive.defaultMinutes', { label: '默认唤醒间隔（分钟）', min: 0, max: 43200 }),
        toggleField('proactive.keepOnChat', { label: '聊天不推迟默认唤醒' }),
        numberField('proactive.minMinutes', { label: '最短间隔（分钟）', min: 1, max: 1440 }),
        numberField('proactive.dailyCap', { label: '每日唤醒上限', min: 0, max: 200 }),
        textField('proactive.quietStart', { label: '免打扰开始', type: 'time' }),
        textField('proactive.quietEnd', { label: '免打扰结束', type: 'time' })),
      hint('默认唤醒间隔：模型没有预约时，隔多久唤醒一次；0 表示只按模型自己的预约。修改后立即生效：上面的「下一次唤醒」会马上按新的间隔排上（改成 0 则撤掉）。聊天不推迟默认唤醒：关闭时（默认），每一轮聊天结束后都从这时起重新计时，所以间隔指的是「最后一次交流之后多久」，一直在聊就一直往后推。开启后，已经排好的唤醒时间不因聊天而改变，上一次唤醒执行完之后才按间隔排下一次；聊天时如果当前没有任何预约，仍会排上一条。模型自己预约的唤醒在两种情况下都不受聊天影响；模型重新预约或取消、你在这里取消、免打扰和每日上限的顺延照旧。每次唤醒至少消耗一次 API 调用；模型使用工具时会多几次，一次唤醒最多 6 次。每日唤醒上限为 0 表示不限，达到上限后预约顺延到第二天。免打扰时段内不会唤醒，到点的预约顺延到时段结束。'),
      group('通知',
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, '通知权限'), h('span', { class: 'row-value' }, perm)),
        button('请求通知权限', guard(async () => { await enableNotifications(); rerender(); }, '已允许通知')),
        toggleField('proactive.notifyPreview', { label: '通知中显示消息内容' })),
      hint('iPhone 上需要先把本应用「添加到主屏幕」，并从主屏幕图标打开，才能请求通知权限。'),
      group('运行方式',
        selectField('proactive.mode', { label: '模式', options: [['local', '仅本机（App 打开时）'], ['server', '唤醒服务（后台也可用）']], onChange: rerender })),
      hint(c.mode === 'local'
        ? '仅本机：定时器运行在 App 内，只有 App 处于打开状态时才会触发；被系统挂起或关闭期间到点的预约，会在下次打开时补触发。无需任何服务端。'
        : '唤醒服务：部署仓库中 server/ 目录下的单文件 Cloudflare Worker（见 server/README.md）。到点后由它调用 API 并通过系统推送通知你。'),
    );
    if (c.mode === 'server') {
      nodes.push(
        group('唤醒服务',
          textField('proactive.serverUrl', { label: '服务地址', placeholder: 'https://xxx.workers.dev', stacked: true, check: (v) => secureUrl(v, '唤醒服务地址') }),
          textField('proactive.serverToken', { label: '访问口令（AUTH_TOKEN）', type: 'password', stacked: true }),
          numberField('proactive.serverMessages', { label: '上传最近消息条数', min: 0, max: 200 }),
          button('检查服务状态', guard(async () => {
            const s = await serverHealth();
            const local = await getWake();
            const trail = (await wakeTrail()).slice(-10).reverse();
            const t = (ts) => shortTime(ts);
            viewText('唤醒服务状态', [
              '连接：正常',
              `版本：本机 ${BUILD}；唤醒服务 ${s.build || '较旧（没有版本号）'}`,
              `本机的下一次唤醒：${local ? `${new Date(local.dueAt).toLocaleString()}（${local.by === 'model' ? '模型预约' : '默认间隔'}）` : '无'}`,
              `Worker 中的 ANTHROPIC_API_KEY：${s.hasApiKey ? '已配置' : '未配置'}`,
              `推送订阅：${s.hasSubscription ? '已上传' : '无'}`,
              `服务端预约：${s.job ? `${new Date(s.job.dueAt).toLocaleString()}（${s.job.by === 'model' ? '模型预约' : '默认间隔'}）` : '无'}`,
              s.config ? `服务端收到的默认唤醒间隔：${s.config.defaultMinutes} 分钟；每日上限：${s.config.dailyCap || '不限'}；免打扰：${s.config.quiet ? '已设置' : '未设置'}` : '服务端还没有收到过上下文（没有同步成功过）',
              s.syncedAt ? `服务端最后一次收到同步：${new Date(s.syncedAt).toLocaleString()}` : '',
              trail.length ? '\n本机预约的最近变动（最近的在前）：\n' + trail.map((x) => `${t(x.at)} ${x.action === 'set' ? `排上（${x.by === 'model' ? '模型预约' : '默认间隔'}，${t(x.dueAt)}）` : '清除'} · ${x.why || '未注明'}`).join('\n') : '',
              s.last ? `最近一次定时处理：${new Date(s.last.at).toLocaleString()} · ${{ ran: '已执行', retry: '失败，稍后重试', error: '失败', quiet: '免打扰，已顺延', daily_cap: '达到每日上限，已顺延' }[s.last.result] || s.last.result}` : '',
              `待取回的结果：${s.pending} 条`,
              `今日已唤醒：${s.wakesToday} 次`,
            ].filter(Boolean).join('\n'));
          })),
          button('订阅系统推送', guard(subscribePush, '已订阅推送'), { primary: true }),
          button('发送测试通知', guard(serverTestPush, '已发送，请留意通知')),
          button('立即同步', guard(async () => { await syncServer(); await pullOutbox(); }, '已同步')),
          button('取消订阅并清除服务端数据', async () => {
            if (!(await confirmBox('清除唤醒服务上保存的上下文快照、预约和推送订阅？', { danger: true, okText: '清除' }))) return;
            await guard(async () => { await unsubscribePush(); await serverWipe(); }, '已清除')();
          }, { danger: true })),
        hint('上传范围：最近若干条消息的文本（图片替换为占位符，工具调用及其结果不上传）、system 内容（含长期记忆、总结和表情包的名称清单）、模型参数与工具定义、时区、预约时间和推送订阅。后台唤醒时模型可以使用 Notion、保存记忆和发表情：记忆暂存在服务端，下次打开 App 时写入本机；聊天记录检索和查看表情图片只在本机可用。每次后台唤醒的完整记录也加密保存在唤醒服务里（最近 20 次以内），供 App 取回和模型在后台查询。API Key 不会上传——它只作为 Secret 保存在你自己的 Worker 里。服务端数据使用访问口令派生的密钥加密后存入 KV。'),
      );
    }
    return nodes;
  }, { onClose: off });
}

// ---------- Notion ----------

function pageNotion() {
  subPage('Notion', async (rerender) => {
    const on = S.get('notion.enabled');
    const read = await notionReadPages();
    const check = guard(async () => {
      const s = await notionStatus();
      if (!s.configured) throw new Error('唤醒服务里还没有配置 NOTION_TOKEN');
      if (s.error) throw new Error(s.error);
      if (!s.root && (s.roots || []).length > 1) {
        // 集成能访问多个顶层页面或数据库：让用户选定范围
        actionSheet(s.roots.map((r) => ({ label: `${r.icon || ''} ${r.title}`.trim(), onClick: guard(async () => { await notionSetRoot(r.id); toast('已选定范围'); }) })), { title: '选择随笔所在的页面或数据库' });
        return null;
      }
      if (!s.root) throw new Error('这个集成还没有被授权访问任何页面');
      // 模型的删除权限保存在唤醒服务里，本机的开关以它为准
      if (typeof s.allowDelete === 'boolean' && s.allowDelete !== !!S.get('notion.allowDelete')) { await S.set('notion.allowDelete', s.allowDelete); rerender(); }
      const list = await notionTool('notion_list', { limit: 50 }, { raw: true });
      viewText('Notion 连接', [
        '连接：正常',
        `范围：${s.root.icon || ''} ${s.root.title}（${s.root.kind === 'data_source' ? '数据库' : '页面'}）`.replace('  ', ' '),
        list.is_error ? `读取失败：${list.content}` : `其中的页面：${(list.pages || []).length} 篇`,
        (s.roots || []).length > 1 ? `集成一共能访问 ${s.roots.length} 个顶层页面或数据库，ivie 只使用上面选定的这一个。` : '',
      ].filter(Boolean).join('\n'));
      return s;
    });
    return [
      group('唤醒服务',
        textField('proactive.serverUrl', { label: '服务地址', placeholder: 'https://xxx.workers.dev', stacked: true, check: (v) => secureUrl(v, '唤醒服务地址') }),
        textField('proactive.serverToken', { label: '访问口令（AUTH_TOKEN）', type: 'password', stacked: true }),
        button('检查 Notion 连接', check, { primary: true })),
      hint('Notion 的密钥只保存在你自己的唤醒服务（Worker）里，ivie 通过它访问 Notion，本机不保存密钥，也不缓存页面内容。这里的地址和口令与「主动消息 → 唤醒服务」是同一组。'),
      group('模型的工具',
        toggleField('notion.enabled', { label: '向模型提供 Notion 工具', onChange: rerender }),
        on ? row('允许模型把页面移入回收站', h('input', {
          type: 'checkbox', class: 'switch', checked: !!S.get('notion.allowDelete'),
          // 这项权限由唤醒服务保存并执行：先改服务端，成功了才改本机的开关
          onChange: async (e) => {
            const el = e.target;
            const want = el.checked;
            try { await notionSetAllowDelete(want); await S.set('notion.allowDelete', want); } catch (err) { el.checked = !want; toast(describeError(err), 4500); }
          },
        })) : null),
      hint('开启后，模型可以自己列出、按标题搜索、阅读、新建、追加和修改随笔库里的页面。内容按原样读写：客户端不总结、不改写。没读过的随笔不会自动进入上下文；模型读过的页面是否保存并在之后提供，由「提示词与上下文 → 读过的 Notion 页面」决定。所有操作都限制在选定的范围之内。删除默认关闭；开启后也只是移入 Notion 的回收站，可以恢复。这项权限保存在唤醒服务里并由它执行，所以修改时需要能连上它。'),
      hint('主屏幕上的 Notion App 是你自己浏览和编辑这些页面的入口，使用同一个范围；上面两个开关只管模型，不影响它。'),
      group('模型读过的页面',
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, '本机保存的副本'),
          h('span', { class: 'row-value' }, read.length ? `${read.filter((p) => !p.dropped).length} 页，共 ${read.reduce((n, p) => n + (p.text || '').length, 0)} 字符` + (read.some((p) => p.dropped) ? `；另有 ${read.filter((p) => p.dropped).length} 页只留标题` : '') : '无')),
        read.length ? button('查看', () => viewText('模型读过的页面', read.map((p) => `${p.title}\n${p.dropped ? '（超出上限，只留标题）' : `${new Date(p.at).toLocaleString()} 的内容，${p.text.length} / ${p.total} 字符`}`).join('\n\n'))) : null,
        read.length ? button('清空这些副本', async () => {
          if (!(await confirmBox('清空本机保存的「模型读过的页面」？\nNotion 里的页面不受影响；模型之后需要时会重新读取。', { okText: '清空', danger: true }))) return;
          await notionReadClear();
          rerender();
        }, { danger: true }) : null),
      hint('这些副本随 system 发给模型；使用唤醒服务时也会加密保存在你的唤醒服务里，后台唤醒时读到或写入的页面由它直接记下，下次后台唤醒就能用到，不需要等你打开 App。你在 Notion App 里打开或编辑这些页面时，副本会更新成当时的内容；在 Notion 里直接修改的，要等模型或你在这里再次读取。副本不进入备份。'),
    ];
  });
}

// ---------- 语音 ----------

function pageTts() {
  subPage('语音', (rerender) => {
    const provider = S.get('tts.provider');
    const nodes = [
      group('语音合成（TTS）',
        selectField('tts.provider', {
          label: '语音服务', onChange: rerender,
          options: [['off', '关闭'], ['browser', '系统语音（免费，本机合成）'], ['openai', 'OpenAI 兼容接口'], ['elevenlabs', 'ElevenLabs'], ['minimax', 'MiniMax']],
        })),
    ];
    if (provider === 'off') {
      nodes.push(hint('开启后，可以在消息的操作菜单里朗读任意一条回复。TTS 只负责把文字读出来，不会改变模型的回复内容或格式。'));
      return nodes;
    }
    nodes.push(group('播放',
      toggleField('tts.autoPlay', { label: '回复完成后自动朗读' }),
      numberField('tts.rate', { label: '语速', min: 0.5, max: 2, step: 0.1 })));
    if (provider === 'browser') {
      const voices = browserVoices();
      nodes.push(group('音色',
        selectField('tts.browserVoice', { label: '系统音色', options: [['', '系统默认'], ...voices.map((v) => [v.voiceURI, `${v.name}（${v.lang}）`])] }),
        button('重新读取音色列表', rerender)));
    } else if (provider === 'openai') {
      nodes.push(group('OpenAI 兼容接口',
        textField('tts.openai.baseUrl', { label: '接口地址', stacked: true, placeholder: 'https://api.openai.com/v1', check: (v) => secureUrl(v, '语音接口地址') }),
        textField('tts.openai.key', { label: 'API Key', type: 'password' }),
        textField('tts.openai.model', { label: '模型' }),
        textField('tts.openai.voice', { label: '音色' })),
      hint('请求发往「接口地址」/audio/speech。也可填写自建的兼容服务。'));
    } else if (provider === 'elevenlabs') {
      nodes.push(group('ElevenLabs',
        textField('tts.elevenlabs.key', { label: 'API Key', type: 'password' }),
        textField('tts.elevenlabs.voiceId', { label: 'Voice ID' }),
        textField('tts.elevenlabs.model', { label: '模型' })));
    } else if (provider === 'minimax') {
      nodes.push(group('MiniMax',
        textField('tts.minimax.baseUrl', { label: '接口地址', stacked: true, check: (v) => secureUrl(v, '语音接口地址') }),
        textField('tts.minimax.key', { label: 'API Key', type: 'password' }),
        textField('tts.minimax.groupId', { label: 'Group ID' }),
        textField('tts.minimax.model', { label: '模型' }),
        textField('tts.minimax.voiceId', { label: '音色 ID' })));
    }
    nodes.push(group('', button('试听', guard(() => speak('这是一段语音测试。', 'test-' + Date.now())), { primary: true })));
    if (provider !== 'browser') nodes.push(hint('朗读时，被朗读的那段文字会发送给你在这里配置的语音服务。密钥只保存在本机。'));
    return nodes;
  });
}

// ---------- 外观 ----------

async function dataUrlToBlob(url) { return (await fetch(url)).blob(); }

function pageAppearance() {
  subPage('外观', async (rerender) => {
    const has = async (k) => (await db.get('kv', k)) != null;
    const pickImage = async (max) => {
      const [f] = await pickFile('image/*');
      return f ? readImage(f, max, 0.88) : null;
    };
    const fontFamily = S.get('appearance.fontFamily');
    return [
      group('主题',
        selectField('appearance.theme', { label: '外观', options: [['auto', '跟随系统'], ['light', '浅色'], ['dark', '深色']] }),
        textField('appearance.displayName', { label: '通知标题', placeholder: 'ivie' })),
      group('壁纸',
        button('选择壁纸', guard(async () => {
          const img = await pickImage(2400);
          if (!img) return;
          await db.put('kv', await dataUrlToBlob(img.dataUrl), 'wallpaper');
          await applyAppearance(); rerender();
        })),
        (await has('wallpaper')) ? button('移除壁纸', async () => { await db.del('kv', 'wallpaper'); await applyAppearance(); rerender(); }, { danger: true }) : null,
        toggleField('appearance.chatWallpaper', { label: '聊天界面也使用壁纸' })),
      group('头像',
        toggleField('appearance.showAvatars', { label: '显示头像' }),
        ...(await Promise.all([['avatarUser', '我的头像'], ['avatarModel', '对方头像']].map(async ([key, label]) => [
          button(`选择${label}`, guard(async () => {
            const img = await pickImage(256);
            if (!img) return;
            await db.put('kv', img.dataUrl, key);
            await applyAppearance(); rerender();
          })),
          (await has(key)) ? button(`移除${label}`, async () => { await db.del('kv', key); await applyAppearance(); rerender(); }, { danger: true }) : null,
        ])))),
      group('字体',
        selectField('appearance.fontFamily', { label: '字体', onChange: rerender, options: [['system', '系统默认'], ['serif', '衬线'], ['rounded', '圆体'], ['mono', '等宽'], ['custom', '自定义字体文件']] }),
        fontFamily === 'custom' ? button((await has('fontFile')) ? '更换字体文件' : '选择字体文件（ttf / otf / woff2）', guard(async () => {
          const [f] = await pickFile('.ttf,.otf,.woff,.woff2,font/*');
          if (!f) return;
          await db.put('kv', new Blob([await f.arrayBuffer()], { type: f.type || 'font/ttf' }), 'fontFile');
          await applyAppearance(); rerender();
        })) : null,
        numberField('appearance.fontSize', { label: '字号', min: 12, max: 24 })),
      group('聊天气泡',
        colorField('appearance.bubbleUser', { label: '我的气泡' }),
        colorField('appearance.bubbleUserText', { label: '我的文字' }),
        colorField('appearance.bubbleModel', { label: '对方气泡' }),
        colorField('appearance.bubbleModelText', { label: '对方文字' }),
        numberField('appearance.bubbleRadius', { label: '圆角', min: 0, max: 28 })),
      group('自定义 CSS', areaField('appearance.customCss', { label: '附加样式', rows: 6, placeholder: '.bubble-model { ... }' })),
      hint('可用的类名：.bubble、.bubble-user、.bubble-model、.msg、.avatar、.messages、.composer、#home、.app-icon。'),
    ];
  });
}

// ---------- 数据 ----------

function fmtBytes(n) {
  if (n > 1e9) return (n / 1e9).toFixed(2) + ' GB';
  if (n > 1e6) return (n / 1e6).toFixed(1) + ' MB';
  return Math.round(n / 1e3) + ' KB';
}

function pageData() {
  subPage('数据', async (rerender) => {
    const est = await storageEstimate();
    const doImport = (mode) => guard(async () => {
      const [f] = await pickFile('.json,application/json');
      if (!f) return null;
      if (mode === 'replace' && !(await confirmBox('导入并替换会先清空本机现有的聊天记录、记忆和总结。继续？', { danger: true, okText: '替换' }))) return null;
      const r = await importData(JSON.parse(await f.text()), { mode });
      await applyAppearance();
      return r;
    }, (r) => (r ? `已导入 ${r.conversations} 个对话、${r.messages} 条消息、${r.memories} 条记忆` : ''));
    return [
      group('备份',
        button('导出备份（不含密钥）', guard(() => downloadBackup({ includeSecrets: false })), { primary: true }),
        button('导出备份（含 API Key 等密钥）', async () => {
          if (await confirmBox('备份文件将包含明文的 API Key 与口令，请妥善保管。继续？', { okText: '导出' })) await guard(() => downloadBackup({ includeSecrets: true }))();
        }),
        button('导入备份（合并）', doImport('merge')),
        button('导入备份（替换现有数据）', doImport('replace'), { danger: true })),
      hint('备份是一个 JSON 文件，包含设置、全部聊天记录、记忆、总结、壁纸和头像。导入导出都在本机完成。'),
      group('存储',
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, '已用空间'), h('span', { class: 'row-value' }, est ? `${fmtBytes(est.usage)} / ${fmtBytes(est.quota)}` : '未知')),
        h('div', { class: 'row' }, h('span', { class: 'row-label' }, '持久化存储'), h('span', { class: 'row-value' }, est?.persisted ? '已启用' : '未启用')),
        button('申请持久化存储', async () => {
          const ok = await navigator.storage?.persist?.();
          toast(ok ? '已启用，浏览器不会自动清理本应用数据' : '浏览器未批准（添加到主屏幕后通常会自动批准）');
          rerender();
        })),
      hint('所有数据保存在本机浏览器的 IndexedDB 中。iOS 可能清理长期未使用的网站数据，建议添加到主屏幕并定期导出备份。'),
      group('危险操作',
        button('清除旧版应用的遗留数据', async () => {
          if (!(await confirmBox('将删除本域名下旧版应用（Miya）留在浏览器里的数据，包括其中保存的旧密钥与聊天记录。ivie 的数据不受影响。', { danger: true, okText: '清除' }))) return;
          const n = await wipeLegacy();
          toast(n ? `已清除 ${n} 项遗留数据` : '没有发现遗留数据');
          rerender();
        }, { danger: true }),
        button('清空全部数据', async () => {
          if (!(await confirmBox('将删除本机上的全部设置、聊天记录、记忆和总结，且无法恢复。', { danger: true, okText: '清空' }))) return;
          try {
            await wipeAll();
          } catch (e) {
            if (e.code !== 'server_not_cleared') { toast(describeError(e), 4500); return; }
            // 唤醒服务没能清除：本机一旦清空，地址和口令也没了，之后无从清除。先问清楚
            const go = await confirmBox('现在连不上唤醒服务，它保存的数据（最近的消息、记忆、预约）还没有清除，并且会继续按原来的预约运行。\n\n建议联网后再清空。如果仍然只清空本机，之后要重新填写服务地址和口令、开启再关闭一次主动消息，才能清除它。', { danger: true, okText: '仍然只清空本机' });
            if (!go) return;
            await wipeAll({ force: true });
          }
          await applyAppearance();
          toast('已清空');
          rerender();
        }, { danger: true })),
    ];
  });
}

function pageAbout() {
  subPage('关于', () => [
    group('ivie',
      h('div', { class: 'row' }, h('span', { class: 'row-label' }, '版本'), h('span', { class: 'row-value' }, `${VERSION}（构建 ${BUILD}）`)),
      button('检查更新', async () => {
        const latest = await checkUpdate({ quiet: true });
        if (!latest) { toast('无法连接，稍后再试'); return; }
        if (latest === BUILD) { toast(`已是最新（构建 ${BUILD}）`); return; }
        if (await confirmBox(`有新版本（构建 ${latest}，当前 ${BUILD}）。现在更新？\n页面会重新载入，聊天记录和设置不受影响。`, { okText: '更新' })) await applyUpdate();
      })),
    hint('添加到主屏幕的 App 会一直使用已经载入的代码，直到被彻底关闭。回到前台时会自动检查；发现新版本时，屏幕顶部会出现「更新」提示。'),
    hint('一个为 LLM 提供通讯能力与工具环境的客户端。提供能力，不规定行为：没有人设、没有隐藏提示词、没有预设的回复格式。发给模型的全部内容都可以在「提示词与上下文 → 透明度」中查看。'),
    hint('数据默认只保存在本机。除你配置的 Anthropic API、语音服务和（可选的）自建唤醒服务外，本应用不向任何服务器发送数据。'),
  ]);
}

function openSettings() {
  const p = makePage({ title: '设置' });
  p.body.append(h('div', { class: 'form' },
    group('',
      navRow('API', pageApi),
      navRow('提示词与上下文', pagePrompt),
      navRow('聊天', pageChat),
      navRow('记忆', pageMemory),
      navRow('主动消息', pageProactive),
      navRow('Notion', pageNotion),
      navRow('语音', pageTts)),
    group('',
      navRow('表情包', openStickers),
      navRow('外观', pageAppearance),
      navRow('数据', pageData),
      navRow('关于', pageAbout))));
  pushPage(p.el, { kind: 'app' });
}

// open('notion')：直接进入 Notion 设置（Notion App 在尚未连接时使用）
registerApp({ id: 'settings', name: '设置', icon: 'gear', open: (sub) => { openSettings(); if (sub === 'notion') pageNotion(); } });
