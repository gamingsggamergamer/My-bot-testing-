import express from "express";
import { verifyKey, InteractionType, InteractionResponseType } from "discord-interactions";

const app = express();

app.get("/", (req, res) => res.send("Bot is running"));

app.post("/api/interactions", express.raw({ type: "*/*" }), async (req, res) => {
  const sig = req.get("x-signature-ed25519");
  const ts = req.get("x-signature-timestamp");
  const ok = await verifyKey(req.body, sig, ts, process.env.DISCORD_PUBLIC_KEY);
  if (!ok) return res.status(401).send("Bad signature");

  const i = JSON.parse(req.body.toString());

  if (i.type === InteractionType.PING) {
    return res.json({ type: InteractionResponseType.PONG });
  }

  if (i.type === InteractionType.APPLICATION_COMMAND && i.data.name === "echo") {
    const user = i.member?.user ?? i.user;
    return res.json({
      type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
      data: { content: `Hey <@${user.id}>` },
    });
  }

  res.status(400).send("Unknown");
});

// Open once in your browser to register the command, then delete this block
app.get("/register", async (req, res) => {
  if (req.query.key !== process.env.DISCORD_TOKEN) return res.status(401).send("No");
  const r = await fetch(
    `https://discord.com/api/v10/applications/${process.env.DISCORD_APP_ID}/commands`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bot ${process.env.DISCORD_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([{ name: "echo", description: "Says hey to you" }]),
    }
  );
  res.status(r.status).json(await r.json());
});

export default app;
