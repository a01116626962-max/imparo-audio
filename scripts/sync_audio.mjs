// Imparo Gemini 3.8 TTS Audio Sync Engine (A1 & A2)
// Zero npm dependencies — runs natively on Node.js 20+ with ffmpeg.
// Strict Gemini 3.8 TTS API contract: v1beta, speechMetadata.style, no systemInstruction, PCM 24kHz -> MP3 64k.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const KEY_ENV_MAP = {
  primary:   'KEY_PRIMARY',
  backup_1:  'KEY_BACKUP_1',
  backup_2:  'KEY_BACKUP_2',
  backup_3:  'KEY_BACKUP_3',
  backup_4:  'KEY_BACKUP_4',
  backup_5:  'KEY_BACKUP_5',
  backup_6:  'KEY_BACKUP_6',
  backup_7:  'KEY_BACKUP_7',
  backup_8:  'KEY_BACKUP_8',
  backup_9:  'KEY_BACKUP_9',
  backup_10: 'KEY_BACKUP_10'
};

function buildKeyPool() {
  const rawSlots = (process.env.KEY_SLOTS || process.env.KEY_SLOT || 'primary')
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const uniqueSlots = [...new Set(rawSlots)];

  const pool = [];
  for (const slot of uniqueSlots) {
    const envName = KEY_ENV_MAP[slot];
    const keyVal = envName ? (process.env[envName] || '').trim() : '';
    // Fallback for direct CLI usage with GEMINI_API_KEY
    const resolved = keyVal || (slot === 'primary' ? (process.env.GEMINI_API_KEY || '').trim() : '');
    if (!resolved) {
      console.warn(`⚠️ Key slot "${slot}" is selected but not configured in GitHub Secrets — skipping it.`);
      continue;
    }
    pool.push({
      slot,
      key: resolved,
      sent: 0,
      lastUsedAt: 0,
      cooldownUntil: 0,
      exhausted: false,
      rpmHits: 0
    });
  }
  return pool;
}

const KEY_POOL = buildKeyPool();
if (!KEY_POOL.length) {
  console.error('❌ No valid Gemini API keys found for selected slots. Add secrets in GitHub Repository Settings.');
  process.exit(1);
}
let keyCursor = 0;

const SENTENCE_MODEL = process.env.GEMINI_SENTENCE_MODEL || 'gemini-3.8-flash-tts';
const DICT_MODEL = process.env.GEMINI_DICT_MODEL || 'gemini-3.8-flash-lite-tts';
const TARGET_LEVEL = (process.env.TARGET_LEVEL || 'all').toLowerCase();       // all | a1 | a2
const TARGET_COLLECTION = (process.env.TARGET_COLLECTION || 'all').toLowerCase(); // all | sentences | dictionary
const MAX_PER_RUN = Math.max(1, parseInt(process.env.MAX_PER_RUN || '40', 10) || 40);
const DELAY_MS = Math.max(500, parseInt(process.env.DELAY_MS || '3000', 10) || 3000);
const CHUNK_SIZE = Math.max(1, parseInt(process.env.CHUNK_SIZE || '5', 10) || 5);
const CHUNK_PAUSE_MS = Math.max(5000, parseInt(process.env.CHUNK_PAUSE_MS || '62000', 10) || 62000);
const RATE_LIMIT_WAIT_MS = Math.max(10000, parseInt(process.env.RATE_LIMIT_WAIT_MS || '65000', 10) || 65000);
const PER_KEY_MIN_GAP_MS = Math.max(3000, parseInt(process.env.PER_KEY_MIN_GAP_MS || '12000', 10) || 12000);
const FORCE_RESCAN = process.env.FORCE_RESCAN === 'true';

const VOICES = ['Puck', 'Aoede', 'Kore', 'Charon'];

const STYLES = {
  sentences: 'conversational native Italian, natural everyday rhythm, smooth word linking, subtle breath, authentic intonation without robotic pauses',
  dictionary: 'clear, natural native Italian single-word pronunciation, calm and articulate'
};

const LEVELS = {
  a1: {
    id: 'a1',
    projectId: 'imparo-53eea',
    apiKey: 'AIzaSyA0Ca2fqu7Pw80sKhXVuqaz5h3UIaau_LQ',
    userId: 'ahmed_imparo_53eea_x7k9m2p4q8w3_admin'
  },
  a2: {
    id: 'a2',
    projectId: 'a222-912ce',
    apiKey: 'AIzaSyAViYDMBtjyUz8OrqlYQ2JmLroYNacEsGw',
    userId: 'ahmed_imparo_53eea_x7k9m2p4q8w3_admin'
  }
};

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'audio_manifest.json');

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function pickVoice(levelId, col, docId) {
  const h = sha256(`${levelId}:${col}:${docId}`);
  const idx = parseInt(h.slice(0, 8), 16) % VOICES.length;
  return VOICES[idx];
}

function safeAudioFilename(col, docId) {
  if (col === 'sentences') {
    // Firestore auto-IDs are alphanumeric; still sanitize defensively
    const clean = String(docId).replace(/[^A-Za-z0-9_-]/g, '_');
    return `${clean}.mp3`;
  }
  // Dictionary IDs contain Italian accents (è, perché) and apostrophes (l'acqua) -> deterministic ASCII filename
  return `d_${sha256(docId).slice(0, 16)}.mp3`;
}

function loadManifest() {
  const emptyLevel = () => ({ sentences: {}, dictionary: {}, meta: {} });
  if (!fs.existsSync(MANIFEST_PATH)) {
    return { version: 1, updatedAt: null, a1: emptyLevel(), a2: emptyLevel() };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    raw.version = 1;
    for (const lvl of ['a1', 'a2']) {
      if (!raw[lvl]) raw[lvl] = emptyLevel();
      if (!raw[lvl].sentences) raw[lvl].sentences = {};
      if (!raw[lvl].dictionary) raw[lvl].dictionary = {};
      if (!raw[lvl].meta) raw[lvl].meta = {};
    }
    return raw;
  } catch (e) {
    console.warn('⚠️ Failed to parse existing audio_manifest.json, starting fresh:', e.message);
    return { version: 1, updatedAt: null, a1: emptyLevel(), a2: emptyLevel() };
  }
}

function saveManifest(manifest) {
  manifest.updatedAt = new Date().toISOString();
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

function readFsString(fields, key) {
  if (!fields || !fields[key]) return '';
  return String(fields[key].stringValue ?? '').trim();
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

async function fetchSyncMeta(cfg) {
  const url = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/users/${cfg.userId}/meta/sync?key=${cfg.apiKey}`;
  const res = await fetchJson(url);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Firestore meta/sync HTTP ${res.status}: ${res.text.slice(0, 200)}`);
  const f = res.json?.fields || {};
  return {
    sentences_rev: readFsString(f, 'sentences_rev'),
    dict_rev: readFsString(f, 'dict_rev')
  };
}

async function fetchFirestoreCollection(cfg, colName) {
  const docs = new Map();
  let pageToken = '';
  while (true) {
    const base = `https://firestore.googleapis.com/v1/projects/${cfg.projectId}/databases/(default)/documents/users/${cfg.userId}/${colName}?pageSize=300&key=${cfg.apiKey}`;
    const url = pageToken ? `${base}&pageToken=${encodeURIComponent(pageToken)}` : base;
    const res = await fetchJson(url);
    if (!res.ok) {
      throw new Error(`Firestore ${cfg.id}/${colName} HTTP ${res.status}: ${res.text.slice(0, 240)}`);
    }
    const list = res.json?.documents || [];
    for (const doc of list) {
      const fullName = doc.name || '';
      const docId = fullName.substring(fullName.lastIndexOf('/') + 1);
      if (!docId) continue;
      const fields = doc.fields || {};
      const text = colName === 'sentences'
        ? readFsString(fields, 'italian')
        : (readFsString(fields, 'word') || docId);
      if (text) docs.set(docId, text);
    }
    pageToken = res.json?.nextPageToken || '';
    if (!pageToken) break;
  }
  return docs;
}

class RateLimitError extends Error {
  constructor(msg, isDaily = false) { super(msg); this.name = 'RateLimitError'; this.isDaily = isDaily; }
}


function extractCleanPcm(rawBuf, mimeType = '') {
  let sampleRate = 24000;
  let channels = 1;
  let pcmBuf = rawBuf;
  const info = { isWav: false, strippedChunks: [] };

  // Parse sample rate from mimeType if present (e.g. audio/L16;codec=pcm;rate=24000)
  const rateMatch = String(mimeType || '').match(/rate=(\d+)/i);
  if (rateMatch) sampleRate = parseInt(rateMatch[1], 10) || 24000;

  // Check for RIFF/WAVE container (contains header at start AND often metadata/C2PA chunks at end!)
  if (rawBuf.length >= 12 && rawBuf.subarray(0, 4).toString('ascii') === 'RIFF' && rawBuf.subarray(8, 12).toString('ascii') === 'WAVE') {
    info.isWav = true;
    let offset = 12;
    let foundData = false;
    while (offset + 8 <= rawBuf.length) {
      const chunkId = rawBuf.subarray(offset, offset + 4).toString('ascii');
      const chunkSize = rawBuf.readUInt32LE(offset + 4);
      const dataStart = offset + 8;
      const dataEnd = Math.min(rawBuf.length, dataStart + chunkSize);

      if (chunkId === 'fmt ' && chunkSize >= 16 && dataStart + 16 <= rawBuf.length) {
        channels = rawBuf.readUInt16LE(dataStart + 2) || 1;
        sampleRate = rawBuf.readUInt32LE(dataStart + 4) || 24000;
      } else if (chunkId === 'data') {
        pcmBuf = rawBuf.subarray(dataStart, dataEnd);
        foundData = true;
      } else {
        info.strippedChunks.push(`${chunkId}(${chunkSize}B)`);
      }

      // RIFF chunks are padded to even byte boundaries
      const paddedSize = chunkSize + (chunkSize % 2);
      if (offset + 8 + paddedSize <= offset) break;
      offset += 8 + paddedSize;
    }
    if (!foundData) {
      // Fallback: strip standard 44-byte header only
      pcmBuf = rawBuf.subarray(Math.min(44, rawBuf.length));
    }
  } else if (rawBuf.length >= 4 && rawBuf.subarray(0, 4).toString('ascii') === 'ID3') {
    info.isMp3 = true;
  }

  // Ensure 16-bit PCM byte alignment (even length)
  if (!info.isMp3 && pcmBuf.length % 2 !== 0) {
    pcmBuf = pcmBuf.subarray(0, pcmBuf.length - 1);
  }

  return { pcmBuf, sampleRate, channels, info };
}

async function synthesizeToMp3(text, voice, model, style, outMp3Path, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const body = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text,
            speechMetadata: { style }
          }
        ]
      }
    ],
    generationConfig: {
      responseModalities: ['AUDIO'],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: voice
          }
        }
      }
    }
  };

  let lastErr = null;
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const res = await fetchJson(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45000)
      });

      if (res.status === 429) {
        const isDaily = /per\s*day|PerDay|daily|RPD|limit":\s*0\b/i.test(res.text || '');
        throw new RateLimitError(`Gemini TTS HTTP 429 (${isDaily ? 'Daily Quota' : 'RPM Limit'}): ${res.text.slice(0, 200)}`, isDaily);
      }
      if (res.status >= 500 && res.status < 600) {
        throw new Error(`Transient HTTP ${res.status}: ${res.text.slice(0, 200)}`);
      }
      if (!res.ok) {
        // Non-retryable 4xx (e.g. 400 invalid argument)
        const e = new Error(`Gemini TTS HTTP ${res.status}: ${res.text.slice(0, 300)}`);
        e.fatal = true;
        throw e;
      }

      const inlineData = res.json?.candidates?.[0]?.content?.parts?.[0]?.inlineData;
      const b64 = inlineData?.data;
      const mimeType = inlineData?.mimeType || '';
      if (!b64 || typeof b64 !== 'string') {
        throw new Error('Gemini TTS response missing candidates[0].content.parts[0].inlineData.data');
      }

      const rawBuf = Buffer.from(b64, 'base64');
      if (rawBuf.length < 100) {
        throw new Error(`Audio buffer too small (${rawBuf.length} bytes)`);
      }

      const { pcmBuf, sampleRate, channels, info } = extractCleanPcm(rawBuf, mimeType);
      if (info.isWav || info.strippedChunks.length) {
        console.log(`      ↳ mime=${mimeType || 'unknown'} | raw=${rawBuf.length}B → cleanPCM=${pcmBuf.length}B @ ${sampleRate}Hz | stripped=[${info.strippedChunks.join(', ')}]`);
      } else {
        console.log(`      ↳ mime=${mimeType || 'unknown'} | pcm=${pcmBuf.length}B @ ${sampleRate}Hz`);
      }

      fs.mkdirSync(path.dirname(outMp3Path), { recursive: true });
      const tmpIn = path.join(os.tmpdir(), `imparo_${Date.now()}_${Math.random().toString(36).slice(2)}.${info.isMp3 ? 'mp3' : 'pcm'}`);
      const tmpMp3 = outMp3Path + '.tmp.mp3';
      try {
        fs.writeFileSync(tmpIn, pcmBuf);
        const ffArgs = info.isMp3
          ? ['-y', '-loglevel', 'error', '-i', tmpIn, '-b:a', '64k', tmpMp3]
          : [
              '-y', '-loglevel', 'error',
              '-f', 's16le', '-ar', String(sampleRate), '-ac', String(channels),
              '-i', tmpIn,
              '-af', 'adelay=120|120,apad=pad_dur=0.12',
              '-b:a', '64k',
              tmpMp3
            ];
        await execFileAsync('ffmpeg', ffArgs);
        fs.renameSync(tmpMp3, outMp3Path);
      } finally {
        try { fs.unlinkSync(tmpIn); } catch {}
        try { if (fs.existsSync(tmpMp3)) fs.unlinkSync(tmpMp3); } catch {}
      }
      return;
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      if (err.fatal) throw err;
      lastErr = err;
      if (attempt < 2) {
        const waitMs = 2000 * Math.pow(2, attempt);
        console.warn(`   ↻ Retry ${attempt + 1}/2 in ${waitMs}ms after: ${err.message}`);
        await sleep(waitMs);
      }
    }
  }
  throw lastErr || new Error('Unknown TTS error');
}


async function acquireNextKey() {
  while (true) {
    const alive = KEY_POOL.filter(k => !k.exhausted);
    if (!alive.length) return null;

    const now = Date.now();
    // Strict round-robin: start from keyCursor so items distribute evenly across all selected keys
    for (let offset = 0; offset < KEY_POOL.length; offset++) {
      const idx = (keyCursor + offset) % KEY_POOL.length;
      const k = KEY_POOL[idx];
      if (k.exhausted) continue;
      const readyAt = Math.max(k.cooldownUntil, k.lastUsedAt + PER_KEY_MIN_GAP_MS);
      if (readyAt <= now) {
        keyCursor = (idx + 1) % KEY_POOL.length;
        return k;
      }
    }

    // All alive keys are cooling down — sleep only until the soonest one is ready
    let soonest = Infinity;
    for (const k of alive) {
      const readyAt = Math.max(k.cooldownUntil, k.lastUsedAt + PER_KEY_MIN_GAP_MS);
      if (readyAt < soonest) soonest = readyAt;
    }
    const waitMs = Math.max(500, soonest - now);
    console.log(`   ⏸️ جميع المفاتيح المختارة في فترة انتظار قصيرة — استكمال خلال ${Math.ceil(waitMs / 1000)} ثانية...`);
    await sleep(waitMs);
  }
}

async function main() {
  const manifest = loadManifest();
  const levelsToRun = TARGET_LEVEL === 'all' ? ['a1', 'a2'] : [TARGET_LEVEL].filter(l => LEVELS[l]);
  const colsToRun = TARGET_COLLECTION === 'all' ? ['sentences', 'dictionary'] : [TARGET_COLLECTION].filter(c => c === 'sentences' || c === 'dictionary');

  console.log(`🚀 Imparo Audio Sync | levels=${levelsToRun.join(',')} | collections=${colsToRun.join(',')} | max=${MAX_PER_RUN} | keys=${KEY_POOL.length} [${KEY_POOL.map(k => k.slot).join(', ')}] | gap=${Math.round(PER_KEY_MIN_GAP_MS/1000)}s/key`);

  let generatedCount = 0;
  let deletedCount = 0;
  let skippedCount = 0;
  let errorCount = 0;
  let hitRateLimit = false;
  let hitBatchCap = false;

  for (const lvlId of levelsToRun) {
    const cfg = LEVELS[lvlId];
    const lvlManifest = manifest[lvlId];
    let remoteMeta = null;
    try {
      remoteMeta = await fetchSyncMeta(cfg);
    } catch (e) {
      console.warn(`⚠️ [${lvlId}] meta/sync check failed (continuing with full scan):`, e.message);
    }

    for (const col of colsToRun) {
      if (hitRateLimit) break;

      const revKey = col === 'sentences' ? 'sentences_rev' : 'dict_rev';
      const pendingKey = col === 'sentences' ? 'sentences_pending' : 'dict_pending';
      const remoteRev = remoteMeta ? remoteMeta[revKey] : '';
      const lastSyncedRev = lvlManifest.meta[revKey] || '';
      const hadPending = !!lvlManifest.meta[pendingKey];

      if (!FORCE_RESCAN && remoteRev && remoteRev === lastSyncedRev && !hadPending) {
        console.log(`⚡ [${lvlId}/${col}] Unchanged (meta/sync rev=${remoteRev}) — 0 collection reads!`);
        continue;
      }

      console.log(`📥 [${lvlId}/${col}] Reading Firestore...`);
      const remoteDocs = await fetchFirestoreCollection(cfg, col);
      console.log(`   Found ${remoteDocs.size} items in Firestore.`);

      const colManifest = lvlManifest[col];
      const colDir = path.join(ROOT, lvlId, col);
      fs.mkdirSync(colDir, { recursive: true });

      // 1) Prune deleted Firestore documents
      for (const existingId of Object.keys(colManifest)) {
        if (!remoteDocs.has(existingId)) {
          const oldFile = colManifest[existingId]?.file || safeAudioFilename(col, existingId);
          const fullPath = path.join(colDir, oldFile);
          if (fs.existsSync(fullPath)) {
            try { fs.unlinkSync(fullPath); } catch {}
          }
          delete colManifest[existingId];
          deletedCount++;
          console.log(`   🗑️ Deleted removed audio: ${lvlId}/${col}/${oldFile}`);
        }
      }

      // 2) Generate missing or changed items
      const model = col === 'sentences' ? SENTENCE_MODEL : DICT_MODEL;
      const style = STYLES[col];
      let remainingInCol = 0;

      for (const [docId, text] of remoteDocs.entries()) {
        const voice = pickVoice(lvlId, col, docId);
        const file = safeAudioFilename(col, docId);
        const outPath = path.join(colDir, file);
        const hash = sha256(`v2-clean-pcm|${text}|${voice}|${model}|${style}`).slice(0, 12);

        const prev = colManifest[docId];
        if (prev && prev.hash === hash && prev.file === file && fs.existsSync(outPath)) {
          skippedCount++;
          continue;
        }

        if (hitRateLimit || generatedCount >= MAX_PER_RUN) {
          remainingInCol++;
          if (generatedCount >= MAX_PER_RUN) hitBatchCap = true;
          continue;
        }

        let succeeded = false;
        const maxAttempts = Math.max(3, KEY_POOL.length * 2);
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const keyObj = await acquireNextKey();
          if (!keyObj) {
            console.warn(`⏳ All selected Gemini keys exhausted — stopping gracefully & saving progress.`);
            hitRateLimit = true;
            remainingInCol++;
            break;
          }
          try {
            keyObj.lastUsedAt = Date.now();
            console.log(`   🎙️ [${generatedCount + 1}/${MAX_PER_RUN}] [${keyObj.slot}] ${lvlId}/${col}/${file} (${voice}) ← "${text.slice(0, 50)}"`);
            await synthesizeToMp3(text, voice, model, style, outPath, keyObj.key);
            keyObj.sent++;
            keyObj.rpmHits = 0;
            colManifest[docId] = {
              file,
              hash,
              voice,
              updatedAt: new Date().toISOString()
            };
            generatedCount++;
            succeeded = true;
            saveManifest(manifest);
            // Tiny global breather so single-key runs stay smooth while multi-key rotates fast
            if (generatedCount < MAX_PER_RUN && KEY_POOL.length > 1) {
              await sleep(1200);
            }
            break;
          } catch (err) {
            if (err instanceof RateLimitError) {
              if (err.isDaily) {
                keyObj.exhausted = true;
                console.warn(`   ⛔ Key "${keyObj.slot}" hit daily quota — switching to next key...`);
              } else {
                keyObj.rpmHits++;
                if (keyObj.rpmHits >= 3) {
                  keyObj.exhausted = true;
                  console.warn(`   ⛔ Key "${keyObj.slot}" hit RPM limit 3x — disabling for this run & switching...`);
                } else {
                  keyObj.cooldownUntil = Date.now() + RATE_LIMIT_WAIT_MS;
                  console.warn(`   ⏳ Key "${keyObj.slot}" hit RPM limit — cooldown ${Math.round(RATE_LIMIT_WAIT_MS/1000)}s, rotating to next key...`);
                }
              }
            } else {
              console.error(`   ❌ Failed ${lvlId}/${col}/${docId} [${keyObj.slot}]:`, err.message);
              errorCount++;
              remainingInCol++;
              break;
            }
          }
        }
        if (!succeeded && !hitRateLimit && KEY_POOL.every(k => k.exhausted)) {
          hitRateLimit = true;
        }
      }

      lvlManifest.meta[pendingKey] = remainingInCol > 0;
      if (remoteRev && remainingInCol === 0) {
        lvlManifest.meta[revKey] = remoteRev;
      }
      saveManifest(manifest);
      console.log(`✅ [${lvlId}/${col}] Done | remaining=${remainingInCol}`);
    }
  }

  saveManifest(manifest);
  console.log(`\n📊 Summary: generated=${generatedCount}, skipped=${skippedCount}, deleted=${deletedCount}, errors=${errorCount}, rateLimited=${hitRateLimit}, batchCapped=${hitBatchCap}`);
  console.log(`🔑 Key usage: ${KEY_POOL.map(k => `${k.slot}=${k.sent}${k.exhausted ? '(exhausted)' : ''}`).join(', ')}`);

  // Never fail workflow on 429 or batch cap so generated MP3s + manifest are committed & pushed cleanly
  if (errorCount > 0 && generatedCount === 0 && !hitRateLimit) {
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('💥 Fatal error:', err);
  process.exit(1);
});
