const mongoose = require('mongoose');

/**
 * 分析流程（/analysis/microphone）對 video/microphone{uid}.wav（受試者麥克風）做語音辨識的逐句結果。
 * 一句一筆；保留歷史版本：每次辨識是一個批次（runId），重新辨識不刪舊資料。
 * 要拿最新一次：找該 uid recognizedAt 最大的那個 runId，再取這個 runId 的所有句子
 * （見 routes/analysis.js 的 findLatestRun）。
 */
const microphoneVoiceSchema = new mongoose.Schema({
  uid: { type: String, required: true, index: true }, // 受試者編號
  runId: { type: String, required: true, index: true }, // 辨識批次編號，同一次辨識的所有句子相同
  recognizedAt: { type: Date, required: true }, // 這次辨識完成的時間，同一批次相同；用來判斷哪一批最新
  fileName: String, // 例如 microphone93.wav
  fileCreatedAt: Date, // 音檔產生（建立）的日期時間
  seq: { type: Number, required: true }, // 這個批次內第幾句（0 起算）
  startSec: { type: Number, required: true }, // 這句在音檔裡的起始時間（秒）
  endSec: { type: Number, required: true },
  text: { type: String, required: true },
  sttModel: String, // 用哪個語音辨識模型，例如 Azure Speech to Text（zh-TW）
  language: String,
  noSpeechProb: Number,
  avgLogprob: Number
}, { timestamps: true, collection: 'microphone_voice' });

microphoneVoiceSchema.index({ runId: 1, seq: 1 }, { unique: true });
microphoneVoiceSchema.index({ uid: 1, recognizedAt: -1 });

module.exports = mongoose.model('MicrophoneVoice', microphoneVoiceSchema);
