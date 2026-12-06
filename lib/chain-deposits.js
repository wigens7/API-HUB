// Read-only mainnet verification. Never accept client-provided RPC URLs, amounts or token contracts.
const crypto=require('node:crypto');
const TRANSFER='ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const NETWORKS=Object.freeze({
 trc20:Object.freeze({chain:'trc20',label:'TRC20 (TRON)',address:'TMo8fkUp5ma5UhRAKLkF6dRbXYs9euq2sc',contract:'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',decimals:6}),
 bep20:Object.freeze({chain:'bep20',label:'BEP20 (BNB Smart Chain)',address:'0x8312a3f6cb9040ff61d154482a14649fe815a1ba',contract:'0x55d398326f99059ff775485246999027b3197955',decimals:18})
});
const fail=(status,message)=>Object.assign(new Error(message),{status});
const hex=s=>String(s||'').replace(/^0x/i,'').toLowerCase();
const HASH=/^[0-9a-f]{64}$/;
function network(value){const key=String(value||'trc20').trim().toLowerCase();const n=NETWORKS[({tron:'trc20',bsc:'bep20'})[key]||key];if(!n)throw fail(400,'Choose TRC20 or BEP20.');return n;}
function txid(value){if(typeof value!=='string'||!HASH.test(hex(value.trim())))throw fail(400,'Enter a valid 64-character transaction hash (TXID), not a wallet address.');return hex(value.trim());}
const alphabet='123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const checksum=buf=>crypto.createHash('sha256').update(crypto.createHash('sha256').update(buf).digest()).digest().subarray(0,4);
function tronHex(address){
 let value=0n;for(const c of address){const i=alphabet.indexOf(c);if(i<0)throw fail(503,'Deposit address configuration is invalid.');value=value*58n+BigInt(i);}
 const raw=Buffer.from(value.toString(16).padStart(50,'0'),'hex'),body=raw.subarray(0,21);
 if(raw.length!==25||body[0]!==65||!checksum(body).equals(raw.subarray(21)))throw fail(503,'Deposit address configuration is invalid.');
 return body.subarray(1).toString('hex');
}
function tronAddress(addressHex){
 const body=Buffer.from('41'+addressHex,'hex'),raw=Buffer.concat([body,checksum(body)]);
 let value=BigInt('0x'+raw.toString('hex')),out='';while(value){out=alphabet[Number(value%58n)]+out;value/=58n;}return out;
}
function amounts(value,decimals){
 if(typeof value!=='string'||!HASH.test(hex(value)))throw fail(422,'The token transfer amount could not be verified.');
 const units=BigInt('0x'+hex(value)),scale=10n**BigInt(decimals),cents=units/(scale/100n);
 if(cents<1n||cents>999999999999999999n)throw fail(422,'The verified deposit must be at least 0.01 USDT and within wallet limits.');
 const fraction=(units%scale).toString().padStart(decimals,'0').replace(/0+$/,'');
 return {units:units.toString(),grossAmount:(units/scale).toString()+(fraction?'.'+fraction:''),creditedAmount:(cents/100n).toString()+'.'+(cents%100n).toString().padStart(2,'0')};
}
async function json(url,body,headers={}){
 try{
  const parsed=new URL(url);if(parsed.protocol!=='https:'||parsed.username||parsed.password)throw Error();
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Error();const out=await r.json();if(!out||typeof out!=='object'||out.error||out.Error)throw Error();return out;
 }catch{throw fail(503,'Blockchain verification is temporarily unavailable. Try again later; no funds have been credited.');}
}
async function rpc(method,params){
 const out=await json(process.env.BSC_RPC_URL||'https://bsc-rpc.publicnode.com',{jsonrpc:'2.0',id:1,method,params});
 if(!Object.hasOwn(out,'result'))throw fail(503,'Blockchain verification is temporarily unavailable.');return out.result;
}
function transfer(logs,n,isTron){
 const contract=isTron?tronHex(n.contract):hex(n.contract),to=isTron?tronHex(n.address):hex(n.address);
 const matching=(Array.isArray(logs)?logs:[]).filter(log=>{
  const topics=log.topics;
  return log.removed!==true&&hex(log.address)===contract&&Array.isArray(topics)&&topics.length===3&&hex(topics[0])===TRANSFER&&HASH.test(hex(topics[1]))&&HASH.test(hex(topics[2]))&&hex(topics[2])==='0'.repeat(24)+to;
 });
 if(matching.length!==1)throw fail(422,'This transaction must contain exactly one USDT transfer to the selected deposit address on the selected network.');
 const log=matching[0],fromHex=hex(log.topics[1]).slice(24);
 if(fromHex===to)throw fail(422,'A transfer from the deposit wallet to itself is not a deposit.');
 return {...amounts(log.data,n.decimals),sender:isTron?tronAddress(fromHex):'0x'+fromHex};
}
async function verifyTransfer(chain,inputTxid){
 const n=network(chain),id=txid(inputTxid);
 if(n.chain==='trc20'){
  const base=(process.env.TRON_RPC_URL||'https://api.trongrid.io').replace(/\/$/,'');
  const headers=process.env.TRONGRID_API_KEY?{'TRON-PRO-API-KEY':process.env.TRONGRID_API_KEY}:{};
  const info=await json(base+'/walletsolidity/gettransactioninfobyid',{value:id},headers);
  if(!info.id)throw fail(422,'This TXID has no solidified TRON receipt yet. Check the network and wait for confirmation.');
  if(hex(info.id)!==id||info.receipt?.result!=='SUCCESS')throw fail(422,'The TRON transaction did not complete successfully.');
  const time=Number(info.blockTimeStamp);
  if(!Number.isSafeInteger(time)||time<=0||!Number.isSafeInteger(info.blockNumber)||info.blockNumber<=0)throw fail(422,'The confirmed TRON block could not be verified.');
  return {chain:n.chain,txid:id,address:n.address,contract:n.contract,...transfer(info.log,n,true),blockNumber:String(info.blockNumber),blockTime:new Date(time).toISOString()};
 }
 if(await rpc('eth_chainId',[])!=='0x38')throw fail(503,'The configured RPC is not BNB Smart Chain mainnet.');
 const receipt=await rpc('eth_getTransactionReceipt',['0x'+id]);
 if(!receipt)throw fail(422,'This TXID was not found on BEP20. Check the network and wait for confirmation.');
 if(hex(receipt.transactionHash)!==id||receipt.status!=='0x1'||!/^0x[0-9a-f]+$/i.test(receipt.blockNumber||'')||!/^0x[0-9a-f]{64}$/i.test(receipt.blockHash||''))throw fail(422,'The BNB Smart Chain transaction did not complete successfully.');
 const [finalized,block]=await Promise.all([rpc('eth_getBlockByNumber',['finalized',false]),rpc('eth_getBlockByNumber',[receipt.blockNumber,false])]);
 if(!finalized||!/^0x[0-9a-f]+$/i.test(finalized.number||''))throw fail(503,'Finalized BNB Smart Chain state is not available yet.');
 if(BigInt(receipt.blockNumber)>BigInt(finalized.number))throw fail(422,'The transaction is not finalized yet. Wait and try again.');
 if(!block||hex(block.hash)!==hex(receipt.blockHash)||block.number!==receipt.blockNumber||!/^0x[0-9a-f]+$/i.test(block.timestamp||''))throw fail(422,'The canonical transaction block could not be verified.');
 const time=Number(BigInt(block.timestamp))*1000;
 if(!Number.isSafeInteger(time)||time<=0)throw fail(422,'The transaction timestamp could not be verified.');
 return {chain:n.chain,txid:id,address:n.address,contract:n.contract,...transfer(receipt.logs,n,false),blockNumber:BigInt(receipt.blockNumber).toString(),blockTime:new Date(time).toISOString()};
}
function explorer(chain,id){const hash=txid(id);return network(chain).chain==='trc20'?'https://tronscan.org/#/transaction/'+hash:'https://bscscan.com/tx/0x'+hash;}
module.exports={NETWORKS,network,txid,verifyTransfer,explorer,tronHex,TRANSFER};
