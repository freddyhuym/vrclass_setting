const mongoose = require('mongoose');

/**
 * 分析用 prompt（/setting/analysis-prompt 新增、修改；分析流程 /analysis/prompt 挑選要用哪一個）。
 * 純文字，交給 AI 分析受試者歷程資料與完整對話（full_conversation）時當作分析指示。
 */
const analysisPromptSchema = new mongoose.Schema({
  name: { type: String, required: true }, // 顯示名稱，例如「情緒覺察歷程分析 v1」
  description: String, // 用途備註
  content: { type: String, required: true } // prompt 內容（純文字）
}, { timestamps: true, collection: 'analysis_prompt' });

module.exports = mongoose.model('AnalysisPrompt', analysisPromptSchema);
