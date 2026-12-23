// Cloudflare Worker API for multi-envelope Christmas Wishes tree (100% Free Tier: Workers + D1)

const ALLOWED_THEMES = new Set(["classic", "frost", "rose", "aurora"]);
const ALLOWED_BADGES = new Set(["🎄", "🎅", "🍑", "🎁", "⛄", "⭐", "❤️", "🦌", "✨", "🔔", "🧣", "❄️"]);
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"; // no ambiguous 0/O/1/i/l
const DEFAULT_MSG = "愿此刻星光与温暖，常伴你左右";
const DEFAULT_SENDER = "匿名好友";
const MAX_TREE_ENVELOPES = 12;
const RATE_LIMIT_WINDOW_SEC = 60;
const RATE_LIMIT_MAX_WRITES = 20;

function normalizeText(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ");
}

function makeKey(raw) {
  return normalizeText(raw).toLowerCase();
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
    if (allowedList.some((prefix) => origin === prefix || origin.startsWith(`${prefix}:`))) {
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
      "Cache-Control": "no-store",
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

function serializeEnvelope(row) {
  return {
    code: row.code,
    recipient: row.recipient,
    sender: row.sender || DEFAULT_SENDER,
    msg: row.msg,
    theme: row.theme || "classic",
    badge: row.badge || "🎄",
    opened_count: Number(row.opened_count || 0),
    likes: Number(row.likes || 0),
    reply: row.reply || "",
    created_at: row.created_at
  };
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const base = String(env.SITE_BASE_URL || "https://qigedandan.github.io/christmas-tree/");

    try {
      // Health check
      if (path === "/api/health" && request.method === "GET") {
        return json({ ok: true, service: "christmas-wishes-api", version: 2 }, 200, cors);
      }

      // ---------- v2 Multi-Envelope API ----------

      // Inbox lookup by recipient name: GET /api/inbox?name=...
      if (path === "/api/inbox" && request.method === "GET") {
        const name = normalizeText(url.searchParams.get("name"));
        if (!name) return json({ ok: false, error: "请输入你的名字" }, 400, cors);
        const key = makeKey(name);
        const res = await env.DB.prepare(
          "SELECT code, recipient, sender, msg, theme, badge, opened_count, likes, reply, created_at " +
          "FROM envelopes WHERE recipient_key = ? ORDER BY id DESC LIMIT ?"
        ).bind(key, MAX_TREE_ENVELOPES).all();

        const items = (res.results || []).map(serializeEnvelope);
        const combinedCodes = items.map((i) => i.code).join(",");
        return json(
          {
            ok: true,
            name,
            count: items.length,
            envelopes: items,
            combined_url: items.length ? `${base}?to=${encodeURIComponent(combinedCodes)}` : ""
          },
          200,
          cors
        );
      }

      // Fetch one or multiple envelopes by comma-separated codes OR single recipient name:
      // GET /api/envelopes?to=abc123,def456  OR  ?codes=abc123,def456  OR  ?to=小明
      if (path === "/api/envelopes" && request.method === "GET") {
        const raw = normalizeText(url.searchParams.get("codes") || url.searchParams.get("to"));
        if (!raw) return json({ ok: false, error: "缺少 to/codes 参数" }, 400, cors);

        const parts = [...new Set(raw.split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, MAX_TREE_ENVELOPES);
        if (parts.length === 0) {
          return json({ ok: false, error: "参数为空" }, 400, cors);
        }

        // First try matching codes
        const placeholders = parts.map(() => "?").join(",");
        const byCodes = await env.DB.prepare(
          `SELECT code, recipient, sender, msg, theme, badge, opened_count, likes, reply, created_at
           FROM envelopes WHERE code IN (${placeholders})`
        ).bind(...parts).all();

        let rows = byCodes.results || [];
        // Preserve URL order for codes
        if (rows.length > 0) {
          const order = new Map(parts.map((c, idx) => [c, idx]));
          rows.sort((a, b) => (order.get(a.code) ?? 999) - (order.get(b.code) ?? 999));
        } else if (parts.length === 1) {
          // Fallback: treat single token as recipient name -> return ALL envelopes for that person
          const byName = await env.DB.prepare(
            "SELECT code, recipient, sender, msg, theme, badge, opened_count, likes, reply, created_at " +
            "FROM envelopes WHERE recipient_key = ? ORDER BY id DESC LIMIT ?"
          ).bind(parts[0], MAX_TREE_ENVELOPES).all();
          rows = byName.results || [];
        }

        if (rows.length === 0) {
          return json({ ok: false, found: false, envelopes: [], error: "未找到对应的祝福信封" }, 404, cors);
        }

        const items = rows.map(serializeEnvelope);
        return json(
          {
            ok: true,
            found: true,
            count: items.length,
            envelopes: items,
            combined_url: `${base}?to=${encodeURIComponent(items.map((i) => i.code).join(","))}`
          },
          200,
          cors
        );
      }

      // Check duplicate (recipient + sender) pair: GET /api/envelopes/check?recipient=...&sender=...
      if (path === "/api/envelopes/check" && request.method === "GET") {
        const recipient = normalizeText(url.searchParams.get("recipient"));
        const sender = normalizeText(url.searchParams.get("sender")) || DEFAULT_SENDER;
        if (!recipient) return json({ ok: false, error: "请输入收件人" }, 400, cors);
        const rKey = makeKey(recipient);
        const sKey = makeKey(sender);

        const countRow = await env.DB.prepare(
          "SELECT COUNT(*) AS cnt FROM envelopes WHERE recipient_key = ?"
        ).bind(rKey).first();

        let pairExists = null;
        if (sender !== DEFAULT_SENDER) {
          pairExists = await env.DB.prepare(
            "SELECT code FROM envelopes WHERE recipient_key = ? AND sender_key = ? LIMIT 1"
          ).bind(rKey, sKey).first();
        }

        return json(
          {
            ok: true,
            recipient,
            sender,
            existing_count: Number(countRow?.cnt || 0),
            duplicate_pair: Boolean(pairExists),
            existing_code: pairExists?.code || null
          },
          200,
          cors
        );
      }

      // Batch create envelopes: POST /api/envelopes/batch
      if (path === "/api/envelopes/batch" && request.method === "POST") {
        const allowed = await checkRateLimit(env, request);
        if (!allowed) return json({ ok: false, error: "提交太频繁啦，请 1 分钟后再试" }, 429, cors);

        let body;
        try { body = await request.json(); }
        catch { return json({ ok: false, error: "请求格式不正确" }, 400, cors); }

        const items = Array.isArray(body?.items) ? body.items.slice(0, MAX_TREE_ENVELOPES) : [];
        if (!items.length) return json({ ok: false, error: "请至少填写一份祝福" }, 400, cors);

        const defaultSender = normalizeText(body?.sender) || DEFAULT_SENDER;
        const defaultTheme = ALLOWED_THEMES.has(body?.theme) ? body.theme : "classic";

        const created = [];
        const skipped = [];

        for (let i = 0; i < items.length; i++) {
          const it = items[i] || {};
          const recipient = normalizeText(it.recipient || it.name);
          const sender = normalizeText(it.sender) || defaultSender;
          const msg = String(it.msg || "").trim() || DEFAULT_MSG;
          const theme = ALLOWED_THEMES.has(it.theme) ? it.theme : defaultTheme;
          const badge = ALLOWED_BADGES.has(it.badge) ? it.badge : "🎄";

          if (!recipient) {
            skipped.push({ index: i, recipient: "", reason: "缺少收件人" });
            continue;
          }
          if (recipient.length > 24 || sender.length > 24 || msg.length > 200) {
            skipped.push({ index: i, recipient, reason: "超出字数限制" });
            continue;
          }

          const rKey = makeKey(recipient);
          const sKey = makeKey(sender);

          if (sender !== DEFAULT_SENDER) {
            const dup = await env.DB.prepare(
              "SELECT code FROM envelopes WHERE recipient_key = ? AND sender_key = ? LIMIT 1"
            ).bind(rKey, sKey).first();
            if (dup) {
              skipped.push({ index: i, recipient, reason: `已存在（短码：${dup.code}）`, existing_code: dup.code });
              continue;
            }
          }

          let saved = null;
          for (let attempt = 0; attempt < 6; attempt++) {
            const code = generateCode(attempt < 4 ? 6 : 8);
            try {
              await env.DB.prepare(
                "INSERT INTO envelopes (code, recipient, recipient_key, sender, sender_key, msg, theme, badge) " +
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
              ).bind(code, recipient, rKey, sender, sKey, msg, theme, badge).run();
              saved = {
                code,
                recipient,
                sender,
                msg,
                theme,
                badge,
                opened_count: 0,
                likes: 0,
                reply: "",
                code_url: `${base}?to=${encodeURIComponent(code)}`
              };
              break;
            } catch (err) {
              if (String(err?.message || err).includes("envelopes.code")) continue;
              throw err;
            }
          }
          if (saved) created.push(saved);
          else skipped.push({ index: i, recipient, reason: "生成短码失败" });
        }

        const allCodes = [
          ...created.map((c) => c.code),
          ...skipped.map((s) => s.existing_code).filter(Boolean)
        ];
        const uniqueCodes = [...new Set(allCodes)].slice(0, MAX_TREE_ENVELOPES);
        return json(
          {
            ok: created.length > 0,
            created_count: created.length,
            skipped_count: skipped.length,
            created,
            skipped,
            combined_url: uniqueCodes.length ? `${base}?to=${encodeURIComponent(uniqueCodes.join(","))}` : ""
          },
          created.length > 0 ? 201 : 409,
          cors
        );
      }

      // Create new envelope: POST /api/envelopes
      if (path === "/api/envelopes" && request.method === "POST") {
        const allowed = await checkRateLimit(env, request);
        if (!allowed) return json({ ok: false, error: "提交太频繁啦，请 1 分钟后再试" }, 429, cors);

        let body;
        try { body = await request.json(); }
        catch { return json({ ok: false, error: "请求格式不正确" }, 400, cors); }

        const recipient = normalizeText(body?.recipient || body?.name);
        const sender = normalizeText(body?.sender) || DEFAULT_SENDER;
        const msg = String(body?.msg || "").trim() || DEFAULT_MSG;
        const theme = ALLOWED_THEMES.has(body?.theme) ? body.theme : "classic";
        const badge = ALLOWED_BADGES.has(body?.badge) ? body.badge : "🎄";

        if (!recipient) return json({ ok: false, error: "请填写收件人名字" }, 400, cors);
        if (recipient.length > 24) return json({ ok: false, error: "收件人名字最多 24 个字符" }, 400, cors);
        if (sender.length > 24) return json({ ok: false, error: "署名最多 24 个字符" }, 400, cors);
        if (msg.length > 200) return json({ ok: false, error: "祝福语最多 200 个字符" }, 400, cors);

        const rKey = makeKey(recipient);
        const sKey = makeKey(sender);

        // Allow multiple DIFFERENT senders to send to the same recipient!
        // Prevent only the exact same named sender sending twice to the same recipient.
        if (sender !== DEFAULT_SENDER) {
          const dup = await env.DB.prepare(
            "SELECT code FROM envelopes WHERE recipient_key = ? AND sender_key = ? LIMIT 1"
          ).bind(rKey, sKey).first();
          if (dup) {
            return json(
              {
                ok: false,
                duplicate: true,
                existing_code: dup.code,
                error: `「${sender}」已经给「${recipient}」挂过一封信啦（短码：${dup.code}）`
              },
              409,
              cors
            );
          }
        }

        for (let attempt = 0; attempt < 6; attempt++) {
          const code = generateCode(attempt < 4 ? 6 : 8);
          try {
            await env.DB.prepare(
              "INSERT INTO envelopes (code, recipient, recipient_key, sender, sender_key, msg, theme, badge) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
            ).bind(code, recipient, rKey, sender, sKey, msg, theme, badge).run();

            return json(
              {
                ok: true,
                code,
                recipient,
                sender,
                msg,
                theme,
                badge,
                code_url: `${base}?to=${encodeURIComponent(code)}`,
                name_url: `${base}?to=${encodeURIComponent(recipient)}`
              },
              201,
              cors
            );
          } catch (err) {
            if (String(err?.message || err).includes("envelopes.code")) continue;
            throw err;
          }
        }
        return json({ ok: false, error: "生成随机短码失败，请重试" }, 500, cors);
      }

      // Open counter / Like / Reply actions on an envelope
      const actionMatch = path.match(/^\/api\/envelopes\/([a-z0-9]{4,12})\/(open|like|reply)$/);
      if (actionMatch && request.method === "POST") {
        const [, code, action] = actionMatch;
        const existing = await env.DB.prepare(
          "SELECT code, opened_count, likes, reply FROM envelopes WHERE code = ?"
        ).bind(code).first();
        if (!existing) return json({ ok: false, error: "信封不存在" }, 404, cors);

        if (action === "open") {
          await env.DB.prepare(
            "UPDATE envelopes SET opened_count = opened_count + 1 WHERE code = ?"
          ).bind(code).run();
          return json({ ok: true, opened_count: Number(existing.opened_count || 0) + 1 }, 200, cors);
        }

        if (action === "like") {
          const allowed = await checkRateLimit(env, request);
          if (!allowed) return json({ ok: false, error: "点太快啦，休息一下" }, 429, cors);
          await env.DB.prepare(
            "UPDATE envelopes SET likes = likes + 1 WHERE code = ?"
          ).bind(code).run();
          return json({ ok: true, likes: Number(existing.likes || 0) + 1 }, 200, cors);
        }

        if (action === "reply") {
          const allowed = await checkRateLimit(env, request);
          if (!allowed) return json({ ok: false, error: "提交太频繁啦" }, 429, cors);
          let body;
          try { body = await request.json(); }
          catch { return json({ ok: false, error: "请求格式不正确" }, 400, cors); }
          const reply = normalizeText(body?.reply);
          if (!reply) return json({ ok: false, error: "回信内容不能为空" }, 400, cors);
          if (reply.length > 100) return json({ ok: false, error: "回信最多 100 个字符" }, 400, cors);
          await env.DB.prepare(
            "UPDATE envelopes SET reply = ? WHERE code = ?"
          ).bind(reply, code).run();
          return json({ ok: true, reply }, 200, cors);
        }
      }

      // ---------- Legacy v1 compatibility endpoints ----------
      if (path === "/api/wishes/check" && request.method === "GET") {
        const name = normalizeText(url.searchParams.get("name"));
        if (!name) return json({ ok: false, error: "请输入名称" }, 400, cors);
        const key = makeKey(name);
        const row = await env.DB.prepare(
          "SELECT code, recipient FROM envelopes WHERE recipient_key = ? LIMIT 1"
        ).bind(key).first();
        return json(
          row ? { ok: true, exists: true, name: row.recipient, code: row.code } : { ok: true, exists: false, name },
          200,
          cors
        );
      }

      if (path === "/api/wishes" && request.method === "GET") {
        const to = normalizeText(url.searchParams.get("to"));
        if (!to) return json({ ok: false, error: "缺少 to 参数" }, 400, cors);
        const key = makeKey(to);
        const row = await env.DB.prepare(
          "SELECT code, recipient AS name, msg, theme, created_at FROM envelopes WHERE code = ? OR recipient_key = ? ORDER BY id DESC LIMIT 1"
        ).bind(key, key).first();
        if (!row) return json({ ok: false, found: false, error: "未找到对应的祝福" }, 404, cors);
        return json({ ok: true, found: true, ...row }, 200, cors);
      }

      return json({ ok: false, error: "Not found" }, 404, cors);
    } catch (err) {
      console.error(JSON.stringify({ event: "worker_error", path, message: String(err?.message || err) }));
      return json({ ok: false, error: "服务暂时不可用，请稍后重试" }, 500, cors);
    }
  }
};
