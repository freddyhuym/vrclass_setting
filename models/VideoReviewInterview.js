const mongoose = require('mongoose');

/**
 * 影片複盤頁（public/custom/video-review.html）影片下方「訪談」區塊的即時語音辨識逐句紀錄。
 * 辨識方式跟 gptrealtime/live-transcript.html 同一套（瀏覽器 WebRTC 直連 OpenAI Realtime transcription，
 * 短效金鑰由 /api/realtime-transcribe/token 發），每辨識完一句就存一筆。
 * 按一次「開始錄音」到「停止」= 同一個 sessionId；tagName 是按下開始錄音那一刻上方時間軸選取的標籤
 * （研究者點了哪個標籤在問），整段錄音的每一句都帶同一個標籤；沒點任何標籤就開始錄，tagName / tagTimeOnVideoSec 留 null。
 * 欄位命名沿用 VideoReviewTranscript.js 的 uid/createdAt 慣例。
 */
const videoReviewInterviewSchema = new mongoose.Schema({
  // /data 資料瀏覽頁靠這個欄位分辨要用哪套顯示邏輯
  type: { type: String, default: 'video_review_interview' },
  uid: { type: String, required: true, index: true },
  sessionId: { type: String, required: true }, // 一次「開始錄音→停止」
  seq: Number, // 這個 sessionId 底下第幾句(1起算)
  text: { type: String, required: true },
  tagName: { type: String, default: null }, // 開始錄音時選取的時間軸標籤；沒選 = null
  tagTimeOnVideoSec: { type: Number, default: null }, // 該標籤在影片軸上的時間點(秒)；沒選 = null
  videoTimeSec: Number, // 開始錄音當下影片播放到第幾秒
  recordStartedAt: Date
}, { timestamps: true });

module.exports = {
  VideoReviewInterview: mongoose.model('VideoReviewInterview', videoReviewInterviewSchema)
};
