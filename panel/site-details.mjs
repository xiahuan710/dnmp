import {join} from 'node:path';
import {readFile,lstat} from 'node:fs/promises';

// Keep source offsets private. Log options and listen flags follow the first token.
function parse(text){
  const stack=[[]];
  let words=[],start,firstEnd,lastEnd;
  for(const m of text.matchAll(/#[^\n]*|[{};]|(?:\\.|"[^"]*"|'[^']*'|\$\{[\w]+\}|[^\s{};#'"\\])+/g)){
    const token=m[0];
    if(token.startsWith('#'))continue;
    if(token==='}'){if(stack.length>1)stack.pop();words=[];continue}
    if(token===';'||token==='{'){
      const [key,...args]=words,children=[];
      stack.at(-1).push({key,args,children,start,firstEnd,end:lastEnd});
      if(token==='{')stack.push(children);
      words=[];continue;
    }
    lastEnd=m.index+token.length;
    if(words.length===1){start=m.index;firstEnd=lastEnd}
    words.push(token.replace(/^(['"])(.*)\1$/,'$2'));
  }
  return stack[0];
}
const labels=new Map(Object.entries({
  root:'网站目录',alias:'别名目录',index:'默认首页',include:'配置引用',
  ssl_certificate:'证书链',ssl_certificate_key:'私钥路径',fastcgi_pass:'PHP / FastCGI',
  proxy_pass:'反向代理',access_log:'访问日志',error_log:'错误日志',expires:'浏览器缓存',
  proxy_cache:'代理缓存',fastcgi_cache:'FastCGI 缓存',gzip:'Gzip',client_max_body_size:'请求体上限'
}));
const select=(nodes,key)=>nodes.filter(n=>n.key===key);
const endpoint=value=>/^(?:https?:\/\/)?(?:[\w$.-]+|\[[a-f\d:]+\])(?::\d+)?(?:\/[^?#@\s]*)?$/i.test(value)?value:'已隐藏敏感或复杂地址';
export async function siteDetails(text,base){
  const blocks=parse(text),groups=[],ranges=[],fields=[],upstreams=new Map();
  for(const n of select(blocks,'upstream'))upstreams.set(n.args[0],select(n.children,'server').map(s=>endpoint(s.args[0])));
  const mounts=[['/etc/nginx/conf.d/',base],['/var/log/nginx/',join(base,'../../../logs/nginx')],['/ssl/',join(base,'../ssl')]];
  function host(path){
    const mount=mounts.find(([prefix])=>path.startsWith(prefix));
    return mount&&!path.includes('..')?join(mount[1],path.slice(mount[0].length)):path;
  }
  for(const {children} of select(blocks,'server')){
    const rows=[],domains=select(children,'server_name').flatMap(n=>n.args),listen=select(children,'listen').map(n=>n.args.join(' '));
    const listeners=[];
    for(const n of select(children,'listen')){
      const match=/^((?:\[::\]|[\d.]+):)?(\d+)$/.exec(n.args[0]);
      if(!match)continue;
      const field=fields.push({key:'listen',start:n.start,end:n.firstEnd,prefix:match[1]||''})-1;
      listeners.push({field,label:'监听端口',value:match[2],hint:n.args.join(' ')});
    }
    groups.push({domains,listen,listeners,rows});
    async function walk(nodes,scope,vars,included=false){
      const local=new Map(vars);
      for(const n of select(nodes,'set'))if(n.args.length===2&&/^\$\w+$/.test(n.args[0]))local.set(...n.args);
      for(const n of nodes){
        const {key,args}=n;
        if(n.children.length){
          await walk(n.children,[scope,key==='location'?args.join(' '):key].filter(Boolean).join(' → '),local,included);
          continue;
        }
        if(!labels.has(key)||!args.length)continue;
        let value=args[0];
        const row={label:labels.get(key),scope};
        if(['index','expires'].includes(key))value=args.join(' ');
        let editable=!included&&['root','alias','index','ssl_certificate','ssl_certificate_key','access_log','error_log','gzip','client_max_body_size','proxy_cache','fastcgi_cache'].includes(key)&&!value.includes('$');
        if(['proxy_pass','fastcgi_pass'].includes(key)){
          const resolved=value.replace(/^(https?:\/\/)?(\$\w+)/,(_,scheme='',v)=>scheme+(local.get(v)??v));
          value=resolved.startsWith('unix:/')?resolved.split(/[?#]/)[0]:endpoint(resolved.split(/[?#]/)[0]);
          const targets=upstreams.get(value.replace(/^https?:\/\//,'').split('/')[0]);
          editable=!included&&!/[?#@$]/.test(resolved)&&!value.startsWith('已隐藏')&&!value.startsWith('unix:');
          row.initial=value;
          if(editable&&args[0].includes('$'))row.hint='修改后仅此路由使用新地址，不再引用共享变量。';
          if(targets?.length)row.hint='上游节点：'+targets.join(', ');
          if(targets?.length)value+=' → '+targets.join(', ');
        }
        if(key==='expires'&&!included)row.rule=ranges.push({start:n.start,end:n.end,value})-1;
        if(key.startsWith('ssl_certificate')&&!value.startsWith('/')&&!/^[\w./$-]+$/.test(value))value='非文件证书来源';
        if(key==='include'&&['fastcgi_params','fastcgi.conf','mime.types'].includes(value))value='/etc/nginx/'+value;
        row.value=host(value);
        if(editable){
          row.field=fields.push({key,start:n.start,end:key==='index'?n.end:n.firstEnd,mounts})-1;
          if(key==='gzip')row.options=['on','off'];
        }
        if(row.value!==value)row.container=value;
        rows.push(row);
        if(!included&&key==='include'&&/^\/etc\/nginx\/conf\.d\/include\/[\w.-]+\.conf$/.test(value)){
          const dir=await lstat(join(base,'include')).catch(()=>null);
          if(dir?.isDirectory()&&(await lstat(row.value).catch(()=>null))?.isFile()){
            await walk(parse(await readFile(row.value,'utf8')),scope,local,true);
          }
        }
      }
    }
    await walk(children,'',[]);
  }
  return {groups,ranges,fields};
}
