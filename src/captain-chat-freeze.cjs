'use strict';
const NOTICE='❄️ أنت مجمّد، راجع الإدارة';
const VERSION='20261226.1';
// WhatsApp shows this as a mention when the same number is passed in `mentions`.
const noticeFor=phone=>'❄️ @'+phone+' أنت مجمّد، راجع الإدارة';
async function setFreeze(db,captainId,frozen,actor){
 if(typeof frozen!=='boolean')throw Object.assign(Error('حالة التجميد غير صالحة'),{statusCode:400});
 const c=await db.connect();
 try{
  await c.query('BEGIN');
  const current=(await c.query('SELECT id,chat_frozen FROM captains WHERE id=$1 FOR UPDATE',[captainId])).rows[0];
  if(!current)throw Object.assign(Error('الكابتن غير موجود'),{statusCode:404});
  if(current.chat_frozen!==frozen){
   if(frozen)await c.query('INSERT INTO captain_chat_freeze_periods(captain_id,started_by) VALUES($1,$2)',[captainId,String(actor||'admin')]);
   else await c.query('UPDATE captain_chat_freeze_periods SET ended_at=clock_timestamp(),ended_by=$2 WHERE captain_id=$1 AND ended_at IS NULL',[captainId,String(actor||'admin')]);
   await c.query('UPDATE captains SET chat_frozen=$2,chat_freeze_started_at=CASE WHEN $2 THEN clock_timestamp() ELSE chat_freeze_started_at END,updated_at=NOW() WHERE id=$1',[captainId,frozen]);
  }
  await c.query('COMMIT');return {frozen,changed:current.chat_frozen!==frozen};
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
async function isBlockedMessage(db,group,id){
 if(!id)return false;
 return (await db.query('SELECT 1 FROM captain_chat_freeze_messages WHERE group_id=$1 AND message_id=$2',[group,id])).rowCount>0;
}
async function freezeForMessage(db,{captain,group,id,eventAt}){
 if(!captain||(!captain.chat_frozen&&!captain.chat_freeze_started_at))return false;
 if(await isBlockedMessage(db,group,id))return true;
 let ms=typeof eventAt==='number'?eventAt:new Date(eventAt).getTime();
 if(ms>0&&ms<1e11)ms*=1000;
 if(!Number.isFinite(ms)||ms<=0)ms=Date.now();
 const periods=await db.query('SELECT 1 FROM captain_chat_freeze_periods WHERE captain_id=$1 AND started_at<=$2 AND (ended_at IS NULL OR ended_at>$2) LIMIT 1',[captain.id,new Date(ms)]);
 return periods.rowCount>0;
}
async function recordBlockedMessage(db,{captainId,group,id}){
 await db.query('INSERT INTO captain_chat_freeze_messages(group_id,message_id,captain_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[group,id,captainId]);
}
// No network calls while replaying history. Deletion is checkpointed before a warning.
async function moderateFrozenMessage(db,{group,id,live=true,deletable=true},{deleteMessage,sendNotice}){
 if(!live||!deletable)return {blocked:true,reason:'captain_frozen',deleted:false,warningSent:false};
 let row=(await db.query('SELECT deleted FROM captain_chat_freeze_messages WHERE group_id=$1 AND message_id=$2',[group,id])).rows[0];
 if(!row)throw Error('Frozen message must be recorded before moderation');
 if(!row.deleted){
  const deletion=await deleteMessage();
  if(deletion?.deleted!==true)throw Error('Frozen message deletion not confirmed');
  await db.query('UPDATE captain_chat_freeze_messages SET deleted=TRUE WHERE group_id=$1 AND message_id=$2',[group,id]);
 }
 const claim=await db.query('UPDATE captain_chat_freeze_messages m SET notice_reserved=TRUE WHERE group_id=$1 AND message_id=$2 AND deleted=TRUE AND notice_reserved=FALSE AND NOT EXISTS(SELECT 1 FROM captain_chat_freeze_messages r WHERE r.captain_id=m.captain_id AND r.group_id=m.group_id AND r.notice_reserved AND r.blocked_at>clock_timestamp()-interval \'5 minutes\') RETURNING message_id',[group,id]);
 let warningSent=false;
 if(claim.rowCount){try{await sendNotice(NOTICE);warningSent=true}catch(e){console.warn('Frozen captain notice failed',id,e.message)}}
 return {blocked:true,reason:'captain_frozen',deleted:true,warningSent};
}
module.exports={NOTICE,noticeFor,VERSION,setFreeze,isBlockedMessage,freezeForMessage,recordBlockedMessage,moderateFrozenMessage};
