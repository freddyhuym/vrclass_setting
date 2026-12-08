const express = require('express');
const router = express.Router();
const {
  EventLookingData,
  LookingData,
  EventData,
  AnimeData,
  LookingRangeData,
  EyeSampleData
} = require('../models/vrLegacyData');

/** 設 VR_LOG=1 時在終端機印出每次寫入（筆數多時會洗版，僅建議除錯用） */
function logVrIn(req) {
  if (process.env.VR_LOG !== '1') return;
  const b = req.body || {};
  console.log('[VR 寫入]', req.path, {
    uid: b.uid,
    mission_id: b.mission_id,
    event_id: b.event_id
  });
}

function pickApiKey(body) {
  return body && (body.apikey || body.APIKEY || body.apiKey);
}

/** 若設定 VR_API_KEY 則驗證；未設定則不擋（本機開發） */
function optionalApiKey(req, res, next) {
  const expected = process.env.VR_API_KEY;
  if (!expected || String(expected).trim() === '') return next();
  const got = pickApiKey(req.body) || pickApiKey(req.query);
  if (got !== expected) {
    return res.status(403).json({ error: 'apikey rejected' });
  }
  next();
}

/** 寫入 DB 前複製 body；不存 apikey（舊 Keystone 文件通常不含此欄） */
function bodyDoc(body) {
  const o = Object.assign({}, body);
  delete o.apikey;
  delete o.APIKEY;
  delete o.apiKey;
  return o;
}

// ---------- 上傳（與 Unity UpDataToNode / 場景路徑一致）----------

router.post('/Updatas_Event_Looking', optionalApiKey, async (req, res, next) => {
  try {
    await EventLookingData.create(bodyDoc(req.body));
    logVrIn(req);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.post('/Updatas_Looking', optionalApiKey, async (req, res, next) => {
  try {
    await LookingData.create(bodyDoc(req.body));
    logVrIn(req);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.post('/Updatas_Event', optionalApiKey, async (req, res, next) => {
  try {
    await EventData.create(bodyDoc(req.body));
    logVrIn(req);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.post('/Updatas_Anime', optionalApiKey, async (req, res, next) => {
  try {
    await AnimeData.create(bodyDoc(req.body));
    logVrIn(req);
    res.json({ success: true });
  } catch (e) { next(e); }
});

router.post('/Updatas_LookingRange', optionalApiKey, async (req, res, next) => {
  try {
    await LookingRangeData.create(bodyDoc(req.body));
    logVrIn(req);
    res.json({ success: true });
  } catch (e) { next(e); }
});

// ---------- 高頻眼動資料（Unity EyeSampleRecorder）----------
// 一個請求帶一整包（預設 1 秒的量，約 75~90 筆）：
//   { uid, mission_id, session_id, batch_seq, samples: [ { seq, mission_time, ..., eye: { 左右眼原始欄位 } }, ... ] }
// 寫入時把 eye 裡的欄位攤平到同一層，一筆 sample = eyesampledatas 的一筆文件。

router.post('/Updatas_EyeSamples_Batch', optionalApiKey, async (req, res, next) => {
  try {
    const b = req.body || {};
    const samples = Array.isArray(b.samples) ? b.samples : [];
    if (!samples.length) return res.json({ success: true, inserted: 0 });

    const base = {
      uid: b.uid != null ? String(b.uid) : '',
      mission_id: b.mission_id != null ? String(b.mission_id) : '',
      session_id: b.session_id != null ? String(b.session_id) : '',
      batch_seq: b.batch_seq
    };
    if (!base.session_id) return res.status(400).json({ error: 'session_id required' });

    const docs = [];
    for (const s of samples) {
      if (!s || typeof s !== 'object') continue;
      const { eye, ...rest } = s;
      docs.push(Object.assign({}, base, rest, eye && typeof eye === 'object' ? eye : {}));
    }

    let duplicates = 0;
    try {
      await EyeSampleData.insertMany(docs, { ordered: false });
    } catch (e) {
      // 重送造成的重複(session_id + seq 已存在)不算錯；其他錯誤照常回報
      const writeErrors = e && (e.writeErrors || (e.result && e.result.result && e.result.result.writeErrors)) || [];
      const allDup = writeErrors.length > 0 && writeErrors.every((w) => (w.code || (w.err && w.err.code)) === 11000);
      if (!allDup && !(e && e.code === 11000 && !writeErrors.length)) throw e;
      duplicates = writeErrors.length || 1;
    }
    logVrIn(req);
    res.json({ success: true, inserted: docs.length - duplicates, duplicates });
  } catch (e) { next(e); }
});

function eyeSampleQuery(src) {
  const q = {};
  if (src.uid) q.uid = String(src.uid);
  if (src.mission_id) q.mission_id = String(src.mission_id);
  if (src.session_id) q.session_id = String(src.session_id);
  return q;
}

/** 各場次的筆數與取樣率，用來驗收頻率：GET .../EyeSamples_Stats?uid=xxx */
router.get('/EyeSamples_Stats', optionalApiKey, async (req, res, next) => {
  try {
    const rows = await EyeSampleData.aggregate([
      { $match: eyeSampleQuery(req.query) },
      {
        $group: {
          _id: '$session_id',
          uid: { $first: '$uid' },
          mission_id: { $first: '$mission_id' },
          samples: { $sum: 1 },
          gaze_changed_samples: { $sum: { $cond: [{ $eq: ['$gaze_changed', true] }, 1, 0] } },
          no_eye_data_samples: { $sum: { $cond: [{ $eq: ['$eye_has_data', true] }, 0, 1] } },
          first_realtime: { $min: '$realtime' },
          last_realtime: { $max: '$realtime' },
          first_saved: { $min: '$createdAt' }
        }
      },
      { $sort: { first_saved: 1 } }
    ]).allowDiskUse(true);

    res.json({
      sessions: rows.map((r) => {
        const duration = Number(r.last_realtime) - Number(r.first_realtime);
        const hz = (n) => (duration > 0 ? Math.round((n / duration) * 10) / 10 : null);
        return {
          session_id: r._id,
          uid: r.uid,
          mission_id: r.mission_id,
          first_saved: r.first_saved,
          duration_sec: Math.round(duration * 10) / 10,
          samples: r.samples,
          samples_per_sec: hz(r.samples),
          gaze_changed_per_sec: hz(r.gaze_changed_samples),
          no_eye_data_samples: r.no_eye_data_samples
        };
      })
    });
  } catch (e) { next(e); }
});

const EYE_SAMPLE_CSV_COLUMNS = [
  'uid', 'mission_id', 'session_id', 'seq', 'utc_ms', 'realtime', 'frame', 'frame_dt', 'mission_time',
  'event_id', 'game_stage', 'is_qa', 'game_started', 'look_pda',
  'point_x', 'point_y', 'point_z', 'trigger', 'seat_number', 'point',
  'head_pos_x', 'head_pos_y', 'head_pos_z', 'head_rot_x', 'head_rot_y', 'head_rot_z', 'head_rot_w',
  'cam_pos_x', 'cam_pos_y', 'cam_pos_z', 'cam_rot_x', 'cam_rot_y', 'cam_rot_z', 'cam_rot_w',
  // 眼動視線打到的物件（2026-12-08 新增；是眼動儀的視線，不是頭盔正前方或准心）
  'gaze_valid', 'gaze_eyes', 'target_type', 'target_id', 'target_name', 'target_collider',
  'nearest_student', 'nearest_student_deg', 'pda_active', 'pda_dist', 'pda_gaze_deg', 'pda_held', 'pda_head_deg', 'pda_page', 'speech_seat', 'screen_luma', 'screen_luma_age', 'target_padded', 'target_padded_corr', 'gaze_head_deg',
  'gaze_origin_x', 'gaze_origin_y', 'gaze_origin_z', 'gaze_dir_x', 'gaze_dir_y', 'gaze_dir_z',
  'gaze_hit_x', 'gaze_hit_y', 'gaze_hit_z', 'gaze_hit_dist',
  // 扣掉開場校正驗證平均偏移量之後的判定（原始欄位不變，兩組並存）
  'gaze_corr_yaw_deg', 'gaze_corr_pitch_deg', 'target_type_corr', 'target_id_corr', 'target_name_corr', 'target_collider_corr',
  'nearest_student_corr', 'nearest_student_deg_corr', 'pda_gaze_deg_corr',
  'gaze_dir_corr_x', 'gaze_dir_corr_y', 'gaze_dir_corr_z', 'gaze_hit_corr_x', 'gaze_hit_corr_y', 'gaze_hit_corr_z', 'gaze_hit_dist_corr',
  'eye_has_data', 'gaze_changed', 'source',
  'left_gaze_valid', 'right_gaze_valid', 'left_origin', 'left_direction', 'right_origin', 'right_direction',
  'left_pupil_diameter', 'right_pupil_diameter',
  'left_pupil_diameter_valid', 'right_pupil_diameter_valid',
  'left_pupil_diameter_stale', 'right_pupil_diameter_stale',
  'left_pupil_diameter_unchanged_sec', 'right_pupil_diameter_unchanged_sec',
  'left_pupil_position', 'right_pupil_position', 'left_pupil_position_valid', 'right_pupil_position_valid',
  'sample_time', 'sample_frame'
];

function csvCell(v) {
  if (v === undefined || v === null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

/** 匯出 CSV（邊讀邊送，不會一次載入記憶體）：GET .../EyeSamples_Export?uid=xxx[&mission_id=..][&session_id=..] */
router.get('/EyeSamples_Export', optionalApiKey, async (req, res, next) => {
  try {
    const q = eyeSampleQuery(req.query);
    if (!q.uid && !q.session_id) return res.status(400).json({ error: 'uid or session_id required' });

    const name = 'eye_samples_' + String(q.session_id || q.uid).replace(/[^\w-]/g, '_') + '.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + name + '"');
    res.write('\ufeff' + EYE_SAMPLE_CSV_COLUMNS.join(',') + '\r\n');

    const cursor = EyeSampleData.find(q).sort({ session_id: 1, seq: 1 }).lean().cursor();
    for await (const doc of cursor) {
      const line = EYE_SAMPLE_CSV_COLUMNS.map((c) => csvCell(doc[c])).join(',') + '\r\n';
      if (!res.write(line)) await new Promise((resolve) => res.once('drain', resolve));
    }
    res.end();
  } catch (e) {
    if (res.headersSent) res.end();
    else next(e);
  }
});

// ---------- 下載（Unity PointDownload_Web 用 POST + 期望 JSON message[]）----------

function toLookingMessage(rows) {
  return rows.map((r) => ({
    _id: String(r._id),
    mission_time: r.mission_time != null ? String(r.mission_time) : '',
    z: r.z != null ? String(r.z) : '',
    y: r.y != null ? String(r.y) : '',
    x: r.x != null ? String(r.x) : '',
    point: r.point != null ? String(r.point) : '',
    event_id: r.event_id != null ? String(r.event_id) : '',
    mission_id: r.mission_id != null ? String(r.mission_id) : '',
    uid: r.uid != null ? String(r.uid) : '',
    __v: r.__v != null ? String(r.__v) : '0'
  }));
}

function filterBySession(q, uid, mission_id, event_id) {
  if (uid) q.uid = uid;
  if (mission_id) q.mission_id = mission_id;
  if (event_id) q.event_id = event_id;
}

router.post('/Get_LookingRangeData', optionalApiKey, async (req, res, next) => {
  try {
    const { uid, mission_id, event_id } = req.body;
    const q = {};
    filterBySession(q, uid, mission_id, event_id);
    const rows = await LookingRangeData.find(q).sort({ _id: 1 }).lean();
    res.json({ message: toLookingMessage(rows) });
  } catch (e) { next(e); }
});

function toPointMessage(rows) {
  return rows.map((r) => ({
    _id: String(r._id),
    mission_time: r.mission_time != null ? String(r.mission_time) : '',
    uid: r.uid != null ? String(r.uid) : '',
    track: r.track != null ? String(r.track) : '',
    mission_id: r.mission_id != null ? String(r.mission_id) : '',
    event_id: r.event_id != null ? String(r.event_id) : '',
    point_x: r.point_x != null ? String(r.point_x) : '',
    point_y: r.point_y != null ? String(r.point_y) : '',
    point_z: r.point_z != null ? String(r.point_z) : '',
    point: r.point != null ? String(r.point) : '',
    seat_number: r.seat_number != null ? String(r.seat_number) : '',
    trigger: r.trigger != null ? String(r.trigger) : '',
    function_name: r.function_name != null ? String(r.function_name) : ''
  }));
}

router.post('/Get_EventLookingData_partial', optionalApiKey, async (req, res, next) => {
  try {
    const { uid, mission_id, event_id } = req.body;
    const q = {};
    filterBySession(q, uid, mission_id, event_id);
    const rows = await EventLookingData.find(q).sort({ _id: 1 }).lean();
    const withPoint = rows.filter((r) => r.point_x || r.point_y || r.point_z);
    res.json({ message: toPointMessage(withPoint.length ? withPoint : rows) });
  } catch (e) { next(e); }
});

function toAnimeMessage(rows) {
  return rows.map((r) => ({
    id: String(r._id),
    uid: r.uid != null ? String(r.uid) : '',
    mission_id: r.mission_id != null ? String(r.mission_id) : '',
    event_id: r.event_id != null ? String(r.event_id) : '',
    seat_number: r.seat_number != null ? String(r.seat_number) : '',
    anime_tag: r.anime_tag != null ? String(r.anime_tag) : '',
    time_scale: r.time_scale != null ? String(r.time_scale) : '',
    mission_time: r.mission_time != null ? String(r.mission_time) : '',
    mission_time_sec: r.mission_time_sec != null ? String(r.mission_time_sec) : '',
    function_name: r.function_name != null ? String(r.function_name) : ''
  }));
}

router.post('/Get_AnimeData', optionalApiKey, async (req, res, next) => {
  try {
    const { uid, mission_id, event_id } = req.body;
    const q = {};
    filterBySession(q, uid, mission_id, event_id);
    const rows = await AnimeData.find(q).sort({ _id: 1 }).lean();
    res.json({ message: toAnimeMessage(rows) });
  } catch (e) { next(e); }
});

module.exports = router;
