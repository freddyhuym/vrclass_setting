/**
 * 分析流程最後一步（/analysis/prompt 的「分析」）要交給 AI 的資料包：把受試者所有資料整理成一份純文字。
 * 原始資料太大不能直接送（uid 93 約 6.8 萬筆、二十多 MB，大多是每幀的視線 / 動畫紀錄），所以：
 *   - 筆數少的（作答、問卷、訪談、網頁 / 複盤操作）去掉雜訊欄位後全部列出；
 *   - 每幀紀錄（event_lookingdatas 的 UpLookings、lookingrangedatas、animedatas）只給統計與 10 秒一格的時間軸；
 *   - lookingdatas 與 event_lookingdatas 的視線內容重複，只列筆數。
 */
const { COLLECTIONS: LEGACY_COLLECTIONS } = require('../models/vrLegacyData');
const { ProcessLog, WebEventLog, SurveyFinalAnswer } = require('../models/Record');
const { VideoReviewInterview } = require('../models/VideoReviewInterview');

const LegacyModel = Object.fromEntries(LEGACY_COLLECTIONS.map(({ key, Model }) => [key, Model]));
const BUCKET_SEC = 10;

const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const round = (n, d = 2) => (n == null ? '' : Number(n.toFixed(d)));
const clean = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
// 「九宮格 : 中右」→「中右」、「指　向 : 沒有指向學生」→「沒有指向學生」
const after = (s) => clean(String(s || '').split(/[:：]/).pop());

function twTime(d) {
  return d ? new Date(d).toLocaleString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }) : '';
}

function stats(values) {
  const v = values.filter((x) => x != null);
  if (!v.length) return null;
  const sum = v.reduce((s, x) => s + x, 0);
  return { n: v.length, mean: sum / v.length, min: Math.min(...v), max: Math.max(...v) };
}

/** 次數分佈 → 「中右 41%、沒有看九宮格內 35%…」 */
function dist(values, top = 6) {
  const m = new Map();
  values.filter(Boolean).forEach((v) => m.set(v, (m.get(v) || 0) + 1));
  const total = values.length || 1;
  return [...m].sort((a, b) => b[1] - a[1]).slice(0, top)
    .map(([k, c]) => `${k} ${Math.round((c / total) * 100)}%`).join('、');
}

function mode(values) {
  const m = new Map();
  values.filter(Boolean).forEach((v) => m.set(v, (m.get(v) || 0) + 1));
  let best = '';
  let bc = 0;
  m.forEach((c, k) => { if (c > bc) { best = k; bc = c; } });
  return best;
}

function section(title, lines) {
  return `## ${title}\n${lines.length ? lines.join('\n') : '（無資料）'}`;
}

/** 完整對話（full_conversation 最新一批） */
function conversationSection(conv) {
  if (!conv) return section('完整對話（full_conversation）', []);
  const lines = conv.data.map((r) => {
    const t = r.time ? new Date(r.time).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' }) : '';
    const emo = r.emotion ? `（情緒:${r.emotion}）` : '';
    return `[${r.timeEstimated ? '≈' : ''}${t}] ${r.speaker}${emo}：${clean(r.text)}`;
  });
  return section(`完整對話（full_conversation，批次 ${conv.runId}；受試者扮演老師，其餘為 AI 學生）`, lines);
}

async function buildAnalysisPackage(uid, conv) {
  const q = { uid };
  const [eventLooking, lookingCount, eventData, anime, range, surveys, webEvents, processLogs, interviews] = await Promise.all([
    LegacyModel.event_lookingdatas.find(q)
      .select('event_id mission_time_sec function_name direction point trigger pda track event_anime_play judge question ans ans_time find_time_sec seat_number pupil_radius')
      .lean(),
    LegacyModel.lookingdatas.countDocuments(q),
    LegacyModel.eventdatas.find(q).select('event_id track question ans ans_time mission_time find_time createdAt').sort({ createdAt: 1 }).lean(),
    LegacyModel.animedatas.find(q).select('seat_number anime_tag').lean(),
    LegacyModel.lookingrangedatas.find(q).select('event_id point pupil_radius').lean(),
    SurveyFinalAnswer.find({ userId: uid }).sort({ submittedAt: 1 }).lean(),
    WebEventLog.find({ userId: uid }).sort({ timestamp: 1 }).lean(),
    ProcessLog.find({ userId: uid }).sort({ timestamp: 1 }).lean(),
    VideoReviewInterview.find({ uid }).sort({ createdAt: 1 }).lean()
  ]);

  const parts = [`# 受試者 ${uid} 的分析資料`, conversationSection(conv)];

  // ---- VR 中的作答（eventdatas：一個事件 = 一位學生，每題一筆） ----
  parts.push(section('VR 中的事件作答（eventdatas；event_id = 第幾位學生；拉桿 0~100，最後一題選擇題 1~9）',
    eventData.map((r) => (clean(r.question) || clean(r.ans)
      ? `event ${clean(r.event_id) || '?'}｜任務時間 ${clean(r.mission_time)}s｜${clean(r.question)}｜答 ${clean(r.ans)}｜作答耗時 ${clean(r.ans_time)}s`
      // 只有 find_time 的那筆 = 找到該位學生的時間點
      : `找到學生｜任務時間 ${clean(r.find_time)}s`))));

  // ---- 關鍵事件（event_lookingdatas 中非每幀的紀錄：開始、找到學生、問卷、覺察判斷） ----
  const keyRows = eventLooking
    .filter((r) => !['UpLookings', 'UpLooking_Pda'].includes(r.function_name) && (clean(r.judge) || clean(r.question) || clean(r.find_time_sec)))
    .sort((a, b) => num(a.mission_time_sec) - num(b.mission_time_sec));
  parts.push(section('VR 關鍵事件時間軸（event_lookingdatas；任務時間為秒）',
    keyRows.map((r) => [
      `${round(num(r.mission_time_sec), 1)}s`,
      `event ${r.event_id}`,
      r.function_name,
      clean(r.judge),
      clean(r.question) && `題目:${clean(r.question)}`,
      clean(r.ans) && `答:${clean(r.ans)}`,
      clean(r.find_time_sec) && `找到學生耗時:${clean(r.find_time_sec)}s`,
      clean(r.seat_number)
    ].filter(Boolean).join('｜'))));

  // ---- 視線 / 指向 / 瞳孔：每幀資料，依事件統計 + 10 秒時間軸 ----
  const frames = eventLooking.filter((r) => r.function_name === 'UpLookings');
  const pdaRows = eventLooking.filter((r) => r.function_name === 'UpLooking_Pda');
  const byEvent = new Map();
  frames.forEach((r) => {
    const k = clean(r.event_id) || '?';
    if (!byEvent.has(k)) byEvent.set(k, []);
    byEvent.get(k).push(r);
  });
  const gazeLines = [];
  [...byEvent].sort((a, b) => num(a[0]) - num(b[0])).forEach(([ev, rows]) => {
    const t = rows.map((r) => num(r.mission_time_sec)).filter((x) => x != null);
    const pupil = stats(rows.map((r) => num(r.pupil_radius)));
    const pdaEv = pdaRows.filter((r) => clean(r.event_id) === ev);
    gazeLines.push(`event ${ev}：任務時間 ${round(Math.min(...t), 1)}–${round(Math.max(...t), 1)}s，${rows.length} 幀`
      + `｜注視九宮格：${dist(rows.map((r) => after(r.direction)))}`
      + `｜指向：${dist(rows.map((r) => after(r.point)))}`
      + `｜扳機按下 ${rows.filter((r) => /按下/.test(r.trigger)).length} 幀`
      + `｜看 PDA ${pdaEv.filter((r) => /有看/.test(r.pda)).length}/${pdaEv.length} 次`
      + (pupil ? `｜瞳孔半徑 平均 ${round(pupil.mean, 3)}（${round(pupil.min, 3)}–${round(pupil.max, 3)}）` : ''));
  });
  parts.push(section('視線與指向統計（event_lookingdatas 每幀資料，依事件）', gazeLines));

  const buckets = new Map();
  frames.forEach((r) => {
    const t = num(r.mission_time_sec);
    if (t == null) return;
    const b = Math.floor(t / BUCKET_SEC);
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(r);
  });
  parts.push(section(`視線時間軸（每 ${BUCKET_SEC} 秒一格：事件｜最常注視的九宮格｜指向｜扳機｜事件動畫狀態｜平均瞳孔半徑）`,
    [...buckets].sort((a, b) => a[0] - b[0]).map(([b, rows]) => {
      const p = stats(rows.map((r) => num(r.pupil_radius)));
      return `${b * BUCKET_SEC}–${(b + 1) * BUCKET_SEC}s｜event ${mode(rows.map((r) => clean(r.event_id)))}`
        + `｜${mode(rows.map((r) => after(r.direction)))}`
        + `｜${mode(rows.map((r) => after(r.point)))}`
        + `｜${rows.some((r) => /按下/.test(r.trigger)) ? '有按扳機' : '未按扳機'}`
        + `｜${mode(rows.map((r) => clean(r.event_anime_play)))}`
        + `｜${p ? round(p.mean, 3) : ''}`;
    })));

  // ---- 注視範圍、學生動畫：只給分佈 ----
  const rangePupil = stats(range.map((r) => num(r.pupil_radius)));
  parts.push(section('注視範圍（lookingrangedatas，point 為教室注視區塊編號）', range.length ? [
    `${range.length} 筆｜最常注視區塊：${dist(range.map((r) => clean(r.point)), 10)}`
      + (rangePupil ? `｜瞳孔半徑平均 ${round(rangePupil.mean, 3)}` : '')
  ] : []));
  const seatMap = new Map();
  anime.forEach((r) => {
    const s = clean(r.seat_number);
    if (!seatMap.has(s)) seatMap.set(s, []);
    seatMap.get(s).push(clean(r.anime_tag));
  });
  parts.push(section('學生動畫播放（animedatas，依座位統計各動畫占比）',
    [...seatMap].sort((a, b) => num(a[0]) - num(b[0])).map(([s, tags]) => `座位 ${s}：${dist(tags, 4)}`)));
  parts.push(`## 其他\nlookingdatas：${lookingCount} 筆（與 event_lookingdatas 的視線資料重複，略）`);

  // ---- 網頁：問卷、操作、影片複盤 ----
  parts.push(section('網頁問卷最終答案（survey_final_answer）', surveys.flatMap((s) => [
    `【${clean(s.surveyName)}】提交時間 ${twTime(s.submittedAt || s.timestamp)}`,
    ...(s.answers || []).map((a) => `  ${clean(a.questionTitle)}：${Array.isArray(a.answer) ? a.answer.join('、') : clean(a.answer)}`)
  ])));
  parts.push(section('影片複盤訪談（video_review_interview：受試者看自己的錄影時，針對時間軸標籤說的話）',
    interviews.map((r) => `[影片 ${round(num(r.videoTimeSec), 1)}s｜標籤 ${clean(r.tagName)}] ${clean(r.text)}`)));
  parts.push(section('影片複盤操作紀錄（process）', processLogs.map((r) => {
    const d = r.details || {};
    return `${twTime(r.timestamp)}｜${r.action}｜${clean(d.description)}${d.tagName ? '｜' + clean(d.tagName) : ''}${d.tagTimeOnVideoSec != null ? `｜影片 ${round(d.tagTimeOnVideoSec, 1)}s` : ''}`;
  })));
  parts.push(section('網頁操作紀錄（web_event）', webEvents.map((r) =>
    [twTime(r.timestamp), clean(r.pageName), clean(r.eventName), clean(r.targetText), clean(r.contentName), r.afterValue != null && clean(r.afterValue) ? '值:' + clean(r.afterValue).slice(0, 80) : '']
      .filter(Boolean).join('｜'))));

  const text = parts.join('\n\n');
  return {
    text,
    stats: {
      chars: text.length,
      full_conversation: conv ? conv.data.length : 0,
      event_lookingdatas: eventLooking.length,
      lookingdatas: lookingCount,
      eventdatas: eventData.length,
      animedatas: anime.length,
      lookingrangedatas: range.length,
      survey_final_answer: surveys.length,
      web_event: webEvents.length,
      process: processLogs.length,
      video_review_interview: interviews.length
    }
  };
}

module.exports = { buildAnalysisPackage };
