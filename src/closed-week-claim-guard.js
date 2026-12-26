// AMMAN DELIVERY PRO: block claims from captains with unpaid CLOSED-week debt.
// This module never uses current-week net balance and never exposes amounts to WhatsApp.
const { wahaRequest, wahaConfig } = require('./waha');
const { normalizePhone } = require('./utils');
const { pool } = require('./db');

async function hasUnsettledClosedDebt(client, phone) {
  // Settlement grace starts Thursday and ends Friday at 20:00 Amman time.
  const localParts=Object.fromEntries(new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Amman',weekday:'short',hour:'2-digit',hourCycle:'h23'}).formatToParts(new Date()).map(p=>[p.type,p.value]));
  if(localParts.weekday==='Thu'||(localParts.weekday==='Fri'&&Number(localParts.hour)<20)) return false;
  const p = normalizePhone(phone);
  if (!/^\d{10,15}$/.test(p)) return false;
  const result = await client.query(`
    SELECT COALESCE(SUM(s.net),0) AS unpaid_net
    FROM weekly_settlements s
    JOIN accounting_weeks w ON w.id=s.week_id
    WHERE s.captain_phone=$1 AND w.status='closed'
      AND w.trashed_at IS NULL AND s.net<0
      AND s.status NOT IN ('settled','carried_forward')
  `, [p]);
  // The threshold applies to the TOTAL unsettled debt across closed weeks.
  // Exactly -0.75 is permitted; block only amounts below -0.75.
  return Number(result.rows?.[0]?.unpaid_net ?? 0) < -0.75;
}


async function sendDebtReminder({session,groupId,messageId,participant,captainPhone}) {
  // Use the accounting phone, never the digits of a WhatsApp hidden LID.
  const phone=normalizePhone(captainPhone||participant);
  if(!/^\d{10,15}$/.test(phone))return {warningSent:false,reason:'PHONE_NOT_RESOLVED'};
  const key='debt-reminder:'+groupId+':'+messageId;
  const value={state:'attempting',groupId,messageId,captainPhone:phone};
  // Claim before network I/O: duplicated events/restarts cannot send twice.
  const claimed=await pool.query(
    'INSERT INTO runtime_status(key,value) VALUES($1,$2::jsonb) ON CONFLICT(key) DO NOTHING RETURNING key',
    [key,JSON.stringify(value)]
  );
  if(!claimed.rowCount)return {warningSent:false,reason:'ALREADY_HANDLED'};
  const cooldown=await pool.query(`
    INSERT INTO runtime_status(key,value) VALUES($1,'{}'::jsonb)
    ON CONFLICT(key) DO UPDATE SET updated_at=now()
      WHERE runtime_status.updated_at<=now()-interval '5 minutes'
    RETURNING key
  `,['debt-reminder-cooldown:'+groupId+':'+phone]);
  if(!cooldown.rowCount){
    await pool.query('UPDATE runtime_status SET value=$2::jsonb,updated_at=now() WHERE key=$1',
      [key,JSON.stringify({...value,state:'cooldown'})]);
    return {warningSent:false,reason:'COOLDOWN'};
  }
  const text=[
    '⚠️ @'+phone,
    'عليك مستحقات من أسابيع مسكّرة. يرجى تسديدها لتتمكن من استلام الطلبات.',
    'راجع حسابك أو تواصل مع الإدارة لتسوية المستحقات.',
    'https://amman-delivery.dropcodejo.com/captain'
  ].join('\n');
  try{
    const sent=await wahaRequest('/api/sendText',{method:'POST',timeout:10000,
      body:{session,chatId:groupId,text,mentions:[phone+'@s.whatsapp.net']}});
    if(sent?.error||sent?.ok===false)throw new Error('AMMAN_DEBT_REMINDER_SEND_REJECTED');
  }catch(error){
    // A timeout can mean WhatsApp accepted the message. Retain the claim and
    // cooldown; a replay must not blindly resend it or repeat the deletion.
    const state=!error.status||error.status>=500?'uncertain':'failed';
    await pool.query('UPDATE runtime_status SET value=$2::jsonb,updated_at=now() WHERE key=$1',
      [key,JSON.stringify({...value,state,error:String(error.message||error).slice(0,250)})]);
    throw error;
  }
  await pool.query('UPDATE runtime_status SET value=$2::jsonb,updated_at=now() WHERE key=$1',
    [key,JSON.stringify({...value,state:'sent'})]);
  return {warningSent:true};
}

async function deleteGroupMessage({ groupId, messageId, participant }) {
  const cfg = wahaConfig();
  if (!cfg.session) throw new Error('AMMAN_MODERATION_SESSION_MISSING');
  if (!groupId.endsWith('@g.us')) throw new Error('AMMAN_MODERATION_NOT_GROUP');
  // DropCode Connect uses DELETE /api/message, not WAHA chat-message routes.
  // Group-admin deletion must target the captain's message key, never the bot's.
  const normalizedParticipant = String(participant||'').trim();
  if(!/^\d+@(?:s\.whatsapp\.net|lid)$/.test(normalizedParticipant))
    throw new Error('AMMAN_MODERATION_PARTICIPANT_MISSING');
  const deleteStartedAt = Date.now();
  const deleted = await wahaRequest('/api/message', {
    method:'DELETE', timeout:10000, body:{
      session:cfg.session,chatId:groupId,messageId,fromMe:false,
      participant:normalizedParticipant
    }
  });
  if(deleted?.error || deleted?.ok===false)
    throw new Error('AMMAN_MODERATION_DELETE_REJECTED');
  const deleteMs=Date.now()-deleteStartedAt;
  console.info('AMMAN MODERATION DELETE ACCEPTED',{messageId,deleteMs});
  return cfg.session;
}

async function removeBlockedClaim({ groupId, messageId, participant, captainPhone }) {
  const session=await deleteGroupMessage({groupId,messageId,participant});
  try{
    const reminder=await sendDebtReminder({session,groupId,messageId,participant,captainPhone});
    return {deleted:true,...reminder};
  }catch(error){
    // The claim stays blocked and its deletion remains successful even if the
    // reminder fails. Record the failure without replaying accounting/deletion.
    console.error('AMMAN DEBT REMINDER FAILED',{groupId,messageId,error:String(error.message||error).slice(0,250)});
    return {deleted:true,warningSent:false,reason:'SEND_FAILED'};
  }

}

module.exports = {hasUnsettledClosedDebt, removeBlockedClaim, deleteGroupMessage};

