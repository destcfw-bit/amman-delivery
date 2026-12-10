// AMMAN DELIVERY PRO: block claims from captains with unpaid CLOSED-week debt.
// This module never uses current-week net balance and never exposes amounts to WhatsApp.
const { wahaRequest, wahaConfig } = require('./waha');
const { normalizePhone } = require('./utils');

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

async function removeBlockedClaim({ groupId, messageId, participant }) {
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
  console.info('AMMAN DEBT DELETE ACCEPTED',{messageId,deleteMs});

}

module.exports = {hasUnsettledClosedDebt, removeBlockedClaim};
