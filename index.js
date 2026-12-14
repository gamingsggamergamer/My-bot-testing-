import { pocket } from "./pocket.js";
import express from "express";
import { verifyKey, InteractionType, InteractionResponseType } from "discord-interactions";

const app = express();
const API = "https://discord.com/api/v10";
const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const C = { blue: 0x5865f2, green: 0x57f287, red: 0xed4245, yellow: 0xfee75c };

const redis = async (...cmd) => {
  const r = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: `Bearer ${RTOKEN}` },
    body: JSON.stringify(cmd),
  });
  const data = await r.json();
  if (!r.ok || data.error) throw Error('Redis request failed');
  return data.result;
};

const dc = (path, method = "GET", body, reason) =>
  fetch(API + path, {
    method,
    headers: {
      Authorization: `Bot ${process.env.DISCORD_TOKEN}`,
      "Content-Type": "application/json",
      ...(reason ? { "X-Audit-Log-Reason": encodeURIComponent(reason) } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });

const reply = (res, embed) =>
  res.json({ type: 4, data: { flags: 64, embeds: [embed] } });

const sendLog = async (g, embed) => {
  const ch = await redis("GET", `logs:${g}`);
  if (ch)
    await dc(`/channels/${ch}/messages`, "POST", {
      embeds: [{ ...embed, timestamp: new Date().toISOString() }],
    });
};

const getIds = (s) => [...new Set((s || "").match(/\d{17,20}/g) || [])];
const parseDur = (s) => {
  const m = /^(\d+)\s*([mhd])$/i.exec(s || "");
  return m ? Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2].toLowerCase()] : null;
};

// ---- command definitions ----
const ch = (name, description, required = true) => ({ type: 7, name, description, required, channel_types: [0] });
const str = (name, description, required = true) => ({ type: 3, name, description, required });
const admin = (name, description, options = []) => ({
  name, description, options, default_member_permissions: "8", dm_permission: false,
});

const commands = [
  { name: "getkey", description: "Get a private PocketDesktop activation code", dm_permission: false },
  { name: "echo", description: "Says hey to you" },
  admin("setlogs", "Set the logs channel", [ch("channel", "Logs channel")]),
  admin("embed", "Send an embed to a channel", [
    ch("channel", "Where to send it"),
    str("title", "Embed title"),
    str("description", "Embed text (type \\n for a new line)"),
    str("color", "Hex color, e.g. 5865f2", false),
  ]),
  admin("massban", "Ban many users at once", [
    str("users", "Mentions or IDs, separated by spaces"),
    str("reason", "Reason"),
    str("duration", "30m, 12h or 7d (empty = permanent)", false),
  ]),
  admin("masskick", "Kick many users at once", [
    str("users", "Mentions or IDs, separated by spaces"),
    str("reason", "Reason"),
  ]),
  admin("ticket-configure", "Post the ticket panel in a channel", [ch("channel", "Panel channel")]),
  admin("prefix", "Set a custom prefix for text commands", [str("prefix", "For example !")]),
  admin("antilink", "Delete messages containing links"),
  admin("antiswear", "Delete messages containing swear words"),
  admin("antinuke", "Punish admins who delete 3 channels or ban 3 members in 24h", [
    { type: 8, name: "role", description: "The only role the admin is left with", required: true },
    {
      type: 3, name: "action", description: "What to do", required: false,
      choices: [{ name: "Strip roles", value: "roles" }, { name: "Kick", value: "kick" }],
    },
  ]),
];

// ---- slash commands ----
const issuePocketKey = pocket(app, express.json, redis, dc, reply);
const handleCommand = async (i, res) => {
  const n = i.data.name;
  const user = i.member?.user ?? i.user;
  if (n === "getkey") return issuePocketKey(i, res);
  if (n === "echo") return res.json({ type: 4, data: { content: `Hey <@${user.id}>` } });

  const g = i.guild_id;
  if (!g || !(BigInt(i.member.permissions) & 8n))
    return reply(res, { title: "🚫 No permission", description: "Administrators only.", color: C.red });

  const o = Object.fromEntries((i.data.options || []).map((x) => [x.name, x.value]));

  if (n === "setlogs") {
    await redis("SET", `logs:${g}`, o.channel);
    await sendLog(g, { title: "✅ Logs channel set", description: `Set by <@${user.id}>.`, color: C.green });
    return reply(res, { title: "✅ Logs channel set", description: `Logs will go to <#${o.channel}>.`, color: C.green });
  }

  const logs = await redis("GET", `logs:${g}`);
  if (!logs)
    return reply(res, {
      title: "⚠️ Before you use it",
      description: "Before you use it, set up a logs channel pls.\nRun `/setlogs` first.",
      color: C.yellow,
    });

  if (n === "embed") {
    const color = parseInt((o.color || "5865f2").replace("#", ""), 16);
    const r = await dc(`/channels/${o.channel}/messages`, "POST", {
      embeds: [{ title: o.title, description: o.description.replace(/\\n/g, "\n"), color: Number.isNaN(color) ? C.blue : color }],
    });
    if (r.ok) await sendLog(g, { title: "📢 Embed sent", description: `<@${user.id}> sent an embed to <#${o.channel}>.`, color: C.blue });
    return reply(res, r.ok
      ? { title: "✅ Embed sent", description: `Posted in <#${o.channel}>.`, color: C.green }
      : { title: "❌ Failed", description: "I can't post in that channel. Check my permissions.", color: C.red });
  }

  if (n === "prefix") {
    await redis("SET", `prefix:${g}`, o.prefix);
    await sendLog(g, { title: "🔧 Prefix changed", description: `<@${user.id}> set the prefix to \`${o.prefix}\`.`, color: C.blue });
    return reply(res, {
      title: "✅ Prefix saved",
      description: `Prefix is now \`${o.prefix}\`. Slash commands ignore it, it only applies to text commands.`,
      color: C.green,
    });
  }

  if (n === "ticket-configure") {
    const r = await dc(`/channels/${o.channel}/messages`, "POST", {
      embeds: [{
        title: "🎫 Support Tickets",
        description: "Need help? Press the button below to open a private ticket.\nTickets close automatically after 1 day of inactivity.",
        color: C.blue,
      }],
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Open ticket", emoji: { name: "🎫" }, custom_id: "open_ticket" }] }],
    });
    if (r.ok) await sendLog(g, { title: "🎫 Ticket panel posted", description: `<@${user.id}> posted a panel in <#${o.channel}>.`, color: C.blue });
    return reply(res, r.ok
      ? { title: "✅ Ticket panel posted", description: `Panel is live in <#${o.channel}>.`, color: C.green }
      : { title: "❌ Failed", description: "I can't post in that channel. Check my permissions.", color: C.red });
  }

  if (n === "massban") {
    const ids = getIds(o.users).slice(0, 200);
    if (!ids.length) return reply(res, { title: "❌ No users found", description: "Paste mentions or user IDs.", color: C.red });
    const ms = parseDur(o.duration);
    const r = await dc(`/guilds/${g}/bulk-ban`, "POST", { user_ids: ids }, `${o.reason} (by ${user.username})`);
    const data = await r.json().catch(() => ({}));
    const banned = data.banned_users || [];
    if (ms && banned.length)
      await redis("ZADD", "unbans", ...banned.flatMap((id) => [String(Date.now() + ms), `${g}:${id}`]));
    const embed = {
      title: banned.length ? "🔨 Mass ban" : "❌ Mass ban failed",
      color: banned.length ? C.red : C.yellow,
      fields: [
        { name: "Banned", value: String(banned.length), inline: true },
        { name: "Failed", value: String(ids.length - banned.length), inline: true },
        { name: "Duration", value: o.duration && ms ? o.duration : "Permanent", inline: true },
        { name: "Reason", value: o.reason },
      ],
    };
    await sendLog(g, { ...embed, description: `By <@${user.id}>` });
    return reply(res, embed);
  }

  if (n === "masskick") {
    const ids = getIds(o.users).slice(0, 15);
    if (!ids.length) return reply(res, { title: "❌ No users found", description: "Paste mentions or user IDs.", color: C.red });
    const results = await Promise.all(ids.map((id) => dc(`/guilds/${g}/members/${id}`, "DELETE", null, `${o.reason} (by ${user.username})`)));
    const kicked = results.filter((r) => r.ok).length;
    const embed = {
      title: "👢 Mass kick",
      color: C.yellow,
      fields: [
        { name: "Kicked", value: String(kicked), inline: true },
        { name: "Failed", value: String(ids.length - kicked), inline: true },
        { name: "Reason", value: o.reason },
      ],
    };
    await sendLog(g, { ...embed, description: `By <@${user.id}>` });
    return reply(res, embed);
  }

  if (n === "antilink" || n === "antiswear") {
    const link = n === "antilink";
    const r = await dc(`/guilds/${g}/auto-moderation/rules`, "POST", {
      name: link ? "Anti-Link" : "Anti-Swear",
      event_type: 1,
      trigger_type: link ? 1 : 4,
      trigger_metadata: link
        ? { regex_patterns: ["https?://\\S+", "www\\.\\S+", "discord\\.gg/\\S+"] }
        : { presets: [1, 3] },
      actions: [
        { type: 1, metadata: { custom_message: link ? "Links are not allowed here." : "Watch your language." } },
        { type: 2, metadata: { channel_id: logs } },
      ],
      enabled: true,
    }, `Enabled by ${user.username}`);
    if (r.ok) await sendLog(g, { title: `🛡️ ${link ? "Anti-Link" : "Anti-Swear"} enabled`, description: `By <@${user.id}>.`, color: C.green });
    return reply(res, r.ok
      ? { title: `✅ ${link ? "Anti-Link" : "Anti-Swear"} enabled`, description: `Matching messages are deleted instantly. Alerts go to <#${logs}>.`, color: C.green }
      : { title: "❌ Couldn't enable it", description: "Give me the **Manage Server** permission, or it's already on.", color: C.red });
  }

  if (n === "antinuke") {
    const action = o.action || "roles";
    await redis("SET", `antinuke:${g}`, JSON.stringify({ role: o.role, action }));
    await sendLog(g, { title: "🛡️ Anti-nuke configured", description: `By <@${user.id}>. Limit: 3 channel deletes or 3 bans per 24h.`, color: C.green });
    return reply(res, {
      title: "✅ Anti-nuke saved",
      description: `Admins who delete **3 channels** or ban **3 members** in 24h will be ${action === "kick" ? "**kicked**" : `left with only <@&${o.role}>`}.\n\nThis only works while the always-on bot is running.`,
      color: C.green,
    });
  }
};

// ---- buttons (tickets) ----
const handleButton = async (i, res) => {
  const g = i.guild_id;
  const user = i.member.user;

  if (i.data.custom_id === "open_ticket") {
    const clean = user.username.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);
    const r = await dc(`/guilds/${g}/channels`, "POST", {
      name: `ticket-${clean || user.id.slice(-4)}`,
      type: 0,
      permission_overwrites: [
        { id: g, type: 0, deny: "1024" },
        { id: user.id, type: 1, allow: "101376" },
        { id: process.env.DISCORD_APP_ID, type: 1, allow: "101376" },
      ],
    });
    if (!r.ok) return reply(res, { title: "❌ Couldn't create ticket", description: "Ask an admin to check my permissions.", color: C.red });
    const c = await r.json();
    await redis("SADD", "tickets", `${g}:${c.id}`);
    await dc(`/channels/${c.id}/messages`, "POST", {
      content: `<@${user.id}>`,
      embeds: [{ title: "🎫 Ticket opened", description: "Explain your issue and staff will be with you soon.\nThis ticket closes after 1 day of inactivity.", color: C.blue }],
      components: [{ type: 1, components: [{ type: 2, style: 4, label: "Close ticket", custom_id: "close_ticket" }] }],
    });
    await sendLog(g, { title: "🎫 Ticket opened", description: `<@${user.id}> opened <#${c.id}>.`, color: C.green });
    return reply(res, { title: "🎫 Ticket created", description: `Head over to <#${c.id}>.`, color: C.green });
  }

  if (i.data.custom_id === "close_ticket") {
    await redis("SREM", "tickets", `${g}:${i.channel_id}`);
    await sendLog(g, { title: "🔒 Ticket closed", description: `<@${user.id}> closed **#${i.channel?.name || i.channel_id}**.`, color: C.red });
    await dc(`/channels/${i.channel_id}`, "DELETE");
    return res.json({ type: 6 });
  }
};

app.get("/", (req, res) => res.send("Bot is running"));

app.post("/api/interactions", express.raw({ type: "*/*" }), async (req, res) => {
  const ok = await verifyKey(req.body, req.get("x-signature-ed25519"), req.get("x-signature-timestamp"), process.env.DISCORD_PUBLIC_KEY);
  if (!ok) return res.status(401).send("Bad signature");
  const i = JSON.parse(req.body.toString());
  try {
    if (i.type === InteractionType.PING) return res.json({ type: InteractionResponseType.PONG });
    if (i.type === InteractionType.MESSAGE_COMPONENT) return await handleButton(i, res);
    if (i.type === InteractionType.APPLICATION_COMMAND) return await handleCommand(i, res);
  } catch (e) {
    console.error(e);
    return reply(res, { title: "❌ Something went wrong", description: "Check the Vercel logs.", color: C.red });
  }
  res.status(400).send("Unknown");
});

// ---- daily job: timed unbans + inactive tickets ----
app.get("/api/cron", async (req, res) => {
  if (!process.env.CRON_SECRET || req.get("authorization") !== `Bearer ${process.env.CRON_SECRET}`)
    return res.status(401).send("No");
  const now = Date.now();

  for (const m of (await redis("ZRANGEBYSCORE", "unbans", "0", String(now))) || []) {
    const [g, u] = m.split(":");
    await dc(`/guilds/${g}/bans/${u}`, "DELETE", null, "Timed ban expired");
    await redis("ZREM", "unbans", m);
    await sendLog(g, { title: "♻️ Timed ban expired", description: `<@${u}> was unbanned.`, color: C.green });
  }

  for (const t of (await redis("SMEMBERS", "tickets")) || []) {
    const [g, c] = t.split(":");
    const r = await dc(`/channels/${c}`);
    if (r.status === 404) { await redis("SREM", "tickets", t); continue; }
    if (!r.ok) continue;
    const info = await r.json();
    const last = Number((BigInt(info.last_message_id || c) >> 22n) + 1420070400000n);
    if (now - last > 864e5) {
      await dc(`/channels/${c}`, "DELETE");
      await redis("SREM", "tickets", t);
      await sendLog(g, { title: "⏰ Ticket auto-closed", description: `**#${info.name}** was inactive for 1 day.`, color: C.yellow });
    }
  }
  res.send("ok");
});

// open once to (re)register commands: /register?key=YOUR_CRON_SECRET
app.get("/register", async (req, res) => {
  if (!process.env.CRON_SECRET || req.query.key !== process.env.CRON_SECRET) return res.status(401).send("No");
  const r = await dc(`/applications/${process.env.DISCORD_APP_ID}/commands`, "PUT", commands);
  res.status(r.status).json(await r.json());
});

export default app;
