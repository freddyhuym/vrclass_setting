const mongoose = require('mongoose');

/**
 * 分析流程（/analysis/conversation）整合出的完整對話：一個發言一筆。
 * 來源是同一位受試者最新一次的 microphone_voice（麥克風辨識，含老師與喇叭播出的 AI 聲音）
 * 與最新一次的 ai_response（Unity 記錄的 AI 學生實際回應），交給 LLM 去重複、標發話人。
 * AI 學生的發言文字一律用 ai_response 原文（不用辨識結果）；老師的發言來自麥克風辨識。
 * 保留歷史版本（同 microphone_voice / ai_response）：每次整合是一個批次（runId），
 * 要拿最新一次：找該 uid mergedAt 最大的那個 runId（見 routes/analysis.js 的 findLatestConversationRun）。
 */
const fullConversationSchema = new mongoose.Schema({
  uid: { type: String, required: true, index: true }, // 受試者編號
  runId: { type: String, required: true, index: true }, // 整合批次編號，同一次整合的所有發言相同
  mergedAt: { type: Date, required: true }, // 這次整合的時間，同一批次相同；用來判斷哪一批最新
  seq: { type: Number, required: true }, // 這個批次內第幾句（0 起算，依時間排序）
  speaker: { type: String, required: true }, // 發話人：受試者（老師）/ AI 學生名字 / 系統 / 不明
  role: { type: String, required: true }, // teacher / student / system / unknown
  text: { type: String, required: true }, // 整理後的發言內容
  emotion: String, // AI 學生回應開頭的情緒標籤，例如 angry
  levelName: String,
  time: Date, // 發言時間：AI 學生用 ai_response.timestamp（精確），老師用錄音起點 + 句子起始秒數推算
  timeEstimated: Boolean, // time 是否為推算值
  startSec: Number, // 對應麥克風音檔裡的秒數（有對到麥克風句子才有）
  endSec: Number,
  source: String, // ai_response / microphone / both
  micText: String, // 對到的麥克風辨識原文（方便比對）
  micSeqs: [Number], // 對到的 microphone_voice seq
  aiFileNames: [String], // 對到的 ai_response 檔名
  micRunId: String, // 用的是哪一批 microphone_voice
  aiRunId: String, // 用的是哪一批 ai_response
  model: String // 整合用的 LLM 模型
}, { timestamps: true, collection: 'full_conversation' });

fullConversationSchema.index({ runId: 1, seq: 1 }, { unique: true });
fullConversationSchema.index({ uid: 1, mergedAt: -1 });

module.exports = mongoose.model('FullConversation', fullConversationSchema);
