'use strict';
// Admin tools: balance adjustment with a full history, and a captain's orders.

module.exports=function setupAdminCaptainTools({app,pool,auth,weeklyRows,normalizePhone,notifyCaptain,recoverWhatsappMedia}){
  const fail=(res,e,code)=>{console.error(code,e);res.status(500).json({ok:false,error:code});};
  const round=v=>Math.round(Number(v)*1000)/1000;

  app.post('/api/admin/captains/:phone/balance-adjust',auth,async(req,res)=>{
    const phone=normalizePhone(req.params.phone),operation=String(req.body?.operation||''),amount=round(req.body?.amount);
    const note=String(req.body?.note||'').trim().slice(0,500),adminName=String(req.body?.admin_name||'').trim().slice(0,80);
    const requestId=String(req.body?.request_id||'').trim();
    if(!['add','deduct'].includes(operation))return res.status(400).json({ok:false,error:'INVALID_OPERATION'});
    if(!Number.isFinite(amount)||amount<=0||amount>100000)return res.status(400).json({ok:false,error:'INVALID_AMOUNT'});
    if(note.length<2)return res.status(400).json({ok:false,error:'REASON_REQUIRED'});
    if(adminName.length<2)return res.status(400).json({ok:false,error:'ADMIN_NAME_REQUIRED'});
    if(!/^[\w-]{8,80}$/.test(requestId))return res.status(400).json({ok:false,error:'REQUEST_ID_REQUIRED'});
    const c=await pool.connect();
    try{
      await c.query('BEGIN');
      // Week first (same order as the weekly close), then the captain row serializes adjustments.
      const week=(await c.query("SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1 FOR SHARE")).rows[0];
      if(!week){await c.query('ROLLBACK');return res.status(409).json({ok:false,error:'NO_OPEN_WEEK'});}
      if(!(await c.query('SELECT 1 FROM captains WHERE phone=$1 FOR UPDATE',[phone])).rowCount){await c.query('ROLLBACK');return res.status(404).json({ok:false,error:'CAPTAIN_NOT_FOUND'});}
      const done=await c.query('SELECT * FROM weekly_balance_corrections WHERE request_id=$1',[requestId]);
      if(done.rowCount){await c.query('ROLLBACK');return res.json({ok:true,already:true,row:done.rows[0]});}
      const before=round((await weeklyRows(week.id,c,phone))[0].net),delta=operation==='add'?amount:-amount,after=round(before+delta);
      const row=(await c.query(`INSERT INTO weekly_balance_corrections(week_id,captain_phone,previous_net,target_net,delta,note,kind,admin_name,admin_account,request_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,[week.id,phone,before,after,delta,note,operation,adminName,String(req.user?.username||'admin'),requestId])).rows[0];
      await c.query("INSERT INTO audit_log(action,details) VALUES('CAPTAIN_BALANCE_ADJUSTED',$1)",[{id:row.id,week_id:week.id,phone,operation,amount,before,after,note,admin_name:adminName,account:req.user?.username||'admin'}]);
      await c.query('COMMIT');
      await notifyCaptain(pool,phone,operation==='add'?'success':'warning','تعديل على رصيدك',`${operation==='add'?'تمت إضافة':'تم خصم'} ${amount.toFixed(2)} د.أ. السبب: ${note}. رصيدك الآن ${after.toFixed(2)} د.أ.`,{correction_id:row.id,delta});
      res.json({ok:true,row});
    }catch(e){
      await c.query('ROLLBACK').catch(()=>{});
      if(e.code==='23505')return res.status(409).json({ok:false,error:'DUPLICATE_REQUEST'});
      fail(res,e,'BALANCE_ADJUST_FAILED');
    }finally{c.release();}
  });

  app.get('/api/admin/captains/:phone/balance-history',auth,async(req,res)=>{
    try{
      const phone=normalizePhone(req.params.phone);
      const open=(await pool.query("SELECT id FROM accounting_weeks WHERE status='open' ORDER BY id DESC LIMIT 1")).rows[0];
      const current=open?(await weeklyRows(open.id,pool,phone))[0]:null;
      if(!current)return res.status(404).json({ok:false,error:'CAPTAIN_NOT_FOUND'});
      const q=await pool.query(`SELECT * FROM (
        SELECT b.id,b.week_id,b.kind,b.previous_net,b.target_net,b.delta,b.note,b.admin_name,b.admin_account,b.created_at FROM weekly_balance_corrections b WHERE b.captain_phone=$1
        UNION ALL SELECT a.id,a.week_id,'adjustment_'||a.direction,NULL,NULL,CASE WHEN a.direction='production' THEN a.amount ELSE -a.amount END,a.note,'','',a.created_at FROM weekly_adjustments a WHERE a.captain_phone=$1
        UNION ALL SELECT m.id,m.week_id,'manual_'||m.direction,NULL,NULL,CASE WHEN m.direction='production' THEN m.amount ELSE -m.amount END,m.note,'','',m.created_at FROM manual_movements m WHERE m.captain_phone=$1
      ) z ORDER BY created_at DESC LIMIT 300`,[phone]);
      res.set('Cache-Control','no-store').json({ok:true,captain:{name:current.name,phone,net:current.net,week_id:open.id},rows:q.rows});
    }catch(e){fail(res,e,'BALANCE_HISTORY_FAILED');}
  });

  const TEXT=`COALESCE(NULLIF(om.text_body,''),NULLIF(om.raw #>> '{messageData,textMessageData,textMessage}',''),NULLIF(om.raw #>> '{messageData,extendedTextMessageData,text}',''),NULLIF(om.raw #>> '{messageData,fileMessageData,caption}',''),'')`;
  app.get('/api/admin/captains/:phone/orders',auth,async(req,res)=>{
    try{
      const phone=normalizePhone(req.params.phone),q=req.query;
      const cap=(await pool.query('SELECT name,phone FROM captains WHERE phone=$1',[phone])).rows[0];
      if(!cap)return res.status(404).json({ok:false,error:'CAPTAIN_NOT_FOUND'});
      const args=[phone],where=['(c.producer_phone=$1 OR c.consumer_phone=$1)'];
      const add=(sql,v)=>{args.push(v);where.push(sql.replaceAll('?','$'+args.length));};
      if(q.scope==='current')where.push("w.status='open'");
      else if(q.scope==='archive')where.push("w.status='closed'");
      if(/^\d{1,18}$/.test(String(q.week||'')))add('c.week_id=?',q.week);
      const date=/^\d{4}-\d{2}-\d{2}$/;
      if(date.test(String(q.from||'')))add("c.created_at>=(?::date::timestamp AT TIME ZONE 'Asia/Amman')",q.from);
      if(date.test(String(q.to||'')))add("c.created_at<((?::date+1)::timestamp AT TIME ZONE 'Asia/Amman')",q.to);
      if(['active','waiting','waiting_registration','cancelled'].includes(q.status))add('c.status=?',q.status);
      if(q.role==='producer')where.push('c.producer_phone=$1');
      else if(q.role==='consumer')where.push('c.consumer_phone=$1');
      const s=String(q.q||'').trim().slice(0,80);
      if(s){
        const digits=normalizePhone(s);
        args.push('%'+s.replace(/[\\%_]/g,'\\$&')+'%');const a='$'+args.length;
        let extra='';if(/^\d{4,}$/.test(digits)){args.push('%'+digits.replace(/^0/,'')+'%');extra=` OR c.producer_phone LIKE $${args.length} OR c.consumer_phone LIKE $${args.length}`;}
        where.push(`(${TEXT} ILIKE ${a} OR COALESCE(pc.name,c.producer_name) ILIKE ${a} OR COALESCE(cc.name,c.consumer_name) ILIKE ${a} OR c.id::text=trim(both '%' from ${a})${extra})`);
      }
      const from=`FROM claims c LEFT JOIN accounting_weeks w ON w.id=c.week_id
        LEFT JOIN captains pc ON pc.phone=c.producer_phone LEFT JOIN captains cc ON cc.phone=c.consumer_phone
        LEFT JOIN whatsapp_messages om ON om.group_id=c.group_id AND om.message_id=c.original_message_id
        WHERE ${where.join(' AND ')}`;
      const page=Math.max(1,Math.min(10000,Number.parseInt(q.page,10)||1)),size=30;
      const [sum,rows,weeks]=await Promise.all([
        pool.query(`SELECT COUNT(*)::int orders,COUNT(*) FILTER(WHERE c.status='active')::int counted,
          COALESCE(SUM(c.current_value) FILTER(WHERE c.status='active'),0)::numeric commissions,
          COALESCE(SUM(c.current_value) FILTER(WHERE c.status='active' AND c.producer_phone=$1),0)::numeric production,
          COALESCE(SUM(c.current_value) FILTER(WHERE c.status='active' AND c.consumer_phone=$1),0)::numeric consumption ${from}`,args),
        pool.query(`SELECT c.id,c.group_id,c.original_message_id,c.created_at,c.week_id,w.status week_status,c.status,c.current_reaction,c.current_value,
          c.producer_phone,COALESCE(pc.name,NULLIF(c.producer_name,''),c.producer_phone) producer_name,
          c.consumer_phone,COALESCE(cc.name,NULLIF(c.consumer_name,''),c.consumer_phone) consumer_name,
          CASE WHEN c.producer_phone=$1 THEN 'producer' ELSE 'consumer' END captain_role,
          om.id IS NOT NULL found,${TEXT} order_text,COALESCE(om.raw #>> '{messageData,typeMessage}','') message_type
          ${from} ORDER BY c.id DESC LIMIT ${size} OFFSET ${(page-1)*size}`,args),
        pool.query('SELECT w.id,w.status,w.starts_at,w.closed_at FROM accounting_weeks w WHERE EXISTS(SELECT 1 FROM claims c WHERE c.week_id=w.id AND (c.producer_phone=$1 OR c.consumer_phone=$1)) ORDER BY w.id DESC LIMIT 200',[phone])
      ]);
      // Old rows may hold a shortened message id; look those up individually.
      for(const r of rows.rows)if(!r.found&&r.original_message_id){
        const m=(await pool.query(`SELECT ${TEXT} t,COALESCE(om.raw #>> '{messageData,typeMessage}','') k FROM whatsapp_messages om WHERE om.group_id=$1 AND position($2 in om.message_id)>0 ORDER BY om.created_at DESC LIMIT 1`,[r.group_id,r.original_message_id])).rows[0];
        if(m){r.order_text=m.t;r.message_type=m.k;}
      }
      const t=sum.rows[0];
      res.set('Cache-Control','no-store').json({ok:true,captain:cap,summary:t,page,pages:Math.max(1,Math.ceil(t.orders/size)),weeks:weeks.rows,rows:rows.rows});
    }catch(e){fail(res,e,'CAPTAIN_ORDERS_FAILED');}
  });

  app.get('/api/admin/orders/:id/media',auth,async(req,res)=>{
    try{
      if(!/^\d{1,18}$/.test(req.params.id))return res.status(400).end();
      const c=(await pool.query('SELECT group_id,original_message_id FROM claims WHERE id=$1',[req.params.id])).rows[0];
      const m=c&&await recoverWhatsappMedia(c.group_id,c.original_message_id);
      if(!m)return res.status(404).json({ok:false,error:'MEDIA_NOT_FOUND'});
      const mime=/^(audio|image|video)\/[\w.+-]+/.exec(String(m.mime_type||''))?.[0]||'application/octet-stream';
      res.set({'content-type':mime,'cache-control':'no-store','x-content-type-options':'nosniff'}).send(m.file_data);
    }catch(e){fail(res,e,'ORDER_MEDIA_FAILED');}
  });
};
