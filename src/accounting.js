const captainFreeze = require('./captain-chat-freeze.cjs');
const { REACTIONS, normalizePhone, getQuotedId, getReactionTarget, getReaction, getText } = require('./utils');
const { tx, pool } = require('./db');
const { downloadWahaMedia, resolveWahaJid, rememberIdentity } = require('./waha');
const { hasUnsettledClosedDebt } = require('./closed-week-claim-guard');

async function groupEnabled(client, groupId) {
  const r = await client.query('SELECT active FROM groups WHERE group_id=$1 LIMIT 1', [groupId]);
  return r.rowCount > 0 && r.rows[0].active === true;
}

function cleanWhatsappName(v='') {
  return String(v||'').trim().replace(/\s+/g,' ').slice(0,120);
}

async function syncCaptainWhatsappName(client, phone, whatsappName='') {
  const p=normalizePhone(phone);
  const n=cleanWhatsappName(whatsappName);
  if(!p||!n)return false;
  const q=await client.query(`SELECT name FROM captains WHERE phone=$1 LIMIT 1`,[p]);
  if(!q.rowCount)return false;
  const current=String(q.rows[0].name||'').trim();
  const placeholder=!current || current===p || /^كابتن\s+0?7\d{8}$/u.test(current);
  await client.query(`
    UPDATE captains
    SET whatsapp_name=$2,
        whatsapp_name_updated_at=now(),
        name=CASE WHEN $3 THEN $2 ELSE name END,
        updated_at=now()
    WHERE phone=$1
  `,[p,n,placeholder]);
  return true;
}

async function findWhatsappMessage(client, groupId, messageId) {
  const id=String(messageId||'').trim();
  if(!groupId||!id)return {rowCount:0,rows:[]};
  return client.query(`
    SELECT *
    FROM whatsapp_messages
    WHERE group_id=$1
      AND (
        message_id=$2
        OR right(message_id,char_length($2))=$2
        OR position($2 in message_id)>0
      )
    ORDER BY CASE
      WHEN message_id=$2 THEN 0
      WHEN right(message_id,char_length($2))=$2 THEN 1
      ELSE 2
    END, created_at DESC
    LIMIT 1
  `,[groupId,id]);
}


async function persistWhatsappMedia(client,groupId,messageId,payload){
  const fm=payload?.messageData?.fileMessageData||{};
  const mediaUrl=String(fm.downloadUrl||fm.url||'').trim();
  if(!mediaUrl)return false;
  try{
    const d=await downloadWahaMedia(mediaUrl,{timeout:12000,maxBytes:16*1024*1024});
    const mime=String(fm.mimeType||d.mimeType||'application/octet-stream').slice(0,160);
    const fileName=String(fm.fileName||'').slice(0,255);
    await client.query(`
      INSERT INTO whatsapp_media(group_id,message_id,mime_type,file_name,file_data,source_url,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,now())
      ON CONFLICT(group_id,message_id) DO UPDATE SET
        mime_type=EXCLUDED.mime_type,
        file_name=EXCLUDED.file_name,
        file_data=EXCLUDED.file_data,
        source_url=EXCLUDED.source_url,
        updated_at=now()
    `,[groupId,messageId,mime,fileName,d.buffer,mediaUrl]);
    return true;
  }catch(e){
    console.warn('WAHA MEDIA SAVE FAILED',groupId,messageId,e.message);
    return false;
  }
}

async function upsertMessage(client, payload) {
  const groupId = payload.senderData?.chatId || '';
  const messageId = payload.idMessage || '';
  const senderPhone = normalizePhone(payload.senderData?.sender || '');
  const senderName = payload.senderData?.senderName || payload.senderData?.senderContactName || '';
  const quoted = getQuotedId(payload);
  if (!groupId || !messageId || !senderPhone) return null;

  await client.query(`
    INSERT INTO whatsapp_messages(group_id,message_id,sender_phone,sender_name,text_body,quoted_message_id,webhook_type,raw)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT(group_id,message_id) DO UPDATE SET
      sender_name=EXCLUDED.sender_name,
      text_body=COALESCE(NULLIF(EXCLUDED.text_body,''),whatsapp_messages.text_body),
      quoted_message_id=COALESCE(NULLIF(EXCLUDED.quoted_message_id,''),whatsapp_messages.quoted_message_id),
      raw=EXCLUDED.raw
  `,[groupId,messageId,senderPhone,senderName,getText(payload),quoted,payload.typeWebhook||'',payload]);

  await syncCaptainWhatsappName(client,senderPhone,senderName);
  await persistWhatsappMedia(client,groupId,messageId,payload);

  if (quoted) {
    const original = await findWhatsappMessage(client,groupId,quoted);
    if (original.rowCount) {
      const o = original.rows[0];
      if (o.sender_phone !== senderPhone) {
        if (await hasUnsettledClosedDebt(client,senderPhone)) {
          return {blocked:true,groupId,messageId,captainPhone:senderPhone,participant:payload._moderationParticipant || (String(payload.senderData?.sender||'').endsWith('@lid') ? String(payload.senderData.sender) : senderPhone+'@s.whatsapp.net')};
        }
        const w = await client.query(`SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR SHARE`);
        const weekId = w.rows[0]?.id || null;
        await client.query(`
          INSERT INTO claims(group_id,original_message_id,reply_message_id,producer_phone,consumer_phone,producer_name,consumer_name,week_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT(reply_message_id) DO NOTHING
        `,[groupId,o.message_id,messageId,o.sender_phone,senderPhone,o.sender_name||'',senderName||'',weekId]);
      }
    }
  }
  return true;
}

async function isAuthorizedCancel(client, phone) {
  const r = await client.query(
    'SELECT 1 FROM authorized_numbers WHERE phone=$1 AND active=true LIMIT 1',
    [phone]
  );
  return r.rowCount > 0;
}

async function notifyCaptain(client, phone, kind, title, body='', metadata={}) {
  try { await client.query(`INSERT INTO captain_notifications(captain_phone,kind,title,body,metadata) VALUES($1,$2,$3,$4,$5)`,[phone,kind,title,body,metadata]); } catch(e) {}
}

async function logReaction(client, eventId, claimId, target, reactor, reaction, decision, note='') {
  await client.query(`
    INSERT INTO reaction_log(event_id,claim_id,target_message_id,reactor_phone,reaction,decision,note)
    VALUES($1,$2,$3,$4,$5,$6,$7)
  `,[eventId,claimId,target,reactor,reaction,decision,note]);
}

async function reverseActiveMovements(client, claimId) {
  const active = await client.query(
    `SELECT * FROM movements WHERE claim_id=$1 AND status='active' ORDER BY captain_phone FOR UPDATE`,
    [claimId]
  );
  if(active.rowCount)await client.query(`SELECT 1 FROM captain_balances WHERE captain_phone=ANY($1::text[]) ORDER BY captain_phone FOR UPDATE`,[active.rows.map(m=>m.captain_phone)]);
  for (const m of active.rows) {
    await client.query(
      `UPDATE movements SET status='cancelled',cancelled_at=now() WHERE id=$1`,
      [m.id]
    );
    if (m.direction === 'production') {
      await client.query(`
        INSERT INTO captain_balances(captain_phone,production,consumption,net)
        VALUES($1,0,0,0)
        ON CONFLICT(captain_phone) DO NOTHING`, [m.captain_phone]);
      await client.query(`
        UPDATE captain_balances
        SET production=production-$2, net=(production-$2)-consumption, updated_at=now()
        WHERE captain_phone=$1`, [m.captain_phone, m.amount]);
    } else {
      await client.query(`
        INSERT INTO captain_balances(captain_phone,production,consumption,net)
        VALUES($1,0,0,0)
        ON CONFLICT(captain_phone) DO NOTHING`, [m.captain_phone]);
      await client.query(`
        UPDATE captain_balances
        SET consumption=consumption-$2, net=production-(consumption-$2), updated_at=now()
        WHERE captain_phone=$1`, [m.captain_phone, m.amount]);
    }
  }
}

async function addMovementPair(client, claim, reaction, value) {
  const ver = await client.query(
    `SELECT COALESCE(MAX(version_no),0)+1 AS v FROM movements WHERE claim_id=$1`,
    [claim.id]
  );
  const version = Number(ver.rows[0].v || 1);
  await client.query(`
    INSERT INTO movements(claim_id,direction,captain_phone,amount,reaction,version_no)
    VALUES
      ($1,'production',$2,$4,$5,$6),
      ($1,'consumption',$3,$4,$5,$6)
  `,[claim.id,claim.producer_phone,claim.consumer_phone,value,reaction,version]);

  // Fixed order: two opposite orders between the same captains must not deadlock.
  const parties=[claim.producer_phone,claim.consumer_phone].sort();
  for(const p of parties)await client.query(`INSERT INTO captain_balances(captain_phone) VALUES($1) ON CONFLICT DO NOTHING`,[p]);
  await client.query(`SELECT 1 FROM captain_balances WHERE captain_phone=ANY($1::text[]) ORDER BY captain_phone FOR UPDATE`,[parties]);

  await client.query(`
    UPDATE captain_balances
    SET production=production+$2, net=(production+$2)-consumption, updated_at=now()
    WHERE captain_phone=$1`, [claim.producer_phone,value]);
  await client.query(`
    UPDATE captain_balances
    SET consumption=consumption+$2, net=production-(consumption+$2), updated_at=now()
    WHERE captain_phone=$1`, [claim.consumer_phone,value]);
}


// Registers a captain who took part in an order, only when this group is marked as a
// registration source («مصدر تسجيل»). First login still goes through normal onboarding.
async function autoRegisterParties(client, claim) {
  const src=await client.query('SELECT 1 FROM groups WHERE group_id=$1 AND active=true AND auto_register_members=true',[claim.group_id]);
  return src.rowCount?registerParties(client,claim,'تسجيل تلقائي من قروب واتساب'):0;
}
async function registerParties(client, claim, reason) {
  let created=0;
  for(const [phone,name] of [[claim.producer_phone,claim.producer_name],[claim.consumer_phone,claim.consumer_name]]){
    if(!/^\d{10,15}$/.test(phone||''))continue;
    const n=cleanWhatsappName(name),local=/^9627\d{8}$/.test(phone)?'0'+phone.slice(3):phone;
    const q=await client.query(`INSERT INTO captains(name,phone,password,active,onboarding_completed,password_changed,status_reason,status_checked_at,last_group_seen_at,whatsapp_name,whatsapp_name_updated_at)
      VALUES($1,$2,'123456',true,false,false,$4,now(),now(),NULLIF($3,''),CASE WHEN $3<>'' THEN now() END) ON CONFLICT(phone) DO NOTHING RETURNING phone`,[n||('كابتن '+local),phone,n,reason]);
    if(q.rowCount){created++;await client.query("INSERT INTO audit_log(action,details) VALUES('CAPTAIN_AUTO_REGISTERED',$1)",[{phone,name:n,group_id:claim.group_id,reason}]);}
  }
  return created;
}

// One commission per order: the same captain answering the same order twice counts once.
async function alreadyCountedOrder(client, claim) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,64))`,[[claim.group_id,claim.original_message_id,claim.consumer_phone].join('|')]);
  const q=await client.query(`SELECT id FROM claims WHERE group_id=$1 AND original_message_id=$2 AND producer_phone=$3 AND consumer_phone=$4 AND id<>$5 AND status='active' LIMIT 1`,
    [claim.group_id,claim.original_message_id,claim.producer_phone,claim.consumer_phone,claim.id]);
  return q.rows[0]?.id||null;
}

// Posts one reviewed, evidence-backed order. Closed weeks are final, so an order from a
// closed week is posted to the open week and keeps a reference to its original week.
async function applyRecoveredOrder(m) {
  if(![m.original?.phone,m.reply?.phone].every(p=>/^\d{10,15}$/.test(p||'')))return {applied:false,reason:'رقم أحد الأطراف غير مؤكد'};
  return tx(async client => {
    const week=(await client.query(`SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR SHARE`)).rows[0];
    if(!week)return {applied:false,reason:'لا يوجد أسبوع مفتوح'};
    if((await client.query('SELECT 1 FROM order_recoveries WHERE group_id=$1 AND reply_message_id=$2',[m.group,m.id])).rowCount)return {applied:false,reason:'مسترجع سابقاً'};
    for(const x of [m.original,m.reply])await client.query(`INSERT INTO whatsapp_messages(group_id,message_id,sender_phone,sender_name,text_body,quoted_message_id,webhook_type,raw,created_at)
      VALUES($1,$2,$3,$4,$5,$6,'order_recovery',$7,to_timestamp($8)) ON CONFLICT(group_id,message_id) DO NOTHING`,[m.group,x.id,x.phone,x.name||'',x.text||'',x.quoted||'',x.payload||{},x.ts]);
    await client.query(`INSERT INTO claims(group_id,original_message_id,reply_message_id,producer_phone,consumer_phone,producer_name,consumer_name,week_id,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9)) ON CONFLICT(reply_message_id) DO NOTHING`,[m.group,m.original.id,m.id,m.original.phone,m.reply.phone,m.original.name||'',m.reply.name||'',week.id,m.reply.ts]);
    const claim=(await client.query('SELECT * FROM claims WHERE reply_message_id=$1 FOR UPDATE',[m.id])).rows[0];
    if(claim.status==='active')return {applied:false,reason:'محسوب مسبقاً'};
    if(claim.status==='cancelled')return {applied:false,reason:'الطلب ملغي'};
    if(claim.producer_phone!==m.original.phone||claim.consumer_phone!==m.reply.phone)return {applied:false,reason:'أطراف الطلب المسجل مختلفة — راجعه يدوياً'};
    if(await alreadyCountedOrder(client,claim))return {applied:false,reason:'نفس الأوردر محسوب لنفس الكابتن'};
    await registerParties(client,claim,'تسجيل من فحص الطلبات');
    await client.query(`UPDATE claims SET week_id=$2,status='active',current_reaction=$3,current_value=$4,approved_by=$5,cancelled_by=NULL,last_reaction_ts=GREATEST(last_reaction_ts,$6),updated_at=now() WHERE id=$1`,
      [claim.id,week.id,m.reaction,m.value,claim.producer_phone,Math.floor(m.ts)]);
    await addMovementPair(client,claim,m.reaction,m.value);
    await client.query(`INSERT INTO order_recoveries(group_id,reply_message_id,claim_id,producer_phone,consumer_phone,reaction,amount,liked_at,original_week_id,applied_week_id,reason,admin_name)
      VALUES($1,$2,$3,$4,$5,$6,$7,to_timestamp($8),$9,$10,$11,$12)`,[m.group,m.id,claim.id,claim.producer_phone,claim.consumer_phone,m.reaction,m.value,m.ts,m.original_week_id,week.id,m.reason||'',m.admin||'']);
    await logReaction(client,null,claim.id,m.id,claim.producer_phone,m.reaction,'applied','استرجاع مثبت من سجل واتساب');
    const day=new Date(m.ts*1000).toLocaleDateString('en-GB',{timeZone:'Asia/Amman'});
    await notifyCaptain(client,claim.producer_phone,'success','تم استرجاع عمولة ناقصة',`تم احتساب ${Number(m.value).toFixed(2)} د.أ إنتاج عن طلب بتاريخ ${day}.`,{claim_id:claim.id});
    await notifyCaptain(client,claim.consumer_phone,'info','تم استرجاع عمولة ناقصة',`تم احتساب ${Number(m.value).toFixed(2)} د.أ استهلاك عن طلب بتاريخ ${day}.`,{claim_id:claim.id});
    await enqueueSheetSync(client,claim.id);
    return {applied:true,claim_id:claim.id};
  });
}

async function missingRegisteredParties(client, claim) {
  const q=await client.query(`SELECT phone FROM captains WHERE phone = ANY($1::text[])`,[[claim.producer_phone,claim.consumer_phone]]);
  const set=new Set(q.rows.map(x=>x.phone));
  return {
    producer:!set.has(claim.producer_phone),
    consumer:!set.has(claim.consumer_phone),
    any:!set.has(claim.producer_phone)||!set.has(claim.consumer_phone)
  };
}

async function reconcilePendingClaimsForPhone(client, phone=null) {
  const params=[]; let filter='';
  if(phone){params.push(phone);filter=`AND (c.producer_phone=$1 OR c.consumer_phone=$1)`;}
  const q=await client.query(`
    SELECT c.* FROM claims c
    JOIN captains p ON p.phone=c.producer_phone
    JOIN captains k ON k.phone=c.consumer_phone
    WHERE c.status='waiting_registration' AND c.current_reaction IS NOT NULL AND c.current_value>0 ${filter}
    ORDER BY c.id FOR UPDATE`,params);
  let applied=0;
  for(const claim of q.rows){
    const mv=await client.query(`SELECT 1 FROM movements WHERE claim_id=$1 AND status='active' LIMIT 1`,[claim.id]);
    if(mv.rowCount) continue;
    if(await alreadyCountedOrder(client,claim)) continue;
    // Its week may have closed while the number was unregistered: a closed statement is
    // final, so count the order in the open week instead of losing it.
    const wk=await client.query(`SELECT status FROM accounting_weeks WHERE id=$1 FOR SHARE`,[claim.week_id]);
    if(wk.rows[0]?.status!=='open'){
      const open=await client.query(`SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR SHARE`);
      if(!open.rowCount) continue;
      await client.query(`UPDATE claims SET week_id=$2 WHERE id=$1`,[claim.id,open.rows[0].id]);
    }
    await addMovementPair(client,claim,claim.current_reaction,Number(claim.current_value));
    await client.query(`UPDATE claims SET status='active',updated_at=now() WHERE id=$1`,[claim.id]);
    await logReaction(client,null,claim.id,claim.reply_message_id,claim.approved_by||claim.producer_phone,claim.current_reaction,'applied','تم احتساب الحركة بعد تسجيل الرقم الناقص');
    await notifyCaptain(client,claim.producer_phone,'success','تم استكمال احتساب الطلب',`تم احتساب ${Number(claim.current_value).toFixed(2)} د.أ بعد تسجيل الطرف الناقص.`,{claim_id:claim.id});
    await notifyCaptain(client,claim.consumer_phone,'info','تم استكمال احتساب الطلب',`تم احتساب ${Number(claim.current_value).toFixed(2)} د.أ استهلاك بعد تسجيل الطرف الناقص.`,{claim_id:claim.id});
    await enqueueSheetSync(client,claim.id);
    applied++;
  }
  return applied;
}

async function enqueueSheetSync(client, claimId) {
  const claimQ = await client.query(`
    SELECT
      c.*,
      COALESCE(pc.name,c.producer_name,c.producer_phone) AS producer_display_name,
      COALESCE(cc.name,c.consumer_name,c.consumer_phone) AS consumer_display_name,
      COALESCE(g.name,c.group_id) AS group_display_name
    FROM claims c
    LEFT JOIN captains pc ON pc.phone=c.producer_phone
    LEFT JOIN captains cc ON cc.phone=c.consumer_phone
    LEFT JOIN groups g ON g.group_id=c.group_id
    WHERE c.id=$1
  `,[claimId]);

  const claim = claimQ.rows[0] || null;
  const phones = claim ? [claim.producer_phone, claim.consumer_phone] : [];

  const bal = phones.length ? await client.query(`
    SELECT
      b.*,
      COALESCE(c.name,b.captain_phone) AS captain_name
    FROM captain_balances b
    LEFT JOIN captains c ON c.phone=b.captain_phone
    WHERE b.captain_phone = ANY($1::text[])
  `,[phones]) : { rows: [] };

  const payload = { claim, balances: bal.rows };
  const key = `claim:${claimId}:${Date.now()}`;
  await client.query(`
    INSERT INTO sheet_sync_queue(sync_key,kind,payload) VALUES($1,'claim_update',$2)
    ON CONFLICT(sync_key) DO NOTHING`,[key,payload]);
}

// 🚫 from authorized numbers applies to a reply or all claims linked to one original request.
// Always reverse both sides of each ACTIVE accounting movement in the same DB transaction.
async function cancelByAuthorizedReaction(client,eventId,groupId,target,reactor,eventTs){
  if(!(await isAuthorizedCancel(client,reactor))){
    await logReaction(client,eventId,null,target,reactor,'🚫','rejected','الرقم غير مخول للإلغاء');
    return {status:'rejected',message:'cancel not authorized'};
  }
  const replies=await client.query(`SELECT * FROM claims WHERE group_id=$1 AND
      (reply_message_id=$2 OR right(reply_message_id,char_length($2))=$2 OR position($2 in reply_message_id)>0)
      ORDER BY id DESC LIMIT 1 FOR UPDATE`,[groupId,target]);
  const claims=replies.rowCount?replies.rows:(await client.query(`SELECT * FROM claims
      WHERE group_id=$1 AND (original_message_id=$2 OR right(original_message_id,char_length($2))=$2 OR position($2 in original_message_id)>0)
      ORDER BY id FOR UPDATE`,[groupId,target])).rows;
  if(!claims.length){
    await logReaction(client,eventId,null,target,reactor,'🚫','pending','الطلب لم يصل للمحاسبة بعد');
    throw Object.assign(new Error('CLAIM_NOT_READY'),{retryable:true});
  }
  let cancelled=0,closed=0,duplicates=0,stale=0;
  for(const claim of claims){
    if(claim.week_id){
      const w=await client.query('SELECT status FROM accounting_weeks WHERE id=$1',[claim.week_id]);
      if(w.rows[0]?.status==='closed'){
        closed++;await logReaction(client,eventId,claim.id,target,reactor,'🚫','rejected','WEEK_CLOSED_LOCKED');continue;
      }
    }
    if(eventTs&&Number(claim.last_reaction_ts||0)>eventTs){
      stale++;await logReaction(client,eventId,claim.id,target,reactor,'🚫','ignored','حدث إلغاء أقدم من آخر رياكشن');continue;
    }
    if(claim.status==='cancelled'){
      duplicates++;await logReaction(client,eventId,claim.id,target,reactor,'🚫','duplicate','سبق إلغاء هذا الطلب');continue;
    }
    await reverseActiveMovements(client,claim.id);
    await client.query(`UPDATE claims SET status='cancelled',current_reaction='🚫',current_value=0,
       cancelled_by=$2,last_reaction_ts=GREATEST(last_reaction_ts,$3),updated_at=now() WHERE id=$1`,
       [claim.id,reactor,eventTs||0]);
    await logReaction(client,eventId,claim.id,target,reactor,'🚫','cancelled','إلغاء من رقم مخول');
    await notifyCaptain(client,claim.producer_phone,'warning','تم إلغاء الطلب 🚫','أُلغي الطلب من رقم مخول ولم تعد العمولة محسوبة.',{claim_id:claim.id});
    await notifyCaptain(client,claim.consumer_phone,'warning','تم إلغاء الطلب 🚫','أُلغي الطلب من رقم مخول ولم تعد العمولة محسوبة.',{claim_id:claim.id});
    await enqueueSheetSync(client,claim.id);
    cancelled++;
  }
  if(cancelled)return {status:'cancelled',message:'authorized cancellation',cancelled,closed,duplicates,stale};
  return {status:closed?'rejected':'ignored',message:closed?'week already closed':'nothing to cancel',cancelled,closed,duplicates,stale};
}
async function processReaction(client, eventId, payload) {
  const groupId = payload.senderData?.chatId || '';
  const target = getReactionTarget(payload);
  const reaction = getReaction(payload); // empty string = reaction removed
  const reactor = normalizePhone(payload.senderData?.sender || '');
  const eventTs = Number(payload.timestamp || 0);

  if (!groupId || !target || !reactor) {
    return {status:'ignored',message:'reaction incomplete'};
  }

  if(reaction==='🚫')return cancelByAuthorizedReaction(client,eventId,groupId,target,reactor,eventTs);

  let c = await client.query(
    `SELECT * FROM claims
     WHERE group_id=$1 AND (
       reply_message_id=$2
       OR right(reply_message_id,char_length($2))=$2
       OR position($2 in reply_message_id)>0
     )
     ORDER BY CASE
       WHEN reply_message_id=$2 THEN 0
       WHEN right(reply_message_id,char_length($2))=$2 THEN 1
       ELSE 2
     END, id DESC
     LIMIT 1 FOR UPDATE`,
    [groupId,target]
  );

  // Authorized 🚫 may target the original message only if exactly one active/waiting claim exists.
  if (!c.rowCount && reaction === '🚫') {
    c = await client.query(`
      SELECT * FROM claims
      WHERE group_id=$1
        AND status IN ('waiting','active','waiting_registration')
        AND (
          original_message_id=$2
          OR right(original_message_id,char_length($2))=$2
          OR position($2 in original_message_id)>0
        )
      ORDER BY CASE
        WHEN original_message_id=$2 THEN 0
        WHEN right(original_message_id,char_length($2))=$2 THEN 1
        ELSE 2
      END, id DESC
      LIMIT 2 FOR UPDATE
    `,[groupId,target]);

    if (c.rowCount !== 1) {
      await logReaction(client,eventId,null,target,reactor,reaction,'ignored','🚫 على الطلب الأصلي يحتاج طلباً واحداً واضحاً');
      return {status:'ignored',message:'ambiguous original cancel'};
    }
  }

  if (!c.rowCount) {
    // Self-heal missed claim creation (notably WAHA/GOWS replyTo can carry only the bare message id).
    const replyQ=await findWhatsappMessage(client,groupId,target);
    if(replyQ.rowCount && replyQ.rows[0].quoted_message_id){
      const reply=replyQ.rows[0], quoted=reply.quoted_message_id;
      const originalQ=await findWhatsappMessage(client,groupId,quoted);
      if(originalQ.rowCount && originalQ.rows[0].sender_phone!==reply.sender_phone){
        const o=originalQ.rows[0];
        const w=await client.query(`SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR SHARE`);
        await client.query(`
          INSERT INTO claims(group_id,original_message_id,reply_message_id,producer_phone,consumer_phone,producer_name,consumer_name,week_id)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)
          ON CONFLICT(reply_message_id) DO NOTHING
        `,[groupId,o.message_id,reply.message_id,o.sender_phone,reply.sender_phone,o.sender_name||'',reply.sender_name||'',w.rows[0]?.id||null]);
        c=await client.query(
          `SELECT * FROM claims WHERE group_id=$1 AND reply_message_id=$2 LIMIT 1 FOR UPDATE`,
          [groupId,reply.message_id]
        );
      }
    }
    if(!c.rowCount){
      await logReaction(client,eventId,null,target,reactor,reaction || 'REMOVED','pending','reply/claim not found yet');
      throw Object.assign(new Error('CLAIM_NOT_READY'), { retryable:true });
    }
  }

  const claim = c.rows[0];

  // Closed weekly ledgers are immutable: late reactions cannot rewrite a closed week.
  if (claim.week_id) {
    const wq = await client.query(`SELECT status FROM accounting_weeks WHERE id=$1 FOR SHARE`,[claim.week_id]);
    if (wq.rowCount && wq.rows[0].status === 'closed') {
      await logReaction(client,eventId,claim.id,target,reactor,reaction || 'REMOVED','rejected','WEEK_CLOSED_LOCKED');
      return {status:'rejected',message:'week already closed'};
    }
  }

  // Ignore an older reaction event that arrives after a newer one.
  if (eventTs && Number(claim.last_reaction_ts || 0) > eventTs) {
    await logReaction(client,eventId,claim.id,target,reactor,reaction || 'REMOVED','ignored','حدث رياكشن أقدم من آخر حالة معتمدة');
    return {status:'ignored',message:'stale reaction event'};
  }

  // Removing the accounting reaction cancels the commission pair immediately.
  // Use approved_by first (the number that actually applied the commission), while
  // keeping producer_phone as a backward-compatible fallback for old claims.
  if (!reaction) {
    const removerAllowed = reactor === normalizePhone(claim.approved_by || '') || reactor === claim.producer_phone;
    if (!removerAllowed) {
      await logReaction(client,eventId,claim.id,target,reactor,'REMOVED','rejected','إزالة الرياكشن مسموحة لصاحب الرياكشن المحاسبي فقط');
      return {status:'rejected',message:'only accounting reaction owner may remove it'};
    }

    if (claim.status === 'waiting_registration' && claim.current_reaction) {
      await client.query(`UPDATE claims SET status='waiting',current_reaction=NULL,current_value=0,approved_by=NULL,cancelled_by=NULL,last_reaction_ts=GREATEST(last_reaction_ts,$2),updated_at=now() WHERE id=$1`,[claim.id,eventTs||0]);
      await logReaction(client,eventId,claim.id,target,reactor,'REMOVED','cancelled','تم إلغاء حركة معلقة بانتظار تسجيل رقم');
      await enqueueSheetSync(client,claim.id);
      return {status:'cancelled',message:'pending registration reaction removed'};
    }

    if (claim.status !== 'active' || !claim.current_reaction) {
      await logReaction(client,eventId,claim.id,target,reactor,'REMOVED','duplicate','لا توجد عمولة نشطة لإلغائها');
      if (eventTs) {
        await client.query(`UPDATE claims SET last_reaction_ts=GREATEST(last_reaction_ts,$2),updated_at=now() WHERE id=$1`,[claim.id,eventTs]);
      }
      return {status:'duplicate',message:'no active commission'};
    }

    await reverseActiveMovements(client, claim.id);
    await client.query(`
      UPDATE claims
      SET status='waiting',
          current_reaction=NULL,
          current_value=0,
          approved_by=NULL,
          cancelled_by=NULL,
          last_reaction_ts=GREATEST(last_reaction_ts,$2),
          updated_at=now()
      WHERE id=$1
    `,[claim.id,eventTs || 0]);

    await logReaction(client,eventId,claim.id,target,reactor,'REMOVED','cancelled','إزالة الرياكشن ألغت الإنتاج والاستهلاك فوراً');
    await notifyCaptain(client,claim.producer_phone,'warning','تم إلغاء عمولة','تمت إزالة الرياكشن وإلغاء الإنتاج المرتبط بالطلب.',{claim_id:claim.id});
    await notifyCaptain(client,claim.consumer_phone,'warning','تم إلغاء عمولة','تمت إزالة الرياكشن وإلغاء الاستهلاك المرتبط بالطلب.',{claim_id:claim.id});
    await enqueueSheetSync(client,claim.id);
    return {status:'cancelled',message:'commission cancelled by reaction removal'};
  }

  if (reaction === '🚫') {
    if (!(await isAuthorizedCancel(client, reactor))) {
      await logReaction(client,eventId,claim.id,target,reactor,reaction,'rejected','الرقم غير مخول للإلغاء');
      return {status:'rejected',message:'cancel not authorized'};
    }

    await reverseActiveMovements(client, claim.id);
    await client.query(`
      UPDATE claims
      SET status='cancelled',
          current_reaction='🚫',
          current_value=0,
          cancelled_by=$2,
          last_reaction_ts=GREATEST(last_reaction_ts,$3),
          updated_at=now()
      WHERE id=$1
    `,[claim.id,reactor,eventTs || 0]);

    await logReaction(client,eventId,claim.id,target,reactor,reaction,'cancelled','إلغاء من رقم مخول');
    await notifyCaptain(client,claim.producer_phone,'warning','تم إلغاء الطلب 🚫','أُلغي الطلب من رقم مخول ولم تعد العمولة محسوبة.',{claim_id:claim.id});
    await notifyCaptain(client,claim.consumer_phone,'warning','تم إلغاء الطلب 🚫','أُلغي الطلب من رقم مخول ولم تعد العمولة محسوبة.',{claim_id:claim.id});
    await enqueueSheetSync(client,claim.id);
    return {status:'cancelled',message:'claim cancelled'};
  }

  const value = REACTIONS[reaction];
  if (value == null) {
    // WhatsApp lets a user CHANGE a reaction without first emitting an empty reaction.
    // If the same number that approved an active commission changes 👍/1-10 to an
    // unsupported emoji, treat that as removal so the old commission never remains.
    const sameApprover = reactor === normalizePhone(claim.approved_by || '') || reactor === claim.producer_phone;
    const hasAccountingState = (claim.status === 'active' || claim.status === 'waiting_registration') && !!claim.current_reaction;
    if (sameApprover && hasAccountingState) {
      if (claim.status === 'active') await reverseActiveMovements(client, claim.id);
      await client.query(`
        UPDATE claims
        SET status='waiting',current_reaction=NULL,current_value=0,approved_by=NULL,cancelled_by=NULL,
            last_reaction_ts=GREATEST(last_reaction_ts,$2),updated_at=now()
        WHERE id=$1
      `,[claim.id,eventTs || 0]);
      await logReaction(client,eventId,claim.id,target,reactor,reaction,'cancelled','تغيير الرياكشن المحاسبي إلى رياكشن غير محاسبي ألغى العمولة');
      await notifyCaptain(client,claim.producer_phone,'warning','تم إلغاء عمولة','تم تغيير الرياكشن وإلغاء الإنتاج المرتبط بالطلب.',{claim_id:claim.id});
      await notifyCaptain(client,claim.consumer_phone,'warning','تم إلغاء عمولة','تم تغيير الرياكشن وإلغاء الاستهلاك المرتبط بالطلب.',{claim_id:claim.id});
      await enqueueSheetSync(client,claim.id);
      return {status:'cancelled',message:'commission cancelled by non-accounting reaction'};
    }
    await logReaction(client,eventId,claim.id,target,reactor,reaction,'ignored','رياكشن غير محاسبي');
    return {status:'ignored',message:'non accounting reaction'};
  }

  if (reactor !== claim.producer_phone) {
    await logReaction(client,eventId,claim.id,target,reactor,reaction,'rejected','الاعتماد فقط من صاحب الطلب الأصلي');
    return {status:'rejected',message:'only original sender may approve'};
  }

  if (claim.status === 'active' && claim.current_reaction === reaction && Number(claim.current_value) === Number(value)) {
    await logReaction(client,eventId,claim.id,target,reactor,reaction,'duplicate','نفس الرياكشن محسوب مسبقاً');
    if (eventTs) {
      await client.query(`UPDATE claims SET last_reaction_ts=GREATEST(last_reaction_ts,$2),updated_at=now() WHERE id=$1`,[claim.id,eventTs]);
    }
    return {status:'duplicate',message:'already applied'};
  }

  const wasActive = claim.status === 'active' && !!claim.current_reaction;
  const oldReaction = claim.current_reaction, oldValue = Number(claim.current_value||0);

  const countedBy=await alreadyCountedOrder(client,claim);
  if(countedBy){
    await logReaction(client,eventId,claim.id,target,reactor,reaction,'duplicate','نفس الأوردر محسوب مسبقاً لنفس الكابتن — طلب #'+countedBy);
    return {status:'duplicate',message:'order already counted'};
  }

  let missing=await missingRegisteredParties(client,claim);
  if(missing.any&&await autoRegisterParties(client,claim))missing=await missingRegisteredParties(client,claim);
  if(missing.any){
    if(wasActive) await reverseActiveMovements(client,claim.id);
    await client.query(`UPDATE claims SET status='waiting_registration',current_reaction=$2,current_value=$3,approved_by=$4,cancelled_by=NULL,last_reaction_ts=GREATEST(last_reaction_ts,$5),updated_at=now() WHERE id=$1`,[claim.id,reaction,value,reactor,eventTs||0]);
    const note=`رقم غير مسجل — المنتج:${missing.producer?'غير مسجل':'مسجل'} المستهلك:${missing.consumer?'غير مسجل':'مسجل'}`;
    await logReaction(client,eventId,claim.id,target,reactor,reaction,'pending',note);
    await enqueueSheetSync(client,claim.id);
    return {status:'pending_registration',message:'commission held until both parties are registered'};
  }

  await reverseActiveMovements(client, claim.id);
  await addMovementPair(client, claim, reaction, value);
  await client.query(`
    UPDATE claims
    SET status='active',
        current_reaction=$2,
        current_value=$3,
        approved_by=$4,
        cancelled_by=NULL,
        last_reaction_ts=GREATEST(last_reaction_ts,$5),
        updated_at=now()
    WHERE id=$1
  `,[claim.id,reaction,value,reactor,eventTs || 0]);

  await logReaction(client,eventId,claim.id,target,reactor,reaction,'applied',`production +${value} / consumption ${value}`);
  await notifyCaptain(client,claim.producer_phone,'success',wasActive?'تم تعديل العمولة':'تم احتساب إنتاج',wasActive?`تغيرت العمولة من ${oldValue.toFixed(2)} إلى ${Number(value).toFixed(2)} د.أ.`:`تم احتساب ${Number(value).toFixed(2)} د.أ إنتاج على طلبك.`,{claim_id:claim.id,reaction,value,old_reaction:oldReaction,old_value:oldValue});
  await notifyCaptain(client,claim.consumer_phone,'info',wasActive?'تم تعديل العمولة':'تم احتساب استهلاك',wasActive?`تغير الاستهلاك من ${oldValue.toFixed(2)} إلى ${Number(value).toFixed(2)} د.أ.`:`تم احتساب ${Number(value).toFixed(2)} د.أ استهلاك على الطلب الذي أخذته.`,{claim_id:claim.id,reaction,value,old_reaction:oldReaction,old_value:oldValue});
  await enqueueSheetSync(client,claim.id);
  return {status:'applied',message:'accounting applied'};
}

// Orders whose messages were deleted because of a freeze must not be recovered automatically.
async function isFrozenOrder(client,m){
  return await captainFreeze.isBlockedMessage(client,m.group,m.original.id)||await captainFreeze.isBlockedMessage(client,m.group,m.reply.id);
}

async function processEvent(eventRow) {
  // WhatsApp increasingly sends only a hidden LID. Resolve it to the verified phone first
  // (outside the transaction); a failed lookup is retried, never silently dropped.
  const sd=eventRow.payload?.senderData||{};
  let learned=null;
  if(/@lid$/i.test(String(sd.sender||''))){
    let phone='';
    try{phone=await resolveWahaJid(sd.sender,pool);}catch(e){e.retryable=true;throw e;}
    eventRow={...eventRow,payload:{...eventRow.payload,senderData:{...sd,sender:phone+'@s.whatsapp.net',senderJid:sd.senderJid||sd.sender}}};
  }else if(/@lid$/i.test(String(sd.senderJid||''))&&normalizePhone(sd.sender))learned=[sd.senderJid.toLowerCase(),normalizePhone(sd.sender)];
  return tx(async client => {
    if(learned)await rememberIdentity(client,...learned);
    const payload = eventRow.payload;
    const groupId = payload.senderData?.chatId || '';
    if (!groupId) return {status:'ignored',message:'no group'};
    if (!(await groupEnabled(client,groupId))) return {status:'ignored',message:'group disabled'};

    if (payload.messageData?.typeMessage === 'reactionMessage') {
      return processReaction(client,eventRow.id,payload);
    }
    // A frozen captain's new messages are deleted, whatever they say. Likes, balances and
    // earlier orders are not touched. to_jsonb keeps accounting alive if the column is missing.
    const freezePhone=normalizePhone(payload.senderData?.sender||'');
    const frozen=freezePhone&&payload.messageData?.typeMessage!=='deletedMessage'?(await client.query(`SELECT id,COALESCE((to_jsonb(captains)->>'chat_frozen')::boolean,false) chat_frozen,to_jsonb(captains)->>'chat_freeze_started_at' chat_freeze_started_at FROM captains WHERE phone=$1`,[freezePhone])).rows[0]:null;
    if(await captainFreeze.freezeForMessage(client,{captain:frozen,group:groupId,id:payload.idMessage,eventAt:payload.timestamp})){
      await captainFreeze.recordBlockedMessage(client,{captainId:frozen.id,group:groupId,id:payload.idMessage});
      // Old messages arriving late are not deleted from the group.
      const sent=Number(payload.timestamp||0),live=!payload._history&&!payload._recovery&&(!sent||Date.now()/1000-(sent>1e11?sent/1000:sent)<900);
      return {status:'captain_frozen',freezeModeration:{group:groupId,id:payload.idMessage,live,phone:freezePhone,participant:payload._moderationParticipant||(freezePhone+'@s.whatsapp.net')}};
    }
    const outcome = await upsertMessage(client,payload);
    if (outcome?.blocked) return {status:'blocked_closed_week_debt',moderation:outcome};
    return {status:'stored',message:'message stored'};
  });
}

module.exports = { processEvent, applyRecoveredOrder, isFrozenOrder, reconcilePendingClaimsForPhone, enqueueSheetSync };

