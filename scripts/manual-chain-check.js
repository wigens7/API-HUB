// Deterministic mainnet-receipt parser tests: fetch is mocked, no live transfers.
const assert=require('node:assert/strict'),C=require('../lib/chain-deposits');
const nativeFetch=global.fetch,id='a'.repeat(64),blockHash='0x'+'b'.repeat(64),from='1'.repeat(40);
const word=value=>BigInt(value).toString(16).padStart(64,'0');
let tron,bsc,block,finalized,chainId,networkFailure=false,httpFailure=false,rpcFailure=false,calls=0,checks=0;
function reset(){
 tron={id,blockNumber:123,blockTimeStamp:Date.now(),receipt:{result:'SUCCESS'},log:[{address:C.tronHex(C.NETWORKS.trc20.contract),topics:[C.TRANSFER,'0'.repeat(24)+from,'0'.repeat(24)+C.tronHex(C.NETWORKS.trc20.address)],data:word(10123456n)}]};
 bsc={transactionHash:'0x'+id,status:'0x1',blockNumber:'0x64',blockHash,logs:[{address:C.NETWORKS.bep20.contract,topics:['0x'+C.TRANSFER,'0x'+'0'.repeat(24)+from,'0x'+'0'.repeat(24)+C.NETWORKS.bep20.address.slice(2)],data:'0x'+word(20123456789123456789n),removed:false}]};
 block={number:'0x64',hash:blockHash,timestamp:'0x'+Math.floor(Date.now()/1000).toString(16)};finalized={number:'0x70'};chainId='0x38';networkFailure=false;httpFailure=false;rpcFailure=false;
}
global.fetch=async(url,options)=>{
 calls++;if(networkFailure)throw Error('private RPC URL or credential must not escape');
 const body=JSON.parse(options.body);let data;
 if(String(url).includes('walletsolidity/gettransactioninfobyid'))data=tron;
 else data={jsonrpc:'2.0',id:1,...(rpcFailure?{error:{message:'private provider diagnostics'}}:{result:body.method==='eth_chainId'?chainId:body.method==='eth_getTransactionReceipt'?bsc:body.params[0]==='finalized'?finalized:block})};
 return {ok:!httpFailure,status:httpFailure?429:200,json:async()=>data};
};
const pass=name=>{checks++;console.log('PASS '+name);};
async function bad(fn,status,name){await assert.rejects(fn,e=>e.status===status);pass(name);}
async function run(){
 reset();assert.equal(C.NETWORKS.trc20.address,'TMo8fkUp5ma5UhRAKLkF6dRbXYs9euq2sc');assert.equal(C.NETWORKS.bep20.address,'0x8312a3f6cb9040ff61d154482a14649fe815a1ba');assert.equal(C.tronHex(C.NETWORKS.trc20.address).length,40);pass('both fixed receiving addresses match the requested wallets and TRON checksum');
 let result=await C.verifyTransfer('tron',id.toUpperCase());assert.equal(result.grossAmount,'10.123456');assert.equal(result.creditedAmount,'10.12');assert.equal(result.units,'10123456');assert.equal(result.txid,id);pass('solidified successful TRC20 receipt verifies token, recipient and six-decimal amount');
 result=await C.verifyTransfer('bsc','0x'+id);assert.equal(result.grossAmount,'20.123456789123456789');assert.equal(result.creditedAmount,'20.12');assert.equal(result.units,'20123456789123456789');pass('finalized canonical BEP20 receipt preserves eighteen-decimal precision and floors USD cents');
 const before=calls;await bad(()=>C.verifyTransfer('trc20','fake-hash'),400,'malformed TXIDs are rejected before any RPC query');assert.equal(calls,before);
 await bad(()=>C.verifyTransfer('ethereum',id),400,'unsupported networks cannot be used for deposits');
 reset();tron={};await bad(()=>C.verifyTransfer('trc20',id),422,'missing or unsolidified TRON transactions cannot be submitted');
 reset();tron.receipt.result='REVERT';await bad(()=>C.verifyTransfer('trc20',id),422,'failed TRON execution is rejected even with transfer-like logs');
 reset();tron.id='c'.repeat(64);await bad(()=>C.verifyTransfer('trc20',id),422,'mismatched TRON receipt hashes are rejected');
 reset();tron.log[0].address='f'.repeat(40);await bad(()=>C.verifyTransfer('trc20',id),422,'fake TRC20 tokens cannot imitate USDT deposits');
 reset();tron.log[0].topics[2]='0'.repeat(24)+'f'.repeat(40);await bad(()=>C.verifyTransfer('trc20',id),422,'TRC20 transfers to another receiving wallet are rejected');
 reset();tron.log=[];await bad(()=>C.verifyTransfer('trc20',id),422,'native TRX transfers do not count as USDT deposits');
 reset();tron.log.push({...tron.log[0]});await bad(()=>C.verifyTransfer('trc20',id),422,'ambiguous multiple incoming USDT transfers in one transaction are rejected');
 reset();tron.log[0].topics[1]=tron.log[0].topics[2];await bad(()=>C.verifyTransfer('trc20',id),422,'self-transfers with no net incoming value are rejected');
 reset();tron.log[0].data=word(0n);await bad(()=>C.verifyTransfer('trc20',id),422,'zero-value token transfers cannot become deposits');
 reset();tron.log[0].data=word(9999n);await bad(()=>C.verifyTransfer('trc20',id),422,'sub-cent transfers cannot create a rounded-up wallet credit');
 reset();tron.log[0].data='0x1';await bad(()=>C.verifyTransfer('trc20',id),422,'malformed amount words are not trusted');
 reset();chainId='0x1';await bad(()=>C.verifyTransfer('bep20',id),503,'an Ethereum or other wrong-network RPC cannot verify BSC deposits');
 reset();bsc=null;await bad(()=>C.verifyTransfer('bep20',id),422,'missing BSC receipts cannot be submitted');
 reset();bsc.status='0x0';await bad(()=>C.verifyTransfer('bep20',id),422,'reverted BSC transactions are rejected');
 reset();bsc.logs[0].address='0x'+'f'.repeat(40);await bad(()=>C.verifyTransfer('bep20',id),422,'lookalike BEP20 stablecoins cannot pass the exact USDT contract check');
 reset();bsc.logs[0].topics[2]='0x'+'0'.repeat(24)+'f'.repeat(40);await bad(()=>C.verifyTransfer('bep20',id),422,'BEP20 transfers to another receiving wallet are rejected');
 reset();bsc.logs=[];await bad(()=>C.verifyTransfer('bep20',id),422,'native BNB transfers do not count as USDT deposits');
 reset();bsc.logs[0].removed=true;await bad(()=>C.verifyTransfer('bep20',id),422,'removed event logs cannot prove an incoming transfer');
 reset();finalized.number='0x60';await bad(()=>C.verifyTransfer('bep20',id),422,'unfinalized BSC receipts cannot pass');
 reset();finalized=null;await bad(()=>C.verifyTransfer('bep20',id),503,'unavailable finalized state fails closed');
 reset();block.hash='0x'+'c'.repeat(64);await bad(()=>C.verifyTransfer('bep20',id),422,'a receipt outside the canonical block is rejected');
 reset();bsc.transactionHash='0x'+'c'.repeat(64);await bad(()=>C.verifyTransfer('bep20',id),422,'a receipt for another BSC hash cannot be substituted');
 reset();rpcFailure=true;await bad(()=>C.verifyTransfer('bep20',id),503,'RPC errors do not allow unverified deposits');
 reset();httpFailure=true;await bad(()=>C.verifyTransfer('trc20',id),503,'node rate limits fail closed without bypassing chain verification');
 reset();networkFailure=true;await bad(()=>C.verifyTransfer('trc20',id),503,'network failures expose only safe errors');
 assert.equal(C.explorer('bep20',id),'https://bscscan.com/tx/0x'+id);assert.equal(C.explorer('trc20',id),'https://tronscan.org/#/transaction/'+id);pass('explorer links use only validated mainnet hashes');
 console.log('Manual chain checks passed: '+checks);
}
run().catch(e=>{console.error('Chain suite failed at '+((e.stack||'').match(/manual-chain-check\.js:\d+:\d+/)||['unknown assertion'])[0]);process.exitCode=1;}).finally(()=>{global.fetch=nativeFetch;});
