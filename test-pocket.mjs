import {pocket} from './pocket.js';
import assert from 'node:assert/strict';
let handler, member=true;
const db=new Map(), guild=process.env.POCKET_GUILD_ID||'1565992626740535316';
async function redis(cmd,...a){
 if(cmd==='GET')return db.get(a[0]);
 if(cmd==='SET'){assert.equal(a[3],600);db.set(a[0],a[1]);return 'OK'}
 const [,n,k,d,s,user,device]=a;
 if(n===3){if(db.get(k)!==user)return 0;if(db.has(d)&&db.get(d)!==device)return -1;db.set(d,device);db.set(s,user);db.delete(k);return 1}
 if(k.startsWith('pd:trial:')){if(!db.has(k))db.set(k,d);return db.get(k)}
 db.set(k,(db.get(k)||0)+1);return db.get(k);
}
const issue=pocket({post:(path,m,h)=>handler=h},()=>{},redis,async()=>member?{ok:true}:{status:404,json:async()=>({code:10007})},(_,e)=>e.description);
const request=permissions=>issue({guild_id:guild,member:{permissions,user:{id:'123'}}},{json:body=>body});
for(const permissions of ['1024', undefined]) {
  assert.deepEqual(await request(permissions),{type:4,data:{flags:64,content:'sorey bro, not for you.'}});
}
const get=()=>request('1032');
const device='a'.repeat(64);
async function post(action,args={}){let result;await handler({ip:'local',params:{action},body:{device,...args}},{set(){},status(n){this.code=n;return this},json(data){result={code:this.code||200,...data}}});return result}
assert.equal((await post('trial')).remaining,900000);
db.set('pd:trial:'+device,Date.now()-1);assert.equal((await post('trial')).remaining,0);
const key=(await get()).split('PD-')[1].split('`')[0].replaceAll('-','');
const {token}=await post('redeem',{key});assert.equal(token.length,64);
assert.equal((await post('redeem',{key})).code,403);
assert.equal((await post('check',{token})).valid,true);
assert.equal((await post('check',{token,device:'b'.repeat(64)})).code,403);
member=false;assert.equal((await post('check',{token})).code,403);
await get();await get();assert.match(await get(),/minute/);
console.log('Trial expiry, redemption, reuse, device binding, membership and rate checks passed with test doubles');
                                                                 
