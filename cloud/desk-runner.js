#!/usr/bin/env node
/* Headless run of Dany's Trading Desk v4.2 for the cloud scheduled task.
   It loads the real desk page (same checklist, gates, OTM rule, daily limit logic) in Chromium.
   The page's connector calls are answered from a cache of real responses that the cloud session
   fetched with its own Robinhood / Unusual Whales tools. Calls not in the cache are listed in
   <work>/missing/NN.json; the session fetches each one, saves the raw tool result to
   <work>/resp/NN.json and runs this again. When nothing is missing, <work>/result.json holds the
   alert-log writes (db_write ops for the artifact's "alerts" collection) and the board's verdicts.
   Analysis only: the page never places orders and this runner has no order tools.

   node cloud/desk-runner.js --work DIR --db DBFILE [--syms QQQ,SPY,SPX] [--page trading-desk-v4.2.html]
   DBFILE: the db_list(as_file) output for the alerts collection (one JSON object per line).      */
const fs=require('fs'),path=require('path');
const A={};for(let i=2;i<process.argv.length;i+=2)A[process.argv[i].replace(/^--/,'')]=process.argv[i+1];
const ROOT=path.resolve(__dirname,'..');
const WORK=path.resolve(A.work||'desk-work'),PAGE=path.resolve(ROOT,A.page||'trading-desk-v4.2.html');
const SYMS=(A.syms||'QQQ').split(',').map(s=>s.trim().toUpperCase()).filter(Boolean);
const MISS=path.join(WORK,'missing'),RESP=path.join(WORK,'resp'),CACHE=path.join(WORK,'cache.json');
[WORK,MISS,RESP].forEach(d=>fs.mkdirSync(d,{recursive:true}));

/* calls the desk can run without; answered with an error so they are never fetched */
const SKIP=new Set(['get_watchlists','get_watchlist_items','get_short_screener','get_short_data_by_ticker','get_short_volume_ratio_by_ticker']);
const skipCall=(srv,tool,args)=>SKIP.has(tool)||(tool==='get_flow_alerts'&&args&&args.issue_types);

const canon=v=>Array.isArray(v)?'['+v.map(canon).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}':JSON.stringify(v);
const keyOf=(srv,tool,args)=>srv+'|'+tool+'|'+canon(args||{});

/* PT clock: market days 6:30 AM - 1:00 PM */
const ptNow=()=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:'America/Los_Angeles',weekday:'short',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date()).map(x=>[x.type,x.value]));
  return{ymd:p.year+'-'+p.month+'-'+p.day,min:(+p.hour%24)*60+ +p.minute,wd:p.weekday}};
const now=ptNow();
const out=o=>{fs.writeFileSync(path.join(WORK,'result.json'),JSON.stringify(o,null,1));console.log(JSON.stringify(Object.assign({},o,{writes:(o.writes||[]).length+' op(s)'}),null,1))};
if(!A.force&&(['Sat','Sun'].includes(now.wd)||now.min<390||now.min>=780)){out({done:true,closed:true,pt:now,writes:[],note:'Outside market hours (6:30 AM - 1:00 PM PT, Mon-Fri); nothing to do.'});process.exit(0)}

/* cache: old entries plus any responses saved since the last run */
let cache={};try{cache=JSON.parse(fs.readFileSync(CACHE,'utf8'))}catch(e){}
for(const f of fs.readdirSync(MISS)){const r=path.join(RESP,f);if(!fs.existsSync(r))continue;
  const m=JSON.parse(fs.readFileSync(path.join(MISS,f),'utf8'));let txt=fs.readFileSync(r,'utf8').trim();
  cache[m.key]=txt;fs.unlinkSync(r);fs.unlinkSync(path.join(MISS,f))}
fs.readdirSync(MISS).forEach(f=>fs.unlinkSync(path.join(MISS,f)));
fs.writeFileSync(CACHE,JSON.stringify(cache));

/* alert log rows from db_list */
const DB={};if(A.db&&fs.existsSync(A.db))for(const ln of fs.readFileSync(A.db,'utf8').split('\n')){const s=ln.trim();if(!s)continue;
  try{const o=JSON.parse(s);if(o&&o.id&&o.data)DB[o.id]={data:o.data,version:o.version}}catch(e){}}

(async()=>{
  const {chromium}=require('playwright');
  let html=fs.readFileSync(PAGE,'utf8');const tail='}\n</script>\n</body></html>';const at=html.lastIndexOf(tail);
  if(at<0)throw new Error('desk page layout changed: test hook point not found');
  html=html.slice(0,at)+'window.__ev=s=>eval(s);'+html.slice(at);
  /* cloud run: core tickers only (no watchlist stocks), so each check fetches a few small calls */
  const wl='let WL={id:S.wl.id,name:S.wl.name,syms:S.wl.syms.slice()};';
  if(html.includes(wl))html=html.replace(wl,'let WL={id:S.wl.id,name:S.wl.name,syms:[]};');
  /* contract checks only with today's live price and a checklist at 3/4 or better (the only time the board can call a trade); no swing ideas (they never alert) */
  const oa='function optAuto(){clearTimeout(OPT.tmr);if(!MCP)return;';
  if(html.includes(oa))html=html.replace(oa,'function optAuto(){clearTimeout(OPT.tmr);if(!MCP||!(C(SYM)&&C(SYM).isToday&&Math.max(C(SYM).cs||0,C(SYM).ps||0)>=3))return;');
  const sa='function swAuto(){';if(html.includes(sa))html=html.replace(sa,'function swAuto(){return;');
  const tmp=path.join(path.dirname(PAGE),'.desk-runner-tmp.html');fs.writeFileSync(tmp,html);
  const b=await chromium.launch();const p=await b.newPage({viewport:{width:1280,height:900}});
  const missing=new Map(),writes=new Map(),errs=[];
  p.on('pageerror',e=>errs.push(String(e.message).slice(0,200)));
  await p.exposeFunction('__miss',(srv,tool,args)=>{const k=keyOf(srv,tool,args);if(!missing.has(k))missing.set(k,{server:srv,tool,args,key:k})});
  await p.exposeFunction('__write',(op,id,data)=>{const prev=writes.get(id);writes.set(id,{op:prev&&prev.op==='set'?'set':op,id,data:prev&&op==='update'?Object.assign({},prev.data,data):data})});
  const rows=Object.entries(DB).map(([id,v])=>Object.assign({id},v.data));
  const SID='state-'+now.ymd,st0=DB[SID]&&DB[SID].data||null,peak0=st0&&typeof st0.peak==='number'?st0.peak:null;
  const seenAl=rows.filter(r=>r.con&&!r.blocked).map(r=>r.d+':'+r.con),seenLim=rows.filter(r=>r.con&&r.blocked).map(r=>r.d+':'+r.con+':lim');
  await p.addInitScript(([cache,rows,seenAl,seenLim,skip,pst])=>{
    try{if(pst)localStorage.setItem('tdesk.pstop.v3',JSON.stringify(pst));localStorage.setItem('tdesk.alerted.v3',JSON.stringify(seenAl.slice(-50)));localStorage.setItem('tdesk.limlog.v3',JSON.stringify(seenLim.slice(-50)))}catch(e){}
    const canon=v=>Array.isArray(v)?'['+v.map(canon).join(',')+']':v&&typeof v==='object'?'{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canon(v[k])).join(',')+'}':JSON.stringify(v);
    const SK=new Set(skip),isSkip=(t,a)=>SK.has(t)||(t==='get_flow_alerts'&&a&&a.issue_types);
    const get=(s,t,a)=>{if(isSkip(t,a))return{skip:1};const k=s+'|'+t+'|'+canon(a||{});if(k in cache)return{payload:cache[k]};window.__miss(s,t,a);return null};
    const err=m=>{const e=new Error(m);e.code='server_not_connected';return e};
    const mcp={callTool:async(s,t,a)=>{const r=get(s,t,a);if(!r||r.skip)throw err(r?'skipped in cloud run':'not fetched yet');return{payload:r.payload}},
      watchTool:(s,t,a,cb)=>{setTimeout(()=>{const r=get(s,t,a);if(!r||r.skip)cb({type:'error',error:{code:'server_not_connected',message:r?'skipped':'not fetched yet'}});else cb({type:'data',result:{payload:r.payload}})},30);return()=>{}}};
    const docs=rows.map(r=>{const d=Object.assign({},r);delete d.id;return{id:r.id,d}});
    const snap=()=>({docs:docs.map(x=>({id:x.id,data:()=>Object.assign({},x.d)})).sort((a,b)=>b.data().ts-a.data().ts),metadata:{fromCache:false}});
    const db={collection:()=>({orderBy:()=>({limit:()=>({onSnapshot:f=>{f(snap());return()=>{}}})}),
      doc:id=>({set:async d=>{window.__write('set',id,JSON.parse(JSON.stringify(d)))},update:async d=>{window.__write('update',id,JSON.parse(JSON.stringify(d)))}})})};
    window.claude={use:async n=>n==='mcp'?mcp:n==='db'?db:null};
  },[cache,rows,seenAl,seenLim,[...SKIP],peak0!=null?{d:now.ymd,peak:peak0}:null]);
  await p.goto('file://'+tmp);await p.waitForTimeout(9000);
  const verdicts={};
  for(const s of SYMS){await p.evaluate(s=>window.__ev("setSym('"+s+"')"),s);await p.waitForTimeout(7000);
    await p.evaluate(()=>window.__ev('typeof drawGo==="function"&&drawGo()'));await p.waitForTimeout(1500);
    verdicts[s]=await p.evaluate(()=>({head:(document.getElementById('gohead')||{}).textContent||'',sub:((document.getElementById('gosub')||{}).textContent||'').slice(0,400)}))}
  let evalOut=null;if(A.eval)evalOut=await p.evaluate(s=>{try{return JSON.parse(JSON.stringify(window.__ev(s)))}catch(e){return String(e)}},A.eval);/* debugging only */
  await p.evaluate(()=>window.__ev('alResolve()'));await p.waitForTimeout(4000);
  const pst=await p.evaluate(()=>{try{return JSON.parse(localStorage.getItem('tdesk.pstop.v3')||'null')}catch(e){return null}});
  await b.close();fs.unlinkSync(tmp);
  const miss=[...missing.values()];
  if(miss.length){miss.forEach((m,i)=>fs.writeFileSync(path.join(MISS,String(i+1).padStart(2,'0')+'.json'),JSON.stringify(m)));
    return out({done:false,evalOut,pt:now,missing:miss.map((m,i)=>({n:String(i+1).padStart(2,'0'),server:m.server,tool:m.tool,args:m.args})),verdicts,errors:errs,
      note:'Fetch each missing call with the tool and args shown, save the raw result text to resp/NN.json, then run again.'})}
  const ops=[],fresh=[];
  for(const w of writes.values()){const ex=DB[w.id];const op={op:w.op==='update'?'merge':'set',path:'alerts/'+w.id,data:w.data};if(ex)op.ifVersion=ex.version;ops.push(op);
    if(!ex)fresh.push({id:w.id,con:w.data.con,side:w.data.side,ask:w.data.ask,blocked:w.data.blocked||null,stop:w.data.stop,tgt:w.data.tgt,why:w.data.why})}
  /* today's best realized P&L, so the next cloud check (and the desk when you open it) keeps the profit stop right */
  if(pst&&pst.d===now.ymd&&typeof pst.peak==='number'&&pst.peak>0&&(peak0==null||pst.peak>peak0)){const op={op:'merge',path:'alerts/'+SID,data:{state:true,d:now.ymd,peak:pst.peak,ts:Date.now()}};if(DB[SID])op.ifVersion=DB[SID].version;ops.push(op)}
  out({done:true,pt:now,verdicts,newAlerts:fresh,writes:ops,errors:errs,evalOut})
})().catch(e=>{console.error(e);process.exit(1)});
