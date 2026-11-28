#!/usr/bin/env node
"use strict";
// Calls actual SAT-AV modules; this is not a parallel replacement implementation.
const fs=require('fs'),path=require('path');
const ROOT=path.resolve(__dirname,'../..'),SAT=path.join(ROOT,'satav');
const {analyzePcapFile}=require(path.join(SAT,'server/pcap-metrics'));
const {analyzeQoe}=require(path.join(SAT,'server/qoe'));
const {analyzeQuality}=require(path.join(SAT,'server/quality'));
const store=require(path.join(SAT,'server/run-store'));
const report=require(path.join(SAT,'server/report'));
async function main(){
  const out=path.resolve(process.argv[2]),full=process.argv.includes('--quality');
  if(process.argv.includes('--finalize')){
    const analysis=JSON.parse(fs.readFileSync(path.join(out,'media_analysis.json'),'utf8'));
    const verdict=JSON.parse(fs.readFileSync(path.join(out,'media_acceptance.json'),'utf8'));
    store.finishRun(analysis.satavRunId,{status:verdict.passed?'completed':'failed'});
    const generated=report.writeReport(analysis.satavRunId);fs.copyFileSync(generated.file,path.join(out,'satav_report.md'));return;
  }
  const manifest=JSON.parse(fs.readFileSync(path.join(out,'manifest.json'),'utf8'));
  const ref=path.join(out,'ref.ts'),raw=path.join(out,'media_raw.ts'),rec=path.join(out,'rec.ts');
  const result={source:'SAT-AV reused modules',network:{},raw:null,decoded:null,quality:{ok:false,reason:'not_requested'},warnings:[]};
  // SAT-AV metrics expect bare MPEG-TS payloads; with the seq layer the original
  // pcaps keep the 12-byte header, so a de-headed copy is analyzed instead.
  const pick=(stem)=>fs.existsSync(path.join(out,stem+'_ts.pcap'))?stem+'_ts.pcap':stem+'.pcap';
  for(const [name,file] of [['tx',pick('media_tx')],['rx',pick('media_rx')]]){
    try{result.network[name]=analyzePcapFile(path.join(out,file),{port:5000}).summary;}
    catch(e){result.network[name]={error:e.message};}
  }
  for(const [name,file] of [['raw',raw],['decoded',rec]]){
    try{result[name]=await analyzeQoe(ref,file,{measureRaw:name==='raw'});}
    catch(e){result[name]={ok:false,error:e.message};}
  }
  if(full){try{result.quality=await analyzeQuality(ref,rec);}catch(e){result.quality={ok:false,error:e.message};}}
  result.warnings.push('TS continuity counter gaps are not exact UDP loss; startup losses before the first received PID cannot all be inferred from CC.');
  result.warnings.push('HLS is generated for playback; no browser session is instrumented in this CLI run, so player stalls are not measured.');
  const run=store.startRun({sourceType:'fixed-file',scenario:manifest.config.scenario,linkBackend:'netns',config:manifest.config,
    notes:'SRv6 v4 integration. Core evidence and authoritative acceptance are in the external run directory: '+out});
  const runId=run.runId;
  for(const line of fs.readFileSync(path.join(out,'events.jsonl'),'utf8').split(/\r?\n/).filter(Boolean)){
    const e=JSON.parse(line);store.appendEvent(runId,Object.assign({type:'srv6.'+e.event},e));
  }
  const metrics=path.join(out,'metrics.jsonl');
  if(fs.existsSync(metrics))for(const line of fs.readFileSync(metrics,'utf8').split(/\r?\n/).filter(Boolean))store.appendMetric(runId,JSON.parse(line));
  const quality=Object.assign({},result.decoded||{},result.quality||{});
  if(!full)quality.ok=Boolean(result.decoded&&result.decoded.ok);
  const q=store.saveQuality(runId,quality);
  const acceptance=JSON.parse(fs.readFileSync(path.join(out,'media_acceptance.json'),'utf8'));
  store.finishRun(runId,{status:'analyzing',qualityFile:q,recordings:{refFile:ref,recFile:rec,rawTsFile:raw},
    summary:{metricsSamples:store.readMetrics(runId).length,events:store.readEvents(runId).length,qualityOk:quality.ok}});
  const generated=report.writeReport(runId);fs.copyFileSync(generated.file,path.join(out,'satav_report.md'));
  result.satavRunId=runId;result.satavReport=generated.file;
  result.required_analysis_ok=['tx','rx'].every(k=>result.network[k]&&!result.network[k].error&&result.network[k].a_to_b)&&Boolean(result.raw&&result.raw.ok&&result.decoded&&result.decoded.ok);
  fs.writeFileSync(path.join(out,'media_analysis.json'),JSON.stringify(result,null,2));
  console.log('SAT-AV analysis complete:',runId);
  if(!result.required_analysis_ok)process.exitCode=1;
}
main().catch(e=>{console.error(e.stack);process.exit(1);});
