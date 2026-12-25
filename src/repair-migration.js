'use strict';
// Targeted, additive-only migration (Dec 25 repair):
// 1) one snapshot of every financial table inside the same database,
// 2) new recovery tables. No existing row is changed or deleted here.
const LOCK=71405296;
const PREFIX='backup_20261225_';
const TABLES=['captains','groups','authorized_numbers','accounting_weeks','claims','movements','captain_balances','manual_movements','weekly_adjustments','weekly_balance_corrections','weekly_charges','weekly_settlements','system_transfer_settings','captain_charge_exemptions','runtime_status','audit_log','reaction_log'];
const exists=async(c,n)=>!!(await c.query('SELECT to_regclass($1) t',[n])).rows[0].t;
async function backup(c){
  if(await exists(c,PREFIX+'meta'))return;
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  try{
    await c.query(`CREATE TABLE ${PREFIX}meta(table_name TEXT PRIMARY KEY,row_count BIGINT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
    for(const t of TABLES)if(await exists(c,t)){
      await c.query(`CREATE TABLE ${PREFIX}${t} AS TABLE ${t}`);
      await c.query(`INSERT INTO ${PREFIX}meta(table_name,row_count) SELECT $1,COUNT(*) FROM ${PREFIX}${t}`,[t]);
    }
    await c.query('COMMIT');console.log('FINANCIAL BACKUP CREATED',PREFIX+'*');
  }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
}
async function step(c,sql){
  await c.query('BEGIN');
  try{await c.query("SET LOCAL lock_timeout='5s'");await c.query(sql);await c.query('COMMIT');}
  catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
}
async function migrate(c){
  if(!(await exists(c,'order_recoveries')))await step(c,`CREATE TABLE IF NOT EXISTS order_recoveries(
    group_id TEXT NOT NULL,reply_message_id TEXT NOT NULL,claim_id BIGINT,producer_phone TEXT NOT NULL,consumer_phone TEXT NOT NULL,
    reaction TEXT NOT NULL,amount NUMERIC(12,3) NOT NULL,liked_at TIMESTAMPTZ NOT NULL,original_week_id BIGINT,applied_week_id BIGINT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',admin_name TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT now(),PRIMARY KEY(group_id,reply_message_id))`);
  if(!(await exists(c,'debt_restorations')))await step(c,`CREATE TABLE IF NOT EXISTS debt_restorations(
    source_key TEXT PRIMARY KEY,captain_phone TEXT NOT NULL,amount NUMERIC(14,3) NOT NULL,source_settlement_id BIGINT,target_settlement_id BIGINT NOT NULL,
    before_net NUMERIC(14,3) NOT NULL,after_net NUMERIC(14,3) NOT NULL,admin_name TEXT NOT NULL DEFAULT '',created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  if(!(await exists(c,'uq_movements_active_side'))){
    const dup=await c.query("SELECT claim_id,direction,COUNT(*)::int n FROM movements WHERE status='active' GROUP BY 1,2 HAVING COUNT(*)>1 LIMIT 20");
    if(dup.rowCount)console.error('DUPLICATE ACTIVE MOVEMENTS need review; unique guard skipped',dup.rows);
    else await step(c,"CREATE UNIQUE INDEX IF NOT EXISTS uq_movements_active_side ON movements(claim_id,direction) WHERE status='active'");
  }
}
// A failure leaves accounting running; only the recovery screens stay unavailable.
async function runMigrations(pool){
  for(let i=1;i<=5;i++){
    const c=await pool.connect();let locked=false;
    try{await c.query('SELECT pg_advisory_lock($1)',[LOCK]);locked=true;await backup(c);await migrate(c);console.log('REPAIR MIGRATION READY');return true;}
    catch(e){console.error('REPAIR MIGRATION FAILED',{attempt:i,code:e.code,message:e.message});}
    finally{if(locked)await c.query('SELECT pg_advisory_unlock($1)',[LOCK]).catch(()=>{});c.release();}
    await new Promise(r=>setTimeout(r,i*1000));
  }
  return false;
}
module.exports={runMigrations};
