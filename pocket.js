import { randomBytes, createHash } from 'node:crypto';
const hash = value => createHash('sha256').update(value).digest('hex');
const range = 900000;
const THREE_WEEKS = 21 * 864e5;
const bind = `
if redis.call('GET',KEYS[1]) ~= ARGV[1] then return 0 end
local device=redis.call('GET',KEYS[2])
if device and device ~= ARGV[2] then return -1 end
redis.call('SET',KEYS[2],ARGV[2]); redis.call('SET',KEYS[3],ARGV[3]); redis.call('DEL',KEYS[1]); return 1`;
const issueOnce = `
if redis.call('EXISTS',KEYS[1]) == 1 or redis.call('EXISTS',KEYS[2]) == 1 then return 0 end
redis.call('SET',KEYS[1],'1')
redis.call('SET',KEYS[3],ARGV[1],'EX',600)
return 1`;
export function pocket(app, json, redis, dc, reply) {
  const guild = process.env.POCKET_GUILD_ID || '1565992626740535316';
  async function limit(id, maximum) {
    const n = await redis('EVAL',"local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],60) end; return n",1,'pd:rate:'+id);
    if (!Number.isInteger(n)) throw Error('Redis unavailable');
    return n > maximum;
  }
  app.post('/api/pocket/:action', json({limit:'2kb'}), async (req,res) => {
    res.set('Cache-Control','no-store');
    const fail = (code,error) => res.status(code).json({error});
    try {
      if (!guild) return fail(503,'Activation is not configured.');
      const {device,key,token} = req.body || {};
      if (typeof device!=='string'||!/^[a-f0-9]{64}$/.test(device)) return fail(400,'Invalid device.');
      if (await limit('ip:'+hash(req.ip || 'unknown'),90) || await limit(device,12)) return fail(429,'Try again in a minute.');
      const action=req.params.action;
      if (action==='trial') {
        const now=Date.now();
        const end=await redis('EVAL',"redis.call('SET',KEYS[1],ARGV[1],'NX'); return redis.call('GET',KEYS[1])",1,'pd:trial:'+device,now+range);
        if (!Number(end)) throw Error('Trial storage unavailable');
        return res.json({remaining:Math.max(0,Math.min(range,Number(end)-now))});
      }
      let user,lookup;
      if (action==='redeem' && typeof key==='string' && /^[A-F0-9]{32}$/.test(key)) {
        lookup='pd:code:'+hash(key); user=await redis('GET',lookup);
      } else if (action==='check' && typeof token==='string' && /^[a-f0-9]{64}$/.test(token)) {
        user=await redis('GET','pd:session:'+hash(token+device));
      } else return fail(400,'Check your activation code.');
      if (!user) return fail(403,'Run /getkey in Discord for a fresh code.');
      const member=await dc(`/guilds/${guild}/members/${user}`);
      if (member.status===404 && (await member.json()).code===10007) return fail(403,'Join the server to use PocketDesktop.');
      if (!member.ok) throw Error('Discord unavailable');
      if (action==='check') return res.json({valid:true});
      const session=randomBytes(32).toString('hex');
      const result=await redis('EVAL',bind,3,lookup,'pd:device:'+user,'pd:session:'+hash(session+device),user,device,user);
      if (result!==1) return fail(403,result===-1?'This account is linked to another device.':'Code expired or already used.');
      return res.json({valid:true,token:session});
    } catch {return fail(503,'Service unavailable. Try again shortly.');}
  });
  return async (interaction,res) => {
    const send=description=>reply(res,{title:'PocketDesktop',description,color:0x2478ed});
    if (!guild || interaction.guild_id!==guild || !interaction.member?.user) return send('Use /getkey in the PocketDesktop server.');
    const user=interaction.member.user.id;
    const createdAt=Number((BigInt(user)>>22n)+1420070400000n);
    if (Date.now()-createdAt<THREE_WEEKS) {
      return send('Your Discord account must be at least 3 weeks old to generate a key.');
    }
    if (await limit('key:'+user,3)) return send('Try again in a minute.');
    const key=randomBytes(16).toString('hex').toUpperCase();
    const issued=await redis('EVAL',issueOnce,3,'pd:issued:'+user,'pd:device:'+user,'pd:code:'+hash(key),user);
    if (issued===0) return send('You have already generated your key. Each user can only generate a key once.');
    if (issued!==1) throw Error('Could not issue code');
    return send('Enter this one-time code within 10 minutes. Keep it private.\n`PD-'+key.match(/.{4}/g).join('-')+'`');
  };
}
