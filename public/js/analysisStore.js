/**
 * 分析流程共用的資料暫存（存在 sessionStorage，同一個分頁內的分析各頁都能讀到，關掉分頁就清掉）。
 *
 * 用法（之後的分析頁）：
 *   <script src="/setting/js/analysisStore.js"></script>
 *   const id = AnalysisStore.getSubjectId();
 *   const rows = await AnalysisStore.get('eventdatas');   // 某個 collection 的資料陣列
 *   const all = await AnalysisStore.getAll();             // { key: rows[] }
 *
 * 單一 collection 太大塞不進 sessionStorage（約 5MB 上限）時不會報錯，
 * 該 collection 標記為未快取，get() 時會自動重新向伺服器抓。
 */
(function () {
  const PREFIX = 'analysis:';
  const KEY_SUBJECT = 'analysisSubjectId';
  const KEY_META = PREFIX + 'meta';

  function safeGet(k) {
    try { return sessionStorage.getItem(k); } catch (e) { return null; }
  }
  function safeSet(k, v) {
    try { sessionStorage.setItem(k, v); return true; } catch (e) { return false; }
  }

  function clearCache() {
    try {
      Object.keys(sessionStorage)
        .filter(k => k.startsWith(PREFIX))
        .forEach(k => sessionStorage.removeItem(k));
    } catch (e) { /* ignore */ }
  }

  async function fetchSubject(subjectId) {
    const r = await fetch('/api/analysis/subject/' + encodeURIComponent(subjectId));
    const d = await r.json();
    if (!d.success) throw new Error(d.message || '抓取資料失敗');
    return d;
  }

  /** 抓回該受試者所有 collection 並暫存；回傳 { meta, data } */
  async function load(subjectId) {
    const d = await fetchSubject(subjectId);
    clearCache();
    safeSet(KEY_SUBJECT, subjectId);
    const data = {};
    const meta = {
      subjectId,
      fetchedAt: d.fetchedAt,
      collections: d.collections.map(c => {
        data[c.key] = c.data;
        const cached = safeSet(PREFIX + 'c:' + c.key, JSON.stringify(c.data));
        return { key: c.key, label: c.label, origin: c.origin, count: c.count, truncated: c.truncated, cached };
      })
    };
    safeSet(KEY_META, JSON.stringify(meta));
    return { meta, data };
  }

  function getSubjectId() {
    return (safeGet(KEY_SUBJECT) || '').trim();
  }

  function getMeta() {
    const raw = safeGet(KEY_META);
    if (!raw) return null;
    try {
      const meta = JSON.parse(raw);
      return meta.subjectId === getSubjectId() ? meta : null;
    } catch (e) { return null; }
  }

  /** 取得某個 collection 的資料；沒暫存（或太大沒存進去）就重新向伺服器抓 */
  async function get(key) {
    const raw = safeGet(PREFIX + 'c:' + key);
    if (raw && getMeta()) {
      try { return JSON.parse(raw); } catch (e) { /* fall through */ }
    }
    const subjectId = getSubjectId();
    if (!subjectId) throw new Error('尚未輸入受試者編號');
    const d = await fetchSubject(subjectId);
    const c = d.collections.find(x => x.key === key);
    return c ? c.data : [];
  }

  async function getAll() {
    const meta = getMeta();
    if (!meta) {
      const subjectId = getSubjectId();
      if (!subjectId) throw new Error('尚未輸入受試者編號');
      return (await load(subjectId)).data;
    }
    // 有任何一個沒暫存到就整包重抓一次，不要逐個 collection 各抓一次
    if (meta.collections.some(c => !c.cached)) {
      const d = await fetchSubject(meta.subjectId);
      return Object.fromEntries(d.collections.map(c => [c.key, c.data]));
    }
    const out = {};
    for (const c of meta.collections) out[c.key] = await get(c.key);
    return out;
  }

  /** 後面分析頁自己產生的資料（例如 microphone_voice）也存進來，給再後面的頁面讀；回傳是否存成功 */
  function put(key, data) {
    return safeSet(PREFIX + 'c:' + key, JSON.stringify(data));
  }

  /** 讀 put() 存的資料；沒有就回 null */
  function peek(key) {
    const raw = safeGet(PREFIX + 'c:' + key);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (e) { return null; }
  }

  window.AnalysisStore = { load, get, getAll, getMeta, getSubjectId, clearCache, put, peek };
})();
