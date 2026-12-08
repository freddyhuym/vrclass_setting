/**
 * OpenAI Chat Completions（JSON 模式）：回傳剖析好的 JSON 物件。
 * 分析流程整合完整對話用（routes/analysis.js）。模型可用 OPENAI_MERGE_MODEL 覆寫。
 */
const model = process.env.OPENAI_MERGE_MODEL || 'gpt-4.1';

function isConfigured() {
  return Boolean((process.env.OPENAI_API_KEY || '').trim());
}

async function chat({ system, user, temperature, json }) {
  const apiKey = (process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) throw new Error('伺服器未設定 OPENAI_API_KEY');
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model,
      temperature,
      ...(json ? { response_format: { type: 'json_object' } } : {}),
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    })
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.error) {
    throw new Error('OpenAI 請求失敗：' + ((j && j.error && j.error.message) || ('HTTP ' + r.status)));
  }
  const text = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  if (!text) throw new Error('OpenAI 回傳內容為空');
  return { text, usage: j.usage };
}

async function chatJson({ system, user, temperature = 0 }) {
  const { text, usage } = await chat({ system, user, temperature, json: true });
  try {
    return { json: JSON.parse(text), usage };
  } catch {
    throw new Error('OpenAI 回傳的不是合法 JSON');
  }
}

/** 一般文字回覆（分析結果用 Markdown） */
function chatText({ system, user, temperature = 0.3 }) {
  return chat({ system, user, temperature, json: false });
}

module.exports = { isConfigured, chatJson, chatText, model };
