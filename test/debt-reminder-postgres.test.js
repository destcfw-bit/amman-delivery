const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {normalizePhone}=require('../src/utils');

const url=process.env.AMMAN_REMINDER_TEST_DATABASE_URL;
test('persistent reminder deduplication and cooldown expiry on isolated PostgreSQL',{skip:!url},async()=>{
 const parsed=new URL(url);assert.match(parsed.pathname,/_reminder_test$/);
 assert.ok(['127.0.0.1','localhost'].includes(parsed.hostname));
 const pg=require('pg'),schema='reminder_'+randomUUID().replaceAll('-','');
 const admin=new pg.Client({connectionString:url});await admin.connect();await admin.query('CREATE SCHEMA '+schema);
 parsed.searchParams.set('options','-csearch_path='+schema+',public');
 const pool=new pg.Pool({connectionString:parsed.toString(),max:8}),calls=[];
 const source=fs.readFileSync(path.join(__dirname,'../src/closed-week-claim-guard.js'),'utf8');
 function loadGuard(){
  const module={exports:{}};
  vm.runInNewContext(source,{module,Date,console:{info(){},error(){}},require(name){
   if(name==='./db')return {pool};if(name==='./utils')return {normalizePhone};
   if(name==='./waha')return {wahaConfig:()=>({session:'amaa'}),wahaRequest:async(route,options)=>{calls.push([route,options]);return {ok:true}}};
   throw Error(name);
  }});return module.exports;
 }
 const blocked={groupId:'test@g.us',messageId:'first',participant:'962790000001@s.whatsapp.net',captainPhone:'962790000001'};
 try{
  await pool.query("CREATE TABLE runtime_status(key TEXT PRIMARY KEY,value JSONB NOT NULL DEFAULT '{}'::jsonb,updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const guard=loadGuard();await Promise.all(Array.from({length:8},()=>guard.removeBlockedClaim(blocked)));
  assert.equal(calls.filter(c=>c[0]==='/api/sendText').length,1);
  const suppressed=await guard.removeBlockedClaim({...blocked,messageId:'second'});assert.equal(suppressed.reason,'COOLDOWN');
  await pool.query("UPDATE runtime_status SET updated_at=now()-interval '6 minutes' WHERE key LIKE 'debt-reminder-cooldown:%'");
  const later=await guard.removeBlockedClaim({...blocked,messageId:'third'});assert.equal(later.warningSent,true);
  await loadGuard().removeBlockedClaim(blocked);
  assert.equal(calls.filter(c=>c[0]==='/api/sendText').length,2);
  const {rows}=await pool.query("SELECT value->>'state' state,count(*)::int n FROM runtime_status WHERE key NOT LIKE 'debt-reminder-cooldown:%' GROUP BY value->>'state'");
  assert.deepEqual(rows.sort((a,b)=>a.state.localeCompare(b.state)),[{state:'cooldown',n:1},{state:'sent',n:2}]);
 }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end()}
});
