import { createServer } from 'node:http';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const dir=mkdtempSync(join(tmpdir(),'nf-byok-')); process.env.NF_DB_PATH=join(dir,'db.sqlite');
const originalFetch=globalThis.fetch; const seen=[]; const prompts=[];
globalThis.fetch=async (input,init={})=>{
 const url=String(input); if(url.startsWith('http://127.0.0.1:')) return originalFetch(input,init);
 seen.push({url,auth:new Headers(init.headers).get('authorization')});
 if(url.endsWith('/models')) return Response.json({data:[{id:'deepseek-chat'}]});
 const body=JSON.parse(init.body); const user=body.messages.at(-1).content; prompts.push(user);
 let text='OK';
 if(user.startsWith('{')) {const x=JSON.parse(user); if(body.messages[0].content.startsWith('逐项检查用户选择')) text=JSON.stringify({complete:true,reason:'主线已交代'}); else if(body.messages[0].content.startsWith('你是小说续写规划师')) text=JSON.stringify({partPlan:x.各段目标非空白字数.map((_,i)=>`新方向任务${i}`)}); else if(body.messages[0].content.startsWith('你是小说续写主笔')) text='他们见面，说清了事情。'; else if(x.各段目标非空白字数) text=JSON.stringify({mainPlot:'林舟回家',characters:[],conflict:'',currentScene:'林舟在门前',pointOfView:'第一人称',style:'平静',openThreads:[],openingBeat:'推开门',partPlan:x.各段目标非空白字数.map((_,i)=>`任务${i}`),directions:['追查真相','和解','独立生活']}); else if(x.原续章) text='修改后的正文。'; else if(x.已写本段) text=JSON.stringify({events:['林舟推开门'],characterChanges:[],resolvedThreads:[],openThreads:[]}); else text=Array.from({length:x.目标非空白字数},(_,i)=>String.fromCodePoint(0x4e00+(i%1800))).join(''); }
 if(body.stream) return new Response('data: '+JSON.stringify({choices:[{delta:{content:text}}],usage:{prompt_tokens:1,completion_tokens:1}})+'\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
 return Response.json({choices:[{message:{content:text}}],usage:{prompt_tokens:1,completion_tokens:1}});
};
const {handleApi}=await import(new URL('../dist-server/api.js', import.meta.url));
const server=createServer((req,res)=>handleApi(req,res,new URL(req.url,'http://localhost').pathname));
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve)); const base=`http://127.0.0.1:${server.address().port}`;
let cookie=''; async function post(path,data){const r=await originalFetch(base+path,{method:'POST',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},body:JSON.stringify(data)});cookie ||= r.headers.get('set-cookie')?.split(';')[0]||'';return r;}
try {
 let r=await post('/api/generate',{text:'林舟回家。',length:'short'}); if(r.status!==400)throw Error('missing key accepted');
 const model={vendor:'deepseek',apiKey:'sk-test-user-one',model:'deepseek-chat'};
 r=await post('/api/user-model/catalog',model); if(!r.ok || !(await r.json()).models.length) throw Error('catalog failed');
 r=await post('/api/user-model/test',model);if(!r.ok)throw Error('test failed');
 for(const key of ['sk-test-user-one','sk-test-user-two']) {r=await post('/api/generate',{text:'林舟回家。',length:'short',model:{...model,apiKey:key}}); const output=await r.text();if(!r.ok || !output.includes('"type":"done"') || !output.includes('"qualityPassed":true'))throw Error('generation failed: '+output.slice(-300));}
 r=await post('/api/generate',{text:'林舟回家。',length:'short',model,confirmAnalysis:true});
 const reader=r.body.getReader(); const decoder=new TextDecoder(); let buffer=''; let analysis; let id; let waiting=false;
 while(!waiting){const chunk=await reader.read(); if(chunk.done)throw Error('confirmation did not pause'); buffer+=decoder.decode(chunk.value,{stream:true}); for(const line of buffer.split('\n')) if(line.startsWith('data: ')){const event=JSON.parse(line.slice(6));if(event.type==='meta')id=event.id;if(event.type==='analysis')analysis=event.analysis;if(event.type==='confirm_analysis')waiting=true;} }
 if(!id || !analysis || analysis.directions.length!==3) throw Error('analysis choices missing');
 analysis.mainPlot='用户纠正的主线'; r=await post(`/api/generate/${id}/confirm`,{analysis,direction:'女主独立生活'});if(!r.ok)throw Error('confirmation failed');
 let rest=''; while(true){const x=await reader.read();if(x.done)break;rest+=decoder.decode(x.value,{stream:true});} if(!rest.includes('"type":"done"'))throw Error('generation after confirm failed');
 if(!prompts.some(p=>p.includes('女主独立生活') && p.includes('用户纠正的主线')))throw Error('edited analysis or direction not passed');
 r=await post('/api/finish',{source:'林舟回家。',story:'他决定明天去见她。',model,context:{direction:'女主独立'}});
 const finished=await r.json();if(!r.ok || finished.text!=='他决定明天去见她。\n\n他们见面，说清了事情。' || finished.completion!=='complete')throw Error('finish ending failed');
 r=await post('/api/revise',{source:'林舟回家。',story:'前段。原来的内容。后段。',selection:'原来的内容。',feedback:'写得更温暖',model,context:{direction:'女主独立'}});
 const revised=await r.json();if(!r.ok || revised.text!=='前段。修改后的正文。后段。')throw Error('partial revision failed');
 r=await post('/api/revise',{source:'林舟回家。',story:'原来的内容。',selection:'',feedback:'重写',model});if(!r.ok || (await r.json()).text!=='修改后的正文。')throw Error('full revision failed');
 if(!seen.some(x=>x.auth==='Bearer sk-test-user-one')||!seen.some(x=>x.auth==='Bearer sk-test-user-two'))throw Error('wrong key forwarded');
 if (!prompts.some(p=>p.includes('女主独立') && p.includes('已确认故事上下文'))) throw Error('revision direction not passed');
 if (!prompts.some(p=>p.includes('女主独立') && p.includes('尚未解决的核心问题'))) throw Error('finish direction not passed');
 const db=new DatabaseSync(process.env.NF_DB_PATH,{readOnly:true});const rows=db.prepare('SELECT status, charged, model_tier FROM generations ORDER BY started').all();if(rows.length!==3||rows.some(x=>x.status!=='success'||x.charged!==0))throw Error('unexpected records');db.close();
 for(const suffix of ['', '-wal', '-shm']) {try {const bytes=readFileSync(process.env.NF_DB_PATH+suffix);if(bytes.includes('sk-test-user-one')||bytes.includes('sk-test-user-two'))throw Error('key persisted');}catch(e){if(e.code!=='ENOENT')throw e;}}
 console.log('通过：缺少密钥拒绝；目录/测试/两次连续生成使用各自密钥；不扣平台额度；数据库未保存密钥；确认分析、方向与全文/局部修改通过。');
} finally {server.close();}
