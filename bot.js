import { Client, GatewayIntentBits, AuditLogEvent, PermissionFlagsBits } from "discord.js";

const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const API_KEY_AI = process.env.API_KEY_AI;
const AI_URL = "https://openrouter.ai/api/v1/chat/completions";
const AI_MODEL = "nvidia/nemotron-3.5-super-vl:free";
const AI_SYSTEM_PROMPT = [
  "You are WhiteCatBloxy community's helper.",
  "You are NOT allowed to generate code under any circumstances. Only help people with guidance, explanations, and navigation.",
  "If anyone asks where the game files are at, tell them they are at <#1578280084098383922>. Always mention the actual channel using <#1578280084098383922> and never write the channel ID as plain text.",
  "PocketStudio is a game like Roblox Studio, so everything is located in the same places as in Roblox Studio. If anyone asks where something is located in PocketStudio, tell them where to find it just like in Roblox Studio.",
  "Keep replies helpful, clear, and concise.",
].join("\n");

const redis = async (...cmd) => {
  const r = await fetch(RURL, {
    method: "POST",
    headers: { Authorization: `Bearer ${RTOKEN}` },
    body: JSON.stringify(cmd),
  });
  const data = await r.json();
  if (!r.ok || data.error) throw Error(data.error || "Redis request failed");
  return data.result;
};

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildModeration,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const seen = new Set();

// ---- anti-nuke ----
async function track(guild, type, auditType) {
  try {
    const raw = await redis("GET", `antinuke:${guild.id}`);
    if (!raw) return;
    const cfg = JSON.parse(raw);

    await new Promise((r) => setTimeout(r, 1500));
    const logs = await guild.fetchAuditLogs({ type: auditType, limit: 10 });
    const now = Date.now();
    const freshEntries = [...logs.entries.values()]
      .filter((entry) => entry?.executor && !seen.has(entry.id) && now - entry.createdTimestamp <= 60000)
      .sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    for (const entry of freshEntries) {
      seen.add(entry.id);
      if (seen.size > 1000) seen.delete(seen.values().next().value);

      const exec = entry.executor;
      if (exec.id === client.user.id || exec.id === guild.ownerId) continue;

      const hitKey = `antinuke:hits:${type}:${guild.id}:${exec.id}`;
      const count = await redis(
        "EVAL",
        "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],86400) end; return n",
        1,
        hitKey
      );
      if (count < 3) continue;
      await redis("DEL", hitKey);

      const member = await guild.members.fetch(exec.id).catch(() => null);
      if (!member) continue;

      let result;
      try {
        if (cfg.action === "kick") {
          await member.kick("Anti-nuke triggered");
          result = "kicked";
        } else {
          const managed = member.roles.cache.filter((r) => r.managed).map((r) => r.id);
          const nextRoles = [...new Set([...managed, cfg.role].filter(Boolean))];
          await member.roles.set(nextRoles, "Anti-nuke triggered");
          result = "stripped of roles";
        }
      } catch (err) {
        result = `NOT punished (${err?.message || "check my permissions and role position"})`;
      }

      const logId = await redis("GET", `logs:${guild.id}`);
      const ch = logId && (await guild.channels.fetch(logId).catch(() => null));
      ch?.send({
        embeds: [{
          title: "🛡️ Anti-nuke triggered",
          description: `<@${exec.id}> ${type === "channel" ? "deleted 3 channels" : "banned 3 members"} within 24h and was ${result}.`,
          color: 0xed4245,
          timestamp: new Date().toISOString(),
        }],
      }).catch(() => {});
    }
  } catch (err) {
    console.error("Anti-nuke error:", err);
  }
}

// ---- AI helper ----
function looksLikeQuestion(text) {
  const t = text.trim().toLowerCase();
  if (!t) return false;
  if (t.includes("?")) return true;
  return /^(how|where|what|why|when|who|which|can|could|would|should|is|are|do|does|did|help)\b/.test(t);
}

function pingsAdmin(msg) {
  if (msg.mentions.members?.some((m) => m.permissions.has(PermissionFlagsBits.Administrator))) return true;
  if (msg.mentions.roles?.some((r) => r.permissions.has(PermissionFlagsBits.Administrator))) return true;
  return false;
}

async function isTicketChannel(msg) {
  if (msg.channel.name?.startsWith("ticket-")) return true;
  try {
    return (await redis("SISMEMBER", "tickets", `${msg.guild.id}:${msg.channel.id}`)) === 1;
  } catch {
    return false;
  }
}

async function askAI(messages) {
  const apiKey = API_KEY_AI?.trim();
  if (!apiKey) {
    console.error("AI helper: API_KEY_AI is missing");
    return "API_KEY_AI is missing on this host.";
  }
  const r = await fetch(AI_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages: [{ role: "system", content: AI_SYSTEM_PROMPT }, ...messages],
      reasoning: { enabled: false },
      max_tokens: 1000,
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    console.error("AI API error:", r.status, JSON.stringify(data));
    return `API Error ${r.status}: ${data?.error?.message || "unknown"}`;
  }
  const text = data.choices?.[0]?.message?.content;
  if (typeof text === "string" && text.trim()) return text.trim();
  console.error("AI helper: empty reply:", JSON.stringify(data));
  return "Empty reply from model.";
}

client.on("messageCreate", async (msg) => {
  try {
    if (msg.author.bot || !msg.guild) return;

    const inTicket = await isTicketChannel(msg);
    const mentionedBot = msg.mentions.has(client.user, { ignoreEveryone: true, ignoreRoles: true });
    const adminPinged = pingsAdmin(msg);

    let repliedToBot = false;
    let previousBotText = null;
    if (msg.reference?.messageId) {
      const ref = await msg.fetchReference().catch(() => null);
      if (ref?.author?.id === client.user.id) {
        repliedToBot = true;
        previousBotText = ref.embeds?.[0]?.description || ref.content || null;
      }
    }

    const askedQuestion = looksLikeQuestion(msg.content);
    if (!inTicket && !repliedToBot && !mentionedBot && !adminPinged && !askedQuestion) return;

    const history = [];
    if (previousBotText) history.push({ role: "assistant", content: previousBotText });
    history.push({
      role: "user",
      content: msg.content.trim() || (adminPinged ? "User pinged an administrator for help." : "Help needed."),
    });

    await msg.channel.sendTyping().catch(() => {});
    const answer = await askAI(history);
    if (!answer) return;

    await msg.reply({
      embeds: [{
        title: "AI helper",
        description: answer.slice(0, 4096),
        color: 0xed4245,
      }],
      allowedMentions: { repliedUser: false },
    });
  } catch (err) {
    console.error("AI helper error:", err);
  }
});

client.on("channelDelete", (c) => c.guild && track(c.guild, "channel", AuditLogEvent.ChannelDelete));
client.on("guildBanAdd", (b) => track(b.guild, "ban", AuditLogEvent.MemberBanAdd));
client.once("ready", () => console.log(`Online as ${client.user.tag}`));
client.login(process.env.DISCORD_TOKEN);
