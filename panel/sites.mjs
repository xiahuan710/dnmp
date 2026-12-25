import {createHash,randomUUID,X509Certificate,createPrivateKey} from 'node:crypto';
import {mkdir,readFile,writeFile,rename,unlink,lstat,readdir} from 'node:fs/promises';
import {join} from 'node:path';

const digest=text=>createHash('sha256').update(text).digest('hex');
const requireValue=(valid,message)=>{if(!valid)throw Error(message)};
const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export function normalize(input){
  const domains=[...new Set(String(input.domains||'').toLowerCase().split(/[\s,，]+/).filter(Boolean))];
  requireValue(domains.length&&domains.length<=20&&domains.every(d=>d.length<=253&&
    d.includes('.')&&!/^[\d.]+$/.test(d)&&d.split('.').every(part=>label.test(part))),'请填写有效域名，例如 demo.test，最多 20 个');
  const dir=String(input.dir||'').trim();
  requireValue(dir.length<=180&&dir.split('/').every(p=>/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(p)&&!p.endsWith('.')&&
    !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(p)),'目录必须是 sites 下的相对路径，例如 demo/public');
  requireValue(['php','static','spa'].includes(input.mode),'请选择网站类型');
  const cache=Number(input.cache),limit=Number(input.limit);
  requireValue([0,1,7,30,365].includes(cache)&&Number.isInteger(limit)&&limit>=1&&limit<=1024,'缓存或上传限制无效');
  return {domains,dir,mode:input.mode,cache,limit,enabled:input.enabled!==false,gzip:!!input.gzip,
    ssl:!!input.ssl,redirect:!!input.ssl&&!!input.redirect};
}
export function renderSites(sites,port,generation=digest(randomUUID())){
  requireValue(Number.isInteger(port)&&port>0&&port<=65535,'HTTPS 端口无效');
  return '# '+JSON.stringify(sites)+`\nserver { listen 127.0.0.1:18991; return 200 "${generation}"; }\n`+sites.map(s=>{
    const root=`/srv/sites/${s.dir}`;
    const tls=s.ssl?`listen 443 ssl;
    ssl_certificate /etc/dnmp/${s.cert}.crt;
    ssl_certificate_key /etc/dnmp/${s.cert}.key;
    ssl_protocols TLSv1.2 TLSv1.3;`:'';
    const php=s.mode==='php';
    return `server {
    listen 80;
    server_name ${s.domains.join(' ')};
    ${tls}
    ${!s.enabled?'return 503;':`${s.redirect?`if ($scheme = http) { return 308 https://$host${port===443?'':':'+port}$request_uri; }`:''}
    root ${root};
    disable_symlinks on;
    index ${php?'index.php ':''}index.html;
    client_max_body_size ${s.limit}m;
    gzip ${s.gzip?'on':'off'};
    gzip_types text/css application/javascript application/json image/svg+xml;
    location ~ /\\. { deny all; }
    location ~* \\.(?:env|ini|sql|log|bak|key|pem|conf|phps|phtml|phar)$ { deny all; }
    ${php?`location ~ \\.php$ {
        try_files $uri =404;
        include fastcgi_params;
        fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;
        fastcgi_pass php:9000;
    }`:''}
    location ~* \\.php { deny all; }
    location ~* \\.(?:css|js|mjs|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|mp4)$ {
        try_files $uri =404;
        ${s.cache?`expires ${s.cache}d;`:'add_header Cache-Control "no-store";'}
    }
    location / { try_files $uri $uri/ ${php?'/index.php?$query_string':s.mode==='spa'?'/index.html =404':'=404'}; }`}
}
`;
  }).join('');
}
async function folder(path){
  try{await mkdir(path,{mode:0o755})}catch(e){if(e.code!=='EEXIST')throw e}
  const stat=await lstat(path);
  requireValue(stat.isDirectory()&&!stat.isSymbolicLink(),'网站目录不能使用链接或普通文件');
}
export function siteManager(root,nginx,layout){
  const base=layout?.base||join(root,'data','sites'),file=join(base,layout?'zz-dnmp-sites.conf':'websites.conf');
  async function read(){
    const text=await readFile(file,'utf8').catch(e=>{if(e.code==='ENOENT')return '';throw e});
    const sites=text?JSON.parse(text.split('\n')[0].slice(2)):[];
    return {text,sites,revision:digest(text)};
  }
  async function publish(text){
    const tmp=join(base,randomUUID()+'.tmp');
    try{
      await writeFile(tmp,text,{flag:'wx',mode:0o600});
      await rename(tmp,file);
    }finally{await unlink(tmp).catch(()=>{})}
  }
  async function change(input,port){
    const {text,sites,revision}=await read();
    requireValue(input?.revision===revision,'网站配置已变化，请刷新后重试');
    const old=sites.find(s=>s.id===input.id);
    requireValue(!input.id||old,'网站不存在');
    const next=sites.filter(s=>s!==old);
    const created=[];
    let welcome;
    if(!layout)await folder(join(root,'data'));
    await folder(base);
    try{
      if(input.remove){
        requireValue(old,'请选择网站');
      }else{
        const site={...normalize(input),id:old?.id||randomUUID()};
        requireValue(!next.some(s=>s.domains.some(d=>site.domains.includes(d))),'域名已绑定到其他网站');
        if(site.ssl){
          const replace=!!(input.chain||input.key);
          requireValue(replace||old?.cert,'请同时提供 PEM 证书链和私钥');
          site.cert=replace?randomUUID():old.cert;
          const crt=join(base,site.cert+'.crt'),key=join(base,site.cert+'.key');
          const chain=replace?input.chain:await readFile(crt,'utf8');
          const secret=replace?input.key:await readFile(key,'utf8');
          let cert;
          try{
            cert=new X509Certificate(chain);
            requireValue(cert.checkPrivateKey(createPrivateKey(secret)),'不匹配');
          }catch{throw Error('证书和私钥不匹配，或 PEM 格式无效，请使用未加密私钥')}
          if(site.enabled||replace)requireValue(Date.parse(cert.validFrom)<=Date.now()&&Date.parse(cert.validTo)>Date.now(),'证书尚未生效或已过期');
          requireValue(site.domains.every(d=>cert.checkHost(d)),'证书未覆盖全部绑定域名');
          site.expires=cert.validTo;
          if(replace)for(const [path,value] of [[crt,chain],[key,secret]]){
            await writeFile(path,value,{mode:0o600,flag:'wx'});created.push(path);
          }
        }
        let dir=layout?.web||join(root,'sites');
        await folder(dir);
        for(const part of site.dir.split('/')){dir=join(dir,part);await folder(dir)}
        if(!old&&input.welcome)welcome={dir,domain:site.domains[0]};
        next.push(site);
      }
      requireValue((await read()).revision===revision,'网站配置已变化');
      // 即便域名和参数没变，模板也可能已升级，不能把旧 worker 的响应当作重载成功。
      const generation=digest(randomUUID());
      let candidate=renderSites(next,port,generation);
      if(layout)candidate=candidate.replaceAll('/srv/sites/',layout.web+'/')
        .replaceAll('/etc/dnmp/','/etc/nginx/conf.d/').replaceAll('fastcgi_pass php:9000;',`fastcgi_pass ${layout.php}:9000;`);
      await publish(candidate);
      const stillCurrent=async()=>await readFile(file,'utf8').catch(()=>null)===candidate;
      try{
        await nginx(generation);
        requireValue(await stillCurrent(),'网站配置已被其他程序修改');
        if(welcome&&!(await readdir(welcome.dir)).length){
          const {dir,domain}=welcome;
          await writeFile(join(dir,'index.html'),`<!doctype html><meta charset="utf-8"><title>${domain}</title><h1>${domain}</h1><p>网站已创建</p>`,{flag:'wx',mode:0o644});
        }
      }
      catch(e){
        if(!await stillCurrent()){
          created.length=0;
          throw Error('重载期间网站配置已变化或无法读取，已保留现场，请核对配置和证书');
        }
        try{if(text)await publish(text);else await unlink(file)}
        catch{created.length=0;throw Error('恢复配置失败，已保留新证书，请检查 data/sites')}
        const previous=text.match(/\nserver \{ listen 127\.0\.0\.1:18991; return 200 "([a-f0-9]{64})";/)?.[1];
        try{
          await nginx(previous);
          requireValue((await read()).revision===revision,'恢复期间网站配置再次变化');
        }catch(err){
          created.length=0;
          throw Error(`未能确认网站配置恢复，已保留相关证书，请检查 Nginx：${err.message}`);
        }
        throw Error(`网站配置未生效，已恢复原配置：${e.message}`);
      }
    }catch(e){
      for(const path of created)await unlink(path).catch(()=>{});
      throw e;
    }
    if(old?.cert&&!next.some(s=>s.cert===old.cert)){
      for(const ext of ['crt','key'])await unlink(join(base,`${old.cert}.${ext}`)).catch(()=>{});
    }
  }
  return {change,async list(){const {sites,revision}=await read();return {sites,revision}}};
}
