import { Client, GatewayIntentBits, AuditLogEvent } from "discord.js";

const RURL = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const RTOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const redis = async (...cmd) => {
  const r = await fetch(RURL, { method: "POST", headers: { Authorization: `Bearer ${RTOKEN}` }, body: JSON.stringify(cmd) });
  return (await r.json()).result;
};

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildModeration] });
const DAY = 864e5;
const hits = new Map();
const seen = new Set();

async function track(guild, type, auditType) {
  const raw = await redis("GET", `antinuke:${guild.id}`);
  if (!raw) return;
  const cfg = JSON.parse(raw);

  await new Promise((r) => setTimeout(r, 1000));
  const logs = await guild.fetchAuditLogs({ type: auditType, limit: 1 });
  const entry = logs.entries.first();
  if (!entry?.executor || seen.has(entry.id) || Date.now() - entry.createdTimestamp > 10000) return;
  seen.add(entry.id);

  const exec = entry.executor;
  if (exec.id === client.user.id || exec.id === guild.ownerId) return;

  const key = `${type}:${guild.id}:${exec.id}`;
  const list = (hits.get(key) || []).filter((t) => Date.now() - t < DAY);
  list.push(Date.now());
  hits.set(key, list);
  if (list.length < 3) return;
  hits.delete(key);

  const member = await guild.members.fetch(exec.id).catch(() => null);
  if (!member) return;
  let result;
  try {
    if (cfg.action === "kick") {
      await member.kick("Anti-nuke triggered");
      result = "kicked";
    } else {
      await member.roles.set([cfg.role], "Anti-nuke triggered");
      result = "stripped of roles";
    }
  } catch {
    result = "NOT punished (my role must be above theirs)";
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
  });
}

client.on("channelDelete", (c) => c.guild && track(c.guild, "channel", AuditLogEvent.ChannelDelete));
client.on("guildBanAdd", (b) => track(b.guild, "ban", AuditLogEvent.MemberBanAdd));
client.once("ready", () => console.log(`Online as ${client.user.tag}`));
client.login(process.env.DISCORD_TOKEN);
