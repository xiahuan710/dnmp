import {readFile} from 'node:fs/promises';
import {parseEnv} from 'node:util';
import {setTimeout as sleep} from 'node:timers/promises';
import {spawnSync} from 'node:child_process';

const env=parseEnv(await readFile('.env','utf8'));
async function redisAdmin(){
  const password=env.REDIS_ADMIN_PASSWORD;
  if(!password||/[\r\n]/.test(password))throw Error('请检查 REDIS_ADMIN_PASSWORD');
  await check(8082,'/',/^Digest /);
  // Windows 自带 curl 的认证后端不一定支持 SHA-256 Digest，使用镜像中的 Linux curl。
  const result=spawnSync('docker',['compose','exec','-T','phpredisadmin','curl','-q','--digest','--config','-','--fail','--silent','--show-error',
    '--noproxy','*','--max-time','10','--retry','5','--retry-connrefused','http://127.0.0.1/'],{
    input:`user = "admin:${password.replace(/[\\"]/g,'\\$&')}"\n`,encoding:'utf8',timeout:90000
  });
  if(result.status!==0||!/phpRedisAdmin/i.test(result.stdout))throw Error(`8082 登录检查失败：${result.error?.code||result.status}`);
  console.log('8082 管理接口检查通过');
}
async function check(port,path,pattern,user,password){
  const headers={};
  if(user){
    if(!password)throw Error(`缺少 ${port} 的测试配置`);
    headers.Authorization='Basic '+Buffer.from(`${user}:${password}`).toString('base64');
  }
  let result;
  for(let i=0;i<25;i++){
    try{
      const response=await fetch(`http://127.0.0.1:${port}${path}`,{
        headers,redirect:'error',signal:AbortSignal.timeout(4000)
      });
      const challenge=port===8082;
      const body=await response.text();
      if(challenge ? response.status===401&&pattern.test(response.headers.get('www-authenticate')||'')
                   : response.ok&&pattern.test(body)){
        if(challenge)return;
        console.log(`${port} 管理接口检查通过`);
        return;
      }
      result=`HTTP ${response.status}，未取得预期内容`;
      if([401,403].includes(response.status))break;
    }catch(e){result=e.message}
    await sleep(2000);
  }
  throw Error(`${port} 管理接口检查失败：${result}`);
}
await Promise.all([
  check(8081,'/',/phpMyAdmin/i),
  redisAdmin(),
  check(8085,'/',/Mongo Express/i,'admin',env.MONGO_PASSWORD),
  check(15672,'/api/overview',/"rabbitmq_version"/,'app',env.RABBIT_PASSWORD)
]);
