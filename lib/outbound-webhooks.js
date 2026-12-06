const crypto=require('node:crypto'),https=require('node:https'),dns=require('node:dns/promises'),net=require('node:net');
const {pool}=require('./db');
const fail=()=>Object.assign(new Error('Use a public HTTPS webhook URL on port 443, without credentials, fragments or private network addresses.'),{status:400});
const schema=`
CREATE TABLE IF NOT EXISTS account_webhooks(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),business_id UUID NOT NULL UNIQUE REFERENCES businesses(id) ON DELETE CASCADE,
 url TEXT NOT NULL,secret_encrypted TEXT NOT NULL,active BOOLEAN NOT NULL DEFAULT TRUE,
 updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS account_webhook_deliveries(
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),business_id UUID NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
 endpoint_id UUID NOT NULL REFERENCES account_webhooks(id) ON DELETE CASCADE,
 payload JSONB NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
 due_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),last_status INTEGER,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS account_webhook_due ON account_webhook_deliveries(status,due_at);
ALTER TABLE account_webhooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE account_webhook_deliveries ENABLE ROW LEVEL SECURITY;
CREATE OR REPLACE FUNCTION queue_account_transaction() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $$
DECLARE endpoint account_webhooks%ROWTYPE; event_data JSONB;
BEGIN
 IF TG_TABLE_NAME='transactions' THEN
  IF TG_OP='UPDATE' THEN
   IF NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.amount IS NOT DISTINCT FROM OLD.amount AND NEW.currency IS NOT DISTINCT FROM OLD.currency AND NEW.type IS NOT DISTINCT FROM OLD.type THEN RETURN NEW; END IF;
  END IF;
 END IF;
 SELECT * INTO endpoint FROM account_webhooks WHERE business_id=NEW.business_id AND active;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='ledger_entries' THEN
  event_data=jsonb_build_object('source','wallet','id',NEW.id::text,'type',NEW.entry_type,'amount',NEW.amount::text,'currency',NEW.currency,'status','posted','createdAt',NEW.created_at);
 ELSE
  event_data=jsonb_build_object('source','card','id',NEW.id::text,'type',NEW.type,'amount',NEW.amount::text,'currency',NEW.currency,'status',NEW.status,'createdAt',NEW.created_at);
 END IF;
 INSERT INTO account_webhook_deliveries(business_id,endpoint_id,payload) VALUES(NEW.business_id,endpoint.id,jsonb_build_object('event','transaction.updated','data',event_data));
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION queue_account_transaction() FROM PUBLIC;
DROP TRIGGER IF EXISTS account_ledger_webhook ON ledger_entries;
CREATE TRIGGER account_ledger_webhook AFTER INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION queue_account_transaction();
DROP TRIGGER IF EXISTS account_card_webhook ON transactions;
CREATE TRIGGER account_card_webhook AFTER INSERT OR UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION queue_account_transaction();
`;
// Conservatively accept only global-unicast IPv6 and public IPv4. Reject mapped/
// translated IPv4, ULA, link-local, loopback, documentation and multicast ranges.
function publicIp(ip){
 const version=net.isIP(ip);
 if(version===4){const [a,b,c]=ip.split('.').map(Number);return !(a===0||a===10||a===127||a>=224||a===169&&b===254||a===172&&b>=16&&b<=31||a===192&&(b===168||b===0||b===2||b===88)||a===100&&b>=64&&b<=127||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113);}
 const specialV6=/^2001:/i.test(ip)&&parseInt(ip.split(':')[1]||'0',16)<0x200;
 return version===6&&/^[23][0-9a-f]{3}:/i.test(ip)&&!specialV6&&!/^2001:db8:|^2002:|^3fff:/i.test(ip);
}
async function resolveUrl(value){
 let u;try{u=new URL(value);}catch{throw fail();}
 if(typeof value!=='string'||value.length>500||u.protocol!=='https:'||u.username||u.password||u.hash||u.port&&u.port!=='443'||net.isIP(u.hostname.replace(/[\[\]]/g,''))||!u.hostname.includes('.'))throw fail();
 let addresses;try{addresses=await dns.lookup(u.hostname,{all:true,verbatim:true});}catch{throw fail();}
 if(!addresses.length||addresses.some(a=>!publicIp(a.address)))throw fail();
 return {url:u.href,host:u.hostname,address:addresses[0].address,family:addresses[0].family};
}
async function validateUrl(value){return (await resolveUrl(value)).url;}
function key(){if(!process.env.JWT_SECRET)throw Object.assign(new Error('Webhook encryption is not configured.'),{status:503});return crypto.createHash('sha256').update('account-webhooks-v1\0'+process.env.JWT_SECRET).digest();}
function encrypt(value){const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',key(),iv);const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');}
function decrypt(value){const b=Buffer.from(value,'base64'),cipher=crypto.createDecipheriv('aes-256-gcm',key(),b.subarray(0,12));cipher.setAuthTag(b.subarray(12,28));return Buffer.concat([cipher.update(b.subarray(28)),cipher.final()]).toString('utf8');}
async function get(bid){
 const r=(await pool.query('SELECT id,url,active,updated_at FROM account_webhooks WHERE business_id=$1',[bid])).rows[0]||null;
 if(!r)return null;
 const d=(await pool.query('SELECT status,attempts,last_status,created_at FROM account_webhook_deliveries WHERE business_id=$1 ORDER BY created_at DESC LIMIT 1',[bid])).rows[0]||null;
 return {...r,lastDelivery:d};
}
async function save(c,bid,url){
 await c.query("UPDATE account_webhook_deliveries SET status='cancelled' WHERE business_id=$1 AND status IN ('pending','processing')",[bid]);
 if(!url){await c.query('UPDATE account_webhooks SET active=FALSE,updated_at=NOW() WHERE business_id=$1',[bid]);return {ok:true};}
 const secret=crypto.randomBytes(32).toString('base64url');
 await c.query(`INSERT INTO account_webhooks(business_id,url,secret_encrypted) VALUES($1,$2,$3)
 ON CONFLICT(business_id) DO UPDATE SET url=EXCLUDED.url,secret_encrypted=EXCLUDED.secret_encrypted,active=TRUE,updated_at=NOW()`,[bid,url,encrypt(secret)]);
 return {ok:true,signingSecret:secret};
}
async function send(url,raw,headers){
 const target=await resolveUrl(url); // DNS rechecked every delivery; chosen IP pinned.
 return new Promise((resolve,reject)=>{
  const req=https.request(target.url,{method:'POST',headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(raw),...headers},
   lookup:(_host,options,cb)=>options?.all?cb(null,[{address:target.address,family:target.family}]):cb(null,target.address,target.family),
   timeout:10000},res=>{res.destroy();resolve(res.statusCode);});
  req.on('timeout',()=>req.destroy(new Error('Webhook timeout')));req.on('error',reject);req.end(raw);
 });
}
let busy=false;
async function dispatch(){
 if(busy)return;busy=true;
 try{
  await pool.query("UPDATE account_webhook_deliveries SET status='failed' WHERE status='processing' AND attempts>=5 AND due_at<=NOW()");
  for(let i=0;i<20;i++){
  const r=await pool.query(`UPDATE account_webhook_deliveries SET status='processing',attempts=attempts+1,due_at=NOW()+INTERVAL '2 minutes'
   WHERE id=(SELECT d.id FROM account_webhook_deliveries d WHERE (status='pending' OR status='processing') AND due_at<=NOW() AND attempts<5 ORDER BY due_at FOR UPDATE SKIP LOCKED LIMIT 1) RETURNING *`);
  const d=r.rows[0];if(!d)break;
  let status=0;
  try{
   const e=(await pool.query("SELECT e.* FROM account_webhooks e JOIN account_webhook_deliveries d ON d.endpoint_id=e.id WHERE e.id=$1 AND d.id=$2 AND e.active AND d.status='processing'",[d.endpoint_id,d.id])).rows[0];
   if(!e){await pool.query("UPDATE account_webhook_deliveries SET status='cancelled' WHERE id=$1",[d.id]);continue;}
   const timestamp=Math.floor(Date.now()/1000).toString(),raw=JSON.stringify({id:d.id,...d.payload});
   const signature=crypto.createHmac('sha256',decrypt(e.secret_encrypted)).update(timestamp+'.'+raw).digest('hex');
   status=await send(e.url,raw,{'X-Zytrelix-Event':'transaction.updated','X-Zytrelix-Delivery':d.id,'X-Zytrelix-Timestamp':timestamp,'X-Zytrelix-Signature':'v1='+signature});
  }catch{/* No URL, signing secret, request body or remote diagnostics in logs. */}
  await pool.query("UPDATE account_webhook_deliveries SET status=$2,last_status=$3,due_at=NOW()+($4::int*INTERVAL '1 second') WHERE id=$1 AND status='processing'",[d.id,status>=200&&status<300?'delivered':d.attempts>=5?'failed':'pending',status||null,Math.min(1800,30*4**(d.attempts-1))]);
 }}
 finally{busy=false;}
}
function start(){const timer=setInterval(()=>dispatch().catch(()=>console.error('Webhook delivery cycle failed.')),20000);timer.unref();return timer;}
module.exports={schema,validateUrl,publicIp,get,save,dispatch,start};
