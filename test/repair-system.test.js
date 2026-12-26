// Server + worker + PostgreSQL + a fake DropConnect. Needs an EMPTY throwaway database:
// TEST_DATABASE_URL=postgres://... npm test
const {test,before,after}=require('node:test');const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');const http=require('node:http');const crypto=require('node:crypto');const fs=require('node:fs');const path=require('node:path');
const {Pool}=require('pg');const jwt=require('jsonwebtoken');
const DB=process.env.TEST_DATABASE_URL,opts={skip:!DB&&'TEST_DATABASE_URL not set'};
const root=path.join(__dirname,'..'),AMMAN=fs.existsSync(path.join(root,'src/debt-restore.js'));
const PORT=AMMAN?3951:3953,GW=PORT+1,G='111@g.us',P=i=>'96279'+String(i).padStart(7,'0'),LID=p=>'55'+p.slice(-7)+'000@lid';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
let db,server,worker,gw,logs='',calls=[],history=[],hid=0,known=new Set(),deleteMode='ok',token;
const env={...process.env,DATABASE_URL:DB,JWT_SECRET:'secret',ADMIN_USERNAME:'boss',ADMIN_PASSWORD:'pw',PORT:String(PORT),WHATSAPP_PROVIDER:'dropcode',DROPCODE_API_URL:'http://127.0.0.1:'+GW,DROPCODE_SESSION_ID:'s1',DROPCODE_API_TOKEN:'k',DROPCODE_WEBHOOK_SECRET:'wh',WORKER_POLL_MS:'50',NODE_OPTIONS:'--require '+path.join(__dirname,'fixtures/tuesday.cjs')};
const until=async(fn,what,ms=30000)=>{const end=Date.now()+ms;for(;;){const v=await fn();if(v)return v;if(Date.now()>end)throw new Error('timeout '+what+'\n'+logs.slice(-2500));await sleep(60);}};
const start=f=>{const p=spawn(process.execPath,[f],{cwd:root,env});for(const s of [p.stdout,p.stderr])s.on('data',d=>logs+=d);return p;};
const api=async(u,{method='GET',body,auth=token}={})=>{const r=await fetch(`http://127.0.0.1:${PORT}${u}`,{method,headers:{authorization:'Bearer '+auth,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});return {status:r.status,...await r.json().catch(()=>({}))};};
let ts=Math.floor(Date.now()/1000)-600;
const env1=(e,p,{hidden=false,at}={})=>({schema:'dropcode.event.v1',session:'s1',group:{id:G},timestamp:at||++ts,receivedAt:new Date().toISOString(),sender:{jid:LID(p),phoneJid:hidden?'':p+'@s.whatsapp.net',whatsappName:'كابتن '+p.slice(-2),fromMe:false},...e});
const record=e=>history.push({id:++hid,event_type:e.rawEvent,unified:e,payload:{},created_at:new Date((e.timestamp||0)*1000).toISOString()});
async function send(e,{lost=false}={}){record(e);if(lost)return;const b=JSON.stringify(e);const r=await fetch(`http://127.0.0.1:${PORT}/webhooks/dropcode`,{method:'POST',headers:{'content-type':'application/json','x-dropcode-signature':'sha256='+crypto.createHmac('sha256','wh').update(b).digest('hex')},body:b});assert.equal(r.status,200);}
const idle=()=>until(async()=>!(await db.query("SELECT 1 FROM event_queue WHERE status IN('pending','processing','retry') LIMIT 1")).rowCount,'queue idle',60000);
const msg=async(id,p,text,quoted='',o={})=>{await send(env1({action:'message',rawEvent:'message',message:{id,text,quotedMessageId:quoted}},p,o),o);if(!o.lost)await idle();};
const like=async(t,p,emoji='👍',o={})=>{await send(env1({action:emoji?'reaction_added':'reaction_removed',rawEvent:'message.reaction',reaction:{emoji,targetMessageId:t}},p,o),o);if(!o.lost)await idle();};
const moves=async id=>(await db.query("SELECT m.direction d,m.captain_phone p,m.amount::float a FROM movements m JOIN claims c ON c.id=m.claim_id WHERE c.reply_message_id=$1 AND m.status='active' ORDER BY 1 DESC",[id])).rows;
const net=async p=>Number((await api('/api/admin/weekly/current')).rows.find(x=>x.phone===p).net);
const job=async(u,body)=>{const j=await api('/api/admin/order-audit/'+u,{method:'POST',body});assert.ok(j.ok,JSON.stringify(j));return until(async()=>{const r=await api('/api/admin/order-audit/job/'+j.job);if(r.status==='failed'||r.error)throw new Error(r.error);return r.result;},'job');};
const amman=d=>new Date(Date.now()+d*864e5).toLocaleDateString('en-CA',{timeZone:'Asia/Amman'});
const range={from:amman(-6),to:amman(0)};

before(async()=>{
 if(!DB)return;
 db=new Pool({connectionString:DB});assert.equal((await db.query("SELECT to_regclass('claims') t")).rows[0].t,null,'database must be empty');
 gw=http.createServer((q,r)=>{let b='';q.on('data',d=>b+=d);q.on('end',()=>{const body=b?JSON.parse(b):null,u=new URL(q.url,'http://x');calls.push({path:u.pathname,method:q.method,body});
  const out=(s,o)=>{r.writeHead(s,{'content-type':'application/json'});r.end(JSON.stringify(o));};
  if(u.pathname==='/api/search/messages'){const f=new Date(u.searchParams.get('from')),t=new Date(u.searchParams.get('to')),n=Number(u.searchParams.get('limit'));return out(200,{ok:true,results:history.filter(x=>new Date(x.created_at)>=f&&new Date(x.created_at)<=t).sort((a,b)=>b.id-a.id).slice(0,n)});}
  if(u.pathname.endsWith('/check-whatsapp')){const p=[...known].find(p=>LID(p)===body.chatId);return out(200,p?{existsWhatsapp:true,phoneNumber:p}:{existsWhatsapp:false});}
  if(u.pathname.includes('/lids/'))return out(404,{error:'not_found'});
  if(u.pathname.startsWith('/api/sessions/'))return out(200,{status:'WORKING',me:{id:'962799999999:1@s.whatsapp.net',lid:'99:1@lid'}});
  if(u.pathname.includes('/groups/'))return out(200,{participants:[{id:'99@lid',admin:'admin'}]});
  if(u.pathname==='/api/message'&&deleteMode==='flaky'){deleteMode='ok';return out(502,{error:'bad gateway'});}
  out(200,{key:{id:'k'}});});}).listen(GW);
 server=start('src/server.js');await until(()=>fetch(`http://127.0.0.1:${PORT}/health`).then(r=>r.ok).catch(()=>0),'server');
 worker=start('src/worker.js');await until(()=>/worker started/i.test(logs),'worker');
 await db.query("INSERT INTO groups(group_id,name,active,auto_register_members) VALUES($1,'g',true,true) ON CONFLICT DO NOTHING",[G]);
 for(let i=1;i<=20;i++){await db.query('INSERT INTO captains(name,phone) VALUES($1,$2)',['T '+i,P(i)]);known.add(P(i));}
 for(const p of [P(50),P(51)])known.add(p);
 await db.query("UPDATE accounting_weeks SET starts_at=now()-interval '5 days'");
 token=(await api('/api/admin/login',{method:'POST',body:{username:'boss',password:'pw'}})).token;
});
after(async()=>{server?.kill();worker?.kill();gw?.close();await db?.end();});

test('normal order: one 0.25 commission for each side',opts,async()=>{
 await msg('a1',P(1),'من عمان الى اربد');await msg('a1r',P(2),'تم','a1');await like('a1r',P(1));await like('a1r',P(1));
 assert.deepEqual(await moves('a1r'),[{d:'production',p:P(1),a:.25},{d:'consumption',p:P(2),a:.25}]);
});
test('ROOT CAUSE: events carrying only a hidden LID are counted, not dropped',opts,async()=>{
 await msg('b1',P(3),'طلب مخفي','',{hidden:true});await msg('b1r',P(4),'تم','b1',{hidden:true});await like('b1r',P(3),'👍',{hidden:true});
 assert.equal((await moves('b1r')).length,2);
});
test('a new captain is registered from a registration-source group and both sides count',opts,async()=>{
 await msg('c1',P(3),'طلب');await msg('c1r',P(50),'تم','c1');await like('c1r',P(3));
 assert.equal((await moves('c1r')).length,2);assert.equal((await db.query('SELECT 1 FROM captains WHERE phone=$1',[P(50)])).rowCount,1);
});
test('same order answered twice by the same captain is charged once',opts,async()=>{
 await msg('a1x',P(2),'تم','a1');await like('a1x',P(1));assert.equal((await moves('a1x')).length,0);
});
test('likes caught by a dead worker or a short failure are not lost',opts,async()=>{
 await msg('d1',P(5),'طلب');await msg('d1r',P(6),'تم','d1');worker.kill('SIGKILL');await sleep(200);
 await send(env1({action:'reaction_added',rawEvent:'message.reaction',reaction:{emoji:'👍',targetMessageId:'d1r'}},P(5)));
 await db.query("UPDATE event_queue SET status='processing',locked_at=now()-interval '6 minutes' WHERE status='pending'");
 worker=start('src/worker.js');await sleep(500);await idle();assert.equal((await moves('d1r')).length,2);
});
test('audit finds exactly the provable missing orders',opts,async()=>{
 // Lost webhook, an old system-ignored LID like, a removed like, a stranger's like, a cancelled order.
 await msg('e1',P(7),'طلب ضاع كامل','',{lost:true});await msg('e1r',P(51),'تم','e1',{lost:true});await like('e1r',P(7),'👍',{lost:true});
 await msg('e2',P(8),'طلب ضاع لايكه');await msg('e2r',P(9),'تم','e2');await like('e2r',P(8),'2️⃣',{lost:true});
 await msg('e3',P(8),'لايك انشال');await msg('e3r',P(9),'تم','e3');await like('e3r',P(8),'👍',{lost:true});await like('e3r',P(8),'',{lost:true});
 await msg('e4',P(8),'لايك غريب');await msg('e4r',P(9),'تم','e4');await like('e4r',P(10),'👍',{lost:true});
 await db.query("INSERT INTO authorized_numbers(phone,name) VALUES($1,'m')",[P(11)]);
 await msg('e5',P(8),'ملغي');await msg('e5r',P(9),'تم','e5');await like('e5r',P(8),'👍',{lost:true});await like('e5r',P(11),'🚫',{lost:true});
 await msg('e6',P(8),'رقم مجهول');await msg('e6r',P(77),'تم','e6',{hidden:true,lost:true});await like('e6r',P(8),'👍',{lost:true});
 const r=await job('scan',range);
 assert.deepEqual(r.ready.map(x=>x.id).sort(),['e1r','e2r'],JSON.stringify([r.ready,r.review,r.warnings]));
 assert.equal(r.missing_value,.75);assert.deepEqual(r.unregistered.map(x=>x.phone),[P(51)]);assert.equal(r.review.length,1);assert.equal(r.review[0].id,'e6r');
 assert.equal(r.health.groups[0].bot,'admin');assert.equal(r.health.worker,true);
 assert.equal((await moves('e1r')).length,0,'scan writes nothing');
});
test('completing reviewed orders posts them once, even when repeated or parallel',opts,async()=>{
 const before=await net(P(8));
 const r=await job('apply',{...range,ids:['e1r','e2r','e3r','e6r','nope']});assert.equal(r.applied,2);assert.equal(r.value,.75);assert.equal(r.skipped.length,3);
 assert.deepEqual((await moves('e1r')).map(x=>x.a),[.25,.25]);assert.deepEqual((await moves('e2r')).map(x=>x.a),[.5,.5]);assert.equal(await net(P(8)),before+.5);
 assert.equal((await job('apply',{...range,ids:['e1r','e2r']})).applied,0);assert.equal((await job('scan',range)).missing_count,0);
 await like('e1r',P(7));assert.equal((await moves('e1r')).length,2,'a late webhook cannot double it');
 assert.equal((await db.query('SELECT 1 FROM order_recoveries')).rowCount,2);
});
test('screens are admin only',opts,async()=>{
 const t=jwt.sign({role:'captain',phone:P(1)},'secret');for(const u of ['/api/admin/order-audit/weeks',...(AMMAN?['/api/admin/debt-restore']:[])])assert.ok([401,403].includes((await api(u,{auth:t})).status));
});
test('backup was taken before the repair',opts,async()=>{assert.ok((await db.query('SELECT count(*)::int n FROM backup_20261225_meta')).rows[0].n>=14);});
const correction=async(p,target,note='t')=>assert.ok((await api('/api/admin/weekly/balance-correction',{method:'POST',body:{phone:p,target_net:target,note}})).ok);
const close=async()=>{const w=(await api('/api/admin/weekly/current')).week;const r=await api('/api/admin/weekly/close',{method:'POST',body:{expected_week_id:Number(w.id)}});assert.ok(r.ok,JSON.stringify(r));return r;};
test('an order from a closed week is posted to the open week; the archive is untouched',opts,async()=>{
 await msg('f1',P(12),'قبل التسكير');await msg('f1r',P(13),'تم','f1');await like('f1r',P(12),'👍',{lost:true});
 await correction(P(14),-2.5);await correction(P(16),-3);await sleep(1100);await close();
 const arch=(await db.query("SELECT md5(string_agg(s::text,'|' ORDER BY id)) h FROM weekly_settlements s")).rows[0].h;
 const r=await job('scan',range);assert.deepEqual(r.ready.map(x=>x.id),['f1r']);
 assert.equal((await job('apply',{...range,ids:['f1r']})).applied,1);assert.equal(await net(P(13)),-.25);
 assert.equal((await db.query("SELECT md5(string_agg(s::text,'|' ORDER BY id)) h FROM weekly_settlements s")).rows[0].h,arch);
});
test('debtor «تم»: deleted with the real author id, retried once, never removed from the group',opts,async()=>{
 calls=[];deleteMode='flaky';await msg('g1',P(1),'طلب');await msg('g1r',P(14),'تم','g1');
 await until(()=>calls.filter(c=>c.path==='/api/message').length===2,'retry');await idle();
 const d=calls.filter(c=>c.path==='/api/message').at(-1);assert.equal(d.method,'DELETE');assert.equal(d.body.participant,LID(P(14)));assert.equal(d.body.messageId,'g1r');assert.equal(d.body.fromMe,false);
 assert.equal((await moves('g1r')).length,0);assert.ok(!calls.some(c=>/participants/.test(c.path)));
 assert.equal(calls.filter(c=>c.path==='/api/sendText').length,AMMAN?1:0);
});
test('AMMAN: 2.500 from last week stays visible, separate, and accumulates until paid',{skip:opts.skip||(!AMMAN&&'AMMAN only')},async()=>{
 const cap=jwt.sign({role:'captain',phone:P(14)},'secret',{expiresIn:'1h'});
 await db.query("UPDATE captains SET onboarding_completed=true,password_changed=true,payment_method='cliq' WHERE phone=$1",[P(14)]);
 const me=async()=>(await api('/api/captain-auth/me',{auth:cap})).data,st=async()=>(await api('/api/captain-auth/settlements',{auth:cap})).rows[0];
 assert.equal(Number((await me()).old_balance),2.5);assert.equal((await st()).total_due,2.5);
 await msg('h1',P(14),'منتج');await msg('h1r',P(1),'تم','h1');await like('h1r',P(14)); // +0.25 this week
 await correction(P(14),-4);await close(); // own week -1.5, older 2.5
 for(let i=0;i<3;i++)await api('/api/admin/weekly/current');
 const s=await st();assert.equal(s.week_only_net,-1.5);assert.equal(s.older_debt,2.5);assert.equal(s.total_due,4);
 assert.equal(Number((await me()).old_balance),4);await close();assert.equal((await st()).total_due,4,'survives a second close');
 assert.equal(Number((await api('/api/admin/weekly/old-balances')).rows.find(x=>x.captain_phone===P(14)).amount),4);
 const id=(await st()).id;assert.ok((await api(`/api/admin/weekly/settlements/${id}/mark-received`,{method:'POST',body:{}})).ok);
 assert.equal((await db.query("SELECT count(*)::int n FROM weekly_settlements WHERE captain_phone=$1 AND net<0 AND status<>'settled'",[P(14)])).rows[0].n,0,'linked weeks settled');
 assert.equal(await net(P(14)),0);assert.equal((await st()).total_due,0);
 await close();assert.equal(await net(P(14)),0,'a paid debt never comes back');
});
test('AMMAN: waived debts are restored from the log once; paid ones are not',{skip:opts.skip||(!AMMAN&&'AMMAN only')},async()=>{
 // Reproduce the 18 December waiver on T16 (3.000 unpaid): its statement was cut to 1.000.
 const last=(await db.query("SELECT max(id) id FROM accounting_weeks WHERE status='closed'")).rows[0].id;
 const s=(await db.query('SELECT * FROM weekly_settlements WHERE captain_phone=$1 AND week_id=$2',[P(16),last])).rows[0];assert.equal(Number(s.net),-3);
 const cut=async(id,from,to)=>{await db.query('UPDATE weekly_settlements SET net=$2,old_balance=0 WHERE id=$1',[id,to]);await db.query("INSERT INTO audit_log(action,details) VALUES('expired_weekly_debt_waived',$1)",[{settlement_id:Number(id),previous_net:from,previous_old_balance:to-from,new_net:to}]);};
 await cut(s.id,-3,-1);
 await correction(P(17),-2);await close();
 const s17=(await db.query("SELECT id FROM weekly_settlements WHERE captain_phone=$1 ORDER BY week_id DESC LIMIT 1",[P(17)])).rows[0];await cut(s17.id,-2,-1);await api(`/api/admin/weekly/settlements/${s17.id}/mark-received`,{method:'POST',body:{}});
 assert.equal(await net(P(16)),-1);
 const p=await api('/api/admin/debt-restore');assert.deepEqual(p.ready.map(x=>[x.phone,x.amount]),[[P(16),2]],JSON.stringify(p));assert.equal(p.review[0].phone,P(17));
 const keys=[...p.ready,...p.review].map(x=>x.key);const [a,b]=await Promise.all([api('/api/admin/debt-restore',{method:'POST',body:{keys}}),api('/api/admin/debt-restore',{method:'POST',body:{keys}})]);
 assert.equal(a.restored+b.restored,1);assert.equal(await net(P(16)),-3);await close();assert.equal(await net(P(16)),-3);assert.equal(await net(P(17)),0);
});
test('balance adjustment: add and deduct with reason and admin, never twice, history kept',opts,async()=>{
 const u=`/api/admin/captains/${P(1)}/balance-adjust`,b0=await net(P(1)),body={operation:'add',amount:5,note:'تعويض',admin_name:'أحمد',request_id:'req-00000001'};
 assert.equal((await api(u,{method:'POST',body,auth:'x'})).status,401);
 for(const bad of [{amount:0},{note:''},{admin_name:''},{operation:'set'}])assert.equal((await api(u,{method:'POST',body:{...body,...bad}})).status,400);
 const r=await Promise.all([1,2,3].map(()=>api(u,{method:'POST',body})));assert.ok(r.every(x=>x.ok));
 assert.ok(Math.abs(await net(P(1))-b0-5)<1e-6);
 assert.ok((await api(u,{method:'POST',body:{...body,operation:'deduct',amount:5,request_id:'req-00000002'}})).ok);
 assert.ok(Math.abs(await net(P(1))-b0)<1e-6);
 const h=await api(`/api/admin/captains/${P(1)}/balance-history`);assert.deepEqual(h.rows.slice(0,2).map(x=>[x.kind,Number(x.delta),x.admin_name]),[['deduct',-5,'أحمد'],['add',5,'أحمد']]);
});
test('captain orders: list, totals, filters and admin only',opts,async()=>{
 const o=q=>api(`/api/admin/captains/${P(1)}/orders?${new URLSearchParams(q)}`);
 assert.equal((await api(`/api/admin/captains/${P(1)}/orders`,{auth:'x'})).status,401);
 const all=await o({});assert.ok(all.ok&&all.rows.length>0);assert.ok(all.rows.every(x=>x.producer_phone===P(1)||x.consumer_phone===P(1)));
 const n=(await db.query("SELECT count(*)::int n FROM claims WHERE $1 IN(producer_phone,consumer_phone)",[P(1)])).rows[0].n;assert.equal(all.summary.orders,n);
 assert.ok((await o({status:'active'})).rows.every(x=>x.status==='active'));
 assert.equal((await o({q:'zzz-none'})).rows.length,0);assert.equal((await api('/api/admin/captains/962700000000/orders')).status,404);
});
test('frozen captain: new messages deleted, mentioned once, balance untouched, unfreeze restores',opts,async()=>{
 const p=P(2),now=()=>({at:Math.floor(Date.now()/1000)+1}),f=(frozen,auth=token)=>api('/api/admin/captains/'+p+'/chat-freeze',{method:'PUT',body:{frozen},auth});
 const dels=()=>calls.filter(c=>c.path==='/api/message').map(c=>c.body.messageId),notes=()=>calls.filter(c=>c.path==='/api/sendText'&&/مجمّد/.test(c.body.text));
 assert.equal((await f(true,'x')).status,401);const b0=await net(p);
 assert.ok((await f(true)).ok);assert.equal((await api('/api/admin/captains-list')).rows.find(x=>x.phone===p).chat_frozen,true);
 await sleep(1100);await msg('FZ1',p,'مرحبا','',now());await msg('FZ2',p,'صباح الخير','',now());await msg('FZOK',P(1),'مرحبا','',now());
 assert.ok(dels().includes('FZ1')&&dels().includes('FZ2')&&!dels().includes('FZOK'));
 assert.equal(notes().length,1);assert.ok(notes()[0].body.text.includes('@'+p));assert.deepEqual(notes()[0].body.mentions,[p+'@s.whatsapp.net']);
 assert.equal(await net(p),b0);assert.ok(!calls.some(c=>/participants\/remove/.test(c.path)));
 assert.ok((await f(false)).ok);await sleep(1100);await msg('FZ3',p,'رجعت','',{at:Math.floor(Date.now()/1000)+2});assert.ok(!dels().includes('FZ3'));
});
test('a database error does not take the server down',opts,async()=>{
 await db.query('ALTER TABLE support_tickets RENAME TO st_x');await db.query('ALTER TABLE captains RENAME COLUMN status_reason TO sr');
 assert.ok((await api('/api/admin/captains-list')).status>=500);assert.equal(server.exitCode,null);assert.equal((await fetch(`http://127.0.0.1:${PORT}/health`)).status,200);
});
