import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

export function coreServices(host){
  return [...(['mysql','mariadb'].includes(host)?[host]:[]),'redis','php','nginx'];
}

async function probe(port){
  if(!port)throw Error('未找到 HTTP 映射端口');
  for(let i=0;i<10;i++){
    try{
      const response=await fetch(`http://127.0.0.1:${port}/_dnmp_health`,{
        redirect:'error',signal:AbortSignal.timeout(2000)
      });
      if(response.status===200&&(await response.text()).trim()==='DNMP OK')return;
    }catch{}
    await delay(500);
  }
  throw Error(`端口 ${port} 的 HTTP / FastCGI 检查失败`);
}

export async function switchVersion({name,value,old,key,job,inspect,actual,run,engine,commit,check=probe}){
  const before=await inspect();
  const running=n=>before[n]?.state==='running';
  const php=name==='php';
  if(!php&&!running('php'))throw Error('请先启动 PHP，再切换 Nginx');
  const targets=php&&running('supervisor')?[name,'supervisor']:[name];
  const proxies=php?['nginx','openresty','tengine'].filter(running):[];
  const active=targets.filter(running);
  const env={[key]:value}, restore={[key]:old}, tags=[];
  const up=['up','-d','--wait','--wait-timeout','120','--force-recreate','--no-build','--pull','never','--no-deps'];
  const reload=async vars=>{
    if(proxies.length)await run(['restart',...proxies],vars);
  };
  let changed=false;
  try{
    job.stage='保留原镜像';
    await run(['config','-q'],env);
    for(const n of targets){
      if(!before[n])continue;
      if(!['running','exited','created'].includes(before[n].state))throw Error(`${n} 状态异常，无法切换`);
      const id=await engine(['container','inspect','--format','{{.Image}}',before[n].id]);
      const tag=`dnmp-rollback:${randomUUID()}`;
      await engine(['image','tag',id,tag]);
      tags.push(tag);
      restore[`DNMP_${n.toUpperCase()}_IMAGE`]=tag;
    }
    job.stage=php?'编译 PHP 和扩展':'拉取 Nginx 镜像';
    await run([php?'build':'pull',name],env);
    job.stage='重建并检查服务';
    changed=true;
    await run([...up,...targets],env);
    await run(['exec','-T',name,php?'php-fpm':'nginx','-t'],env);
    for(const n of targets)if(await actual(n)!==value)throw Error(`${n} 运行版本不符`);
    await reload(env);
    const after=await inspect();
    await Promise.all((php?proxies:['nginx']).map(n=>check(after[n]?.port)));
    if(job.cancelled)throw Error('操作已取消');
    job.committing=true;
    await commit();
  }catch(err){
    if(!changed)throw err;
    job.recovering=true;
    job.stage='恢复原镜像';
    try{
      if(active.length)await run([...up,...active],restore);
      if(!running(name)){
        if(before[name])await run(['create','--force-recreate','--no-build','--pull','never',name],restore);
        else await run(['rm','-s','-f',name],restore);
      }
      await reload(restore);
    }catch(recovery){
      throw Error(`${err.message}；恢复失败：${recovery.message}；保留镜像 ${tags.splice(0).join(', ')}`);
    }
    throw Error(`${err.message}；已恢复切换前状态`);
  }finally{
    job.recovering=true;
    for(const tag of tags)await engine(['image','rm',tag]).catch(()=>{job.detail+=`\n保留临时镜像 ${tag}`});
    job.recovering=false;
  }
}
