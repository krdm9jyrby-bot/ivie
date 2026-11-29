// TTS：把文本转换为语音。只负责朗读，不影响模型的回复内容或格式。
import { S, secureUrl } from './settings.js';
import { emit } from './bus.js';

let audio = null;         // 复用同一个 <audio>，便于 iOS 在用户手势后解锁自动播放
let currentId = null;
let currentUrl = null;
const cache = new Map();  // messageId -> Blob（避免重复合成计费）

function el() {
  if (!audio) {
    audio = new Audio();
    audio.addEventListener('ended', finish);
    audio.addEventListener('error', finish);
  }
  return audio;
}

function finish() {
  if (currentUrl) { URL.revokeObjectURL(currentUrl); currentUrl = null; }
  const id = currentId;
  currentId = null;
  emit('tts-state', { id, playing: false });
}

// 在用户手势（如点击发送）中调用一次，使之后的自动播放不被 iOS 拦截
export function unlockAudio() {
  if (S.get('tts.provider') === 'off' || S.get('tts.provider') === 'browser') return;
  const a = el();
  if (a._unlocked) return;
  a.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
  a.play().then(() => { a.pause(); a._unlocked = true; }).catch(() => {});
}

// 去掉 Markdown 记号和代码块，只保留适合朗读的文字
export function speakable(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>|]/g, '')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

async function fail(res, name) {
  let detail = '';
  try { detail = (await res.text()).slice(0, 200); } catch { /* 忽略 */ }
  throw new Error(`${name} 语音合成失败（${res.status}）${detail ? '：' + detail : ''}`);
}

async function synthOpenAI(text) {
  const c = S.get('tts.openai');
  if (!c.key) throw new Error('未配置语音服务的 API Key');
  const res = await fetch(secureUrl(c.baseUrl, '语音接口地址') + '/audio/speech', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.key },
    body: JSON.stringify({ model: c.model, voice: c.voice, input: text, response_format: 'mp3', speed: Number(S.get('tts.rate')) || 1 }),
  });
  if (!res.ok) await fail(res, 'OpenAI 兼容');
  return res.blob();
}

async function synthEleven(text) {
  const c = S.get('tts.elevenlabs');
  if (!c.key || !c.voiceId) throw new Error('未配置 ElevenLabs 的 API Key 或 Voice ID');
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(c.voiceId)}?output_format=mp3_44100_128`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'xi-api-key': c.key },
    body: JSON.stringify({ text, model_id: c.model }),
  });
  if (!res.ok) await fail(res, 'ElevenLabs');
  return res.blob();
}

async function synthMinimax(text) {
  const c = S.get('tts.minimax');
  if (!c.key || !c.voiceId) throw new Error('未配置 MiniMax 的 API Key 或音色 ID');
  const q = c.groupId ? '?GroupId=' + encodeURIComponent(c.groupId) : '';
  const res = await fetch(secureUrl(c.baseUrl, '语音接口地址') + '/v1/t2a_v2' + q, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + c.key },
    body: JSON.stringify({
      model: c.model, text, stream: false, output_format: 'hex',
      voice_setting: { voice_id: c.voiceId, speed: Math.min(2, Math.max(0.5, Number(S.get('tts.rate')) || 1)), vol: 1, pitch: 0 },
      audio_setting: { sample_rate: 32000, bitrate: 128000, format: 'mp3', channel: 1 },
    }),
  });
  if (!res.ok) await fail(res, 'MiniMax');
  const j = await res.json();
  if (j.base_resp && Number(j.base_resp.status_code) !== 0) throw new Error(`MiniMax：${j.base_resp.status_msg}（${j.base_resp.status_code}）`);
  const hex = String(j.data?.audio || '').replace(/\s/g, '');
  if (!hex) throw new Error('MiniMax 未返回音频数据');
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
  return new Blob([bytes], { type: 'audio/mpeg' });
}

function speakBrowser(text, id) {
  if (!('speechSynthesis' in window)) throw new Error('当前浏览器不支持系统语音');
  const u = new SpeechSynthesisUtterance(text);
  const want = S.get('tts.browserVoice');
  const v = speechSynthesis.getVoices().find((x) => x.voiceURI === want);
  if (v) { u.voice = v; u.lang = v.lang; }
  u.rate = Number(S.get('tts.rate')) || 1;
  u.onend = u.onerror = () => { if (currentId === id) finish(); };
  speechSynthesis.cancel();
  speechSynthesis.speak(u);
}

export function stopSpeaking() {
  if ('speechSynthesis' in window) speechSynthesis.cancel();
  if (audio) { audio.pause(); audio.removeAttribute('src'); }
  if (currentId) finish();
}

export const speakingId = () => currentId;
export const ttsEnabled = () => S.get('tts.provider') !== 'off';

// 朗读一段文本。id 用于缓存与状态显示；再次调用同一 id 即停止。
export async function speak(text, id = 'adhoc') {
  if (currentId === id) { stopSpeaking(); return; }
  stopSpeaking();
  const provider = S.get('tts.provider');
  const clean = speakable(text);
  if (provider === 'off' || !clean) return;
  currentId = id;
  emit('tts-state', { id, playing: true });
  try {
    if (provider === 'browser') { speakBrowser(clean, id); return; }
    let blob = cache.get(id);
    if (!blob) {
      blob = provider === 'openai' ? await synthOpenAI(clean)
        : provider === 'elevenlabs' ? await synthEleven(clean)
          : await synthMinimax(clean);
      cache.set(id, blob);
      if (cache.size > 20) cache.delete(cache.keys().next().value);
    }
    if (currentId !== id) return; // 合成期间已被停止
    const a = el();
    currentUrl = URL.createObjectURL(blob);
    a.src = currentUrl;
    await a.play();
  } catch (e) {
    if (currentId === id) finish();
    throw e;
  }
}

export function browserVoices() {
  return 'speechSynthesis' in window ? speechSynthesis.getVoices() : [];
}
