const mongoose = require('mongoose');

/**
 * 分析流程最後一步（/analysis/prompt 按「分析」）的 AI 分析結果：一次分析一筆。
 * 保留歷史版本：重新分析不刪舊資料，頁面顯示該 uid analyzedAt 最新的那一筆。
 * prompt 存快照（promptName / promptContent），之後在設定頁修改 prompt 不影響已完成的結果。
 */
const analysisResultSchema = new mongoose.Schema({
  uid: { type: String, required: true, index: true }, // 受試者編號
  runId: { type: String, required: true, unique: true }, // 分析批次編號
  analyzedAt: { type: Date, required: true }, // 分析完成時間；用來判斷哪一筆最新
  promptId: String, // 用的是哪一個 analysis_prompt
  promptName: String,
  promptContent: String,
  model: String, // 分析用的 LLM 模型
  conversationRunId: String, // 用的是哪一批 full_conversation
  inputStats: mongoose.Schema.Types.Mixed, // 送給 AI 的資料各來源筆數、字數
  inputText: String, // 實際送給 AI 的資料包全文（方便事後檢查 AI 看到了什麼）
  resultText: { type: String, required: true }, // AI 分析結果（Markdown）
  usage: mongoose.Schema.Types.Mixed // token 用量
}, { timestamps: true, collection: 'analysis_result' });

analysisResultSchema.index({ uid: 1, analyzedAt: -1 });

module.exports = mongoose.model('AnalysisResult', analysisResultSchema);
