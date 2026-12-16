const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const source=fs.readFileSync(require('node:path').join(__dirname,'../src/server.js'),'utf8');
function handler(route,context){
 const start=source.indexOf("app.post('"+route+"'");
 assert.ok(start>=0);
 const end=source.indexOf('\n});',start)+4;
 let result;
 vm.runInNewContext(source.slice(start,end),{...context,auth:()=>{},app:{post:(_r,_a,fn)=>result=fn}});
 return result;
}
function response(){return {code:200,status(code){this.code=code;return this},json(body){this.body=body;return this}}}
function closeFn(context){
 const start=source.indexOf('async function closeAccountingWeek(');
 assert.ok(start>=0,'closeAccountingWeek missing');
 const end=source.indexOf('\n}\n',start)+2;
 return vm.runInNewContext('('+source.slice(start,end)+')',{...context});
}
test('stale/repeated close rolls back before changing balances',async()=>{
 const queries=[];let released=false;
 const c={async query(q){queries.push(q);return q.includes('FROM accounting_weeks')?{rowCount:1,rows:[{id:8}]}:{rowCount:0,rows:[]}},release(){released=true}};
 const result=await closeFn({pool:{connect:async()=>c}})({expectedWeekId:7});
 assert.equal(result.ok,false);assert.equal(result.error,'WEEK_CHANGED');
 assert.ok(queries[1].includes('pg_advisory_xact_lock'));
 assert.equal(queries.at(-1),'ROLLBACK');assert.ok(released);
 assert.ok(!queries.some(q=>/^\s*(INSERT|UPDATE|DELETE)\b/.test(q)));
});
test('missing week cannot close',async()=>{
 const c={query:async()=>({rowCount:0,rows:[]}),release(){}};
 const result=await closeFn({pool:{connect:async()=>c}})({expectedWeekId:1});
 assert.equal(result.ok,false);assert.equal(result.error,'NO_OPEN_WEEK');
});
test('close route returns 409 for refused closes',()=>{
 assert.match(source,/app\.post\('\/api\/admin\/weekly\/close'[^\n]*closeAccountingWeek\([^\n]*status\(result\.ok\?200:409\)/);
});
for(const action of ['trash','restore'])test(action+' changes only archive visibility and logs action',async()=>{
 const queries=[],audits=[];const res=response();
 await handler('/api/admin/weekly/:id/'+action,{pool:{query:async(q,args)=>{queries.push([q,args]);return {rowCount:1,rows:[{id:3}]}}},audit:async(...a)=>audits.push(a)})({params:{id:'3'}},res);
 assert.equal(res.body.ok,true);assert.equal(queries.length,1);assert.ok(queries[0][0].includes('SET trashed_at='));assert.ok(queries[0][0].includes("status='closed'"));assert.equal(audits.length,1);
});
test('archive excludes trashed weeks',()=>{
 const part=source.slice(source.indexOf("app.get('/api/admin/weekly/archive'"));assert.match(part.split('\n});')[0],/w\.trashed_at IS NULL/);
});

test('permanent delete allows any closed week and reconciles debt before removing the week',()=>{
 const start=source.indexOf("app.delete('/api/admin/weekly/:id/permanent'");
 assert.ok(start>=0);
 const body=source.slice(start,source.indexOf('\n});',start));
 assert.doesNotMatch(body,/CARRIED_TO_CLOSED_WEEK|CONFIRMED_SETTLEMENT_EXISTS/);
 assert.match(body,/WEEK_CARRY_RECONCILIATION_LIMIT|CARRY_RECALCULATION_LIMIT/);
 assert.match(body,/source_settlement_id/);
 assert.match(body,/DELETE FROM accounting_weeks WHERE id=\$1/);
 assert.ok(body.indexOf('const outgoing=')<body.indexOf("DELETE FROM accounting_weeks WHERE id=$1"));
 assert.match(body,/ROLLBACK/);
 assert.match(body,/DELETE WEEK #/);
});
