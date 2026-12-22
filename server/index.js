'use strict';
const {createApp}=require('./app');
const {mountBench}=require('./bench-mount');
const {createAi}=require('./ai-data');
// Bench rides in Compare's process when BENCH_ENV_FILE names its env file (plan §X step 2b); otherwise Compare alone.
(async()=>{
 const bench=await mountBench({env:process.env});
 const port=Number(process.env.PORT)||5280;
 // With Bench in-process, Compare's cached Bench reads follow its model opt-outs (review #258 (1)).
 const app=createApp({bench:bench&&bench.app,benchHost:bench&&bench.hosts,...(bench?{ai:createAi({benchOptOuts:bench.modelOptOuts})}:{})});
 const server=app.listen(port,process.env.HOST||'127.0.0.1',()=>{
   console.log(`[OpenVibe.Compare] on ${port}${bench?` with Bench (db ${bench.ctx.s.db.store})`:''}`);
 });
 server.keepAliveTimeout=65_000;
 if(app.locals.indexnow&&app.locals.indexnow.enabled) app.locals.indexNowPaths().then((urls)=>{app.locals.indexnow.pingSoon(urls);console.log(`[OpenVibe.Compare] IndexNow queued ${urls.length} public URLs`);}).catch(()=>console.warn('[OpenVibe.Compare] IndexNow public-page enumeration failed'));
 else console.log('[OpenVibe.Compare] IndexNow disabled: no configured key');
 if(bench) bench.start({port});
 // Bench's own loopback address (its manifest's internalOrigin, 127.0.0.1:5230): Network's status probes it there.
 if(bench) bench.listenOwn().then((s)=>{ if(s) console.log(`[OpenVibe.Compare] Bench also on ${bench.port}`); });
 let stopping=false;
 process.on('SIGTERM',()=>{
   if(stopping)return;stopping=true;
   setTimeout(()=>process.exit(1),10000).unref();
   server.close(async()=>{if(bench)await bench.stop();process.exit(0);});
 });
})().catch((err)=>{console.error('[OpenVibe.Compare] failed to start:',err);process.exit(1);});
