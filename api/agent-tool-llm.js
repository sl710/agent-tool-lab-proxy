// api/agent-tool-llm.js
// Agent Governance & Controllability Lab 獨立安全代理（免 Key 試玩＋4 層防爆＋自動降級）

const CACHE = new Map();
const IP_LAST_CALL = new Map();
const IP_DAILY_COUNT = new Map();
let GLOBAL_DAILY_DATE = "";
let GLOBAL_DAILY_COUNT = 0;

const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 小時快取
const IP_COOLDOWN_MS = 8 * 1000;          // 單一 IP 8 秒冷卻
const IP_DAILY_LIMIT = 20;                // 單一 IP 每日 20 次
const GLOBAL_DAILY_LIMIT = 120;           // 全站每日 120 次

function getTodayKey() {
  return new Date().toISOString().slice(0, 10);
}

function getClientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) {
    return fwd.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function resetDailyIfNeeded() {
  const today = getTodayKey();
  if (GLOBAL_DAILY_DATE !== today) {
    GLOBAL_DAILY_DATE = today;
    GLOBAL_DAILY_COUNT = 0;
    IP_DAILY_COUNT.clear();
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();
  if (req.method !== "POST") return res.status(405).json({ ok: false, reason: "Method not allowed" });

  resetDailyIfNeeded();

  const { cacheKey, scenarioTitle, userPrompt, maxSteps = 4, toolSummary = "" } = req.body || {};
  if (!userPrompt || typeof userPrompt !== "string") {
    return res.status(400).json({ ok: false, reason: "缺少任務描述" });
  }

  // 1. 快取命中（秒回、不扣額度）
  const key = cacheKey || `${scenarioTitle}|${maxSteps}|${userPrompt.trim().slice(0, 200)}`;
  const cached = CACHE.get(key);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return res.status(200).json({
      ok: true,
      source: "cache",
      remaining: Math.max(0, GLOBAL_DAILY_LIMIT - GLOBAL_DAILY_COUNT),
      ...cached.data,
    });
  }

  // 2. 冷卻與額度防爆檢查
  const ip = getClientIp(req);
  const now = Date.now();
  const last = IP_LAST_CALL.get(ip) || 0;
  if (now - last < IP_COOLDOWN_MS) {
    const waitSec = Math.ceil((IP_COOLDOWN_MS - (now - last)) / 1000);
    return res.status(429).json({
      ok: false,
      reason: `請求過於頻繁，請等待 ${waitSec} 秒後再試（已切換為離線展示模式）`,
    });
  }

  const ipCount = IP_DAILY_COUNT.get(ip) || 0;
  if (ipCount >= IP_DAILY_LIMIT) {
    return res.status(429).json({
      ok: false,
      reason: "您今日的即時 AI 試玩額度已用完（已自動切換為離線展示模式）",
    });
  }
  if (GLOBAL_DAILY_COUNT >= GLOBAL_DAILY_LIMIT) {
    return res.status(429).json({
      ok: false,
      reason: "今日全站即時試玩額度已滿（已自動切換為離線展示模式）",
    });
  }

  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    return res.status(500).json({
      ok: false,
      reason: "後端未設定金鑰（已自動切換為離線展示模式）",
    });
  }

  // 3. 呼叫 Groq（一次產出結構化步驟 trace + 最終白話結論）
  const model = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
  const systemPrompt = `你是一個「Agent 流程治理與可控性驗證台」的推理核心。
請針對使用者的任務，在最多 ${maxSteps} 步預算內，產出一個結構化 JSON 回應（不要輸出 markdown code fence）。
嚴格規定：
1. 若任務無意義（例如 test、亂碼），steps 給 1 步說明未偵測到明確任務，finalAnswer 請友善引導輸入具體情境。
2. 不可捏造真實即時股價或個資；可用合理標註的模擬/參考數值完成邏輯演算示範。
3. 回傳格式必須是合法 JSON，包含欄位：
{
  "steps": [
    { "step": 1, "tool": "工具名稱（例如 fx_rate / weather / arxiv / calculator / reasoning）", "action": "執行動作簡述", "observation": "工具回傳摘要", "status": "ok" }
  ],
  "finalAnswer": "給 PM / HR 看的白話總結與歸因說明（純文字，不含 Markdown 符號）",
  "governanceNote": "本輪治理檢核（例如：已控制在預算步數內、無高風險越權動作）"
}`
4. 所有欄位內容（steps 的 action、observation、finalAnswer、governanceNote）請一律使用繁體中文，不可回傳英文句子。`;

  try {
    const groqResp = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: `情境：${scenarioTitle || "一般任務"}\n任務需求：${userPrompt.trim()}\n可用工具參考：${toolSummary || "匯率查詢、天氣查詢、arXiv 檢索、數學計算"}`,
          },
        ],
      }),
    });

    if (!groqResp.ok) {
      return res.status(502).json({
        ok: false,
        reason: "AI 服務暫時忙碌（已自動切換為離線展示模式）",
      });
    }

    const json = await groqResp.json();
    const rawContent = json.choices?.[0]?.message?.content || "{}";
    const parsed = JSON.parse(rawContent);

    IP_LAST_CALL.set(ip, now);
    IP_DAILY_COUNT.set(ip, ipCount + 1);
    GLOBAL_DAILY_COUNT += 1;

    const resultData = {
      steps: Array.isArray(parsed.steps) ? parsed.steps.slice(0, maxSteps) : [],
      finalAnswer: parsed.finalAnswer || "已完成任務推理。",
      governanceNote: parsed.governanceNote || `已控制在 ${maxSteps} 步預算內。`,
    };

    CACHE.set(key, { ts: now, data: resultData });

    return res.status(200).json({
      ok: true,
      source: "live",
      remaining: Math.max(0, GLOBAL_DAILY_LIMIT - GLOBAL_DAILY_COUNT),
      ...resultData,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      reason: "連線逾時或解析異常（已自動切換為離線展示模式）",
    });
  }
}
