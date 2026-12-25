import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile, writeFile, rename, unlink} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {switchVersion,coreServices} from './switch.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = resolve(root, '.env');
const port = Number(process.env.PANEL_PORT || 9876);
const token = process.env.PANEL_TOKEN || randomBytes(24).toString('hex');
if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[\w-]{24,128}$/.test(token))
  throw Error('请检查 PANEL_PORT 和 PANEL_TOKEN（24–128 位字母、数字、下划线或短横线）');
const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
const versions = JSON.parse(await readFile(new URL('versions.json',import.meta.url)));
const groups = {
  '网站服务':['nginx','php','openresty','tengine','node','supervisor'],
  '数据库':['mysql','mariadb','mongodb'],
  '缓存与队列':['redis','memcached','rabbitmq'],
  '管理工具':['phpmyadmin','phpmyadmin-web','phpredisadmin','mongo-express'],
  '日志与搜索':['elasticsearch','kibana','logstash']
};
const names = Object.values(groups).flat();
const core = text=>coreServices(baseEnv.DB_HOST||setting(text,'DB_HOST','mysql'));
let job = null;
const baseEnv = {...process.env};
for (const key of ['PHP_VERSION','NGINX_VERSION','PANEL_TOKEN','COMPOSE_FILE']) delete baseEnv[key];
const readEnv = () => readFile(envFile,'utf8');
function setting(text,key,fallback) {
  return text.match(new RegExp(`^\\s*${key}\\s*=\\s*["']?([\\w.-]+)`, 'm'))?.[1] || fallback;
}
function config(text) {
  return Object.fromEntries(Object.entries(versions).map(([name,list]) =>
    [name,setting(text,name.toUpperCase()+'_VERSION',list[0])]));
}
const compose=(args,env,progress)=>docker(['compose','--profile','*',...args],env,progress);
function docker(args, overrides={}, progress=false) {
  return new Promise((ok,fail)=>{
    const task=progress?job:null;
    if(task?.cancelled&&!task.recovering)return fail(Error('操作已取消'));
    const child=spawn('docker',args,{
      cwd:root,env:{...baseEnv,...overrides},windowsHide:true,shell:false,detached:process.platform!=='win32'
    });
    let reason;
    function stop(message){
      if(reason||!child.pid)return;
      reason=message;
      if(process.platform==='win32')spawn('taskkill',['/PID',String(child.pid),'/T','/F'],{windowsHide:true}).on('error',()=>child.kill());
      else try{process.kill(-child.pid,'SIGKILL')}catch{child.kill()}
    }
    if(task)task.stop=stop;
    const timer=setTimeout(()=>stop('Docker 命令超时'),progress?args[3]==='build'?1800000:300000:15000);
    let output='', errors='';
    child.stdout.setEncoding('utf8').on('data',s=>{output=(output+s).slice(-1048576)});
    child.stderr.setEncoding('utf8').on('data',s=>{errors=(errors+s).slice(-4096)});
    if(progress) for(const stream of [child.stdout,child.stderr]) stream.on('data',s=>{
      task.detail=(task.detail+s).slice(-5000);
    });
    child.on('error',e=>fail(Error(e.code==='ENOENT'?'未找到 Docker CLI，请在安装 Docker Compose 的主机启动面板。':e.message)));
    child.on('close',code=>{
      clearTimeout(timer);
      if(task)delete task.stop;
      if(reason)return fail(Error(reason));
      code===0?ok((args.includes('nginx')&&args.includes('-v')?output+errors:output).trim()):fail(Error(errors.trim()||`Docker 返回 ${code}`));
    });
  });
}
async function inspect() {
  const raw=await compose(['ps','-a','--format','json']);
  const rows=raw.startsWith('[')?JSON.parse(raw):raw.split('\n').filter(Boolean).map(s=>JSON.parse(s));
  return Object.fromEntries(rows.filter(r=>names.includes(r.Service)).map(r=>[r.Service,{
    id:r.ID,state:r.State,health:r.Health,image:r.Image,port:r.Publishers?.find(p=>p.TargetPort===80)?.PublishedPort,ports:[...new Set((r.Publishers||[]).map(p=>p.PublishedPort).filter(Boolean))]
  }]));
}
async function save(text,key,value) {
  const pattern=new RegExp(`^[ \\t]*${key}[ \\t]*=.*$`,'gm');
  const line=`${key}=${value}`;
  const next=pattern.test(text)?text.replace(pattern,line):text.trimEnd()+'\n'+line+'\n';
  const tmp=envFile+'.panel-'+randomBytes(6).toString('hex');
  await writeFile(tmp,next,{flag:'wx',mode:0o600});
  try {
    if(await readEnv()!==text) throw Error('.env 已被其他程序修改，未覆盖');
    await rename(tmp,envFile);
  } finally {await unlink(tmp).catch(()=>{})}
}
async function change(name,value) {
  const text=await readEnv(), old=config(text)[name], key=name.toUpperCase()+'_VERSION';
  if(!versions[name].includes(old)) throw Error('当前版本不在可回退范围，请先检查 .env');
  return switchVersion({name,value,old,key,job,inspect,actual,
    run:(args,env)=>compose(args,env,true),engine:args=>docker(args,{},true),
    commit:()=>save(text,key,value)});
}
async function actual(name){
  const cmd=name==='nginx'?['nginx','-v']:['php','-r','echo PHP_VERSION;'];
  const result=await compose(['exec','-T',name,...cmd]);
  return name==='nginx'?result.match(/nginx\/([\d.]+)/)?.[1]:result;
}
async function execute(action,name,value) {
  if(action==='switch') return change(name,value);
  const targets=name==='core'?core(await readEnv()):[name];
  if(action==='start'&&name==='supervisor')await compose(['build','php'],{},true);
  if(action==='start') return compose(['up','-d','--wait','--wait-timeout','180',...targets],{},true);
  if(action==='stop') return compose(['stop',...targets],{},true);
  return compose(['restart',...targets],{},true);
}
const files={'/':['index.html','text/html'],'/app.js':['app.js','text/javascript'],'/style.css':['style.css','text/css']};
createServer(async(req,res)=>{
  function send(status,data,mime='application/json') {
    res.writeHead(status,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store',
      'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
    res.end(mime==='application/json'?JSON.stringify(data):data);
  }
  try {
    const {host,origin,authorization}=req.headers;
    if(!hosts.includes(host)||(origin&&origin!==`http://${host}`)) return send(403,{error:'来源不受信任'});
    if(req.method==='GET'&&Object.hasOwn(files,req.url)){
      const [file,mime]=files[req.url];
      return send(200,await readFile(new URL(file,import.meta.url)),mime);
    }
    if(authorization!==`Bearer ${token}`) return send(401,{error:'请使用启动面板时显示的访问码'});
    if(req.method==='GET'&&req.url==='/api/status'){
      const data={groups,versions,job,services:{},selected:{},project:'DNMP'};
      try {
        const env=await readEnv();
        data.selected=config(env);
        data.core=core(env);
        data.project=baseEnv.COMPOSE_PROJECT_NAME||setting(env,'COMPOSE_PROJECT_NAME','dnmp');
        data.services=await inspect();
        await Promise.all(Object.keys(versions).filter(n=>data.services[n]?.state==='running').map(async n=>{
          data.services[n].version=await actual(n).catch(()=>null);
        }));
      } catch(e) {data.offline=e.code==='ENOENT'?'请先执行 node init.mjs 初始化 .env':e.message}
      return send(200,data);
    }
    if(req.method!=='POST'||req.url!=='/api/action') return send(404,{error:'未知请求'});
    let body='';
    for await(const part of req){body+=part;if(body.length>1024)return send(413,{error:'请求过长'})}
    const {action,name,value}=JSON.parse(body);
    if(action==='cancel'){
      if(!job?.busy||job.recovering||job.committing||job.time!==value)return send(409,{error:'任务已结束或正在恢复'});
      job.cancelled=true;
      job.stop?.('操作已取消');
      return send(202,job);
    }
    if(!names.includes(name)&&name!=='core') return send(400,{error:'未知服务'});
    if(action==='logs'&&name!=='core') return send(200,{text:await compose(['logs','--no-color','--tail','100',name])});
    if(!['start','stop','restart','switch'].includes(action)||
       (action==='switch'&&(!Object.hasOwn(versions,name)||!versions[name].includes(value)))) return send(400,{error:'无效操作或版本'});
    if(job?.busy) return send(409,{error:'已有操作正在执行'});
    job={name,action,value,busy:true,stage:'执行中',detail:'',time:Date.now()};
    execute(action,name,value).then(()=>{job.stage='已完成'},e=>{job.stage='执行失败';job.error=e.message})
      .finally(()=>{job.busy=false});
    send(202,job);
  }catch(e){send(400,{error:e.message})}
}).on('error',error=>{
  if(error.code!=='EADDRINUSE')throw error;
  console.error(`端口 ${port} 已被占用，请设置 PANEL_PORT 后重新启动面板。`);
  process.exitCode=1;
}).listen(port,'127.0.0.1',()=>{
  console.log(`DNMP 面板 http://127.0.0.1:${port}`);
  if(!process.env.PANEL_TOKEN) console.log(`访问码：${token}`);
});
