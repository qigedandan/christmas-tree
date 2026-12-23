// Cloudflare Worker API for permanent, duplicate-checked Christmas wishes (100% Free Tier: Workers + D1)

const ALLOWED_THEMES = new Set(["classic", "frost", "rose", "aurora"]);
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no ambiguous 0/O/1/i/l
const DEFAULT_MSG = "愿此刻星光与温暖，常伴你左右";
const RATE_LIMIT_WINDOW_SEC = 60;
const RATE_LIMIT_MAX_WRITES = 10;

function normalizeName(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ");
}

function makeNameKey(name) {
  return normalizeName(name).toLowerCase();
}

function generateCode(length = 6) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowedList = String(env.ALLOWED_ORIGINS || "https://qigedandan.github.io")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let allowOrigin = "";
  if (origin) {
    if (
      allowedList.some((prefix) => origin === prefix || origin.startsWith(`${prefix}:`))
    ) {
      allowOrigin = origin;
    }
  } else {
    allowOrigin = allowedList[0] || "*";
  }

  return {
    "Access-Control-Allow-Origin": allowOrigin || allowedList[0] || "https://qigedandan.github.io",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": status === 200 ? "public, max-age=15" : "no-store",
      ...cors
    }
  });
}

async function checkRateLimit(env, request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await sha256Hex(`xmas:${ip}`);
  const nowSec = Math.floor(Date.now() / 1000);

  const row = await env.DB.prepare(
    "SELECT window_start, count FROM rate_limits WHERE ip_hash = ?"
  ).bind(ipHash).first();

  if (!row || nowSec - row.window_start >= RATE_LIMIT_WINDOW_SEC) {
    await env.DB.prepare(
      "INSERT INTO rate_limits (ip_hash, window_start, count) VALUES (?, ?, 1) " +
      "ON CONFLICT(ip_hash) DO UPDATE SET window_start = excluded.window_start, count = 1"
    ).bind(ipHash, nowSec).run();
    return true;
  }

  if (row.count >= RATE_LIMIT_MAX_WRITES) {
    return false;
  }

  await env.DB.prepare(
    "UPDATE rate_limits SET count = count + 1 WHERE ip_hash = ?"
  ).bind(ipHash).run();
  return true;
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    try {
      // Health check
      if (path === "/api/health" && request.method === "GET") {
        return json({ ok: true, service: "christmas-wishes-api" }, 200, cors);
      }

      // Duplicate name check: GET /api/wishes/check?name=...
      if (path === "/api/wishes/check" && request.method === "GET") {
        const name = normalizeName(url.searchParams.get("name"));
        if (!name) {
          return json({ ok: false, error: "请输入名称" }, 400, cors);
        }
        const nameKey = makeNameKey(name);
        const existing = await env.DB.prepare(
          "SELECT code, name FROM wishes WHERE name_key = ?"
        ).bind(nameKey).first();

        return json(
          existing
            ? { ok: true, exists: true, name: existing.name, code: existing.code }
            : { ok: true, exists: false, name },
          200,
          cors
        );
      }

      // Fetch a wish by random code OR name: GET /api/wishes?to=...
      if (path === "/api/wishes" && request.method === "GET") {
        const to = normalizeName(url.searchParams.get("to"));
        if (!to) {
          return json({ ok: false, error: "缺少 to 参数" }, 400, cors);
        }
        const key = to.toLowerCase();
        const row = await env.DB.prepare(
          "SELECT code, name, msg, theme, created_at FROM wishes WHERE code = ? OR name_key = ? LIMIT 1"
        ).bind(key, key).first();

        if (!row) {
          return json({ ok: false, found: false, error: "未找到对应的祝福" }, 404, cors);
        }
        return json({ ok: true, found: true, ...row }, 200, cors);
      }

      // Create a permanent wish (duplicate names rejected by UNIQUE constraint!)
      if (path === "/api/wishes" && request.method === "POST") {
        const allowed = await checkRateLimit(env, request);
        if (!allowed) {
          return json({ ok: false, error: "提交太频繁啦，请 1 分钟后再试" }, 429, cors);
        }

        let body;
        try {
          body = await request.json();
        } catch {
          return json({ ok: false, error: "请求格式不正确" }, 400, cors);
        }

        const name = normalizeName(body?.name);
        const msg = String(body?.msg || "").trim() || DEFAULT_MSG;
        const theme = ALLOWED_THEMES.has(body?.theme) ? body.theme : "classic";

        if (!name) {
          return json({ ok: false, error: "请填写收件人名称（用于防重名和查询）" }, 400, cors);
        }
        if (name.length > 24) {
          return json({ ok: false, error: "名称最多 24 个字符" }, 400, cors);
        }
        if (msg.length > 120) {
          return json({ ok: false, error: "祝福语最多 120 个字符" }, 400, cors);
        }

        const nameKey = makeNameKey(name);

        // Friendly early duplicate check
        const dup = await env.DB.prepare(
          "SELECT code, name FROM wishes WHERE name_key = ?"
        ).bind(nameKey).first();
        if (dup) {
          return json(
            {
              ok: false,
              duplicate: true,
              error: `「${dup.name}」的祝福已存在，不能重复添加`,
              existing_code: dup.code
            },
            409,
            cors
          );
        }

        // Insert with generated random short code (retry on rare code collision)
        const base = String(env.SITE_BASE_URL || "https://qigedandan.github.io/christmas-tree/");
        for (let attempt = 0; attempt < 6; attempt++) {
          const code = generateCode(attempt < 4 ? 6 : 8);
          try {
            await env.DB.prepare(
              "INSERT INTO wishes (code, name, name_key, msg, theme) VALUES (?, ?, ?, ?, ?)"
            ).bind(code, name, nameKey, msg, theme).run();

            const codeUrl = `${base}?to=${encodeURIComponent(code)}`;
            const nameUrl = `${base}?to=${encodeURIComponent(name)}`;
            return json(
              {
                ok: true,
                code,
                name,
                msg,
                theme,
                code_url: codeUrl,
                name_url: nameUrl
              },
              201,
              cors
            );
          } catch (err) {
            const message = String(err?.message || err);
            if (message.includes("wishes.name_key")) {
              return json(
                { ok: false, duplicate: true, error: `「${name}」的祝福已存在，不能重复添加` },
                409,
                cors
              );
            }
            if (message.includes("wishes.code")) {
              continue; // retry with another random code
            }
            throw err;
          }
        }

        return json({ ok: false, error: "生成随机编号失败，请稍后重试" }, 500, cors);
      }

      return json({ ok: false, error: "Not found" }, 404, cors);
    } catch (err) {
      return json({ ok: false, error: "服务暂时不可用，请稍后重试" }, 500, cors);
    }
  }
};
