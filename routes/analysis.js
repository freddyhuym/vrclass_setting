const express = require('express');
const fs = require('fs/promises');
const path = require('path');
const router = express.Router();
const MicrophoneVoice = require('../models/MicrophoneVoice');
const AiResponse = require('../models/AiResponse');
const FullConversation = require('../models/FullConversation');
const openaiChat = require('../providers/openaiChat');
const AnalysisPrompt = require('../models/AnalysisPrompt');
const AnalysisResult = require('../models/AnalysisResult');
const { buildAnalysisPackage } = require('../utils/analysisPackage');
const azureSpeech = require('../providers/azureSpeech');
const { convertToWav16kMono } = require('../utils/audio');
const {
  ProcessLog,
  WebEventLog,
  SurveyFinalAnswer
} = require('../models/Record');
const { COLLECTIONS: LEGACY_COLLECTIONS } = require('../models/vrLegacyData');
const { VideoReviewInterview } = require('../models/VideoReviewInterview');

// 每個 collection 最多抓幾筆，避免單一受試者資料過大拖垮頁面
const MAX_PER_COLLECTION = 5000;

// 只列目前真的有在寫入的 collection（2026-10-22 確認）。
// 網頁端紀錄用 userId，VR(Unity) 與影片複盤用 uid，兩者都是受試者編號。
// 已拿掉：personal_data / scale_response / emotion_feedback / decision / physiological
//   （只有 /setting 測試頁會寫，實驗流程沒有用到）、vr_conversation（Unity 2026-09-16 起改存本機 failed_uploads，不再送後端）、
//   live_transcript（使用者表示已不使用）、video_review_transcript（分析用不到）
const SOURCES = [
  // VRCLASS（Unity UpDataToNode.cs 上傳）
  ...LEGACY_COLLECTIONS.map(({ key, Model }) => ({ key, label: key, origin: 'VRCLASS', Model, field: 'uid', sort: { _id: 1 } })),
  // Web server（實驗網頁 / 影片複盤頁產生）
  { key: 'survey_final_answer', label: '問卷最終答案', origin: '網頁', Model: SurveyFinalAnswer, field: 'userId', sort: { timestamp: 1 } },
  { key: 'web_event', label: '網頁操作紀錄', origin: '網頁', Model: WebEventLog, field: 'userId', sort: { timestamp: 1 } },
  { key: 'process', label: '影片複盤操作紀錄', origin: '網頁', Model: ProcessLog, field: 'userId', sort: { timestamp: 1 } },
  { key: 'video_review_interview', label: '影片複盤訪談', origin: '網頁', Model: VideoReviewInterview, field: 'uid', sort: { createdAt: 1 } }
];

/** 依受試者編號，一次抓回所有 collection 中屬於該受試者的資料 */
router.get('/subject/:id', async (req, res, next) => {
  try {
    const subjectId = String(req.params.id || '').trim();
    if (!subjectId) {
      return res.status(400).json({ success: false, message: '缺少受試者編號' });
    }
    const collections = await Promise.all(SOURCES.map(async ({ key, label, origin, Model, field, sort }) => {
      const q = { [field]: subjectId };
      const [count, data] = await Promise.all([
        Model.countDocuments(q),
        Model.find(q).sort(sort).limit(MAX_PER_COLLECTION).lean()
      ]);
      return { key, label, origin, field, count, truncated: count > data.length, data };
    }));
    res.json({ success: true, subjectId, fetchedAt: new Date().toISOString(), collections });
  } catch (e) {
    next(e);
  }
});

// ========== 受試者麥克風音檔語音辨識 → microphone_voice ==========
// 2026-10-22 改用 Azure Speech to Text（providers/azureSpeech.js，連續辨識逐句帶 offset/duration），
// 原本的 OpenAI whisper-1 對受試者麥克風辨識效果不好、靜音段會重複腦補同一句。
// Azure 吃 16k mono wav，先用 ffmpeg 轉檔再整段送辨識。
const VIDEO_DIR = path.join(__dirname, '..', 'video');
const TEMP_DIR = path.join(__dirname, '..', 'temp');
const STT_MODEL = 'Azure Speech to Text（' + azureSpeech.locale + '）';
const micInFlight = new Set(); // 同一個 uid 正在辨識中就不重複觸發

function micFileName(uid) {
  return `microphone${uid}.wav`;
}

async function getMicFileInfo(uid) {
  const fileName = micFileName(uid);
  const filePath = path.join(VIDEO_DIR, fileName);
  try {
    const st = await fs.stat(filePath);
    // Windows 上 birthtime 是檔案建立時間；取不到（0）就退回最後修改時間
    const created = st.birthtimeMs > 0 ? st.birthtime : st.mtime;
    return { exists: true, fileName, filePath, fileCreatedAt: created, sizeBytes: st.size };
  } catch {
    return { exists: false, fileName, filePath };
  }
}

async function transcribeMicFile(uid) {
  const info = await getMicFileInfo(uid);
  if (!info.exists) throw new Error('找不到音檔：video/' + info.fileName);
  if (!azureSpeech.isConfigured()) throw new Error('伺服器未設定 AZURE_SPEECH_KEY / AZURE_SPEECH_REGION，無法使用語音辨識');

  await fs.mkdir(TEMP_DIR, { recursive: true });
  const wavPath = path.join(TEMP_DIR, `analysis_microphone${uid}-16k.wav`);
  try {
    await convertToWav16kMono(info.filePath, wavPath);
    const { segments } = await azureSpeech.recognizeFileSegments(wavPath);

    // 保留歷史版本：每次辨識一個新批次，不刪舊資料
    const recognizedAt = new Date();
    const runId = `${uid}_${recognizedAt.getTime()}`;
    const docs = segments
      .map((seg) => ({
        uid,
        runId,
        recognizedAt,
        fileName: info.fileName,
        fileCreatedAt: info.fileCreatedAt,
        startSec: Number(seg.start) || 0,
        endSec: Number(seg.end) || 0,
        text: String(seg.text || '').trim(),
        sttModel: STT_MODEL,
        language: azureSpeech.locale
      }))
      .filter((d) => d.text)
      .map((d, i) => ({ ...d, seq: i }));

    if (docs.length) await MicrophoneVoice.insertMany(docs);
    return runId;
  } finally {
    await fs.unlink(wavPath).catch(() => {});
  }
}

/**
 * 找某受試者最新一次辨識（recognizedAt 最大的批次）的所有句子；沒辨識過回傳 null。
 * extraFilter 例如 { sttModel } 可限定只看某個模型的批次。
 */
async function findLatestRun(uid, extraFilter = {}) {
  const latest = await MicrophoneVoice.findOne({ uid, ...extraFilter })
    .sort({ recognizedAt: -1 })
    .select('runId recognizedAt sttModel')
    .lean();
  if (!latest) return null;
  const data = await MicrophoneVoice.find({ runId: latest.runId }).sort({ seq: 1 }).lean();
  return { runId: latest.runId, recognizedAt: latest.recognizedAt, sttModel: latest.sttModel, data };
}

/** 查某受試者的麥克風辨識結果（沒辨識過 data 是空陣列），附音檔資訊與模型名稱 */
router.get('/microphone-voice/:uid', async (req, res, next) => {
  try {
    const uid = String(req.params.uid || '').trim();
    const info = await getMicFileInfo(uid);
    const latest = await findLatestRun(uid);
    res.json({
      success: true,
      uid,
      sttModel: STT_MODEL,
      runId: latest ? latest.runId : null,
      recognizedAt: latest ? latest.recognizedAt : null,
      runCount: (await MicrophoneVoice.distinct('runId', { uid })).length,
      data: latest ? latest.data : [],
      file: { exists: info.exists, fileName: info.fileName, fileCreatedAt: info.fileCreatedAt || null },
      inProgress: micInFlight.has(uid)
    });
  } catch (e) {
    next(e);
  }
});

/**
 * 對 video/microphone{uid}.wav 做語音辨識並存進 microphone_voice。
 * 已經辨識過就直接回傳最新一次的結果（不重複花費），帶 ?force=1 才重新辨識（新增一個批次，舊批次保留）。
 * Azure 連續辨識大約照音檔長度跑，音檔長的話要好幾分鐘，這支請求會等到辨識完才回應。
 */
router.post('/microphone-voice/:uid', async (req, res, next) => {
  const uid = String(req.params.uid || '').trim();
  if (!uid) return res.status(400).json({ success: false, message: '缺少受試者編號' });
  const force = req.query.force === '1';
  try {
    if (!force) {
      // 只沿用同一個模型辨識出來的結果；換過模型（例如之前用 whisper-1）就重新辨識
      const latest = await findLatestRun(uid, { sttModel: STT_MODEL });
      if (latest) {
        return res.json({ success: true, uid, sttModel: STT_MODEL, cached: true, runId: latest.runId, recognizedAt: latest.recognizedAt, data: latest.data });
      }
    }
    if (micInFlight.has(uid)) {
      return res.status(409).json({ success: false, message: '這位受試者的音檔正在辨識中，請稍候' });
    }
    micInFlight.add(uid);
    let runId;
    try {
      runId = await transcribeMicFile(uid);
    } finally {
      micInFlight.delete(uid);
    }
    const data = await MicrophoneVoice.find({ runId }).sort({ seq: 1 }).lean();
    res.json({ success: true, uid, sttModel: STT_MODEL, cached: false, runId, recognizedAt: data[0] ? data[0].recognizedAt : new Date(), data });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message || String(e) });
  }
});

// ========== AI 學生回覆（video/failed_uploads）→ ai_response ==========
// Unity 每則 AI 回覆存一個 json：yyyyMMdd_HHmmss_fff_vrconversations_{uid}.json
const FAILED_UPLOADS_DIR = path.join(VIDEO_DIR, 'failed_uploads');
const AI_FILE_RE = /^\d{8}_\d{6}_\d{3}_vrconversations_(.+)\.json$/;

/** 資料夾裡屬於該受試者的 AI 回覆檔名；資料夾不存在回傳 null */
async function listAiFiles(uid) {
  let names;
  try {
    names = await fs.readdir(FAILED_UPLOADS_DIR);
  } catch {
    return null;
  }
  return names.filter((n) => {
    const m = AI_FILE_RE.exec(n);
    return m && m[1] === uid;
  }).sort();
}

/**
 * 讀該受試者所有 AI 回覆檔，整批新增進 ai_response（保留歷史版本：新批次 runId，不刪舊資料）。
 * 回傳 runId（沒有可用的檔案時為 null）與讀取失敗的檔名。
 */
async function importAiResponses(uid, files) {
  const importedAt = new Date();
  const runId = `${uid}_${importedAt.getTime()}`;
  const failed = [];
  const docs = [];
  for (const fileName of files) {
    try {
      const raw = await fs.readFile(path.join(FAILED_UPLOADS_DIR, fileName), 'utf8');
      const j = JSON.parse(raw.replace(/^﻿/, ''));
      const doc = {
        userId: String(j.userId != null ? j.userId : uid),
        levelName: j.levelName ?? null,
        studentName: j.studentName ?? null,
        sttText: j.sttText ?? null,
        voiceArousal: j.voiceArousal ?? null,
        textSentiment: j.textSentiment ?? null,
        gptResponseText: j.gptResponseText ?? null,
        timestamp: j.timestamp ? new Date(j.timestamp) : null,
        isSessionEnd: j.isSessionEnd ?? null,
        endedBy: j.endedBy ?? null,
        runId,
        importedAt,
        fileName
      };
      docs.push(doc);
    } catch (e) {
      failed.push(fileName);
    }
  }
  if (!docs.length) return { runId: null, failed };
  await AiResponse.insertMany(docs);
  return { runId, failed };
}

/** 找某受試者最新一次匯入（importedAt 最大的批次）的所有資料，依回覆時間排序；沒匯入過回傳 null */
async function findLatestAiRun(uid) {
  const latest = await AiResponse.findOne({ userId: uid })
    .sort({ importedAt: -1 })
    .select('runId importedAt')
    .lean();
  if (!latest) return null;
  const data = await AiResponse.find({ runId: latest.runId }).sort({ timestamp: 1, fileName: 1 }).lean();
  return { runId: latest.runId, importedAt: latest.importedAt, data };
}

/**
 * 取得某受試者的 AI 回覆：資料庫已有就直接回傳最新一次匯入的結果，
 * 沒有才讀 video/failed_uploads 匯入；帶 ?force=1 一律重新匯入（新增一個批次，舊批次保留）。
 */
router.post('/ai-response/:uid', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  if (!uid) return res.status(400).json({ success: false, message: '缺少受試者編號' });
  const force = req.query.force === '1';
  try {
    const files = await listAiFiles(uid);
    let latest = force ? null : await findLatestAiRun(uid);
    const cached = Boolean(latest);
    let failed = [];
    if (!latest && files && files.length) {
      ({ failed } = await importAiResponses(uid, files));
      latest = await findLatestAiRun(uid);
    }
    const runCount = (await AiResponse.distinct('runId', { userId: uid })).length;
    res.json({
      success: true,
      uid,
      folder: 'video/failed_uploads',
      fileCount: files ? files.length : 0,
      folderMissing: !files,
      failed,
      cached,
      runId: latest ? latest.runId : null,
      importedAt: latest ? latest.importedAt : null,
      runCount,
      data: latest ? latest.data : []
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message || String(e) });
  }
});

// ========== 整合完整對話（microphone_voice + ai_response）→ full_conversation ==========
// 麥克風會同時錄到老師（受試者）和喇叭播出的 AI 學生聲音，所以 microphone_voice 裡 AI 的話會跟 ai_response 重複。
// 交給 LLM 依文字相似度 + 時間把兩邊對起來、標發話人；AI 學生的發言一律用 ai_response 原文。
// 時間對齊：microphone{uid}.wav 的檔案產生時間是錄音「結束」時間，錄音起點 = 檔案產生時間 − 音檔長度
// （uid 93 實測：推算出的麥克風句子時間與 ai_response.timestamp 差約 1 秒內）。

/** 讀 wav 檔頭算長度（秒）；讀不到回傳 null */
async function wavDurationSec(filePath) {
  let fh;
  try {
    fh = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
    let o = 12;
    let byteRate = 0;
    while (o + 8 <= bytesRead) {
      const id = buf.toString('ascii', o, o + 4);
      const size = buf.readUInt32LE(o + 4);
      if (id === 'fmt ') byteRate = buf.readUInt32LE(o + 16);
      if (id === 'data') {
        if (!byteRate) return null;
        // 錄音中斷時 data 長度可能沒寫好，用實際檔案大小比較保險
        const st = await fh.stat();
        return Math.min(size, st.size - (o + 8)) / byteRate;
      }
      o += 8 + size + (size & 1);
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

/** 錄音起點（Date）：檔案產生時間 − 音檔長度；音檔不在就用最後一句結束秒數粗估 */
async function micRecordingStart(uid, micRows) {
  const info = await getMicFileInfo(uid);
  const createdAt = info.exists ? info.fileCreatedAt : (micRows[0] && micRows[0].fileCreatedAt);
  if (!createdAt) return null;
  let dur = info.exists ? await wavDurationSec(info.filePath) : null;
  if (dur == null) dur = micRows.reduce((m, r) => Math.max(m, Number(r.endSec) || 0), 0);
  return new Date(new Date(createdAt).getTime() - dur * 1000);
}

const EMOTION_TAG_RE = /^\s*<([a-zA-Z_]+)>\s*/;
function splitEmotion(text) {
  const m = EMOTION_TAG_RE.exec(text || '');
  return m ? { emotion: m[1].toLowerCase(), text: text.slice(m[0].length).trim() } : { emotion: null, text: (text || '').trim() };
}

function hhmmss(d) {
  return d ? new Date(d).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }) : '?';
}

const MERGE_SYSTEM = `你是課堂對話整理助手。情境：受試者扮演老師，在 VR 教室裡對 AI 學生說話，AI 學生用語音回應。
你會拿到兩份資料：
1. MIC：受試者麥克風錄音的語音辨識結果（逐句）。麥克風會同時錄到老師說的話，以及喇叭播出的 AI 學生聲音，辨識可能有錯字。
2. AI：Unity 記錄的 AI 學生實際回應原文（精確），以及對話結束事件（END）。
每筆都有時間（MIC 為推算時間，誤差約 1–3 秒；AI 為精確時間）。

任務：整理成一份按時間順序、沒有重複的完整對話，標出發話人。規則：
- MIC 句子若內容與某筆 AI 回應相同或相近（AI 聲音被麥克風錄到），它屬於該 AI 學生，不要另外列成老師的話；把它的 id 放進那筆 AI 發言的 mic 陣列。
- 一筆 AI 回應可能被辨識成好幾句 MIC，全部歸給同一筆。
- 其餘 MIC 句子是老師（受試者）說的話：speaker 填「受試者」，role 填 teacher。可以把同一段連續的話合併成一句，text 只修正明顯的辨識錯字，不要改寫語意或加入內容。
- 無法判斷是誰說的、或明顯是雜音亂碼的 MIC 句子：speaker 填「不明」，role 填 unknown，text 照原文。
- 每一筆 AI 回應（含 END 事件）都必須出現在輸出中且只出現一次：AI 回應 role 填 student、speaker 填該學生名字；END 事件 role 填 system、speaker 填「系統」。AI 這類的 text 可以留空字串（系統會自動填入原文）。
- 每個 MIC id 最多只能用一次。

只輸出 JSON：{"turns":[{"speaker":"...","role":"teacher|student|system|unknown","text":"...","mic":["m0"],"ai":["a0"]}]}，turns 依時間先後排列。`;

/** 呼叫 LLM 整合；回傳要寫入 full_conversation 的發言陣列（尚未加 runId 等批次欄位） */
async function mergeConversation(uid, mic, ai) {
  const recStart = mic.data.length ? await micRecordingStart(uid, mic.data) : null;
  const micItems = mic.data.map((r, i) => ({
    id: 'm' + i,
    row: r,
    time: recStart ? new Date(recStart.getTime() + (Number(r.startSec) || 0) * 1000) : null
  }));
  const aiItems = ai.data.map((r, i) => {
    const { emotion, text } = splitEmotion(r.gptResponseText);
    return { id: 'a' + i, row: r, emotion, text, isEnd: Boolean(r.isSessionEnd) && !text };
  });

  const lines = [
    ...micItems.map((m) => ({ t: m.time, s: `${m.id} MIC [${hhmmss(m.time)}｜音檔 ${(+m.row.startSec).toFixed(1)}–${(+m.row.endSec).toFixed(1)} 秒] ${m.row.text}` })),
    ...aiItems.map((a) => ({
      t: a.row.timestamp,
      s: a.isEnd
        ? `${a.id} AI-END [${hhmmss(a.row.timestamp)}] 與「${a.row.studentName}」的對話結束（結束者：${a.row.endedBy || '未知'}）`
        : `${a.id} AI [${hhmmss(a.row.timestamp)}] ${a.row.studentName}：${a.text}`
    }))
  ].sort((x, y) => new Date(x.t || 0) - new Date(y.t || 0)).map((l) => l.s);

  const { json } = await openaiChat.chatJson({
    system: MERGE_SYSTEM,
    user: `受試者編號：${uid}\n以下依時間排列：\n${lines.join('\n')}`
  });
  const turns = Array.isArray(json && json.turns) ? json.turns : [];

  const micById = new Map(micItems.map((m) => [m.id, m]));
  const aiById = new Map(aiItems.map((a) => [a.id, a]));
  const usedMic = new Set();
  const usedAi = new Set();
  const out = [];

  for (const t of turns) {
    const aiRefs = (Array.isArray(t.ai) ? t.ai : []).filter((id) => aiById.has(id) && !usedAi.has(id));
    const micRefs = (Array.isArray(t.mic) ? t.mic : []).filter((id) => micById.has(id) && !usedMic.has(id));
    aiRefs.forEach((id) => usedAi.add(id));
    micRefs.forEach((id) => usedMic.add(id));
    const ms = micRefs.map((id) => micById.get(id)).sort((x, y) => x.row.startSec - y.row.startSec);
    const as = aiRefs.map((id) => aiById.get(id));
    const micPart = ms.length ? {
      startSec: Number(ms[0].row.startSec),
      endSec: Number(ms[ms.length - 1].row.endSec),
      micText: ms.map((m) => m.row.text).join(' '),
      micSeqs: ms.map((m) => m.row.seq)
    } : {};

    if (as.length) {
      // AI 發言 / 結束事件：文字、時間一律用 ai_response 原文
      const first = as[0];
      const isEnd = as.every((a) => a.isEnd);
      out.push({
        speaker: isEnd ? '系統' : first.row.studentName || 'AI 學生',
        role: isEnd ? 'system' : 'student',
        text: isEnd
          ? `（與「${first.row.studentName}」的對話結束，結束者：${first.row.endedBy || '未知'}）`
          : as.filter((a) => !a.isEnd).map((a) => a.text).join('\n'),
        emotion: isEnd ? null : (as.find((a) => a.emotion) || {}).emotion || null,
        levelName: first.row.levelName,
        time: first.row.timestamp,
        timeEstimated: false,
        source: ms.length ? 'both' : 'ai_response',
        aiFileNames: as.map((a) => a.row.fileName),
        ...micPart
      });
    } else if (ms.length) {
      const role = ['teacher', 'unknown'].includes(t.role) ? t.role : 'teacher';
      out.push({
        speaker: role === 'unknown' ? '不明' : '受試者',
        role,
        text: String(t.text || '').trim() || micPart.micText,
        time: ms[0].time,
        timeEstimated: true,
        source: 'microphone',
        ...micPart
      });
    }
  }

  // LLM 漏掉的資料補回來，避免遺失：AI 回應照原文、麥克風句子標「不明」
  for (const a of aiItems) {
    if (usedAi.has(a.id)) continue;
    out.push({
      speaker: a.isEnd ? '系統' : a.row.studentName || 'AI 學生',
      role: a.isEnd ? 'system' : 'student',
      text: a.isEnd ? `（與「${a.row.studentName}」的對話結束，結束者：${a.row.endedBy || '未知'}）` : a.text,
      emotion: a.isEnd ? null : a.emotion,
      levelName: a.row.levelName,
      time: a.row.timestamp,
      timeEstimated: false,
      source: 'ai_response',
      aiFileNames: [a.row.fileName]
    });
  }
  for (const m of micItems) {
    if (usedMic.has(m.id)) continue;
    out.push({
      speaker: '不明', role: 'unknown', text: m.row.text, time: m.time, timeEstimated: true, source: 'microphone',
      startSec: Number(m.row.startSec), endSec: Number(m.row.endSec), micText: m.row.text, micSeqs: [m.row.seq]
    });
  }

  // 依時間排序（同時間保留 LLM 給的順序）
  return out
    .map((d, i) => ({ d, i }))
    .sort((x, y) => (new Date(x.d.time || 0) - new Date(y.d.time || 0)) || (x.i - y.i))
    .map(({ d }) => d);
}

async function findLatestConversationRun(uid) {
  const latest = await FullConversation.findOne({ uid })
    .sort({ mergedAt: -1 })
    .select('runId mergedAt micRunId aiRunId model')
    .lean();
  if (!latest) return null;
  const data = await FullConversation.find({ runId: latest.runId }).sort({ seq: 1 }).lean();
  return { ...latest, data };
}

const convInFlight = new Set();

/**
 * 取得某受試者的完整對話：資料庫已有就直接回傳最新一次整合的結果；
 * 沒有才用最新的 microphone_voice + ai_response 交給 LLM 整合；帶 ?force=1 一律重新整合（新增批次，舊批次保留）。
 * 回傳也附上目前最新的 micRunId / aiRunId，讓頁面判斷來源是否在整合後又更新過。
 */
router.post('/conversation/:uid', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  if (!uid) return res.status(400).json({ success: false, message: '缺少受試者編號' });
  const force = req.query.force === '1';
  try {
    const [mic, ai] = await Promise.all([findLatestRun(uid), findLatestAiRun(uid)]);
    const sources = {
      micRunId: mic ? mic.runId : null,
      micCount: mic ? mic.data.length : 0,
      aiRunId: ai ? ai.runId : null,
      aiCount: ai ? ai.data.length : 0
    };
    let latest = force ? null : await findLatestConversationRun(uid);
    const cached = Boolean(latest);
    if (!latest) {
      if (!mic && !ai) throw new Error('這位受試者還沒有麥克風辨識（microphone_voice）與 AI 回應（ai_response）資料，請先完成前兩個步驟');
      if (!mic) throw new Error('這位受試者還沒有麥克風辨識資料（microphone_voice），請先回到「受試者麥克風語音辨識」頁');
      if (!ai) throw new Error('這位受試者還沒有 AI 回應資料（ai_response），請先回到「實際 AI 回應」頁');
      if (convInFlight.has(uid)) {
        return res.status(409).json({ success: false, message: '這位受試者的對話正在整合中，請稍候' });
      }
      convInFlight.add(uid);
      try {
        const turns = await mergeConversation(uid, mic, ai);
        const mergedAt = new Date();
        const runId = `${uid}_${mergedAt.getTime()}`;
        const docs = turns.map((t, i) => ({
          ...t, uid, runId, mergedAt, seq: i, micRunId: mic.runId, aiRunId: ai.runId, model: openaiChat.model
        }));
        if (docs.length) await FullConversation.insertMany(docs);
      } finally {
        convInFlight.delete(uid);
      }
      latest = await findLatestConversationRun(uid);
    }
    res.json({
      success: true,
      uid,
      cached,
      model: latest ? latest.model : openaiChat.model,
      runId: latest ? latest.runId : null,
      mergedAt: latest ? latest.mergedAt : null,
      usedMicRunId: latest ? latest.micRunId : null,
      usedAiRunId: latest ? latest.aiRunId : null,
      sources,
      runCount: (await FullConversation.distinct('runId', { uid })).length,
      data: latest ? latest.data : []
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message || String(e) });
  }
});

// ========== AI 分析（分析 prompt + 資料包）→ analysis_result ==========
const ANALYSIS_SYSTEM = `你是教育研究的資料分析助手。研究情境：師資生（受試者）在 VR 教室扮演老師，面對有不當行為的 AI 學生，練習情緒覺察與班級經營。
使用者會給你一段分析指示（prompt），以及這位受試者整理好的資料（完整對話、VR 中的作答與事件、視線統計、問卷、影片複盤訪談與操作紀錄）。
請依分析指示作答，只根據提供的資料推論，資料不足時直接說明，不要編造。使用繁體中文，以 Markdown 輸出。`;
const resultInFlight = new Set();

function resultView(doc) {
  if (!doc) return null;
  const { inputText, ...rest } = doc; // 資料包全文很長，列表 / 頁面不需要，另外用 ?full=1 取
  return rest;
}

/** 取得某受試者最新一次的分析結果（沒分析過 data 為 null） */
router.get('/result/:uid', async (req, res, next) => {
  try {
    const uid = String(req.params.uid || '').trim();
    const latest = await AnalysisResult.findOne({ uid }).sort({ analyzedAt: -1 }).lean();
    res.json({
      success: true,
      uid,
      runCount: await AnalysisResult.countDocuments({ uid }),
      inProgress: resultInFlight.has(uid),
      data: req.query.full === '1' ? latest : resultView(latest)
    });
  } catch (e) {
    next(e);
  }
});

/** 用指定的分析 prompt 對該受試者做一次 AI 分析，新增一筆 analysis_result（舊的保留） */
router.post('/result/:uid', async (req, res) => {
  const uid = String(req.params.uid || '').trim();
  const promptId = String((req.body && req.body.promptId) || '').trim();
  if (!uid) return res.status(400).json({ success: false, message: '缺少受試者編號' });
  if (!promptId) return res.status(400).json({ success: false, message: '請先選擇分析 prompt' });
  if (resultInFlight.has(uid)) {
    return res.status(409).json({ success: false, message: '這位受試者正在分析中，請稍候' });
  }
  resultInFlight.add(uid);
  try {
    const prompt = await AnalysisPrompt.findById(promptId).lean().catch(() => null);
    if (!prompt) throw new Error('找不到這個分析 prompt，可能已在設定頁被刪除，請重新載入清單');
    const conv = await findLatestConversationRun(uid);
    if (!conv) throw new Error('這位受試者還沒有完整對話（full_conversation），請先回到「完整對話」頁');

    const pkg = await buildAnalysisPackage(uid, conv);
    const { text, usage } = await openaiChat.chatText({
      system: ANALYSIS_SYSTEM,
      user: `# 分析指示\n${prompt.content}\n\n---\n\n${pkg.text}`
    });
    const analyzedAt = new Date();
    const doc = await AnalysisResult.create({
      uid,
      runId: `${uid}_${analyzedAt.getTime()}`,
      analyzedAt,
      promptId: String(prompt._id),
      promptName: prompt.name,
      promptContent: prompt.content,
      model: openaiChat.model,
      conversationRunId: conv.runId,
      inputStats: pkg.stats,
      inputText: pkg.text,
      resultText: text,
      usage
    });
    res.json({
      success: true,
      uid,
      runCount: await AnalysisResult.countDocuments({ uid }),
      data: resultView(doc.toObject())
    });
  } catch (e) {
    res.status(500).json({ success: false, message: e.message || String(e) });
  } finally {
    resultInFlight.delete(uid);
  }
});

module.exports = router;
