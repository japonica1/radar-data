#!/usr/bin/env node
/* Radar data collector — no dependencies (Node 18+).
   Every INTERVAL seconds (or once with ONCE=1) saves one JSON line per coin with order-book depth,
   open interest, funding, long/short ratio and liquidations from Bybit, OKX, Hyperliquid (+Binance if reachable).
   Env: COINS=BTC,ETH,SOL  INTERVAL=60  OUT=./data  ONCE=1  NO_BINANCE=1 */
const fs=require('fs'),path=require('path');
const COINS=(process.env.COINS||'BTC,ETH,SOL').split(','),INTERVAL=+(process.env.INTERVAL||60),OUT=process.env.OUT||path.join(__dirname,'data'),ONCE=!!process.env.ONCE;
const U={by:process.env.BYBIT||'https://api.bybit.com',ok:process.env.OKX||'https://www.okx.com',hl:process.env.HL||'https://api.hyperliquid.xyz',bn:process.env.BINANCE||'https://fapi.binance.com'};
const CT={BTC:0.01,ETH:0.1,SOL:1};let bnDead=!!process.env.NO_BINANCE;
fs.mkdirSync(OUT,{recursive:true});const SF=path.join(OUT,'state.json');let ST={};try{ST=JSON.parse(fs.readFileSync(SF,'utf8'))}catch(e){}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function J(url,opt){const c=new AbortController(),t=setTimeout(()=>c.abort(),12000);try{const r=await fetch(url,Object.assign({signal:c.signal},opt||{}));if(!r.ok){const e=new Error('HTTP '+r.status);e.status=r.status;throw e}return await r.json()}finally{clearTimeout(t)}}
const num=x=>x==null||x===''?null:+x;
function depth(bids,asks){ /* arrays of [px,usd]; returns usd within % of mid */
  if(!bids.length||!asks.length)return null;const mid=(bids[0][0]+asks[0][0])/2,o={mid,spr:(asks[0][0]-bids[0][0])/mid*1e4};
  [0.25,0.5,1,2].forEach(p=>{const lo=mid*(1-p/100),hi=mid*(1+p/100);o['b'+p]=Math.round(bids.filter(x=>x[0]>=lo).reduce((s,x)=>s+x[1],0));o['a'+p]=Math.round(asks.filter(x=>x[0]<=hi).reduce((s,x)=>s+x[1],0))});return o}
const usd=(a,mul)=>a.map(x=>[+x[0],+x[0]*+x[1]*mul]);
async function bybit(c){const s=c+'USDT',o={};
  const [tk,bk,lsr]=await Promise.allSettled([J(U.by+'/v5/market/tickers?category=linear&symbol='+s),J(U.by+'/v5/market/orderbook?category=linear&symbol='+s+'&limit=200'),J(U.by+'/v5/market/account-ratio?category=linear&symbol='+s+'&period=5min&limit=1')]);
  if(tk.status==='fulfilled'){const x=tk.value.result.list[0];o.px=num(x.markPrice);o.fund=num(x.fundingRate);o.oi=num(x.openInterestValue)}
  if(bk.status==='fulfilled'){o.book=depth(usd(bk.value.result.b,1),usd(bk.value.result.a,1))}
  if(lsr.status==='fulfilled'&&lsr.value.result.list[0]){const x=lsr.value.result.list[0];o.longPct=num(x.buyRatio)}
  if(!Object.keys(o).length){const r=[tk,bk,lsr].find(x=>x.status==='rejected');throw r?r.reason:new Error('empty')}
  return o}
async function okx(c){const id=c+'-USDT-SWAP',o={},ct=CT[c]||1;
  const [bk,oi,fr,ls,lq]=await Promise.allSettled([J(U.ok+'/api/v5/market/books-full?instId='+id+'&sz=5000').catch(()=>J(U.ok+'/api/v5/market/books?instId='+id+'&sz=400')),J(U.ok+'/api/v5/public/open-interest?instType=SWAP&instId='+id),J(U.ok+'/api/v5/public/funding-rate?instId='+id),J(U.ok+'/api/v5/rubik/stat/contracts/long-short-account-ratio?ccy='+c+'&period=5m'),J(U.ok+'/api/v5/public/liquidation-orders?instType=SWAP&state=filled&uly='+c+'-USDT')]);
  if(bk.status==='fulfilled'){const d=bk.value.data[0];o.book=depth(usd(d.bids,ct),usd(d.asks,ct))}
  if(oi.status==='fulfilled')o.oi=num(oi.value.data[0].oiUsd);
  if(fr.status==='fulfilled')o.fund=num(fr.value.data[0].fundingRate);
  if(ls.status==='fulfilled'&&ls.value.data&&ls.value.data[0])o.lsRatio=num(ls.value.data[0][1]);
  if(lq.status==='fulfilled'){const key='okxLiq'+c,last=ST[key]||0;let mx=last,L=0,S=0,n=0;for(const g of lq.value.data||[])for(const d of g.details||[]){const ts=+d.ts;if(ts<=last)continue;mx=Math.max(mx,ts);const v=+d.sz*ct*+d.bkPx;n++;if(d.posSide==='long'||(d.posSide==='net'&&d.side==='sell'))L+=v;else S+=v}
    ST[key]=mx;o.liqLong=Math.round(L);o.liqShort=Math.round(S);o.liqN=n}
  return o}
let HLC=null,HLt=0;
async function hl(c){const o={};const post=b=>J(U.hl+'/info',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
  const [bk,ctx,bw]=await Promise.allSettled([post({type:'l2Book',coin:c}),Date.now()-HLt>20000||!HLC?post({type:'metaAndAssetCtxs'}):Promise.resolve(HLC),post({type:'l2Book',coin:c,nSigFigs:3})]);
  if(bw.status==='fulfilled'&&bw.value.levels){const l=bw.value.levels;o.bookW=depth(l[0].map(x=>[+x.px,+x.px*+x.sz]),l[1].map(x=>[+x.px,+x.px*+x.sz]))}
  if(bk.status==='fulfilled'){const l=bk.value.levels;o.book=depth(l[0].map(x=>[+x.px,+x.px*+x.sz]),l[1].map(x=>[+x.px,+x.px*+x.sz]))}
  if(ctx.status==='fulfilled'){if(ctx.value!==HLC){HLC=ctx.value;HLt=Date.now()}const i=HLC[0].universe.findIndex(u=>u.name===c);if(i>=0){const x=HLC[1][i];o.px=num(x.markPx);o.fund=num(x.funding);o.oi=Math.round(+x.openInterest*+x.markPx);o.prem=num(x.premium)}}
  return o}
async function bn(c){const s=c+'USDT',o={};
  const [pi,oi,ls,bk]=await Promise.allSettled([J(U.bn+'/fapi/v1/premiumIndex?symbol='+s),J(U.bn+'/fapi/v1/openInterest?symbol='+s),J(U.bn+'/futures/data/globalLongShortAccountRatio?symbol='+s+'&period=5m&limit=1'),J(U.bn+'/fapi/v1/depth?symbol='+s+'&limit=1000')]);
  const st=[pi,oi,ls,bk].find(x=>x.status==='rejected'&&(x.reason.status===451||x.reason.status===403));if(st){bnDead=true;console.log('Binance unreachable from here → disabled');return null}
  if(pi.status==='fulfilled'){o.px=num(pi.value.markPrice);o.fund=num(pi.value.lastFundingRate)}
  if(oi.status==='fulfilled'&&o.px)o.oi=Math.round(+oi.value.openInterest*o.px);
  if(ls.status==='fulfilled'&&ls.value[0])o.longPct=num(ls.value[0].longAccount);
  if(bk.status==='fulfilled')o.book=depth(usd(bk.value.bids,1),usd(bk.value.asks,1));
  return o}
async function snap(){const t=Date.now(),day=new Date(t).toISOString().slice(0,10),lines=[];
  for(const c of COINS){const row={t,coin:c},jobs=[['by',bybit],['ok',okx],['hl',hl]];if(!bnDead)jobs.push(['bn',bn]);
    const rs=await Promise.allSettled(jobs.map(j=>j[1](c)));rs.forEach((r,i)=>{if(r.status==='fulfilled'&&r.value&&Object.keys(r.value).length)row[jobs[i][0]]=r.value;else if(r.status==='rejected')row[jobs[i][0]+'_err']=String(r.reason.message||r.reason).slice(0,60)});lines.push(JSON.stringify(row))}
  fs.appendFileSync(path.join(OUT,day+'.jsonl'),lines.join('\n')+'\n');fs.writeFileSync(SF,JSON.stringify(ST));return lines.length}
(async()=>{if(ONCE){const n=await snap();console.log('saved',n,'rows');return}
  console.log('collecting every',INTERVAL,'s into',OUT,'(Ctrl+C to stop)');
  for(;;){const t0=Date.now();try{const n=await snap();console.log(new Date().toISOString(),'saved',n)}catch(e){console.log('error',e.message)}await sleep(Math.max(1000,INTERVAL*1000-(Date.now()-t0)))}})();
