const {pool,scoped,UUID_RE}=require('./db');
const Chain=require('./chain-deposits');
const Telegram=require('./telegram');
const isManual=()=>process.env.DEPOSIT_MODE!=='provider';
const error=(status,message)=>Object.assign(new Error(message),{status});
function required(){if(!isManual())throw error(409,'Manual deposit review is not enabled.');}
function view(row){return {id:row.id,chain:row.chain,txid:row.txid,token:'USDT',address:row.address,sender:row.sender,gross_amount:row.gross_amount.replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,''),credited_amount:row.credited_amount,status:row.status,review_note:row.review_note,created_at:row.created_at,reviewed_at:row.reviewed_at,block_time:row.block_time,explorer_url:Chain.explorer(row.chain,row.txid),...(row.business_name?{business_name:row.business_name,business_email:row.business_email}:{})};}
async function transaction(fn){const c=await pool.connect();try{await c.query('BEGIN');const out=await fn(c);await c.query('COMMIT');return out;}catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}finally{c.release();}}
async function business(c,id){
 if(!UUID_RE.test(String(id)))throw error(403,'Business account required.');
 const row=(await c.query('SELECT id,status FROM businesses WHERE id=$1',[id])).rows[0];
 if(!row||row.status==='suspended')throw error(403,'This business account is unavailable or suspended.');
}
function checkTime(proof,intent){
 const time=new Date(proof.blockTime).getTime();
 if(!Number.isFinite(time)||time<new Date(intent.created_at).getTime()-5000||time>new Date(intent.expires_at).getTime()||time>Date.now()+5000)throw error(422,'This transaction is outside this deposit request window. Generate an address before making a new transfer, or contact support about an older payment.');
}
async function generateIntent(businessId,{token='USDT',chain='trc20'}={}){
 required();if(String(token).toUpperCase()!=='USDT')throw error(400,'Only USDT deposits are supported.');
 const n=Chain.network(chain);
 return transaction(async c=>{
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))",['manual-deposit:'+businessId]);await business(c,businessId);
  let row=(await c.query('SELECT * FROM manual_deposit_intents WHERE business_id=$1 AND chain=$2 AND expires_at>NOW() ORDER BY created_at DESC LIMIT 1',[businessId,n.chain])).rows[0];
  if(!row)row=(await c.query("INSERT INTO manual_deposit_intents(business_id,chain,address,expires_at) VALUES($1,$2,$3,NOW()+INTERVAL '24 hours') RETURNING *",[businessId,n.chain,n.address])).rows[0];
  return {mode:'manual',token:'USDT',chain:n.chain,address:n.address,intentId:row.id,expiresAt:row.expires_at,readyAfterMs:3000,approvalRequired:true};
 });
}
async function listOwn(businessId){return scoped({businessId},async c=>(await c.query('SELECT * FROM manual_deposit_requests WHERE business_id=$1 ORDER BY created_at DESC LIMIT 100',[businessId])).rows.map(view));}
async function listAdmin(){return (await pool.query('SELECT d.*,COALESCE(b.name,$$No business yet$$) AS business_name,b.email AS business_email FROM manual_deposit_requests d JOIN businesses b ON b.id=d.business_id ORDER BY (d.status=\'pending\') DESC,d.created_at DESC LIMIT 200')).rows.map(view);}
async function submit(businessId,{intentId,txid,ownsTransfer}={}){
 required();if(ownsTransfer!==true)throw error(400,'Confirm that this transfer belongs to you before submitting it.');
 if(!UUID_RE.test(String(intentId)))throw error(400,'Generate a deposit address first.');
 const intent=(await pool.query('SELECT * FROM manual_deposit_intents WHERE id=$1 AND business_id=$2',[intentId,businessId])).rows[0];
 if(!intent)throw error(404,'Deposit request window not found.');
 if(new Date(intent.expires_at)<=new Date())throw error(422,'This deposit window expired. Contact support about older transfers.');
 const id=Chain.txid(txid);
 const proof=await Chain.verifyTransfer(intent.chain,id);checkTime(proof,intent);
 try{return await transaction(async c=>{
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))",['manual-deposit:'+businessId]);await business(c,businessId);
  if(new Date(intent.expires_at)<=new Date())throw error(422,'This deposit window expired.');
  const own=(await c.query("SELECT * FROM manual_deposit_requests WHERE business_id=$1 AND chain=$2 AND txid=$3 AND status IN ('pending','approved')",[businessId,intent.chain,id])).rows[0];
  if(own)return view(own);
  const counts=(await c.query("SELECT COUNT(*) FILTER(WHERE status='pending')::int AS pending,COUNT(*) FILTER(WHERE created_at>NOW()-INTERVAL '1 day')::int AS daily FROM manual_deposit_requests WHERE business_id=$1",[businessId])).rows[0];
  if(counts.pending>=10||counts.daily>=50)throw error(429,'Too many deposit requests. Wait for administrator review before submitting more.');
  const row=(await c.query(`INSERT INTO manual_deposit_requests(business_id,intent_id,chain,txid,address,sender,token_contract,raw_units,gross_amount,credited_amount,block_number,block_time)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,[businessId,intent.id,intent.chain,id,proof.address,proof.sender,proof.contract,proof.units,proof.grossAmount,proof.creditedAmount,proof.blockNumber,proof.blockTime])).rows[0];
  Telegram.notify('💰 New deposit awaiting review',{Business:businessId,Chain:intent.chain,Amount:proof.grossAmount+' USDT',TXID:id});
  return view(row);
 });}catch(e){if(e.code==='23505')throw error(409,'This TXID has already been submitted or credited. Contact support if this transfer belongs to you.');throw e;}
}
async function review(adminId,id,{decision,ownershipChecked,note}={}){
 required();if(!UUID_RE.test(String(id)))throw error(404,'Deposit request not found.');
 if(!['approved','rejected'].includes(decision))throw error(400,'Choose approve or reject.');
 note=typeof note==='string'?note.trim():'';
 if(note.length<10||note.length>500)throw error(400,'Enter a review note of 10–500 characters. This note is visible to the customer.');
 if(decision==='approved'&&ownershipChecked!==true)throw error(400,'Verify the payer ownership evidence before approving this shared-wallet deposit.');
 const admin=(await pool.query("SELECT id FROM users WHERE id=$1 AND role='admin'",[adminId])).rows[0];if(!admin)throw error(403,'Admin access required.');
 const snapshot=(await pool.query('SELECT * FROM manual_deposit_requests WHERE id=$1',[id])).rows[0];if(!snapshot)throw error(404,'Deposit request not found.');
 let proof;
 if(decision==='approved'&&snapshot.status!=='approved')proof=await Chain.verifyTransfer(snapshot.chain,snapshot.txid);
 return transaction(async c=>{
  const row=(await c.query('SELECT * FROM manual_deposit_requests WHERE id=$1 FOR UPDATE',[id])).rows[0];
  if(!row)throw error(404,'Deposit request not found.');
  if(row.status==='approved'&&decision==='approved')return view(row);
  if(row.status!=='pending')throw error(409,'This deposit was already reviewed.');
  if(decision==='approved'){
   await business(c,row.business_id);
   if(!proof||proof.chain!==row.chain||proof.txid!==row.txid||proof.address!==row.address||proof.contract!==row.token_contract||proof.units!==row.raw_units||proof.sender!==row.sender||proof.creditedAmount!==row.credited_amount)throw error(422,'The transaction no longer matches the verified deposit. No funds were credited.');
   await c.query('INSERT INTO wallets(business_id) VALUES($1) ON CONFLICT DO NOTHING',[row.business_id]);
   await c.query('SELECT 1 FROM wallets WHERE business_id=$1 FOR UPDATE',[row.business_id]);
   await c.query("INSERT INTO deposits(business_id,provider_trx,token,gross_amount,fee,credited_amount,details,provider_created_at) VALUES($1,$2,'USDT',$3,0,$4,$5,$6)",[row.business_id,'manual:'+row.chain+':'+row.txid,row.gross_amount,row.credited_amount,'Admin-approved '+row.chain.toUpperCase()+' deposit. TXID: '+row.txid,row.block_time]);
   await c.query("INSERT INTO ledger_entries(business_id,entry_type,amount,ref_type,ref_id) VALUES($1,'deposit',$2,'manual_deposit',$3)",[row.business_id,row.credited_amount,row.id]);
  }
  const updated=(await c.query('UPDATE manual_deposit_requests SET status=$2,review_note=$3,reviewed_by=$4,reviewed_at=NOW() WHERE id=$1 RETURNING *',[id,decision,note,adminId])).rows[0];
  await c.query('INSERT INTO audit_logs(business_id,actor_user_id,action,details) VALUES($1,$2,$3,$4)',[row.business_id,adminId,'deposit.'+decision,JSON.stringify({requestId:id,chain:row.chain,txid:row.txid,creditedAmount:decision==='approved'?row.credited_amount:'0.00',ownershipChecked:decision==='approved'})]);
  return view(updated);
 });
}
module.exports={isManual,generateIntent,submit,listOwn,listAdmin,review};
