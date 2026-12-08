const mongoose = require('mongoose');

/**
 * 分析流程（/analysis/ai-response）從 video/failed_uploads/*_vrconversations_{uid}.json 匯入的 AI 學生回覆。
 * Unity（GPTDemoChat.cs）2026-09-16 起不再 POST vrconversations，改成每則 AI 回覆存一個本機 json；
 * 這裡一個檔案一筆，json 裡的欄位原樣保留，另外記檔名。
 * 保留歷史版本（同 microphone_voice）：每次匯入是一個批次（runId），重新匯入不刪舊資料。
 * 要拿最新一次：找該 userId importedAt 最大的那個 runId，再取這個 runId 的所有資料
 * （見 routes/analysis.js 的 findLatestAiRun）。
 */
const aiResponseSchema = new mongoose.Schema({
  // ---- json 原始欄位 ----
  userId: { type: String, required: true, index: true }, // 受試者編號
  levelName: String,
  studentName: String,
  sttText: String,
  voiceArousal: mongoose.Schema.Types.Mixed,
  textSentiment: mongoose.Schema.Types.Mixed,
  gptResponseText: String, // 開頭可能帶情緒標籤，例如 <angry>
  timestamp: Date, // Unity 寫入的 UTC 時間
  isSessionEnd: Boolean,
  endedBy: String, // AI / 受試者 / null
  // ---- 匯入資訊 ----
  runId: { type: String, required: true, index: true }, // 匯入批次編號，同一次匯入的所有資料相同
  importedAt: { type: Date, required: true }, // 這次匯入的時間，同一批次相同；用來判斷哪一批最新
  fileName: { type: String, required: true }
}, { timestamps: true, collection: 'ai_response' });

aiResponseSchema.index({ runId: 1, fileName: 1 }, { unique: true });
aiResponseSchema.index({ userId: 1, importedAt: -1 });

module.exports = mongoose.model('AiResponse', aiResponseSchema);
