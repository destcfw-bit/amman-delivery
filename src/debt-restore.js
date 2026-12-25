'use strict';
// Debts must stay visible until they are paid. From 2026-12-18 the system wiped any debt
// older than one week («expired_weekly_debt_waived»), logging the exact amount each time.
// This puts back only amounts that log proves, plus unpaid settlements that were left
// behind without being carried. Anything paid or under payment since is only reported.
const r3=v=>Math.round(Number(v)*1000)/1000;
const OPEN=['pending'];

async function analyse(db){
  const latest=(await db.query("SELECT id FROM accounting_weeks WHERE status='closed' AND trashed_at IS NULL ORDER BY id DESC LIMIT 1")).rows[0]?.id;
  const out={latest_week_id:latest||null,ready:[],review:[]};
  if(!latest)return out;
  const cols=`s.id,s.week_id,s.captain_phone,s.captain_name,s.net::float net,s.old_balance::float old_balance,s.status,s.admin_confirmed_at,s.captain_confirmed_at,w.trashed_at,EXISTS(SELECT 1 FROM settlement_proofs p WHERE p.settlement_id=s.id) proof`;
  const all=(await db.query(`SELECT ${cols} FROM weekly_settlements s JOIN accounting_weeks w ON w.id=s.week_id WHERE w.status='closed'`)).rows;
  const byId=new Map(all.map(s=>[String(s.id),s])),at=new Map(all.map(s=>[s.captain_phone+'|'+s.week_id,s]));
  const next=new Map((await db.query("SELECT source_settlement_id,captain_phone,week_id FROM weekly_charges WHERE charge_type='old_balance' AND source_settlement_id IS NOT NULL ORDER BY week_id")).rows.map(c=>[String(c.source_settlement_id),c.captain_phone+'|'+c.week_id]));
  const done=new Set((await db.query('SELECT source_key FROM debt_restorations')).rows.map(x=>x.source_key));
  const paid=s=>s.status==='settled'&&(Math.abs(s.net)>=0.0005||s.admin_confirmed_at||s.captain_confirmed_at);
  function place(item,s){
    const target=at.get(s.captain_phone+'|'+latest);
    const no=reason=>out.review.push({...item,reason});
    // Follow the debt forward: if a statement that absorbed it was paid, a human decides.
    for(let cur=s,i=0;cur&&i<200;i++){
      if(paid(cur))return no('سُددت تسوية لاحقة بعد إسقاط المبلغ');
      const k=next.get(String(cur.id));cur=k&&cur.status==='carried_forward'?at.get(k):null;
    }
    if(s.trashed_at)return no('الأسبوع منقول لسلة المحذوفات');
    if(!target)return no('لا توجد تسوية للكابتن في آخر أسبوع مقفل');
    if(paid(target)||target.captain_confirmed_at)return no('تسوية آخر أسبوع مسددة');
    if(target.proof||!(OPEN.includes(target.status)||(target.status==='settled'&&Math.abs(target.net)<0.0005)))return no('توجد حوالة مرفوعة بانتظار المراجعة');
    out.ready.push({...item,target_settlement_id:target.id,target_week_id:target.week_id});
  }
  const waived=(await db.query("SELECT id,details,created_at FROM audit_log WHERE action='expired_weekly_debt_waived' ORDER BY id")).rows;
  for(const a of waived){
    const key='waived:'+a.id;if(done.has(key))continue;
    const d=a.details||{},amount=r3(Number(d.new_net)-Number(d.previous_net));
    if(!(amount>0))continue;
    const s=byId.get(String(d.settlement_id)),item={key,kind:'waived',amount,at:a.created_at,source_settlement_id:d.settlement_id,phone:s?.captain_phone||'',name:s?.captain_name||'',week_id:s?.week_id||null};
    if(!s){out.review.push({...item,reason:'التسوية الأصلية محذوفة'});continue;}
    place(item,s);
  }
  for(const s of all){
    if(String(s.week_id)===String(latest)||s.trashed_at||s.status!=='pending'||!(s.net<-0.0005)||next.has(String(s.id)))continue;
    const key='orphan:'+s.id;if(done.has(key))continue;
    place({key,kind:'orphan',amount:r3(-s.net),at:null,source_settlement_id:s.id,phone:s.captain_phone,name:s.captain_name,week_id:s.week_id},s);
  }
  const sum=l=>r3(l.reduce((t,x)=>t+x.amount,0));
  out.total=sum(out.ready);out.review_total=sum(out.review);
  out.captains=new Set(out.ready.map(x=>x.phone)).size;
  out.first_at=waived[0]?.created_at||null;
  out.restored=(await db.query('SELECT COUNT(*)::int count,COALESCE(SUM(amount),0)::float total,COUNT(DISTINCT captain_phone)::int captains FROM debt_restorations')).rows[0];
  return out;
}

async function restore(pool,keys,admin){
  const c=await pool.connect(),want=new Set(keys);
  try{
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(250025)'); // same lock as weekly close and purge
    const open=(await c.query("SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR UPDATE")).rows[0];
    if(!open)throw Object.assign(new Error('NO_OPEN_WEEK'),{status:409});
    await c.query("SELECT id FROM weekly_settlements WHERE status IN ('pending','settled','captain_uploaded_proof') AND week_id=(SELECT MAX(id) FROM accounting_weeks WHERE status='closed') ORDER BY id FOR UPDATE");
    const plan=(await analyse(c)).ready.filter(x=>want.has(x.key));
    for(const x of plan){
      const t=(await c.query('SELECT net::float net,old_balance::float old_balance FROM weekly_settlements WHERE id=$1',[x.target_settlement_id])).rows[0];
      const net=r3(t.net-x.amount),old=r3(t.old_balance+x.amount);
      await c.query("UPDATE weekly_settlements SET net=$2,old_balance=$3,status=CASE WHEN ABS($2::numeric)<0.0005 THEN 'settled' ELSE 'pending' END,updated_at=now() WHERE id=$1",[x.target_settlement_id,net,old]);
      if(x.kind==='orphan')await c.query("UPDATE weekly_settlements SET status='carried_forward',updated_at=now() WHERE id=$1",[x.source_settlement_id]);
      if(net<0){
        const ch=await c.query(`INSERT INTO weekly_charges(week_id,captain_phone,charge_type,amount,note,source_settlement_id) VALUES($1,$2,'old_balance',$3,$4,$5)
          ON CONFLICT(week_id,captain_phone,charge_type) DO UPDATE SET amount=EXCLUDED.amount,source_settlement_id=EXCLUDED.source_settlement_id
          WHERE weekly_charges.source_settlement_id=EXCLUDED.source_settlement_id OR weekly_charges.amount=0 RETURNING id`,[open.id,x.phone,-net,'رصيد قديم من الأسبوع #'+x.target_week_id,x.target_settlement_id]);
        if(!ch.rowCount)throw new Error('CARRY_CONFLICT_'+x.phone);
      }
      await c.query('INSERT INTO debt_restorations(source_key,captain_phone,amount,source_settlement_id,target_settlement_id,before_net,after_net,admin_name) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[x.key,x.phone,x.amount,x.source_settlement_id,x.target_settlement_id,t.net,net,admin]);
      await c.query("INSERT INTO audit_log(action,details) VALUES('WAIVED_DEBT_RESTORED',$1)",[{key:x.key,phone:x.phone,amount:x.amount,settlement_id:Number(x.target_settlement_id),before_net:t.net,after_net:net,by:admin}]);
    }
    await c.query('COMMIT');
    return {restored:plan.length,total:r3(plan.reduce((a,x)=>a+x.amount,0)),captains:new Set(plan.map(x=>x.phone)).size,skipped:want.size-plan.length};
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}
}

// Paying the latest statement pays every older week merged into it.
async function settleAncestors(client,settlementId){
  const q=await client.query(`WITH RECURSIVE chain AS (
      SELECT s.id,s.week_id,s.captain_phone FROM weekly_settlements s WHERE s.id=$1
      UNION
      SELECT p.id,p.week_id,p.captain_phone FROM chain c
        JOIN weekly_charges wc ON wc.week_id=c.week_id AND wc.captain_phone=c.captain_phone AND wc.charge_type='old_balance'
        JOIN weekly_settlements p ON p.id=wc.source_settlement_id
    ), all_ids AS (SELECT id FROM chain WHERE id<>$1 UNION SELECT r.source_settlement_id FROM debt_restorations r JOIN chain c ON c.id=r.target_settlement_id)
    UPDATE weekly_settlements s SET status='settled',updated_at=now() FROM all_ids a WHERE s.id=a.id AND s.status='carried_forward' RETURNING s.id,s.week_id`,[settlementId]);
  if(q.rowCount)await client.query("INSERT INTO audit_log(action,details) VALUES('LINKED_DEBTS_SETTLED',$1)",[{settlement_id:Number(settlementId),linked_settlements:q.rows.map(x=>Number(x.id))}]);
  return q.rowCount;
}

function setup({app,pool,auth}){
  app.get('/api/admin/debt-restore',auth,async(_q,res)=>{
    try{res.set('Cache-Control','no-store').json({ok:true,...await analyse(pool)});}
    catch(e){console.error('DEBT RESTORE PREVIEW',e);res.status(500).json({ok:false,error:'DEBT_PREVIEW_FAILED'});}
  });
  app.post('/api/admin/debt-restore',auth,async(req,res)=>{
    try{
      const keys=(Array.isArray(req.body?.keys)?req.body.keys:[]).map(String);
      if(!keys.length||keys.length>5000)return res.status(400).json({ok:false,error:'NOTHING_SELECTED'});
      res.json({ok:true,...await restore(pool,keys,String(req.body?.admin_name||req.user?.username||'admin').slice(0,80))});
    }catch(e){console.error('DEBT RESTORE',e);res.status(e.status||500).json({ok:false,error:'DEBT_RESTORE_FAILED',message:e.message});}
  });
}
module.exports={setup,analyse,restore,settleAncestors};
