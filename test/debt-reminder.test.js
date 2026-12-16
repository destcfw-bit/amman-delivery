const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'../src/closed-week-claim-guard.js'),'utf8');
const {normalizePhone}=require('../src/utils');

function setup({deleteResult={},deleteError,sendResult={},sendError,dbError}={}){
 const states=new Map(),calls=[],errors=[],sql=[];
 const pool={async query(query,args){
  sql.push([query,args]);if(dbError)throw dbError;
  const [key,value]=args;
  if(query.includes('INSERT INTO runtime_status')){
   if(states.has(key))return {rowCount:0,rows:[]};
   states.set(key,value?JSON.parse(value):{});return {rowCount:1,rows:[{key}]};
  }
  if(query.includes('UPDATE runtime_status')){states.set(key,JSON.parse(value));return {rowCount:1,rows:[]};}
  throw new Error('Unexpected SQL');
 }};
 const targetModule={exports:{}};
 vm.runInNewContext(source,{module:targetModule,exports:targetModule.exports,Date,console:{info(){},error(...args){errors.push(args)}},require(name){
  if(name==='./utils')return {normalizePhone};
  if(name==='./db')return {pool};
  if(name==='./waha')return {wahaConfig:()=>({session:'amaa'}),wahaRequest:async(path,options)=>{
   calls.push([path,options]);
   if(path==='/api/message'){if(deleteError)throw deleteError;return deleteResult;}
   if(path==='/api/sendText'){if(sendError)throw sendError;return sendResult;}
   throw new Error('Unexpected API');
  }};
  throw new Error(name);
 }});
 return {guard:targetModule.exports,states,calls,errors,sql};
}
const blocked={groupId:'120363432991329988@g.us',messageId:'reply-1',participant:'962790000001@s.whatsapp.net',captainPhone:'962790000001'};
const sentCalls=state=>state.calls.filter(c=>c[0]==='/api/sendText');

test('confirmed deletion is followed by a same-group reminder with a verified mention and no debt amount',async()=>{
 const s=setup(),result=await s.guard.removeBlockedClaim(blocked);
 assert.equal(result.deleted,true);assert.equal(result.warningSent,true);
 assert.equal(s.calls[0][0],'/api/message');const sent=sentCalls(s)[0][1];
 assert.equal(sent.body.session,'amaa');assert.equal(sent.body.chatId,blocked.groupId);
 assert.deepEqual(Array.from(sent.body.mentions),['962790000001@s.whatsapp.net']);
 assert.match(sent.body.text,/@962790000001/);assert.match(sent.body.text,/مستحقات من أسابيع مسكّرة/);
 assert.match(sent.body.text,/https:\/\/amman-delivery.dropcodejo.com\/captain/);
 assert.doesNotMatch(sent.body.text,/د\.أ|دينار|رصيدك|\d+\.\d{2}/);
 assert.equal([...s.states.values()].filter(v=>v.state==='sent').length,1);
 assert.ok(s.sql.every(([q])=>!/\b(?:movements|weekly_settlements|captain_balances)\b/.test(q)));
});

test('concurrent duplicate events and retries cannot repeat the warning',async()=>{
 const s=setup();await Promise.all([s.guard.removeBlockedClaim(blocked),s.guard.removeBlockedClaim(blocked)]);
 await s.guard.removeBlockedClaim(blocked);assert.equal(sentCalls(s).length,1);
});

test('further replies from the same captain have a cooldown; another group remains independent',async()=>{
 const s=setup();await s.guard.removeBlockedClaim(blocked);
 const second=await s.guard.removeBlockedClaim({...blocked,messageId:'reply-2'});
 assert.equal(second.warningSent,false);assert.equal(second.reason,'COOLDOWN');
 await s.guard.removeBlockedClaim({...blocked,groupId:'another@g.us'});assert.equal(sentCalls(s).length,2);
 const cooldown=s.sql.find(([q,args])=>q.includes('ON CONFLICT(key) DO UPDATE')&&args[0].includes('cooldown'));
 assert.match(cooldown[0],/interval '5 minutes'/);
});

for(const options of [{deleteError:new Error('not-admin')},{deleteResult:{ok:false}},{deleteResult:{error:'rejected'}}]){
 test('a failed/rejected deletion never sends a reminder '+JSON.stringify(options.deleteResult||{}),async()=>{
  const s=setup(options);await assert.rejects(s.guard.removeBlockedClaim(blocked));
  assert.equal(sentCalls(s).length,0);assert.equal(s.states.size,0);
 });
}

test('a LID uses the accounting phone and never invents a number from hidden ID digits',async()=>{
 const s=setup();await s.guard.removeBlockedClaim({...blocked,participant:'123456789012345@lid'});
 assert.match(sentCalls(s)[0][1].body.text,/@962790000001/);
 const missing=setup(),result=await missing.guard.removeBlockedClaim({...blocked,participant:'123456789012345@lid',captainPhone:undefined});
 assert.equal(result.warningSent,false);assert.equal(result.reason,'PHONE_NOT_RESOLVED');assert.equal(sentCalls(missing).length,0);
});

for(const error of [new Error('timeout'),Object.assign(new Error('rate limit'),{status:429})]){
 test('a failed/ambiguous send is recorded once without replaying accounting: '+error.message,async()=>{
  const s=setup({sendError:error}),result=await s.guard.removeBlockedClaim(blocked);
  assert.equal(result.deleted,true);assert.equal(result.warningSent,false);assert.equal(result.reason,'SEND_FAILED');
  assert.equal(s.errors.length,1);
  assert.ok([...s.states.values()].some(v=>v.state===(error.status?'failed':'uncertain')));
  await s.guard.removeBlockedClaim(blocked);assert.equal(sentCalls(s).length,1);
 });
}

test('notification storage failures do not undo a successfully blocked/deleted claim',async()=>{
 const s=setup({dbError:new Error('database unavailable')}),result=await s.guard.removeBlockedClaim(blocked);
 assert.equal(result.deleted,true);assert.equal(result.warningSent,false);assert.equal(sentCalls(s).length,0);assert.equal(s.errors.length,1);
});
