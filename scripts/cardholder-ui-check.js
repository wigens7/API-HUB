'use strict';
// DOM contract regression: execute the real dashboard script with its real HTML IDs.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
async function checkDashboard(source, html, countryMode = 'success') {
 const nodes = new Map();
 for (const match of html.matchAll(/id="([^"]+)"(?: class="([^"]*)")?/g)) {
  const classes = new Set((match[2] || '').split(/\s+/));
  nodes.set('#'+match[1], {value:'',textContent:'',innerHTML:'',handlers:{},
   classList:{add:c=>classes.add(c),remove:c=>classes.delete(c),contains:c=>classes.has(c)},
   addEventListener(type,handler){this.handlers[type]=handler;},reset(){},elements:{namedItem:()=>({value:''})}});
 }
 let resolveCountries;
 const countriesPending = new Promise(resolve=>{resolveCountries=resolve;});
 const sandbox = {
  $:selector=>nodes.get(selector)||null, $$:()=>[], initShell:()=>()=>{}, document:{addEventListener(){}},
  api:async path=>{
   if(path==='/api/auth/countries'){
    if(countryMode==='failure')throw new Error('Network unavailable');
    if(countryMode==='pending')return countriesPending;
    return {countries:[{code:'HT',alpha3:'HTI',name:'Haiti',callingCode:'509'}]};
   }
   if(path==='/api/auth/me')return {user:{name:'Test'}};
   if(path==='/api/dashboard')return {business:{},stats:{keys:0,kyc:{total:0,approved:0},cards:0,requests30d:0},providerMode:'sandbox'};
   throw new Error('Unexpected API request: '+path);
  },toast:()=>{},esc:s=>String(s),date:()=>'',setRows:()=>{},location:{origin:'https://example.test'},console
 };
 vm.createContext(sandbox);
 vm.runInContext(fs.readFileSync('views/subscription.js','utf8'),sandbox);
 vm.runInContext(fs.readFileSync('views/deposit.js','utf8'),sandbox);
 vm.runInContext(source,sandbox);
 const click=nodes.get('#createCardholderBtn').handlers.click;
 assert.equal(typeof click,'function','Cardholder click handler must be registered');
 const clicked=click();
 assert.equal(nodes.get('#cardholderFormView').classList.contains('hidden'),false,'Form opens immediately');
 assert.equal(nodes.get('#cardsRecordsView').classList.contains('hidden'),true,'Records are hidden');
 if(countryMode==='pending')resolveCountries({countries:[{code:'HT',alpha3:'HTI',name:'Haiti',callingCode:'509'}]});
 await clicked;
 if(countryMode==='failure')assert.equal(nodes.get('#cardholderSubmitError').classList.contains('hidden'),false,'Country failure remains visible inside the open form');
 else assert.equal(nodes.get('#cardholderDialCode').textContent,'+509','Haiti dial code is initialized');
 nodes.get('#backToCardRecords').handlers.click();
 assert.equal(nodes.get('#cardsRecordsView').classList.contains('hidden'),false,'Back button returns to records');
 return true;
}
if(require.main===module){
 const source=fs.readFileSync('views/dashboard.js','utf8'),html=fs.readFileSync('views/dashboard.html','utf8');
 (async()=>{for(const mode of ['success','pending','failure'])await checkDashboard(source,html,mode);console.log('PASS: cardholder handlers, immediate form opening, country loading/failure, Haiti +509, and back navigation');})().catch(error=>{console.error(error);process.exitCode=1;});
}
module.exports={checkDashboard};
