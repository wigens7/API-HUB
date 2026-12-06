// Local disposable DB only; synthetic chain proofs, no real funds or provider calls.
const assert=require('node:assert/strict'),crypto=require('node:crypto'),jwt=require('jsonwebtoken');
const target=new URL(process.env.TEST_DATABASE_URL||'postgresql://localhost/missing');
if(!['localhost','127.0.0.1'].includes(target.hostname)||!target.pathname.endsWith('_manual_deposit_test'))throw Error('Use a disposable local *_manual_deposit_test database.');
process.env.DATABASE_URL=target.href;process.env.JWT_SECRET=crypto.randomBytes(48).toString('hex');process.env.AUTH_EMAIL_OTP_ENABLED='true';delete process.env.DEPOSIT_MODE;delete process.env.ADMIN_EMAIL;delete process.env.ADMIN_PASSWORD;
process.env.ZIIROPAY_PUBLIC_KEY=crypto.randomUUID(); // Existence only; all provider access is forbidden below.
const {app,initDb,pool}=require('../server'),C=require('../lib/chain-deposits'),F=require('../lib/finance'),{P}=require('../lib/provider'),{scoped}=require('../lib/db');
const fixtures=new Map();let chainCalls=0,providerCalls=0,failChain=false;
C.verifyTransfer=async(chain,id)=>{chainCalls++;if(failChain)throw Object.assign(new Error('Blockchain verification unavailable.'),{status:503});const proof=fixtures.get(chain+':'+id);if(!proof)throw Object.assign(new Error('No verified transfer found.'),{status:422});return {...proof};};
P.subHistory=async()=>{providerCalls++;throw Error('Provider history must not run in manual mode.');};
const bids=[],admins=[];let server,ip=1,checks=0;
const pass=name=>{checks++;console.log('PASS '+name);};
async function account(role='business'){
 let bid=null;const email=crypto.randomUUID()+'@example.test';
 if(role==='business'){bid=crypto.randomUUID();bids.push(bid);await pool.query("INSERT INTO businesses(id,name,email) VALUES($1,'Manual fixture',$2)",[bid,email]);}
 const user=(await pool.query("INSERT INTO users(business_id,name,email,password_hash,role,email_verified_at) VALUES($1,'Fixture',$2,'unused',$3,NOW()) RETURNING id",[bid,email,role])).rows[0];
 if(role==='admin')admins.push(user.id);
 return {id:user.id,bid,token:jwt.sign({sub:user.id,otp:true},process.env.JWT_SECRET,{issuer:'zytrelix'})};
}
async function request(user,path,body){
 const r=await fetch('http://127.0.0.1:'+server.address().port+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Zytrelix-Client':'web','X-Forwarded-For':'203.0.113.'+(ip++),...(user?{Authorization:'Bearer '+user.token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 return {status:r.status,data:await r.json()};
}
const address=(user,chain)=>request(user,'/api/wallet/deposit-address',{token:'USDT',chain});
const submit=(user,intentId,txid,extra={})=>request(user,'/api/wallet/deposit-requests',{intentId,txid,ownsTransfer:true,...extra});
const review=(admin,id,decision='approved',extra={})=>request(admin,'/api/admin/deposit-requests/'+id+'/review',{decision,ownershipChecked:true,note:'Payment ownership evidence checked.',...extra});
const balance=async user=>(await request(user,'/api/wallet/balance')).data.balance;
function proof(chain,id,amount='10.123456',credit='10.12'){
 const n=C.NETWORKS[chain],parts=amount.split('.'),units=BigInt(parts[0])*10n**BigInt(n.decimals)+BigInt((parts[1]||'').padEnd(n.decimals,'0'));
 const row={chain,txid:id,address:n.address,contract:n.contract,sender:chain==='bep20'?'0x'+'1'.repeat(40):'TFixtureVerifiedSender',units:units.toString(),grossAmount:amount,creditedAmount:credit,blockNumber:'12345',blockTime:new Date().toISOString()};fixtures.set(chain+':'+id,row);return row;
}
async function run(){
 await initDb();server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 const a=await account(),b=await account(),admin=await account('admin');
 assert.equal((await address(null,'trc20')).status,401);assert.equal((await request(null,'/api/admin/deposit-requests')).status,401);pass('anonymous users cannot generate addresses or view the admin review queue');
 assert.equal((await request(a,'/api/admin/deposit-requests')).status,403);pass('customers cannot list other businesses or admin deposit reviews');
 let r=await address(a,'trc20');assert.equal(r.status,200);const trc=r.data.deposit_address;assert.equal(trc.address,'TMo8fkUp5ma5UhRAKLkF6dRbXYs9euq2sc');assert.equal(trc.readyAfterMs,3000);assert.equal(trc.approvalRequired,true);pass('TRC20 address generation returns the exact wallet and three-second UI delay contract');
 const btrc=(await address(b,'tron')).data.deposit_address;assert.equal(btrc.address,trc.address);assert.notEqual(btrc.intentId,trc.intentId);pass('shared receiving wallets do not collide with per-business intent records');
 const bep=(await address(a,'bep20')).data.deposit_address;assert.equal(bep.address,'0x8312a3f6cb9040ff61d154482a14649fe815a1ba');assert.equal((await address(a,'bsc')).data.deposit_address.intentId,bep.intentId);pass('BEP20 generation and aliases return the exact second wallet without changing accounts');
 assert.equal((await address(a,'ethereum')).status,400);assert.equal((await request(a,'/api/wallet/deposit-address',{token:'BTC',chain:'trc20'})).status,400);pass('only the two requested USDT networks are accepted');
 assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM provider_accounts WHERE business_id=$1',[a.bid])).rows[0].n,0);assert.equal(await balance(a),'0.00');pass('generating shared addresses needs no repeated personal fields, provider account or wallet debit');
 assert.equal((await submit(b,trc.intentId,'a'.repeat(64))).status,404);assert.equal((await submit(a,trc.intentId,'fake')).status,400);assert.equal((await submit(a,trc.intentId,'a'.repeat(64),{ownsTransfer:false})).status,400);pass('foreign intents, malformed TXIDs and missing ownership confirmation are rejected');
 assert.equal((await submit(a,trc.intentId,'f'.repeat(64))).status,422);assert.equal(await balance(a),'0.00');pass('well-formed but unverified or arbitrary TXIDs cannot create deposit requests');
 const tx1='a'.repeat(64);const verified=proof('trc20',tx1);verified.blockTime=new Date(Date.now()-3600000).toISOString();assert.equal((await submit(a,trc.intentId,tx1)).status,422);verified.blockTime=new Date(Date.now()+60000).toISOString();assert.equal((await submit(a,trc.intentId,tx1)).status,422);verified.blockTime=new Date().toISOString();pass('old unrelated payments and future timestamps cannot be claimed through a fresh intent');
 r=await submit(a,trc.intentId,tx1,{credited_amount:'999999.99',businessId:b.bid,status:'approved'});assert.equal(r.status,201);const first=r.data.request;assert.equal(first.status,'pending');assert.equal(first.credited_amount,'10.12');assert.equal(await balance(a),'0.00');assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM deposits WHERE business_id=$1',[a.bid])).rows[0].n,0);pass('verified transfers remain pending and client amounts, statuses and business overrides are ignored');
 assert.equal((await submit(a,trc.intentId,'0x'+tx1.toUpperCase())).data.request.id,first.id);assert.equal((await submit(b,btrc.intentId,tx1)).status,409);pass('normalized TXIDs are idempotent for their claimant and globally reserved against duplicate claims');
 assert.equal((await request(b,'/api/wallet/deposit-requests')).data.requests.length,0);assert.equal((await request(a,'/api/wallet/deposit-requests')).data.requests.length,1);assert.equal((await request(b,'/api/wallet/deposits')).data.addresses.length,0);pass('customers see only their own requests and no legacy provider addresses');
 assert.equal((await review(a,first.id)).status,403);assert.equal((await review(admin,first.id,'approved',{ownershipChecked:false})).status,400);assert.equal((await review(admin,first.id,'approved',{note:'short'})).status,400);assert.equal(await balance(a),'0.00');pass('only an admin with explicit ownership review and a meaningful note can approve');
 failChain=true;assert.equal((await review(admin,first.id)).status,503);failChain=false;assert.equal(await balance(a),'0.00');pass('blockchain outages during approval cannot credit an unverified deposit');
 verified.units='999';assert.equal((await review(admin,first.id)).status,422);verified.units='10123456';pass('approval rechecks the chain and rejects changed transfer evidence');
 await pool.query("CREATE OR REPLACE FUNCTION manual_test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='deposit.approved' THEN RAISE EXCEPTION 'Synthetic audit failure'; END IF; RETURN NEW; END $$");
 await pool.query('CREATE TRIGGER manual_test_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION manual_test_audit_failure()');
 try{assert.equal((await review(admin,first.id)).status,500);assert.equal(await balance(a),'0.00');assert.equal((await pool.query('SELECT status FROM manual_deposit_requests WHERE id=$1',[first.id])).rows[0].status,'pending');assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM deposits WHERE business_id=$1',[a.bid])).rows[0].n,0);}
 finally{await pool.query('DROP TRIGGER IF EXISTS manual_test_audit_failure ON audit_logs');await pool.query('DROP FUNCTION IF EXISTS manual_test_audit_failure()');}
 pass('audit or database failure rolls back status, deposit receipt and wallet credit together');
 const approvals=await Promise.all([review(admin,first.id,'approved',{credited_amount:'999999.99'}),review(admin,first.id)]);assert.ok(approvals.every(x=>x.status===200));assert.equal(await balance(a),'10.12');assert.equal(await balance(b),'0.00');assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM ledger_entries WHERE ref_type='manual_deposit' AND ref_id=$1",[first.id])).rows[0].n,1);pass('concurrent approvals and malicious amount overrides credit exactly the verified USD cents once');
 assert.equal((await review(admin,first.id)).status,200);assert.equal((await review(admin,first.id,'rejected')).status,409);assert.equal((await submit(b,btrc.intentId,tx1)).status,409);assert.equal(await balance(a),'10.12');pass('approved deposits cannot be reversed or reused through another TXID claim');
 const tx2='b'.repeat(64);proof('bep20',tx2,'20.123456789123456789','20.12');const second=(await submit(a,bep.intentId,'0x'+tx2)).data.request;assert.equal(second.gross_amount,'20.123456789123456789');assert.equal((await review(admin,second.id,'rejected',{note:'Payer ownership could not be confirmed.'})).status,200);assert.equal((await review(admin,second.id)).status,409);assert.equal(await balance(a),'10.12');pass('BEP20 precision is preserved and rejection never credits or later approves that rejected request');
 const tx3='c'.repeat(64);proof('trc20',tx3,'30','30.00');const disputed=(await submit(a,trc.intentId,tx3)).data.request;assert.equal((await submit(b,btrc.intentId,tx3)).status,409);await review(admin,disputed.id,'rejected',{note:'Wrong claimant; payment evidence did not match.'});const rightful=(await submit(b,btrc.intentId,tx3)).data.request;assert.equal(rightful.status,'pending');await review(admin,rightful.id);assert.equal(await balance(b),'30.00');assert.equal(await balance(a),'10.12');pass('admin rejection releases a false pending claim without preventing the actual payer from seeking review');
 const audit=await pool.query("SELECT * FROM audit_logs WHERE action='deposit.approved' AND business_id=$1",[a.bid]);assert.equal(audit.rows.length,1);assert.equal(audit.rows[0].actor_user_id,admin.id);pass('financial approval and its administrator are auditable without duplicate approval records');
 await pool.query("INSERT INTO provider_accounts(business_id,provider_sub_id) VALUES($1,'manual-legacy-fixture')",[a.bid]);assert.equal((await F.reconcileDeposits(a.bid)).credited,0);assert.equal((await request(a,'/api/wallet/sync',{})).data.credited,0);assert.equal((await F.reconcileAll()).deposits,0);assert.equal(providerCalls,0);assert.equal(await balance(a),'10.12');pass('old provider reconciliation, sync and scheduled paths cannot auto-credit deposits in manual mode');
 for(const role of ['zytrelix_tenant','zytrelix_admin']){
  const c=await pool.connect();try{await c.query('BEGIN');await c.query('SET LOCAL ROLE '+role);if(role==='zytrelix_tenant')await c.query("SELECT set_config('app.business_id',$1,true)",[a.bid]);await assert.rejects(c.query("UPDATE manual_deposit_requests SET status='approved'"),e=>e.code==='42501');}finally{await c.query('ROLLBACK');c.release();}
 }pass('tenant and application-admin SQL roles cannot bypass the review service to self-approve');
 const hidden=await scoped({businessId:b.bid},c=>c.query('SELECT COUNT(*)::int AS n FROM manual_deposit_requests WHERE business_id=$1',[a.bid]));assert.equal(hidden.rows[0].n,0);pass('database row-level isolation hides other customers’ deposit requests');
 const tx4='d'.repeat(64);proof('trc20',tx4);const held=(await submit(a,trc.intentId,tx4)).data.request;await pool.query("UPDATE businesses SET status='suspended' WHERE id=$1",[a.bid]);assert.equal((await review(admin,held.id)).status,403);assert.equal((await address(a,'trc20')).status,403);pass('suspended businesses cannot generate new deposits or receive approval credits');
 await pool.query("UPDATE businesses SET status='pending' WHERE id=$1",[a.bid]);await pool.query("UPDATE manual_deposit_intents SET expires_at=NOW()-INTERVAL '1 second' WHERE id=$1",[trc.intentId]);assert.equal((await submit(a,trc.intentId,'e'.repeat(64))).status,422);pass('expired intent windows cannot silently accept old transaction claims');
 await initDb();assert.equal(await balance(a),'10.12');assert.equal(await balance(b),'30.00');assert.equal((await request(admin,'/api/admin/deposit-requests')).data.requests.length,5);pass('repeat migration preserves balances, precision and pending/reviewed request history');
 console.log('Manual deposit integration checks passed: '+checks);
}
run().catch(e=>{console.error('Manual deposit suite failed at '+((e.stack||'').match(/manual-deposit-check\.js:\d+:\d+/)||['unknown assertion'])[0]);process.exitCode=1;}).finally(async()=>{
 if(server)await new Promise(r=>server.close(r));
 for(const id of bids)await pool.query('DELETE FROM businesses WHERE id=$1',[id]).catch(()=>{});
 for(const id of admins)await pool.query('DELETE FROM users WHERE id=$1',[id]).catch(()=>{});
 await pool.end();
});
