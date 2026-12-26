import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,readdir} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {adoptedSites} from '../panel/adopt-sites.mjs';
import {phpRecipe} from '../panel/adopt-images.mjs';

test('接管模式为 PHP 8.6 复用校验过的源码构建步骤，保留原运行环境',async()=>{
  const original=`FROM \${PHP85_VERSION}
RUN chmod +x /usr/local/bin/install-php-extensions && \\
  install-php-extensions \${PHP85_EXTENSIONS}
RUN echo composer
WORKDIR /home/www/web
USER www-data`;
  const {source,checksums}=await phpRecipe(original);
  assert.ok(source.endsWith(original.slice(original.indexOf('RUN echo composer'))));
  assert.doesNotMatch(source,/PHP85_EXTENSIONS|php.ini-development/);
  assert.match(source,/sha256sum -c/);
  for(const mod of ['redis','memcached','imagick'])assert.ok(checksums.includes('  '+mod+'-'));
  await assert.rejects(phpRecipe('FROM unknown'),/无法识别/);
});

test('混合编辑按位置保存，保留监听、日志参数和其他路由，失败后完整回滚',async t=>{
  const base=resolve(await mkdtemp('.env.adopt-test-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const file=join(base,'edit.conf'),text=`server {
  listen [::]:443 ssl; server_name a.test;
  set $backend app:8765;
  gzip on; client_max_body_size 16k;
  location /a { proxy_pass http://$backend; expires 7d; }
  location /b { proxy_pass http://$backend; }
  access_log /var/log/nginx/a.log main buffer=16k;
}`;
  await writeFile(file,text);
  let fail=true;
  const mgr=adoptedSites({base,web:base,backup:join(base,'backup'),php:'php85',reload:async()=>{if(fail){fail=false;throw Error('test')}}});
  const {sites:[site],revision}=await mgr.list();
  const {listeners,rows}=site.groups[0];
  const edit=(label)=>rows.find(r=>r.label===label).field;
  const save=edits=>mgr.change({id:site.id,revision,edits,rules:{0:'30d'}});
  await assert.rejects(save({[edit('请求体上限')]:'32k; gzip off'}),/无效/);
  await assert.rejects(save({[edit('访问日志')]:'/tmp/a.log'}),/挂载/);
  const edits={[listeners[0].field]:'8443',[edit('反向代理')]:'http://app:8766',[edit('Gzip')]:'off',[edit('请求体上限')]:'32k',
    [edit('访问日志')]:rows.find(r=>r.label==='访问日志').value.replace('a.log','b.log')};
  await assert.rejects(save(edits),/已恢复/);
  assert.equal(await readFile(file,'utf8'),text);
  await save(edits);
  assert.equal(await readFile(file,'utf8'),text.replace('443','8443').replace('gzip on','gzip off').replace('16k','32k')
    .replace('http://$backend','http://app:8766').replace('7d','30d').replace('a.log','b.log'));
  await assert.rejects(save(edits),/刷新/);
});

test('按域名和路由列出真实路径，独立保存缓存，不返回代理认证信息',async t=>{
  const base=await mkdtemp('.env.adopt-test-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const file=join(base,'multi.conf'),text=`upstream api { server backend:8000; }
server { listen 443 ssl; server_name a.test; ssl_certificate /www/a.crt;
  ssl_certificate_key /www/a.key; # expires 4d;
  location /a { proxy_pass http://api/path?token=secret; expires 30d; }
  location /b { alias /www/files/; expires 7d; }
}
server { server_name b.test; ssl_certificate /www/b.crt; ssl_certificate_key /www/b.key;
  set $origin http://backend:9000; proxy_pass $origin;
  location /private { proxy_pass http://user:secret@host; }
}`;
  await writeFile(file,text);
  const mgr=adoptedSites({base,web:base,backup:join(base,'backup'),php:'php85',reload:async()=>{}});
  const {sites:[site],revision}=await mgr.list();
  assert.doesNotMatch(JSON.stringify(site),/secret/);
  assert.deepEqual(site.groups.map(g=>[g.domains[0],g.rows.find(r=>r.label==='证书链').value]),[['a.test','/www/a.crt'],['b.test','/www/b.crt']]);
  assert.equal(site.singleCert,false);
  assert.ok(site.groups[0].rows.some(r=>r.value==='http://api/path → backend:8000'));
  assert.ok(site.groups[1].rows.some(r=>r.value==='http://backend:9000'));
  await assert.rejects(mgr.change({id:site.id,revision,expiry:'1d'}),/单独/);
  await mgr.change({id:site.id,revision,rules:{1:'1d'}});
  assert.equal(await readFile(file,'utf8'),text.replace('7d','1d'));
});

test('原站点保留代理、拒绝冲突、失败恢复，新增站点独立管理',async t=>{
  const base=await mkdtemp('.env.adopt-test-');
  t.after(()=>rm(base,{recursive:true,force:true}));
  const file=join(base,'a.conf'),text='server {\n server_name a.test www.a.test;\n expires 7d;\n location / { proxy_pass http://origin; }\n}\n';
  await writeFile(file,text);
  let fail=false;
  const sites=adoptedSites({base,backup:join(base,'backup'),php:'php85',web:base,reload:async()=>{if(fail){fail=false;throw Error('test')}}});
  const change=async data=>sites.change({...data,revision:(await sites.list()).revision},443);
  const original=(await sites.list()).sites[0];
  assert.deepEqual(original.domains,['a.test','www.a.test']);
  await change({...original,enabled:false});
  assert.match(await readFile(file,'utf8'),/return 503/);
  await change({...original,enabled:true});
  assert.equal(await readFile(file,'utf8'),text);
  fail=true;
  await assert.rejects(change({id:original.id,expiry:'30d'}),/已恢复/);
  assert.equal(await readFile(file,'utf8'),text);
  await change({id:original.id,expiry:'1d'});
  assert.equal(await readFile(file,'utf8'),text.replace('7d','1d'));
  const input={domains:'a.test',mode:'php',dir:'demo',cache:7,limit:32};
  await assert.rejects(change(input),/绑定/);
  await change({...input,domains:'demo.test'});
  const config=await readFile(join(base,'zz-dnmp-sites.conf'),'utf8');
  assert.match(config,/fastcgi_pass php85:9000/);
  assert.ok((await readdir(join(base,'backup'))).length);
  const added=(await sites.list()).sites.find(s=>!s.legacy);
  await change({id:added.id,remove:true});
  assert.deepEqual((await sites.list()).sites.map(s=>s.id),['a.conf']);
});
