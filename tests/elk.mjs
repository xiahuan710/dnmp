import {randomUUID} from 'node:crypto';
import {createConnection} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';

// 仅在独立测试项目的 Compose 网络内运行，会写入一条测试日志。
const marker=randomUUID().replaceAll('-','');
async function until(label,check){
  let reason='尚未就绪';
  for(let i=0;i<60;i++){
    try{
      if(await check()){
        console.log(`${label} 通过`);
        return;
      }
    }catch(error){reason=error.message}
    await sleep(2000);
  }
  throw Error(`${label} 超时：${reason}`);
}
async function get(url){
  const response=await fetch(url,{signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw Error(`HTTP ${response.status}`);
  return response.json();
}
await until('Logstash TCP',()=>new Promise((resolve,reject)=>{
  const socket=createConnection(5000,'logstash');
  socket.setTimeout(3000,()=>socket.destroy(Error('连接超时')));
  socket.once('error',reject);
  socket.once('connect',()=>socket.end(JSON.stringify({message:marker})+'\n',()=>resolve(true)));
}));
await Promise.all([
  until('Elasticsearch 日志检索',async()=>{
    const data=await get(`http://elasticsearch:9200/dnmp-*/_search?q=message:${marker}`);
    return data.hits.hits.some(hit=>hit._source.message===marker);
  }),
  until('Kibana 状态',async()=>{
    const data=await get('http://kibana:5601/api/status');
    return data.status.overall.level==='available';
  })
]);
