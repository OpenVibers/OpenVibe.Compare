'use strict';
const express=require('express');
const seo=require('openvibe-shared/seo');
const path=require('node:path');
const {createData}=require('./data');
const {createCompute,api:computeApi}=require('./compute');
const computeViews=require('./compute-views');
const {createAi}=require('./ai-data');
const {createWays}=require('./ai-ways');
const aiViews=require('./ai-views');
const v=require('./views');
const origins=new Set(require('./origins.json'));
const {createSsoClient}=require('openvibe-sdk/sso');
const PUBLIC_URL=String(process.env.OV_PUBLIC_URL||'https://openvibe.compare').replace(/\/+$/,'');
// Sign-in (plan 16a, 11-13): Compare's own, through OpenVibe.Network (openvibe-sdk/sso, the `compare` client). Votes,
// "for your task" and the Arena move here next; until then a signed-in person is only shown as such.
function defaultSso(){
 return createSsoClient({site:'compare',baseUrl:PUBLIC_URL,clientId:process.env.OV_OAUTH_CLIENT_ID||'compare',clientSecret:process.env.OV_OAUTH_CLIENT_SECRET||'',
   networkUrl:process.env.OV_NETWORK_PUBLIC_URL||'https://openvibe.network',networkInternalUrl:process.env.OV_NETWORK_INTERNAL_URL||undefined,secureCookies:/^https:/.test(PUBLIC_URL)});
}
// bench: Bench's Express app when Compare carries Bench (server/bench-mount.js, plan §X step 2b): it answers every
// path Compare's own routes do not (its API, MCP, battles, imports, renders), before Compare's 404. benchHost: Bench's
// own host (bench.openvibe.services): a request for it is Bench's whole, so its 301s to Compare and its internal routes
// answer as before and Compare's pages never appear under Bench's name. A list names every host of Bench's (its own and
// its render origin, bench-render.openvibe.services, where model outputs are served cookie-less).
function createApp({getData=null,getCompute=createCompute(),ai=createAi(),ways=createWays(),sso=null,bench=null,benchHost=null,indexNowKey=null,indexNowFetch=null,indexNowForce=false,log=console}={}) {
 const indexNowOpts={host:PUBLIC_URL,...(indexNowFetch?{fetch:indexNowFetch}:{}),...(indexNowForce?{force:true}:{}),log:(message)=>(log&&log.warn?log.warn(message):console.warn(message))};
 const indexNowRaw=(indexNowKey!=null?String(indexNowKey):String(process.env.INDEXNOW_KEY||'')).trim();
 let indexnow;
 try{indexnow=require('openvibe-shared/indexnow').createIndexNow({...indexNowOpts,key:indexNowRaw});}
 catch(err){(log&&log.warn?log.warn:console.warn)(`[OpenVibe.Compare] IndexNow disabled: INDEXNOW_KEY is malformed (${err&&err.message?err.message:'invalid key'})`);indexnow=require('openvibe-shared/indexnow').createIndexNow({...indexNowOpts,key:''});}
 if(getData==null) getData=createData({onChange:(next,prev)=>{if(!prev||!indexnow.enabled)return;const changed=require('./indexnow-pages').changedComparisonPaths(next,prev);if(changed.length)indexnow.pingSoon(changed.map((p)=>`${PUBLIC_URL}${p}`));}});
 const app=express();app.disable('x-powered-by');
 app.locals.indexnow=indexnow;
 app.locals.indexNowPaths=async()=>require('./indexnow-pages').publicPagePaths(await getData(),await ai.comparison().catch(()=>null)).map((p)=>`${PUBLIC_URL}${p}`);
 if(indexnow.enabled) app.use(indexnow.keyFile);
 const benchHosts=new Set([].concat(benchHost||[]).filter(Boolean).map((h)=>String(h).toLowerCase()));
 if(bench&&benchHosts.size) app.use((req,res,next)=>benchHosts.has(String(req.headers.host||'').split(':')[0].toLowerCase())?bench(req,res,next):next());
 app.use((req,res,next)=>{res.set('X-Content-Type-Options','nosniff');res.set('Referrer-Policy','strict-origin-when-cross-origin');next();});
 // Agent hospitality: one descriptor and MCP card for every page; Markdown twins for named .md addresses (the layer's
 // automatic twin reads the public HTML page, so existing Accept: text/markdown routes keep answering themselves).
 require('openvibe-shared/agent-layer').mount(app,{descriptor:require('./agent-descriptor')});
 // Link headers only on successful public HTML pages that have a Markdown twin (never static files, APIs, noindex
 // pages or 404s): added when the route sends its final HTML body, not from a path guess before routing.
 const publicTwinPath=(p)=>p==='/'||(!/\.[a-z0-9]+$/i.test(p)&&p!=='/arena'&&p!=='/ai/arena'&&!/^\/(?:api|shared|auth|release|robots|sitemap|llms|feed|\.well-known)(?:\/|$)/.test(p));
 app.use((req,res,next)=>{
   if(req.method!=='GET'&&req.method!=='HEAD') return next();
   const send=res.send.bind(res);
   res.send=function(body){
     const html=typeof body==='string'&&/<html[\s>]/i.test(body);
     const noindex=/<meta[^>]+name=["']robots["'][^>]*content=["'][^"']*noindex/i.test(String(body||''));
     if(res.statusCode===200&&html&&!noindex&&publicTwinPath(req.path)){
       res.setHeader('Link',require('openvibe-shared/agent-layer').linkHeaderTags(`${PUBLIC_URL}${req.path}`,`${PUBLIC_URL}/llms.txt`).header);
     }
     return send(body);
   };
   next();
 });
 app.use(express.static(path.join(__dirname,'../public')));
 app.use('/shared',require('openvibe-shared/serve').handler());
 app.get('/api/health',(_q,r)=>r.json({status:'ok',service:'compare'}));
 // Readiness in openvibe-shared/ready's shape (12-05: the status page counted the ad-hoc {status:'ok'} as degraded, since
 // no check could be verified): the comparison data loads, and sign-in is configured.
 const ready=require('openvibe-shared/ready').createReadiness({service:'compare',checks:[
   {name:'data',required:true,cacheMs:30000,check:async()=>{const d=await getData();return !!d||'no comparison data';}},
   {name:'sso',required:false,check:()=>process.env.NODE_ENV==='test'||!!process.env.OV_OAUTH_CLIENT_SECRET||'sign-in secret not set'},
 ]});
 app.get('/api/ready',ready.handler);
 // /auth/login, /callback, /fedcm, /logout, /me, /refresh; req.user on every later route.
 const auth=sso||defaultSso();
 app.use('/auth',auth.router(express));
 app.use(auth.optionalAuth());
 // "Was this written by an AI?" (/ai/detect): Exchange runs the panel on the person's allowance (server/detect.js).
 app.use(require('./detect').createDetectRoutes({page:(title,body,path)=>v.page(title,body,path,[],{description:'Was this written by an AI? AI judges from different makers read your passage side by side, with the words they based it on, plus writing-style signals. A range and “can’t tell”, never a single score sold as proof.'})}));
 app.use(require('./arena').createArenaRoutes({page:(title,body,path)=>v.page(title,body,path,[],{robots:'noindex, nofollow',description:'Two anonymous AI answers to one prompt: pick the better one, then see which models wrote them.'}),baseUrl:PUBLIC_URL}));
 app.get('/release.json',(_q,r)=>r.json(require('openvibe-shared/release').createRelease({service:'compare',root:path.join(__dirname,'..')})));
 const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next);
 // CORS for Compare's own read-only API only: Bench's API (mounted below) answers its own preflights and methods.
 app.use(['/api/v1/compute','/api/v1/comparisons'],(req,res,next)=>{
   const origin=req.get('Origin');
   if(origin && origins.has(origin)) res.set('Access-Control-Allow-Origin',origin);
   res.vary('Origin');res.set('Access-Control-Allow-Methods','GET, HEAD, OPTIONS');
   if(req.method==='OPTIONS')return res.sendStatus(204);next();
 });
 app.get('/api/v1/compute',wrap(async(req,res)=>res.json(computeApi(await getCompute()))));
 app.get('/api/v1/comparisons',wrap(async(req,res)=>res.json({comparisons:await getData()})));
 app.get('/api/v1/comparisons/:slug',wrap(async(req,res)=>{const c=(await getData()).find(c=>c.slug===req.params.slug);return c?res.json(c):res.status(404).json({error:'comparison.not_found'});}));
 app.get('/robots.txt',(_q,r)=>r.type('text').send(seo.robotsTxt({sitemaps:['https://openvibe.compare/sitemap.xml'],allow:['/','/ai']})));
 // New and updated comparisons as RSS and Atom through openvibe-shared/seo.feedXml (publisher + stable updated).
 // Dates come only from source-backed evidence rows (never the ten-minute cache refresh clock or observation-time
 // fallbacks): a comparison with no source-backed date omits its entry dates, and the feed uses the newest source date
 // or the fixed epoch, so unchanged data keeps the same dates and ETag.
 const FEED_EPOCH='1970-01-01T00:00:00.000Z';
 const evidenceDate=(c)=>{
  const dates=(Array.isArray(c&&c.results)?c.results:[])
   .filter(r=>r&&r.date_source!=='observation')
   .map(r=>r.as_of).filter(v=>v&&Number.isFinite(Date.parse(v))).sort((a,b)=>Date.parse(a)-Date.parse(b));
  return dates.length?new Date(dates[dates.length-1]).toISOString():null;
 };
 const sendComparisonFeed=async(req,res,format)=>{
  const cs=await getData();
  const items=(Array.isArray(cs)?cs:[]).filter(c=>c&&c.slug&&c.title).map(c=>({c,at:evidenceDate(c)}))
   .sort((a,b)=>(b.at?Date.parse(b.at):-Infinity)-(a.at?Date.parse(a.at):-Infinity)||String(a.c.slug).localeCompare(String(b.c.slug))).slice(0,50).map(({c,at})=>({
   title:String(c.title).slice(0,200),
   link:`https://openvibe.compare${c.slug==='ai-models'?'/ai':`/comparisons/${encodeURIComponent(c.slug)}`}`,
   guid:`urn:openvibe.compare:comparison:${c.slug}`,
   description:String(c.summary||'').replace(/\s+/g,' ').trim().slice(0,500)||`${c.title} on OpenVibe.Compare.`,
   ...(at?{updated:at}:{}),
  }));
  // Atom requires an entry updated element, so undated comparisons are omitted from Atom (RSS keeps them without pubDate).
  const dated=items.filter(i=>i.updated);
  const feedItems=format==='atom'?dated:items;
  const updated=dated.length?dated[0].updated:FEED_EPOCH;
  let xml=seo.feedXml({
   title:'OpenVibe.Compare: updated comparisons',link:'https://openvibe.compare/',
   description:'Updated comparisons on OpenVibe.Compare, with their sources and dates.',language:'en',
   publisher:{name:'OpenVibe.Compare',url:'https://openvibe.compare/'},updated,
   selfUrl:`https://openvibe.compare/feed.${format==='rss'?'xml':'atom'}`,items:feedItems,
  },{format});
  if(format==='atom') xml=xml.replace(/<published>[^<]*<\/published>/g,'');
  else xml=xml.replace(/<pubDate>[^<]*<\/pubDate>/g,''); // evidence date stays RSS lastBuildDate metadata, never an item pubDate
  const etag=`"${require('node:crypto').createHash('sha256').update(xml).digest('hex').slice(0,32)}"`;
  res.type(format==='rss'?'application/rss+xml; charset=utf-8':'application/atom+xml; charset=utf-8').set('Cache-Control','public, max-age=300').set('ETag',etag);
  if(String(req.headers['if-none-match']||'').split(',').some(t=>t.trim()===etag||t.trim()===`W/${etag}`))return res.status(304).end();
  return res.send(xml);
 };
 app.get('/feed.xml',(req,res,next)=>Promise.resolve(sendComparisonFeed(req,res,'rss')).catch(next));
 app.get('/feed.atom',(req,res,next)=>Promise.resolve(sendComparisonFeed(req,res,'atom')).catch(next));
 app.get('/llms.txt',wrap(async(_q,r)=>{const [cs,compute,aiData]=await Promise.all([getData(),getCompute(),ai.comparison()]);return r.type('text').send('# OpenVibe.Compare\n\nDated comparisons. Missing evidence is not zero.\n\n'+`- [Compute prices](https://openvibe.compare/compute): GPUs and computers from OpenVibe.Exchange, per hour, per GPU GB-hour and per month at 24/7${compute.checked_at?`; checked ${compute.checked_at.slice(0,10)}`:''}.\n`+`- [AI model leaderboard](https://openvibe.compare/ai): ratings from blind votes, provider prices and measured speed.\n- [Was this written by an AI?](https://openvibe.compare/ai/detect): AI judges from different makers read a passage side by side with quoted evidence; a range and \"can't tell\", never one score.\n- [AI leaderboard](https://openvibe.compare/ai/leaderboard): every model with filters and sorts.\n- [AI providers](https://openvibe.compare/ai/providers): every provider offer with price, reply time, errors and uptime.\n- [AI method](https://openvibe.compare/ai/method): how a score, a cost and a speed are made.\n- [Harness effects](https://openvibe.compare/ai/harnesses): each harness's Elo effect apart from its model, with an interval, beside what each harness says it can do.\n- [Harness × model matrix](https://openvibe.compare/ai/matrix): every agent as its harness and model, with interactions.\n- [One prompt, many answers](https://openvibe.compare/ai/daily): Bench's prompt of the day for each design kind, with every model's answer side by side.\n- [Forty tasks, two answers each](https://openvibe.compare/ai/tasks): Bench's forty creative tasks, each with a link to vote on its newest pair.\n- [What changed](https://openvibe.compare/ai/changes): public Bench runs month on month — models active this month after none last month (first seen or returning), movers, most active benchmarks.\n- [AI results feed](https://openvibe.compare/ai/feed.xml): new public Bench runs as RSS.\n`+aiData.rows.map(c=>`- [${c.id}](https://openvibe.compare/ai/models/${encodeURIComponent(c.id)}): rating, prices and measured speed.`).join('\n')+'\n'+cs.map(c=>`- [${c.title}](https://openvibe.compare${c.slug==='ai-models'?'/ai':`/comparisons/${c.slug}`}): ${c.summary}`).join('\n')+'\n\nJSON: https://openvibe.compare/api/v1/comparisons\nCompute JSON: https://openvibe.compare/api/v1/compute\nAgent descriptor: https://openvibe.compare/.well-known/agent.json\nMCP servers: https://openvibe.compare/.well-known/mcp.json\nFeeds: RSS https://openvibe.compare/feed.xml · Atom https://openvibe.compare/feed.atom\nEach page also accepts Accept: text/markdown.\n\n## Command line\n\nPublic JSON and Markdown with curl and jq:\n\n```sh\ncurl -fsS \"https://openvibe.compare/api/v1/comparisons\" | jq \".comparisons[] | {slug, updated_at}\"\ncurl -fsS \"https://openvibe.compare/api/v1/comparisons/openvibe-plans\" | jq \"{things: (.things | length), results: (.results | length)}\"\ncurl -fsS -H \"Accept: text/markdown\" \"https://openvibe.compare/comparisons/openvibe-plans\" | head -20\n```\n')}));
 app.get('/sitemap.xml',wrap(async(_q,r)=>{
   const [cs,compute,aiData]=await Promise.all([getData(),getCompute(),ai.comparison()]);const newest=cs.map(c=>c.updated_at).sort().at(-1);const paths=new Map([['/',newest],['/compute',compute.checked_at||newest],['/ai',aiData.updated_at],['/ai/leaderboard',aiData.updated_at],['/ai/providers',aiData.updated_at],['/ai/method',aiData.updated_at],['/ai/detect',aiData.updated_at],['/ai/harnesses',aiData.updated_at],['/ai/matrix',aiData.updated_at],['/ai/ways',aiData.updated_at],['/ai/daily',aiData.updated_at],['/ai/tasks',aiData.updated_at],['/ai/changes',aiData.updated_at]]);   // /arena is noindex: never in the sitemap
   for(const c of cs){if(c.slug==='ai-models')continue;paths.set(`/comparisons/${c.slug}`,c.updated_at);for(const t of c.things)paths.set(v.thingPath(t.id),c.updated_at);}
   for(const row of aiData.rows)paths.set(`/ai/models/${encodeURIComponent(row.id)}`,row.source&&row.source.date||aiData.updated_at);
   for(const task of aiData.tasks)paths.set(`/ai/${encodeURIComponent(task.id)}`,aiData.updated_at);
   r.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'+[...paths].map(([p,d])=>`<url><loc>https://openvibe.compare${v.esc(p)}</loc><lastmod>${v.esc(d)}</lastmod></url>`).join('')+'</urlset>');
 }));
 // The full text for language models (SEO-33): the pages llms.txt lists, as Markdown from their own renders. Until 11-28
 // /llms-full.txt fell through to Bench's old redirect, which sent it to itself (a 301 loop to every agent).
 app.get('/llms-full.txt',wrap(async(_q,r)=>{
  const seo=require('openvibe-shared/seo'),twin=(html,url)=>require('openvibe-shared/agent-layer').markdownTwin({html,canonical:`https://openvibe.compare${url}`}).replace(/^---[\s\S]*?\n---\n/,'').trim();
  const [compute,aiData,board]=await Promise.all([getCompute(),ai.comparison(),ai.leaderboard({})]);
  const window=aiViews.windowOf({});const figures=await ai.windowFigures(window).catch(()=>null);
  const sections=[
   {title:'Compute prices',url:'/compute',body:computeViews.markdown(compute,{})},
   {title:'AI model leaderboard',url:'/ai',body:twin(aiViews.hub(aiData),'/ai')},
   {title:'AI leaderboard',url:'/ai/leaderboard',body:twin(aiViews.leaderboard(board),'/ai/leaderboard')},
   {title:'AI providers',url:'/ai/providers',body:twin(aiViews.providers(aiData,{window,figures}),'/ai/providers')},
  ];
  return r.type('text').set('Cache-Control','public, max-age=3600').send(seo.llmsFull({site:{name:'OpenVibe.Compare',url:'https://openvibe.compare'},summary:'Dated comparisons. Missing evidence is not zero.',sections,maxBytes:1500000}));
 }));
 app.get('/',wrap(async(req,res)=>{
   // The AI card and the stat read /ai's own data; the home still answers when it is unreachable.
   const [all,compute,aiData]=await Promise.all([getData(),getCompute(),ai.comparison().catch(()=>null)]);res.vary('Accept');
   if(req.accepts(['html','text/markdown'])==='text/markdown')return res.type('text/markdown').send('# Compare anything\n\n- [Compute prices](/compute): GPUs and computers from OpenVibe.Exchange, per hour, per GPU GB-hour and per month.\n- [AI model leaderboard](/ai): ratings from blind votes, provider prices and measured speed.\n'+all.map(c=>`- [${c.title}](${c.slug==='ai-models'?'/ai':`/comparisons/${c.slug}`}): ${c.summary}`).join('\n'));
   const homeDesc='Compare AI models, GPUs, coding agents and OpenVibe plans side by side: every price, speed and score with its source and the day it was read.';const homeLd=[seo.jsonLd.website({name:'OpenVibe.Compare',url:'https://openvibe.compare/',description:homeDesc,searchUrl:'https://openvibe.compare/?q={q}'}),{'@context':'https://schema.org','@type':'ItemList',itemListElement:all.map((c,i)=>({'@type':'ListItem',position:i+1,url:`https://openvibe.compare${c.slug==='ai-models'?'/ai':`/comparisons/${c.slug}`}`,name:c.title}))}];res.send(v.page('Compare anything',v.home(all,compute,aiData,String(req.query.q||'').slice(0,120)),'/',homeLd,{head:'<link rel="stylesheet" href="/ai-comparison.css"><link rel="stylesheet" href="/shared/kit-data.css">',description:homeDesc}));
 }));
 app.get('/compute',wrap(async(req,res)=>{const compute=await getCompute();res.vary('Accept');if(req.accepts(['html','text/markdown'])==='text/markdown')return res.type('text/markdown').send(computeViews.markdown(compute,req.query));res.send(v.page('Compute prices',computeViews.body(compute,req.query),'/compute',[computeViews.jsonLd(compute)]));}));
 app.get('/ai',wrap(async(_q,r)=>r.send(aiViews.hub(await ai.comparison()))));
 app.get('/ai/leaderboard',wrap(async(req,res)=>res.send(aiViews.leaderboard(await ai.leaderboard(req.query)))));
 app.get('/ai/providers',wrap(async(q,r)=>{const window=aiViews.windowOf(q.query);const [data,figures]=await Promise.all([ai.comparison(),ai.windowFigures(window)]);return r.send(aiViews.providers(data,{window,figures}));}));
 app.get('/ai/harnesses',wrap(async(req,res)=>{const [board,catalog]=await Promise.all([ai.factorBoard(req.query),ai.harnessCatalog()]);res.send(aiViews.harnesses({...board,catalog}));}));
 // The ways to work a task (Actor's engines, compared on its /compare; 11-16).
 app.get('/ai/ways',wrap(async(_q,r)=>r.send(aiViews.ways(await ways.board()))));
 // One prompt, many answers (R5): Bench's daily prompt per design kind and the day's answers, named.
 app.get('/ai/daily',wrap(async(req,res)=>res.send(aiViews.dailyPage(await ai.daily(req.query)))));
 // The forty showcase tasks (plan 278): each with a link to its newest pair's vote page.
 app.get('/ai/tasks',wrap(async(_q,r)=>r.send(aiViews.tasksPage(await ai.showcaseTasks()))));
 // What changed (R5): public Bench runs, this month against the month before.
 app.get('/ai/changes',wrap(async(req,res)=>res.send(aiViews.changesPage(await ai.changes(req.query)))));
 app.get('/ai/matrix',wrap(async(req,res)=>res.send(aiViews.matrix(await ai.factorBoard(req.query)))));
 // The Arena lives at /arena (plan §V.2, 11-13); the old explainer's address goes there.
 app.get('/ai/arena',(_q,r)=>r.redirect(301,'/arena'));
 app.get('/ai/compare',wrap(async(req,res)=>{
   // The picker sends a and b; older links send models=a,b.
   const picked=[req.query.a,req.query.b].map(x=>String(x||'').trim()).filter(Boolean);
   const models=picked.length?picked:String(req.query.models||'').split(',').map(x=>x.trim()).filter(Boolean);
   if(models.length===2){const ordered=[...models].sort();return res.redirect(301,`/ai/compare/${encodeURIComponent(ordered[0])}-vs-${encodeURIComponent(ordered[1])}`);}
   return res.send(aiViews.compare(await ai.compare(models.slice(0,3))));
 }));
 app.get('/ai/compare/:pair',wrap(async(req,res)=>{
   const match=String(req.params.pair).match(/^(.+)-vs-(.+)$/);
   if(!match)return notHere(res);
   const ordered=[decodeURIComponent(match[1]),decodeURIComponent(match[2])].sort();
   const canonical=`/ai/compare/${encodeURIComponent(ordered[0])}-vs-${encodeURIComponent(ordered[1])}`;
   if(req.path!==canonical)return res.redirect(301,canonical);
   return res.send(aiViews.compare(await ai.compare(ordered)));
 }));
 app.get('/ai/models/:model',wrap(async(req,res)=>{const window=aiViews.windowOf(req.query);const [data,figures]=await Promise.all([ai.modelPage(req.params.model),ai.windowFigures(window)]);if(!data)return res.sendStatus(404);return res.send(aiViews.model(data,{window,figures}));}));
 app.get('/ai/method',wrap(async(req,res)=>res.send(aiViews.methodPage(await ai.method()))));
 app.get('/ai/feed.xml',wrap(async(req,res)=>{const feed=await ai.feed();res.status(200).set('Cache-Control','public, max-age=120').type('application/rss+xml; charset=utf-8').send(aiViews.rss(feed));}));
 app.get('/ai/:ref',wrap(async(req,res)=>{const ref=String(req.params.ref||'');const bench=ai.isBenchmarkId(ref);const data=bench?await ai.benchmarkPage(ref):await ai.kindBoard(ref,ai.normaliseTab(req.query.tab));if(!data)return res.sendStatus(404);return res.send(bench?aiViews.benchmarkPage(data):aiViews.boardPage(data));}));
 app.get('/comparisons/ai-models',(_q,r)=>r.redirect(301,'/ai'));
 app.get('/comparisons/:slug',wrap(async(req,res)=>{
   const c=(await getData()).find(c=>c.slug===req.params.slug);if(!c)return notHere(res);res.vary('Accept');
   if(req.accepts(['html','text/markdown'])==='text/markdown')return res.type('text/markdown').send(v.markdown(c));
   const weights=Object.fromEntries(c.criteria.filter(k=>req.query[`w.${k.id}`]!==undefined).map(k=>[k.id,req.query[`w.${k.id}`]]));
   res.send(v.page(c.title,v.comparison(c,weights),req.path,[{'@context':'https://schema.org','@type':'Dataset',name:c.title,description:c.summary,url:`https://openvibe.compare${req.path}`,dateModified:c.updated_at,creator:{'@type':'Organization',name:'OpenVibe'},distribution:{'@type':'DataDownload',encodingFormat:'application/json',contentUrl:`https://openvibe.compare/api/v1/comparisons/${c.slug}`}}]));
 }));
 app.get('/models/:org/:model',(req,res)=>res.redirect(301,`/ai/models/${encodeURIComponent(`${req.params.org}/${req.params.model}`)}`));
 // Not here: the site's own page with ways on, never a bare "Not Found" (the owner, 11-16, on a How it ranks link).
 const notHere=(res,what='This page')=>res.status(404).send(v.page('Not found',`<section class="ov-empty"><h1>${v.esc(what)} is not here</h1><p>It may have moved, or the address has a typo.</p><p><a href="/ai">AI models compared</a> · <a href="/ai/leaderboard">The leaderboard</a> · <a href="/">Every comparison</a></p></section>`,'/',[],{robots:'noindex, follow',description:'Not found on OpenVibe.Compare.'}));
 app.get('/things/:id',wrap(async(req,res)=>{
   const all=await getData();
   const aiModels=all.find(c=>c.slug==='ai-models');
   if(aiModels && aiModels.things.some(t=>t.id===req.params.id))return res.redirect(301,`/ai/models/${encodeURIComponent(req.params.id)}`);
   const cs=all.filter(c=>c.things.some(t=>t.id===req.params.id));
   if(!cs.length){
     // A model's id from Exchange or another site ("openai/gpt-5-nano", "openai:gpt-5-nano"): its model page answers for every model.
     if(/^[a-z0-9][a-z0-9._-]*[/:][a-z0-9._:/-]+$/i.test(req.params.id))return res.redirect(301,`/ai/models/${encodeURIComponent(req.params.id)}`);
     return notHere(res,'This comparison');
   }
   const t=cs[0].things.find(t=>t.id===req.params.id);res.vary('Accept');
   if(req.accepts(['html','text/markdown'])==='text/markdown')return res.type('text/markdown').send(cs.map(c=>v.markdown({...c,things:[t]})).join('\n'));
   res.send(v.page(t.name,`<h1>${v.esc(t.name)}</h1><p>${v.esc(t.maker)}</p><a href="${v.esc(t.url)}">Original listing</a>${cs.map(c=>`<h2><a href="/comparisons/${c.slug}">${v.esc(c.title)}</a></h2><dl>${c.criteria.map(k=>`<dt>${v.esc(k.label)} (${v.esc(k.unit)})</dt><dd>${v.number(c.results.find(r=>r.thing===t.id && r.criterion===k.id),k)}</dd>`).join('')}</dl>${c.results.some(r=>r.thing===t.id)?'':`<p class="muted">No score yet: ${v.esc(t.name)} has no verified run in this comparison.</p>`}<details class="method-fold"><summary>How the score is worked out</summary><p>${v.esc(c.method)}</p></details>`).join('')}`,req.path));
 }));
 if(bench) app.use(bench);
 app.use((req,r)=>(req.accepts(['html','json'])==='json'?r.status(404).json({error:'not_found'}):notHere(r)));
 app.use((_e,_q,r,_n)=>r.status(503).json({error:'compare.unavailable'}));
 return app;
}
module.exports={createApp};
