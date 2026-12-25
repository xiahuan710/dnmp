import {readFile,writeFile,readdir,rename,unlink,lstat,mkdir} from 'node:fs/promises';
import {join,resolve,sep} from 'node:path';
import {createHash,randomUUID,X509Certificate,createPrivateKey} from 'node:crypto';
import {siteManager,normalize} from './sites.mjs';
import {siteDetails} from './site-details.mjs';

const hash=s=>createHash('sha256').update(s).digest('hex');
const values=(text,key)=>[...new Set([...text.matchAll(new RegExp(`^[ \\t]*${key}[ \\t]+([^;\\n]+);`,'gm'))].map(m=>m[1].trim()))];
const marker='    return 503; # dnmp-paused\n';
const guard=(ok,msg)=>{if(!ok)throw Error(msg)};
async function fieldValue({key,prefix,mounts},value,web){
  guard(typeof value==='string'&&value.length>0&&value.length<=1024&&!/[\x00-\x1f;{}#"'$]/.test(value),'配置值包含无效字符');
  if(key==='listen'){
    guard(/^\d{1,5}$/.test(value)&&+value>0&&+value<=65535,'端口应为 1–65535');
    return prefix+value;
  }
  if(['root','alias','ssl_certificate','ssl_certificate_key','access_log','error_log'].includes(key)){
    const log=key.endsWith('_log'),dir=key==='root'||key==='alias';
    if(key==='access_log'&&value==='off')return value;
    const roots=dir?[web]:log?[mounts[1][1]]:[web,mounts[0][1],mounts[2][1]];
    const root=roots.find(p=>value.startsWith(p+sep));
    const relative=root&&value.slice(root.length+1).split(sep).join('/');
    guard(relative&&/^[\w./-]+$/.test(relative)&&!relative.split('/').some(s=>s==='..'||s==='.'),'路径必须位于网站、证书或日志对应的挂载目录内');
    if(log)guard(value.endsWith('.log'),'日志文件名必须以 .log 结尾');
    if(!dir&&!log)guard(/\.(crt|pem|key|cer)$/i.test(value),'证书或私钥文件后缀无效');
    const parts=relative.split('/').filter(Boolean);
    guard(parts.length&& (dir||!value.endsWith('/')),'路径无效');
    let current=root;
    for(const [i,part] of parts.entries()){
      current=join(current,part);
      const stat=await lstat(current).catch(e=>{if(e.code!=='ENOENT')throw e});
      if(i===parts.length-1&&!dir)guard(stat?.isFile()||(!stat&&log),'文件不存在或不是普通文件');
      else guard(stat?.isDirectory(),'目录不存在或使用了符号链接');
    }
    const mount=mounts.find(([,p])=>p===root);
    return mount?mount[0]+relative:value;
  }
  const patterns={
    index:/^[\w-][\w.-]*(?: +[\w-][\w.-]*)*$/,
    client_max_body_size:/^\d{1,10}[kKmMgG]?$/,gzip:/^(on|off)$/,
    proxy_cache:/^[\w-]+$/,fastcgi_cache:/^[\w-]+$/,
    proxy_pass:/^https?:\/\/(?:[\w.-]+|\[[\da-fA-F:]+\])(?::\d{1,5})?(?:\/[\w./%~-]*)?$/,
    fastcgi_pass:/^(?:[\w.-]+|\[[\da-fA-F:]+\])(?::\d{1,5})?$/
  };
  guard(patterns[key]?.test(value),`${key} 格式无效`);
  return value;
}
async function replace(file,text){
  const tmp=file+'.'+randomUUID();
  await writeFile(tmp,text,{flag:'wx',mode:0o600});
  try{await rename(tmp,file)}finally{await unlink(tmp).catch(()=>{})}
}
export function adoptedSites({base,web,php,backup,reload}){
  const managed=siteManager('',reload,{base,web:join(web,'dnmp-sites'),php});
  async function scan(){
    const native=await managed.list(),files=new Map();
    const sites=[];
    for(const name of (await readdir(base)).sort()){
      if(!/^[\w.-]+\.conf$/.test(name)||name==='zz-dnmp-sites.conf')continue;
      const file=join(base,name);
      guard((await lstat(file)).isFile(),'配置不是普通文件');
      const text=await readFile(file,'utf8');
      const {groups,ranges,fields}=await siteDetails(text,resolve(base));
      const domains=[...new Set(groups.flatMap(g=>g.domains).filter(d=>/^[\w.-]+$/.test(d)&&d!=='_'))];
      if(!domains.length)continue;
      const rows=groups.flatMap(g=>g.rows);
      const entries=label=>[...new Set(rows.filter(r=>r.label===label).map(r=>r.value))];
      const modes=[entries('反向代理').length?'反向代理':'',entries('PHP / FastCGI').length?'PHP':''].filter(Boolean);
      const site={id:name,legacy:true,domains,groups,file,dir:entries('网站目录').join(' · '),ssl:!!entries('证书链').length,
        singleCert:entries('证书链').length===1&&entries('私钥路径').length===1&&['ssl_certificate','ssl_certificate_key'].every(k=>values(text,k).length===1),
        enabled:!text.includes(marker),caches:entries('浏览器缓存'),mode:modes.join(' / ')||'静态'};
      sites.push(site);files.set(name,{file,text,site,ranges,fields});
    }
    const added=native.sites.map(s=>({...s,file:join(base,'zz-dnmp-sites.conf'),directory:join(web,'dnmp-sites',s.dir),
      ...(s.cert?{chainPath:join(base,s.cert+'.crt'),keyPath:join(base,s.cert+'.key')}:{})}));
    return {native,files,sites:[...sites,...added],revision:hash(native.revision+[...files].map(([n,f])=>n+hash(f.text)).join('|'))};
  }
  async function change(input,port){
    const {native,files,revision}=await scan();
    guard(input?.revision===revision,'站点配置已变更，请刷新');
    const old=files.get(input.id);
    if(!old){
      if(!input.remove){
        const {domains}=normalize(input);
        guard(![...files.values()].some(f=>f.site.domains.some(d=>domains.includes(d))),'域名已由原站点绑定');
      }
      return managed.change({...input,revision:native.revision},port);
    }
    const {file,text,site,ranges,fields}=old;
    const edits=[];
    for(const [id,value] of Object.entries(input.edits??{})){
      guard(/^(0|[1-9]\d*)$/.test(id)&&fields[id],'未知配置项');
      const field=fields[id];
      guard(!field.key.startsWith('ssl_certificate')||!(input.chain||input.key),'修改证书路径和上传证书请分开操作');
      edits.push({...field,value:await fieldValue(field,value,resolve(web))});
    }
    let next=text;
    if(input.remove)throw Error('接管站点仅支持停用');
    if(input.expiry)guard(ranges.length===1&&!input.rules,'请单独选择缓存规则');
    const rules=input.expiry?{0:input.expiry}:input.rules;
    if(rules){
      for(const [id,value] of Object.entries(rules).sort(([a],[b])=>Number(b)-Number(a))){
        guard(/^(0|[1-9]\d*)$/.test(id)&&ranges[id]&&['off','1d','7d','30d','365d'].includes(value),'缓存选项无效');
        const r=ranges[id];
        if(r.value!==value)edits.push({...r,value});
      }
    }
    for(const r of edits.sort((a,b)=>b.start-a.start))next=next.slice(0,r.start)+r.value+next.slice(r.end);
    if(typeof input.enabled==='boolean'&&input.enabled!==site.enabled){
      if(!input.enabled){
        const blocks=text.match(/^server[ \t]*\{[ \t]*\n/gm)||[];
        guard(blocks.length&&blocks.length===(text.match(/^[ \t]*server_name[ \t]/gm)||[]).length,'站点结构复杂，无法自动停用');
        next=next.replace(/^server[ \t]*\{[ \t]*\n/gm,m=>m+marker);
      }else next=text.replaceAll(marker,'');
    }
    if(input.chain||input.key){
      guard(site.singleCert,'多证书或引用配置需分别处理');
      let cert;
      try{
        cert=new X509Certificate(input.chain);
        guard(cert.checkPrivateKey(createPrivateKey(input.key)),'密钥不匹配');
      }catch{throw Error('证书或私钥无效')}
      guard(site.ssl&&Date.parse(cert.validFrom)<=Date.now()&&Date.parse(cert.validTo)>Date.now()&&site.domains.every(d=>cert.checkHost(d)),'请提供有效且覆盖本站全部域名的证书');
      const id=randomUUID();
      for(const [field,ext,data] of [['ssl_certificate','crt',input.chain],['ssl_certificate_key','key',input.key]]){
        guard(values(text,field).length===1,'多证书配置需单独处理');
        await writeFile(join(base,id+'.'+ext),data,{mode:0o600,flag:'wx'});
        next=next.replace(new RegExp(`^([ \\t]*${field}[ \\t]+)[^;\\n]+;`,'gm'),`$1/etc/nginx/conf.d/${id}.${ext};`);
      }
    }
    guard(next!==text,'没有需要保存的修改');
    await mkdir(backup,{recursive:true,mode:0o700});
    await writeFile(join(backup,`${Date.now()}-${site.id}`),text,{flag:'wx',mode:0o600});
    guard((await scan()).revision===revision,'站点配置已变化');
    await replace(file,next);
    try{await reload()}catch(e){
      guard(await readFile(file,'utf8')===next,'配置被外部修改，请核对备份');
      await replace(file,text);await reload();
      throw Error('重载失败，已恢复原配置：'+e.message);
    }
  }
  return {change,async list(){const {sites,revision}=await scan();return {sites,revision}}};
}
