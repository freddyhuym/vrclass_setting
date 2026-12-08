const mongoose = require('mongoose');

/**
 * 與舊版 Keystone vrclassroom_cms 相同之 collection 名稱。
 * 只有 EventData（Updatas_Event）是舊專案裡專門收「表單/問卷答案」的 collection，
 * 欄位對照舊版 vrclassroom_cms 的 models/EventData.js 與 Unity 端 UpDataToNode.UpAns() 送出的欄位。
 * 其餘 4 個（LookingData/LookingRangeData/AnimeData/EventLookingData）是准心座標、
 * 注視範圍、動畫播放紀錄，跟表單答案無關，維持原本 strict:false 的萬用 schema。
 */
const { Schema } = mongoose;

function makeLegacySchema() {
  return new Schema({}, { strict: false, timestamps: true });
}

// Unity Select_QA.cs / VR_Controler_Manager.cs 透過 UDTN_Event 送出（QA_Panel 表單答案，專用 collection）
const eventDataSchema = new Schema({
  // 2026-10-07 起：一題一筆，一個事件(event_id = 一位學生)會有 5 筆
  //   1 覺察(拉桿 0~100) 2 焦慮(拉桿) 3 生氣(拉桿) 4 挑釁性(拉桿) 5 整體心力(選擇題 1~9)
  //   (介面模式三沒有第 1 題；題目文字依 學生行為.csv 而定)
  uid: String,          // 受試者編號
  mission_id: String,   // 關卡名稱（與 script_name 相同）
  event_id: String,     // 第幾個事件 = 第幾位學生
  track: String,        // 第幾軌道
  script_name: String,  // 關卡/劇本名稱
  find_time: String,
  question: String,     // 畫面上顯示的題目文字（舊資料是「4-0-第二題 - 結束」這類識別字串）
  ans: String,           // 作答數值：拉桿 0~100，最後一題選擇題 1~9
  ans_options: String,   // 選項清單
  ans_time: String,      // 作答花費時間
  mission_time: String,  // 遊戲總經過時間
  cognitive: String      // 認知評量欄位（目前 Unity 端多半傳空字串）
}, { strict: false, timestamps: true });

const EventLookingData = mongoose.model('EventLookingData', makeLegacySchema(), 'event_lookingdatas');
const LookingData = mongoose.model('LookingData', makeLegacySchema(), 'lookingdatas');
const EventData = mongoose.model('EventData', eventDataSchema, 'eventdatas');
const AnimeData = mongoose.model('AnimeData', makeLegacySchema(), 'animedatas');
const LookingRangeData = mongoose.model('LookingRangeData', makeLegacySchema(), 'lookingrangedatas');

// 高頻眼動資料（Unity EyeSampleRecorder 每個畫面一筆，每秒打包上傳一次；2026-12-04 新增）
// 筆數很大（10 分鐘約 5 萬筆），所以「不」放進下面的 COLLECTIONS：
// COLLECTIONS 會被分析頁、GPT 摘要整包撈出來，放進去會拖慢那些頁面。要用時走 vrClassroom.js 的 EyeSamples_Export / EyeSamples_Stats。
const eyeSampleSchema = new Schema({}, { strict: false, timestamps: true });
// 同一場(session_id)的同一筆(seq)只存一次：Unity 端上傳逾時重送時不會重複寫入
eyeSampleSchema.index({ session_id: 1, seq: 1 }, { unique: true });
eyeSampleSchema.index({ uid: 1, mission_id: 1 });
const EyeSampleData = mongoose.model('EyeSampleData', eyeSampleSchema, 'eyesampledatas');

const COLLECTIONS = [
  { key: 'event_lookingdatas', Model: EventLookingData },
  { key: 'lookingdatas', Model: LookingData },
  { key: 'eventdatas', Model: EventData },
  { key: 'animedatas', Model: AnimeData },
  { key: 'lookingrangedatas', Model: LookingRangeData }
];

module.exports = {
  EventLookingData,
  LookingData,
  EventData,
  AnimeData,
  LookingRangeData,
  EyeSampleData,
  COLLECTIONS
};
