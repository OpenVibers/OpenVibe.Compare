'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {build,createData,ENDPOINTS}=require('../server/data');
const {createAi}=require('../server/ai-data');
const {rank}=require('../public/rank');
const at='2026-11-10T00:00:00.000Z';
const agentCheck=(present,url)=>({present,checked_at:at,url});
const fixture={market:{offers:[1,2,3].map(n=>({model:`maker/m${n}`,provider_model:`m${n}`,name:`Model ${n}`,kind:'chat',price:{in:n,out:n*2,currency:'USD',per:'1M tokens'},price_source:'https://example.com/prices',price_checked_at:at}))},harnesses:{harnesses:[{id:'codex',name:'Codex',provider:'openai'}]},runs:{runs:[]},plans:{plans:[]},quality:{board:{rows:[]}},
 directorySites:{count:2,entries:[
  {kind:'sites',slug:'good',name:'Good site',website:'https://good.example/',agent:{mcp:agentCheck(true,'https://good.example/.well-known/mcp.json'),llms:agentCheck(true,'https://good.example/llms.txt'),twin:agentCheck(false,'https://good.example/')}},
  {kind:'sites',slug:'unknown',name:'Unknown site',website:'https://unknown.example/',agent:{mcp:agentCheck(null,'https://unknown.example/.well-known/mcp.json'),llms:agentCheck(null,'https://unknown.example/llms.txt'),twin:agentCheck(null,'https://unknown.example/')}},
  {kind:'sites',slug:'partial',name:'Partial evidence',website:'https://partial.example/',agent:{mcp:agentCheck(true,'https://partial.example/.well-known/mcp.json'),llms:agentCheck(true,'https://partial.example/llms.txt'),twin:agentCheck(null,'https://partial.example/')}},
  {kind:'sites',slug:'unsafe',name:'<script>alert(1)</script> [click](https://evil.test) **bold**',website:'https://unsafe.example/',agent:{mcp:agentCheck(true,'https://unsafe.example/.well-known/mcp.json'),llms:agentCheck(true,'https://unsafe.example/llms.txt'),twin:agentCheck(false,'https://unsafe.example/')}}
 ]},
 directoryTools:{count:1,entries:[{kind:'tools',slug:'yaml',name:'YAML',website:'https://good.example/tool/yaml',group:'dev',agent:{mcp:agentCheck(true,'https://good.example/.well-known/mcp.json'),llms:agentCheck(true,'https://good.example/llms.txt'),twin:agentCheck(true,'https://good.example/tool/yaml')}}]}};
const data=build(fixture,at);
test('every measurement is finite, dated, sourced and references a known thing and criterion',()=>{
 for(const c of data)for(const r of c.results){assert(Number.isFinite(r.value));assert(Number.isFinite(Date.parse(r.as_of)));assert.match(r.source.url,/^https:/);assert(r.source.label);assert(c.things.some(t=>t.id===r.thing));assert(c.criteria.some(k=>k.id===r.criterion));}
 assert.equal(data[0].things[0].url,'https://example.com/prices');assert.equal(data[1].things[0].url,'https://openvibe.codes/harnesses#codex');
 const bad=structuredClone(fixture);bad.market.offers[0].price_checked_at=null;bad.market.offers[1].price.out=null;assert.equal(build(bad,at)[0].things.length,1);
});
test('rank handles direction, equal values, missing evidence, zero and invalid weights',()=>{
 const c=structuredClone(data[0]);assert.deepEqual(rank(c).map(r=>r.score),[100,50,0]);
 assert(rank(c,{input:0,output:0,quality:0,speed:0}).every(r=>r.score===null));
 c.criteria[0].better='higher';assert.equal(rank(c,{input:100,output:0})[0].thing.id,'maker/m3');
 c.results=c.results.filter(r=>!(r.thing==='maker/m1'&&r.criterion==='output'));assert.equal(rank(c).at(-1).score,null);
 const equal=structuredClone(data[0]);equal.results.forEach(r=>r.value=7);assert(rank(equal).every(r=>r.score===50));
 assert(rank(data[0],{input:'NaN',output:-1}).every(r=>r.score!==null));
});
test('cache coalesces requests, lasts ten minutes, and expires without fabricating unavailable data',async()=>{
 let calls=0,now=0;const get=createData({now:()=>now,fetchImpl:async url=>{calls++;return {ok:true,json:async()=>fixture[Object.entries(ENDPOINTS).find(([,v])=>v===url)[0]]};}});
 await Promise.all([get(),get()]);assert.equal(calls,Object.keys(ENDPOINTS).length);now=599999;await get();assert.equal(calls,Object.keys(ENDPOINTS).length);now=600001;await get();assert.equal(calls,2*Object.keys(ENDPOINTS).length);
 const fail=createData({fetchImpl:async()=>{throw Error('offline');}});assert((await fail()).every(c=>c.results.length===0&&c.availability.length));
});
test('API, phone/table markup, URL weights, Markdown, Dataset, discovery and CORS',async()=>{
 const {createApp}=require('../server/app');const ai=await makeAi();const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  let r=await fetch(base+'/api/v1/comparisons',{headers:{Origin:'https://openvibe.network'}});assert.equal(r.status,200);assert.equal(r.headers.get('access-control-allow-origin'),'https://openvibe.network');assert.equal((await r.json()).comparisons.length,4);
  r=await fetch(base+'/api/v1/comparisons',{headers:{Origin:'https://openvibe.network.evil.com'}});assert.equal(r.headers.get('access-control-allow-origin'),null);
  const html=require('../server/views').comparison(data[0],{input:0});assert.match(html,/phone-cards/);assert.match(html,/desktop-table/);assert.match(html,/<table/);assert.match(html,/value="0" data-weight="input"/);assert.match(html,/2026-11-10/);assert.match(html,/https:\/\/example.com\/prices/);
  const page=await (await fetch(base+'/comparisons/openvibe-plans')).text();assert.match(page,/Dataset/);assert.match(page,/dateModified/);
  const md=await (await fetch(base+'/comparisons/openvibe-plans',{headers:{Accept:'text/markdown'}})).text();assert.match(md,/# OpenVibe plans/);
  for(const url of ['/','/things/codex','/llms.txt','/sitemap.xml','/robots.txt','/api/v1/comparisons/ai-models'])assert.equal((await fetch(base+url)).status,200,url);
  // The home (the 11-14 redesign): one card per comparison with its real number, the AI card from /ai's own data, a
  // picker that opens the leaderboard filtered, no picks ranked from the empty ai-models comparison, no blank icon.
  const home=await (await fetch(base+'/')).text();
  { const ld=[...home.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].map(m=>JSON.parse(m[1])); const types=ld.flatMap(x=>[].concat(x['@type'])); assert(types.includes('WebSite'),'home WebSite JSON-LD'); assert(types.includes('Organization'),'home Organization JSON-LD'); assert(types.includes('ItemList'),'home ItemList JSON-LD'); }
  assert.match(home,/<a class="cmp-card" href="\/ai">/);assert.match(home,/<b>AI models<\/b>/);
  assert.match(home,/<small>\d+ models? from \d+ makers?/,'the AI card counts /ai\'s own models');
  for(const href of ['/compute','/comparisons/coding-agents','/comparisons/openvibe-plans','/arena','/ai/detect'])assert.ok(home.includes(`<a class="cmp-card" href="${href}">`),href);
  assert.match(home,/<form class="cmp-pick" method="get" action="\/ai\/leaderboard">/);for(const n of ['kind','price','sort'])assert.match(home,new RegExp(`name="${n}"`),n);
  assert.ok(!/No measured picks|For my use|How picks are ranked/.test(home),'the old picks block is gone');
  assert.ok(!/<span class="cmp-card-ic" aria-hidden="true"><\/span>/.test(home),'every card glyph draws');
  const none=await (await fetch(base+'/?q=zz-nothing-zz')).text();assert.match(none,/Nothing on Compare matches/);
  const alpha=await (await fetch(base+'/?q=alpha')).text();assert.match(alpha,/href="\/ai\/models\/[^"]*alpha"/,'a model search links the model');
  const thing=await (await fetch(base+'/things/codex')).text();assert.match(thing,/Codex/);assert.match(thing,/openvibe.codes/);
  // The method folds under a labelled summary, never a screen of text after each value (UI note #1386).
  assert.match(thing,/<details class="method-fold"><summary>How the score is worked out<\/summary><p>Weights use min/);
  assert.doesNotMatch(thing,/<\/dl><p>Weights use min/);
  assert.equal((await fetch(base+'/api/v1/comparisons/nope')).status,404);
 }finally{await new Promise(r=>server.close(r));}
});
test('upstream adapters preserve cohorts, observation dates and unknown quality',()=>{
 const f=structuredClone(fixture);f.quality.board.rows=[{model:'maker/m1',games:10,elo:null,median_ms:12}];
 f.runs.runs=[{id:'run-a',benchmark:'patch@1',harness:{id:'codex',version:'1.2'},model:'model-a',score:70,created_at:at,provenance:'verified'},{id:'run-b',benchmark:'patch@1',harness:{id:'codex',version:'1.2'},model:'model-a',score:90,created_at:at,provenance:'submitted'}];
 f.plans.plans=[{id:'vibes-100',name:'100 Vibes',kind:'package',vibes:100,price_cents:150,as_of:at,url:'https://openvibe.network/vibes'},{id:'membership',name:'Membership',kind:'membership',price_cents:499,period_days:30,as_of:at,url:'https://openvibe.vip'}];
 const [models,agents,plans]=build(f,at);assert(!models.results.some(r=>r.criterion==='quality'));assert.equal(models.results.find(r=>r.criterion==='speed').value,12);assert.equal(agents.results.length,1);assert.equal(agents.results[0].value,70);assert.equal(agents.results[0].as_of,at);assert.match(agents.results[0].source.label,/1.2/);assert.equal(plans.results.find(r=>r.criterion==='package-price').value,1.5);assert.equal(plans.results.find(r=>r.criterion==='membership-price').value,4.99);
});

const BMK='bmk_'+'0'.repeat(26);
const aiAt='2026-11-13T00:00:00.000Z';
const aiCatalogue={generated_at:aiAt,models:[
 {slug:'maker/alpha',canonical:'maker/alpha',name:'alpha',kind:'chat',maker:'Maker',open_weights:false,offers:[{provider:'maker',provider_name:'Maker',model:'alpha',kind:'chat',price:{in:1,out:2,currency:'USD',per:'1M tokens'},price_source:'https://example.com/alpha',price_checked_at:aiAt,requests_7d:30,speed:{p50_ms:500,p95_ms:900},uptime:0.99,error_rate:0.01,routed:true}]},
 {slug:'maker/beta',canonical:'maker/beta',name:'beta',kind:'chat',maker:'Maker',open_weights:true,offers:[]}
]};
const aiMarket={generated_at:aiAt,next_cursor:null,offers:[{model:'alpha',provider_model:'alpha',name:'Alpha',kind:'chat',maker:'Maker',price:{in:1,out:2,currency:'USD',per:'1M tokens'},price_source:'https://example.com/alpha',price_checked_at:aiAt,routed:true,requests_7d:30,speed:{p50_ms:500,p95_ms:900},uptime:0.99,error_rate:0.01}]};
const aiPerf={range:{from:'2026-10-15',to:'2026-11-13'},rows:[{key:'maker/alpha',calls:30,success_rate:0.98,ttft_ms:{p50:240},tps:{p50:45.2}}]};
const aiKind={id:'chat.arena',room:'exchange',judge:'human_pairwise',name:'Exchange arena'};
const aiBoardRow={subject:'maker/alpha',elo:1100,ci_lower:1050,ci_upper:1150,games:30,win_rate:0.6,median_cost_usd:0.02,median_ms:1200,score:80};
function aiResponse(body){return {ok:true,status:200,headers:{get:()=> 'application/json'},text:async()=>JSON.stringify(body),json:async()=>body};}
function aiStubFetch({benchDown=false,perfDown=false,marketDown=false}={}) {
 return async (url)=>{
  const p=new URL(url).pathname;
  if(benchDown)throw Error('offline');
  if(p==='/api/v1/exchange/catalog'){const w=new URL(url).searchParams.get('window');
   // 2026-11-16 (AI #627): another window answers with its own figures and names itself.
   if(w)return aiResponse({...aiCatalogue,window:w,models:aiCatalogue.models.map(m=>({...m,offers:m.offers.map(o=>({...o,requests_7d:undefined,requests:120,uptime:0.75,error_rate:0.25}))}))});
   return aiResponse(aiCatalogue);}
  if(p==='/api/v1/exchange/market'){if(marketDown)throw Error('offline');return aiResponse(aiMarket);}
  if(p==='/api/v1/ai/performance'){if(perfDown)throw Error('offline');return aiResponse(aiPerf);}
  if(p==='/api/v1/kinds')return aiResponse({count:1,kinds:[aiKind]});
  if(p.startsWith('/api/v1/ratings/'))return aiResponse({board:{kind_id:'chat.arena',rows:[aiBoardRow]}});
  if(p.startsWith('/api/v1/boards/'))return aiResponse({board:{kind_id:'chat.arena',type:'pareto',rows:[{subject:'maker/alpha',quality:0.8,median_ms:1200}]}});
  if(p==='/api/v1/benchmarks')return aiResponse({benchmarks:[{id:BMK,title:'Bench A',kind:'chat.arena',runs:1,last_run:aiAt}]});
  if(p==='/api/v1/benchmarks/'+BMK)return aiResponse({benchmark:{id:BMK,title:'Bench A',kind:'chat.arena'},version:{version:'1'},definition:{tasks:[{id:'t1'}]}});
  if(p==='/api/v1/rankings')return aiResponse({rankings:{entries:[{model:'maker/alpha',score:80,cost_usd:0.02,ms:1200,runs:1,last_run:aiAt}]}});
  if(p==='/api/v1/runs')return aiResponse({runs:[{id:'run-1',benchmark_id:BMK,model:'maker/alpha',score:80,cost_usd:0.02,ms:1200,created_at:aiAt,provenance:'verified'}]});
  if(p==='/api/v1/overview')return aiResponse({benchmarks:1,tasks:1,runs:1,models:1,last_run:aiAt,list:[{id:BMK,title:'Bench A',kind:'chat.arena',runs:1,last_run:aiAt}]});
  if(p.endsWith('/summary'))return aiResponse({model:'maker/alpha',runs:1,benchmarks:[{benchmark_id:BMK,title:'Bench A',kind:'chat.arena',score:80,runs:1,last_run:aiAt}],recent_runs:[],tasks:[]});
  return aiResponse(null);
 };
}
async function makeAi(opts){return createAi({fetchImpl:aiStubFetch(opts),log:{warn(){}}});}

const measuredFeed={group:'model',range:{from:'2026-10-15',to:'2026-11-13'},rows:[
 {group:'model',key:'m1',calls:30,success_rate:0.981,ttft_ms:{p50:240,p90:500,p95:800,n:30},tps:{p50:45.2,p90:70,p95:90,n:30}},
 {group:'model',key:'m2',calls:19,success_rate:0.5,ttft_ms:{p50:100,p90:200,p95:300,n:19},tps:{p50:10,p90:20,p95:30,n:19}}
]};
test('measured AI columns come from Report public model rows with Shared words and a dash when absent',()=>{
 const f=structuredClone(fixture);f.perf=measuredFeed;
 const [models]=build(f,at);
 const get=(id,k)=>models.results.find(r=>r.thing===id&&r.criterion===k);
 assert.equal(get('maker/m1','ttft').value,240);assert.equal(get('maker/m1','tps').value,45.2);assert.equal(get('maker/m1','success').value,0.981);
 assert.equal(get('maker/m1','ttft').source.url,ENDPOINTS.perf);assert.equal(get('maker/m1','ttft').as_of,'2026-11-13T00:00:00.000Z');assert.match(get('maker/m1','ttft').source.label,/30 calls in 30 days/);
 assert.equal(get('maker/m2','ttft'),undefined,'19 calls is under the public floor');
 assert.equal(models.results.filter(r=>r.criterion==='ttft').length,1);
 assert.deepEqual(models.criteria.slice(0,5).map(c=>c.id),['input','output','ttft','tps','success']);
 assert.deepEqual(models.criteria.slice(2,5).map(c=>c.format),['ms','tps','rate']);
 const html=require('../server/views').comparison(models);
 assert.match(html,/240 ms/);assert.match(html,/45\.2 tok\/s/);assert.match(html,/98\.1%/);
 assert.match(html,/<td data-criterion="ttft"><span class="ovm-unknown">—<\/span><\/td>/);assert.match(html,/data-sort="ttft"/);
 assert.match(html,/Measured on OpenVibe\.AI's real traffic; a model shows after 20 calls in 30 days/);
 assert.match(html,/https:\/\/openvibe\.report\/developers/);
 const md=require('../server/views').markdown(models);
 assert.match(md,/- Time to first token p50: 240 ms — 2026-11-13/);assert.match(md,/- Time to first token p50: —/);
});
test('agent-ready comparison uses dated Directory checks, shows yes/no and leaves unknown checks unranked',async()=>{
 const [models,agents,plans,ready]=data;
 assert.equal(ready.slug,'agent-ready');assert.equal(ready.criteria.map(c=>c.id).join(','),'mcp,llms,twin');assert.equal(ready.criteria.every(c=>c.unit==='yes/no'),true);
 assert.deepEqual(ready.things.map(t=>t.id),['sites/good','sites/unknown','sites/partial','sites/unsafe','tools/yaml']);
 const result=(id,k)=>ready.results.find(r=>r.thing===id&&r.criterion===k);
 assert.equal(result('sites/good','mcp').value,1);assert.equal(result('sites/good','twin').value,0);assert.equal(result('sites/good','mcp').as_of,at);
 assert.equal(result('sites/good','mcp').source.url,'https://good.example/.well-known/mcp.json');
 assert.equal(result('sites/unknown','mcp'),undefined,'missing/unknown evidence is never stored as zero');
 assert.equal(result('sites/partial','mcp'),undefined,'one missing check leaves the whole thing without results');
 assert.equal(result('sites/partial','llms'),undefined);assert.equal(result('sites/partial','twin'),undefined);
 assert.equal(result('tools/yaml','twin').value,1);
 const ranked=rank(ready);const scoreOf=id=>ranked.find(r=>r.thing.id===id).score;
 assert.equal(scoreOf('sites/unknown'),null);assert.equal(scoreOf('sites/partial'),null);assert.notEqual(scoreOf('sites/good'),null);
 assert.equal(rank(ready,{mcp:1,llms:1,twin:0}).find(r=>r.thing.id==='sites/partial').score,null,'a missing check stays unranked even when other weights are zero');
 const views=require('../server/views');
 const html=views.comparison(ready);assert.match(html,/>Yes</);assert.match(html,/>No</);assert.match(html,/href="\/things\/tools%2Fyaml"/);assert.match(html,/href="https:\/\/good\.example\/\.well-known\/mcp\.json"/);
 assert.ok(!html.includes('<script>alert(1)</script>'),'feed text is escaped in HTML');assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
 const md=views.markdown(ready);assert.match(md,/- MCP discovery: yes — 2026-11-10/);assert.match(md,/- Markdown twin: no — 2026-11-10/);
 assert.ok(!md.includes('<script>'),'feed text is escaped in Markdown');assert.match(md,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
 assert.ok(md.includes('\\[click\\](https://evil.test) \\*\\*bold\\*\\*'),'Markdown syntax in feed text is escaped');
 const paren=views.markdown({...ready,things:ready.things.filter(t=>t.id==='sites/unsafe'),results:[{thing:'sites/unsafe',criterion:'mcp',value:1,as_of:at,source:{label:'Source (A)',url:'https://example.com/a(b)/c?x=1'}}]});
 const link=/\[Source \(A\)\]\(([^)\s]+)\)/.exec(paren);
 assert.ok(link,'link present');
 assert.equal(link[1],'https://example.com/a%28b%29/c?x=1','parentheses are percent-encoded in Markdown link destinations');
 assert.equal(decodeURIComponent(link[1]),'https://example.com/a(b)/c?x=1','parsed destination equals the original URL');
 assert.ok(!md.includes('[click](https://evil.test)')&&!md.includes('**bold**'),'no active Markdown link or emphasis from feed text');
 const thing=views.markdown({...ready,things:ready.things.filter(t=>t.id==='sites/unsafe')});assert.ok(!thing.includes('<script>'));
 const f=structuredClone(fixture);f.directorySites=null;const without=build(f,at)[3];assert.equal(without.results.length,3);assert.ok(without.availability.some(x=>x.includes('directorySites')));
});

test('healthy Directory feed without observations says evidence unavailable; partial feeds are labelled',async()=>{
 const emptyEvidence=build({directorySites:{count:1,entries:[{kind:'sites',slug:'noev',name:'No evidence',website:'https://noev.example/'}]},directoryTools:{count:0,entries:[]}},at)[3];
 assert.equal(emptyEvidence.results.length,0);
 assert.ok(emptyEvidence.availability.some(x=>/without agent check evidence yet|evidence unavailable/i.test(x)),'no observations is reported as evidence unavailable');
 assert.equal(emptyEvidence.updated_at,'1970-01-01T00:00:00.000Z','no-evidence comparison is not dated by the refresh clock');
 const capped=build({directorySites:{count:1001,entries:[],partial:true,reason:'capped'},directoryTools:{count:0,entries:[]}},at)[3];
 assert.ok(capped.availability.some(x=>/directorySites is partial \(capped\)/));
 const malformed=build({directorySites:{count:0,entries:[],partial:true,reason:'malformed'},directoryTools:{count:0,entries:[],partial:true,reason:'deadline'}},at)[3];
 assert.ok(malformed.availability.some(x=>/directorySites is partial \(malformed\)/));
 assert.ok(malformed.availability.some(x=>/directoryTools is partial \(deadline\)/));
});

test('Directory feeds follow every page of a kind before building the comparison',async()=>{
 let now=0;const asked=[];
 const fetchImpl=async url=>{
  asked.push(url);
  if(url===ENDPOINTS.directorySites) return {ok:true,json:async()=>({count:51,entries:[{kind:'sites',slug:'one',name:'One',website:'https://one.example/',agent:{mcp:agentCheck(true,'https://one.example/.well-known/mcp.json'),llms:agentCheck(true,'https://one.example/llms.txt'),twin:agentCheck(true,'https://one.example/')}}]})};
  if(url.includes('kind=sites&page=2')) return {ok:true,json:async()=>({count:51,entries:[{kind:'sites',slug:'two',name:'Two',website:'https://two.example/',agent:{mcp:agentCheck(false,'https://two.example/.well-known/mcp.json'),llms:agentCheck(false,'https://two.example/llms.txt'),twin:agentCheck(false,'https://two.example/')}}]})};
  if(url===ENDPOINTS.directoryTools) return {ok:true,json:async()=>({count:0,entries:[]})};
  return {ok:true,json:async()=>({})};
 };
 const cs=await createData({now:()=>now,fetchImpl})();
 assert(asked.includes(ENDPOINTS.directorySites.replace('page=1','page=2')),'page 2 was read');
 const ready=cs.find(c=>c.slug==='agent-ready');assert.deepEqual(ready.things.map(t=>t.id),['sites/one','sites/two']);assert.equal(ready.results.length,6);
 assert.ok(ready.availability.some(x=>/directorySites is partial \(incomplete\)/),'count larger than returned entries is labelled partial');
});

test('malformed later Directory page keeps the first page and labels the feed partial',async()=>{
 const fetchImpl=async url=>{
  if(url===ENDPOINTS.directorySites) return {ok:true,json:async()=>({count:51,entries:[{kind:'sites',slug:'one',name:'One',website:'https://one.example/',agent:{mcp:agentCheck(true,'https://one.example/.well-known/mcp.json'),llms:agentCheck(true,'https://one.example/llms.txt'),twin:agentCheck(true,'https://one.example/')}}]})};
  if(url.includes('kind=sites&page=2')) return {ok:true,json:async()=>({entries:'not an array'})};
  if(url===ENDPOINTS.directoryTools) return {ok:true,json:async()=>({count:0,entries:[]})};
  return {ok:true,json:async()=>({})};
 };
 const cs=await createData({now:()=>0,fetchImpl})();
 const ready=cs.find(c=>c.slug==='agent-ready');
 assert.deepEqual(ready.things.map(t=>t.id),['sites/one']);
 assert.equal(ready.results.length,3,'first page evidence is kept');
 assert.ok(ready.availability.some(x=>/directorySites is partial \(malformed\)/),'malformed page is labelled partial');
 const missingCount=await createData({now:()=>0,fetchImpl:async url=>{
   if(url===ENDPOINTS.directorySites) return {ok:true,json:async()=>({entries:[{kind:'sites',slug:'one',name:'One',website:'https://one.example/',agent:{mcp:agentCheck(true,'https://one.example/.well-known/mcp.json'),llms:agentCheck(true,'https://one.example/llms.txt'),twin:agentCheck(true,'https://one.example/')}}]})};
   if(url===ENDPOINTS.directoryTools) return {ok:true,json:async()=>({count:0,entries:[]})};
   return {ok:true,json:async()=>({})};
 }})();
 const noCount=missingCount.find(c=>c.slug==='agent-ready');
 assert.ok(noCount.availability.some(x=>/directorySites is partial \(malformed\)/),'missing page count is labelled partial');
});

test('each /ai page answers 200 from stubbed sources, measured columns sit beside prices',async()=>{
 const {createApp}=require('../server/app');const ai=await makeAi();const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const paths=['/ai','/ai/leaderboard','/ai/providers','/ai/models/maker%2Falpha','/ai/compare','/ai/compare/maker%2Falpha-vs-maker%2Fbeta','/ai/method','/ai/feed.xml','/ai/chat.arena',`/ai/${BMK}`];
  for(const path of paths)assert.equal((await fetch(base+path)).status,200,path);
  const board=await (await fetch(base+'/ai/leaderboard')).text();assert.match(board,/First token p50/);assert.match(board,/Tokens\/s p50/);assert.match(board,/Success/);assert.match(board,/240 ms/);assert.match(board,/45\.2 tok\/s/);assert.match(board,/98\.0%/);assert.match(board,/Price/);assert.match(board,/ovk-table--stack/);
  const model=await (await fetch(base+'/ai/models/maker%2Falpha')).text();assert.match(model,/first token p50/);assert.match(model,/tokens\/s p50/);assert.match(model,/success/);assert.match(model,/240 ms/);assert.match(model,/45\.2 tok\/s/);assert.match(model,/98\.0%/);assert.match(model,/canonical" href="https:\/\/openvibe.compare\/ai\/models\/maker%2Falpha/);
  const feed=await (await fetch(base+'/ai/feed.xml')).text();assert.match(feed,/https:\/\/openvibe.compare\/ai\//);assert.doesNotMatch(feed,/openvibe\.report\/ai/);
  assert.equal((await fetch(base+'/ai/nope')).status,404);
 }finally{await new Promise(r=>server.close(r));}
});
test('providers and a model over a window: 24 h first, the week by default, each column labelled (?window=)',async()=>{
 // The owner, 11-16: "maybe 30 days, 7 days … all time … be transparent".
 const {createApp}=require('../server/app');const ai=await makeAi();const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const week=await (await fetch(base+'/ai/providers')).text();
  assert.match(week,/aria-label="Measured over"/);
  assert.ok(week.indexOf('24 hours')<week.indexOf('7 days')&&week.indexOf('7 days')<week.indexOf('30 days'),'24 h first');
  assert.match(week,/href="\/ai\/providers" aria-current="page"/,'the week is the plain address and open by default');
  assert.match(week,/Uptime 7 d/);assert.match(week,/99\.0%/);
  const month=await (await fetch(base+'/ai/providers?window=30d')).text();
  assert.match(month,/href="\/ai\/providers\?window=30d" aria-current="page"/);
  assert.match(month,/Uptime 30 d/);assert.match(month,/Errors 30 d/);assert.match(month,/Requests 30 d/);
  assert.match(month,/75\.0%/);assert.match(month,/>120</,'the window\'s uptime and requests');
  const model=await (await fetch(base+'/ai/models/maker%2Falpha?window=all')).text();
  assert.match(model,/Uptime all time/);assert.match(model,/75\.0%/);
  assert.match(model,/href="\/ai\/models\/maker%2Falpha\?window=all" aria-current="page"/);
  const odd=await (await fetch(base+'/ai/providers?window=1y')).text();assert.match(odd,/Uptime 7 d/,'an unknown window is the week');
 }finally{await new Promise(r=>server.close(r));}
});
test('a source down still answers 200 with words; the pair and old AI URLs 301',async()=>{
 const {createApp}=require('../server/app');const ai=await makeAi({benchDown:true,perfDown:true,marketDown:true});const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const hub=await fetch(base+'/ai');assert.equal(hub.status,200);const hubHtml=await hub.text();assert.match(hubHtml,/OpenVibe.Bench is unavailable/);assert.match(hubHtml,/measured AI performance is unavailable/);
  const board=await fetch(base+'/ai/chat.arena');assert.equal(board.status,200);assert.match(await board.text(),/Bench is unavailable/);
  const model=await fetch(base+'/ai/models/maker%2Falpha');assert.equal(model.status,200);assert.match(await model.text(),/measured AI performance is unavailable/);
  const feed=await fetch(base+'/ai/feed.xml');assert.equal(feed.status,200);
  let r=await fetch(base+'/ai/compare/maker%2Fbeta-vs-maker%2Falpha',{redirect:'manual'});assert.equal(r.status,301);assert.equal(r.headers.get('location'),'/ai/compare/maker%2Falpha-vs-maker%2Fbeta');
  r=await fetch(base+'/ai/compare?a=maker%2Fbeta&b=maker%2Falpha',{redirect:'manual'});assert.equal(r.status,301);assert.equal(r.headers.get('location'),'/ai/compare/maker%2Falpha-vs-maker%2Fbeta');
  r=await fetch(base+'/comparisons/ai-models',{redirect:'manual'});assert.equal(r.status,301);assert.equal(r.headers.get('location'),'/ai');
  r=await fetch(base+'/things/maker%2Fm1',{redirect:'manual'});assert.equal(r.status,301);assert.equal(r.headers.get('location'),'/ai/models/maker%2Fm1');
 }finally{await new Promise(r=>server.close(r));}
});
test('the sitemap, robots and llms.txt name the Compare AI pages',async()=>{
 const {createApp}=require('../server/app');const ai=await makeAi();const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const sitemap=await (await fetch(base+'/sitemap.xml')).text();for(const path of ['/ai','/ai/leaderboard','/ai/providers','/ai/method','/ai/detect','/ai/models/maker%2Falpha','/ai/chat.arena'])assert(sitemap.includes(`https://openvibe.compare${path}`),path);assert.doesNotMatch(sitemap,/openvibe\.compare\/arena</,'the arena is noindex: never in the sitemap');assert.doesNotMatch(sitemap,/\/comparisons\/ai-models/);assert.doesNotMatch(sitemap,/\/things\/maker%2Fm1/);
  const robots=await (await fetch(base+'/robots.txt')).text();assert.match(robots,/Allow: \/ai/);assert.match(robots,/https:\/\/openvibe\.compare\/sitemap\.xml/);
  const llms=await (await fetch(base+'/llms.txt')).text();assert.match(llms,/https:\/\/openvibe\.compare\/ai/);assert.match(llms,/https:\/\/openvibe\.compare\/ai\/leaderboard/);assert.match(llms,/https:\/\/openvibe\.compare\/ai\/models\/maker%2Falpha/);
  // llms-full.txt (11-28: a 301 to itself): the pages llms.txt lists, as words.
  const full=await fetch(base+'/llms-full.txt',{redirect:'manual'});assert.equal(full.status,200);const text=await full.text();
  assert.ok(text.startsWith('# OpenVibe.Compare'));for(const path of ['/compute','/ai','/ai/leaderboard','/ai/providers'])assert.ok(text.includes(`https://openvibe.compare${path}\n`),path);
  assert.ok(!/<(?:script|style|section|div)\b/i.test(text),'words, not markup');
 }finally{await new Promise(r=>server.close(r));}
});

test('the public AI pages link to Bench\'s owner page, so a person finds their own evaluations (A16)',async()=>{
 const {createApp}=require('../server/app');const ai=await makeAi();const server=createApp({getData:async()=>data,getCompute:async()=>({offers:[],cheapest:{},expired_count:0}),ways:{board:async()=>({})},ai}).listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const base=`http://127.0.0.1:${server.address().port}`;
 try {
  const paths=['/ai','/ai/leaderboard','/ai/models/maker%2Falpha','/ai/compare/maker%2Falpha-vs-maker%2Fbeta','/ai/chat.arena',`/ai/${BMK}`];
  for(const path of paths){
   const html=await (await fetch(base+path)).text();
   assert.match(html,/href="https:\/\/bench\.openvibe\.services\/benchmarks\/mine"/,path+' links to the owner page');
   assert.match(html,/Your own benchmarks and runs/,path+' says what the link is');
  }
 }finally{await new Promise(r=>server.close(r));}
});

test('past ten minutes the last good build answers at once while the feeds refresh behind it',async()=>{
 let now=0,hang=false,calls=0;const n=Object.keys(ENDPOINTS).length;
 const get=createData({now:()=>now,fetchImpl:async url=>{calls++;if(hang) return new Promise(()=>{});return {ok:true,json:async()=>fixture[Object.entries(ENDPOINTS).find(([,v])=>v===url)[0]]};}});
 const first=await get();now=600001;hang=true;
 const t0=Date.now();const again=await get();assert.equal(again,first);assert.ok(Date.now()-t0<50);assert.equal(calls,2*n);
 assert.equal(await get(),first);assert.equal(calls,2*n,'one refresh at a time');
});

test('a Bench read past its minute serves the last answer at once and refreshes once behind it',async()=>{
 const {createBenchClient}=require('../server/ai-bench');
 let now=0,calls=0,hang=false;
 const fetchImpl=async()=>{calls++;if(hang) return new Promise(()=>{});return {ok:true,status:200,headers:{get:()=>'application/json'},json:async()=>({kinds:[{id:'codes.patch'}]}),text:async()=>JSON.stringify({kinds:[{id:'codes.patch'}]})};};
 const bench=createBenchClient({fetchImpl,now:()=>now,log:{warn(){},info(){}}});
 const a=await bench.kinds();assert.ok(a&&a.data);assert.equal(a.stale,false);assert.equal(calls,1);
 now=61_000;hang=true;
 const t0=Date.now();const b=await bench.kinds();assert.ok(Date.now()-t0<50);assert.deepEqual(b.data,a.data);assert.equal(b.stale,false);
 await bench.kinds();assert.equal(calls,2,'one refresh per key at a time');
 now=200_000;assert.equal((await bench.kinds()).stale,false,'a refresh under way is not an outage (/ai\'s comparison rebuilds every two minutes)');
 now=400_000;const c=await bench.kinds();assert.equal(c.stale,true,'a refresh that never answers reads as stale after five minutes');
});

test('a kind with no public rating is an empty board, never "Bench is unavailable"',async()=>{
 const {createBenchClient}=require('../server/ai-bench');
 let now=0,down=false;
 const problem=(status,code)=>({ok:false,status,headers:{get:()=>'application/problem+json'},json:async()=>({status,code,detail:'No public rating for this kind.'}),text:async()=>JSON.stringify({status,code,detail:'No public rating for this kind.'})});
 const fetchImpl=async()=>down?problem(503,'bench.unavailable'):problem(404,'bench.kind_not_found');
 const bench=createBenchClient({fetchImpl,now:()=>now,log:{warn(){},info(){}}});
 const a=await bench.board('chat.willing','elo');
 assert.ok(a&&a.data,'an answer, not a failure');assert.deepEqual(a.data.board.rows,[]);assert.equal(a.data.no_public_rating,true);assert.equal(a.stale,false);
 now=300_000;await bench.board('chat.willing','elo');for(let i=0;i<5;i++)await new Promise((r)=>setImmediate(r));const b=await bench.board('chat.willing','elo');
 assert.equal(b.stale,false,'still fresh minutes later: nothing failed');
 down=true;now=900_000;await bench.board('chat.willing','elo');await new Promise((r)=>setImmediate(r));const c=await bench.board('chat.willing','elo');
 assert.equal(c.stale,true,'a real outage still reads as stale');
});

test('the leaderboard is pages of 100 and the providers page names the rest (11-14: the whole market made 34 MB)',()=>{
 const views=require('../server/ai-views');
 const rows=Array.from({length:250},(_,i)=>({id:`model-${i}`,maker:'Maker',model_kind:'chat',rating:{value:null},task_ratings:[],provider_offers:[{provider:'p',provider_name:'P',model:`model-${i}`,price:{in:1,out:2,currency:'USD'}}]}));
 const has=(html,i)=>new RegExp(`/ai/models/model-${i}"`).test(html);
 const one=views.leaderboard({rows,filters:{sort:'price',maker:'Maker'}});
 assert.ok(has(one,0)&&has(one,99)&&!has(one,100),'page 1: the first hundred');
 assert.match(one,/250 models\./);assert.match(one,/Showing 1–100\./);assert.match(one,/Page 1 of 3/);
 assert.ok(one.includes('href="/ai/leaderboard?sort=price&amp;maker=Maker&amp;page=2" rel="next"'),'Next keeps the filters');
 const two=views.leaderboard({rows,filters:{sort:'price',page:'2'}});
 assert.ok(!has(two,99)&&has(two,100)&&has(two,199)&&!has(two,200),'page 2: the second hundred');
 assert.ok(two.includes('href="/ai/leaderboard?sort=price" rel="prev"'),'Previous to page 1 has no page number');
 const last=views.leaderboard({rows,filters:{page:'99'}});assert.ok(has(last,249)&&!has(last,199),'a page past the end shows the last');
 assert.ok(!/ai-pager/.test(views.leaderboard({rows:rows.slice(0,40),filters:{}})),'one page needs no pager');
 const offers=Array.from({length:450},(_,i)=>({provider:'p',provider_name:'P',model:`model-${i}`,price:{in:1,out:2},requests_7d:i<3?50:0,routed:i<3}));
 const prov=views.providers({providers:offers});
 assert.match(prov,/250 more priced offers/);assert.ok(prov.length<offers.length*1500,'not every offer in one page');
});

test('Compare signs people in through OpenVibe.Network: /auth/login sends the browser to the compare client',async()=>{
 const {createApp}=require('../server/app');
 const app=createApp({getData:async()=>[],getCompute:async()=>({}),ai:{comparison:async()=>({rows:[],tasks:[],updated_at:null})}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 try{
  const base=`http://127.0.0.1:${server.address().port}`;
  const r=await fetch(base+'/auth/login?next=/ai',{redirect:'manual'});
  assert.ok(r.status>=300&&r.status<400,`a redirect, got ${r.status}`);
  const to=new URL(r.headers.get('location'));
  assert.equal(to.origin,'https://openvibe.network');
  assert.equal(to.searchParams.get('client_id'),'compare');
  assert.equal(to.searchParams.get('redirect_uri'),'https://openvibe.compare/auth/callback');
  const me=await fetch(base+'/auth/me');
  assert.ok([200,401].includes(me.status),`signed out, /auth/me answers: ${me.status}`);
 }finally{await new Promise(r=>server.close(r));}
});

test('the Arena lives at /arena: the old address redirects, a signed-out vote goes to sign-in, Exchange links stay here',async()=>{
 const {relink,localPath}=require('../server/arena');
 assert.equal(relink('<a href="/arena/ask">Ask</a><form action="/arena/r1/vote"></form><a href="/rankings/chat">Board</a><a href="/ai/arena/r2">x</a>'),
  '<a href="/arena">Ask</a><form action="/arena/r1/vote"></form><a href="/ai/chat">Board</a><a href="/arena/r2">x</a>');
 assert.equal(localPath('/ai/arena/r9'),'/arena/r9');
 assert.equal(localPath('/arena/r9'),'/arena/r9');
 const {createApp}=require('../server/app');
 const app=createApp({getData:async()=>[],getCompute:async()=>({}),ai:{comparison:async()=>({rows:[],tasks:[],updated_at:null})}});
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
 try{
  const base=`http://127.0.0.1:${server.address().port}`;
  const old=await fetch(base+'/ai/arena',{redirect:'manual'});
  assert.equal(old.status,301);assert.equal(old.headers.get('location'),'/arena');
  const vote=await fetch(base+'/arena/r1/vote',{method:'POST',redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded',origin:'https://openvibe.compare'},body:'winner=a'});
  assert.equal(vote.status,303);assert.equal(vote.headers.get('location'),'/auth/login?next=%2Farena%2Fr1%2Fvote');
 }finally{await new Promise(r=>server.close(r));}
});
