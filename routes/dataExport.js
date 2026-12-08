/**
 * 資料瀏覽頁（public/data-browser.html）的「完整匯出」。
 * 資料瀏覽頁本身一次最多只抓 1000 筆，VR 舊版表（animedatas 等）一個受試者就可能幾十萬筆，
 * 所以這裡直接用 MongoDB cursor 邊讀邊寫 CSV 串流給瀏覽器，不把整表載入記憶體。
 *
 * GET /api/data-export/collection?name=<collection>&id=<受試者編號>
 *   單一 collection 的 CSV。筆數超過 ROWS_PER_FILE（Excel 單一工作表上限約 104 萬列）時，
 *   改成回傳 ZIP，裡面切成 _part1.csv、_part2.csv…，避免 Excel 打開時被截掉。
 * GET /api/data-export/all?id=<受試者編號>
 *   所有 collection 打包成一個 ZIP，一個 collection 一個 CSV（＋_summary.csv 列出每表筆數）。
 * id 不填 = 不篩選，匯出整個 collection / 整個資料庫。
 */
const express = require('express');
const { Readable } = require('stream');
const archiver = require('archiver');
const router = express.Router();

const {
  EmotionFeedback,
  ScaleResponse,
  DecisionRecord,
  Physiological,
  ProcessLog,
  WebEventLog,
  SurveyFinalAnswer,
  VrConversation,
  LiveTranscriptSegment
} = require('../models/Record');
const { VideoReviewTranscriptSegment } = require('../models/VideoReviewTranscript');
const { VideoReviewInterview } = require('../models/VideoReviewInterview');
const MicrophoneVoice = require('../models/MicrophoneVoice');
const AiResponse = require('../models/AiResponse');
const FullConversation = require('../models/FullConversation');
const AnalysisResult = require('../models/AnalysisResult');
const { COLLECTIONS: VR_COLLECTIONS, EyeSampleData } = require('../models/vrLegacyData');

// 受試者編號存在哪個欄位：實驗室多模態大多是 userId，分析流程與 VR 舊版表是 uid
const EXPORTS = [
  { Model: WebEventLog, idField: 'userId' },
  { Model: SurveyFinalAnswer, idField: 'userId' },
  { Model: ProcessLog, idField: 'userId' },
  { Model: ScaleResponse, idField: 'userId' },
  { Model: EmotionFeedback, idField: 'userId' },
  { Model: DecisionRecord, idField: 'userId' },
  { Model: Physiological, idField: 'userId' },
  { Model: VrConversation, idField: 'userId' },
  { Model: LiveTranscriptSegment, idField: 'userId' },
  { Model: VideoReviewTranscriptSegment, idField: 'uid' },
  { Model: VideoReviewInterview, idField: 'uid' },
  { Model: MicrophoneVoice, idField: 'uid' },
  { Model: AiResponse, idField: 'userId' },
  { Model: FullConversation, idField: 'uid' },
  { Model: AnalysisResult, idField: 'uid' },
  ...VR_COLLECTIONS.map(({ Model }) => ({ Model, idField: 'uid' })),
  // 高頻眼動資料(Unity EyeSampleRecorder，每個畫面一筆；不在 COLLECTIONS 裡，避免拖慢分析頁)
  { Model: EyeSampleData, idField: 'uid' }
].map((e) => ({ ...e, name: e.Model.collection.name }));

const EXPORT_BY_NAME = Object.fromEntries(EXPORTS.map((e) => [e.name, e]));

// Excel 單一工作表上限 1,048,576 列（含表頭），留一點餘裕
const ROWS_PER_FILE = Number(process.env.EXPORT_ROWS_PER_FILE) || 1000000;
// 欄位用前幾筆推出來（strict:false 的表每筆欄位可能不同）；之後才出現的欄位放進最後的 _other_fields（JSON）
const COLUMN_SAMPLE_SIZE = 2000;
const BATCH_SIZE = 2000;

function buildQuery(entry, id) {
  return id ? { [entry.idField]: id } : {};
}

function csvCell(value) {
  let text;
  if (value === undefined || value === null) text = '';
  else if (value instanceof Date) text = value.toISOString();
  else if (typeof value === 'object') {
    // ObjectId 等 BSON 型別有自己的 toString；一般物件/陣列轉 JSON
    text = value._bsontype ? String(value) : JSON.stringify(value);
  } else text = String(value);
  return '"' + text.replace(/"/g, '""') + '"';
}

async function sampleColumns(entry, query) {
  const docs = await entry.Model.collection
    .find(query)
    .sort({ _id: 1 })
    .limit(COLUMN_SAMPLE_SIZE)
    .toArray();
  const keys = new Set();
  docs.forEach((d) => Object.keys(d).forEach((k) => keys.add(k)));
  keys.delete('__v');
  const columns = ['_id', ...[...keys].filter((k) => k !== '_id')];
  return columns;
}

/** 產生 CSV 文字片段的 async generator；skip/limit 用來切 part（依 _id 排序，順序固定） */
async function* csvChunks(entry, query, columns, { skip = 0, limit = 0, isClosed } = {}) {
  const known = new Set([...columns, '__v']);
  const header = [...columns, '_other_fields'];
  yield '\uFEFF' + header.map(csvCell).join(',') + '\r\n';

  let cursor = entry.Model.collection.find(query).sort({ _id: 1 }).batchSize(BATCH_SIZE);
  if (skip) cursor = cursor.skip(skip);
  if (limit) cursor = cursor.limit(limit);
  try {
    let buf = '';
    let n = 0;
    while (await cursor.hasNext()) {
      if (isClosed && isClosed()) break;
      const doc = await cursor.next();
      let other = null;
      for (const k of Object.keys(doc)) {
        if (!known.has(k)) (other || (other = {}))[k] = doc[k];
      }
      buf += columns.map((c) => csvCell(doc[c])).join(',') + ',' + csvCell(other) + '\r\n';
      if (++n % 500 === 0) {
        yield buf;
        buf = '';
      }
    }
    if (buf) yield buf;
  } finally {
    await cursor.close().catch(() => {});
  }
}

function safeName(s) {
  return String(s).replace(/[\\/:*?"<>|\s]+/g, '-');
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function setDownloadHeaders(res, fileName, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
  );
}

/** 把一個 collection 加進 zip；超過 ROWS_PER_FILE 就切成多個 part */
async function appendCollectionToZip(archive, entry, id, isClosed) {
  const query = buildQuery(entry, id);
  const count = await entry.Model.collection.countDocuments(query);
  if (count === 0) return 0;
  const columns = await sampleColumns(entry, query);
  const parts = Math.ceil(count / ROWS_PER_FILE);
  for (let p = 0; p < parts; p++) {
    const name = parts === 1 ? `${entry.name}.csv` : `${entry.name}_part${p + 1}.csv`;
    const stream = Readable.from(
      csvChunks(entry, query, columns, {
        skip: p * ROWS_PER_FILE,
        limit: ROWS_PER_FILE,
        isClosed
      })
    );
    archive.append(stream, { name });
  }
  return count;
}

function newZip(res, onError) {
  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('warning', (err) => console.warn('[data-export] zip warning', err));
  archive.on('error', onError);
  archive.pipe(res);
  return archive;
}

router.get('/collection', async (req, res, next) => {
  const entry = EXPORT_BY_NAME[String(req.query.name || '')];
  if (!entry) {
    return res.status(400).json({ success: false, message: '不支援的 collection: ' + req.query.name });
  }
  const id = String(req.query.id || '').trim();
  let closed = false;
  req.on('close', () => { closed = true; });
  const isClosed = () => closed;

  try {
    const query = buildQuery(entry, id);
    const count = await entry.Model.collection.countDocuments(query);
    const base = safeName([entry.name, id && `uid-${id}`, today()].filter(Boolean).join('_'));

    if (count > ROWS_PER_FILE) {
      setDownloadHeaders(res, base + '.zip', 'application/zip');
      const archive = newZip(res, (err) => { console.error('[data-export]', err); res.destroy(err); });
      await appendCollectionToZip(archive, entry, id, isClosed);
      await archive.finalize();
      return;
    }

    const columns = await sampleColumns(entry, query);
    setDownloadHeaders(res, base + '.csv', 'text/csv; charset=utf-8');
    const stream = Readable.from(csvChunks(entry, query, columns, { isClosed }));
    stream.on('error', (err) => { console.error('[data-export]', err); res.destroy(err); });
    stream.pipe(res);
  } catch (e) {
    if (res.headersSent) res.destroy(e);
    else next(e);
  }
});

router.get('/all', async (req, res, next) => {
  const id = String(req.query.id || '').trim();
  let closed = false;
  req.on('close', () => { closed = true; });
  const isClosed = () => closed;

  try {
    const base = safeName([id ? `uid-${id}` : 'all', 'all-collections', today()].join('_'));
    setDownloadHeaders(res, base + '.zip', 'application/zip');
    const archive = newZip(res, (err) => { console.error('[data-export]', err); res.destroy(err); });

    const summary = [];
    for (const entry of EXPORTS) {
      if (closed) break;
      const count = await appendCollectionToZip(archive, entry, id, isClosed);
      summary.push([entry.name, entry.idField, count]);
    }
    const summaryCsv = '\uFEFF' + [['collection', 'id_field', 'rows'], ...summary]
      .map((r) => r.map(csvCell).join(','))
      .join('\r\n');
    archive.append(summaryCsv, { name: '_summary.csv' });
    await archive.finalize();
  } catch (e) {
    if (res.headersSent) res.destroy(e);
    else next(e);
  }
});

/** 給前端算預估筆數用 */
router.get('/count', async (req, res, next) => {
  try {
    const id = String(req.query.id || '').trim();
    const name = String(req.query.name || '');
    const targets = name ? [EXPORT_BY_NAME[name]].filter(Boolean) : EXPORTS;
    let total = 0;
    for (const entry of targets) {
      total += await entry.Model.collection.countDocuments(buildQuery(entry, id));
    }
    res.json({ success: true, total });
  } catch (e) { next(e); }
});

module.exports = router;
