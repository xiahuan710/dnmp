import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {siteManager,normalize,renderSites} from '../panel/sites.mjs';

const sample={domains:'Demo.test www.demo.test',dir:'demo/public',mode:'php',limit:64,cache:7,welcome:true};
async function manager(t,load=async()=>{}){
  await mkdir('.tools',{recursive:true});
  const root=await mkdtemp(join('.tools','site-test-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return {...siteManager(root,load),root};
}
test('网站目录和域名限制',()=>{
  for(const dir of ['../www','a/../b','/tmp','C:\\tmp','demo//public','con','demo;'])
    assert.throws(()=>normalize({...sample,dir}),/目录/);
  for(const domains of ['127.0.0.1','test;.com','bad..test','*.test'])
    assert.throws(()=>normalize({...sample,domains}),/域名/);
});
test('静态和 SPA 不执行 PHP，停用返回 503',()=>{
  const config=opts=>renderSites([normalize({...sample,...opts})],8443);
  assert.match(config({}),/expires 7d/);
  assert.match(config({mode:'spa'}),/\/index.html =404;/);
  assert.doesNotMatch(config({mode:'static'}),/fastcgi_pass/);
  assert.match(config({cache:0}),/no-store/);
  assert.match(config({enabled:false}),/return 503/);
});
test('拒绝旧版本、重复域名和缺失证书，删除保留文件',async t=>{
  const m=await manager(t);
  const first={...sample,revision:(await m.list()).revision};
  await m.change(first,8443);
  await assert.rejects(m.change(first,8443),/已变化/);
  const {revision,sites:[site]}=await m.list();
  await assert.rejects(m.change({...sample,revision},8443),/其他网站/);
  await assert.rejects(m.change({...site,revision,ssl:true},8443),/证书链/);
  await m.change({id:site.id,revision,remove:true},8443);
  assert.equal((await m.list()).sites.length,0);
  assert.match(await readFile(join(m.root,'sites/demo/public/index.html'),'utf8'),/网站已创建/);
});
test('原样重新保存也必须确认新一代 Nginx 已接管',async t=>{
  const generations=[];
  const m=await manager(t,async id=>generations.push(id));
  await m.change({...sample,revision:(await m.list()).revision},8443);
  const old=await m.list();
  const input={...old.sites[0],revision:old.revision};
  await m.change(input,8443);
  assert.notEqual(generations[0],generations[1]);
  await assert.rejects(m.change(input,8443),/已变化/);
});
for(const fail of [false,true])test(`重载期间外部更新网站配置不被覆盖：fail=${fail}`,async t=>{
  const external=renderSites([],8443);
  const m=await manager(t,async()=>{
    await writeFile(join(m.root,'data/sites/websites.conf'),external);
    if(fail)throw Error('reload');
  });
  await assert.rejects(m.change({...sample,revision:(await m.list()).revision},8443),/已保留现场/);
  assert.equal(await readFile(join(m.root,'data/sites/websites.conf'),'utf8'),external);
  await assert.rejects(readFile(join(m.root,'sites/demo/public/index.html')),{code:'ENOENT'});
});
for(const mode of ['reload-error','external'])test(`恢复网站时不能误报成功：${mode}`,async t=>{
  const external=renderSites([],8443);
  const m=await manager(t,async generation=>{
    if(generation)throw Error('发布失败');
    if(mode==='reload-error')throw Error('重载失败');
    await writeFile(join(m.root,'data/sites/websites.conf'),external);
  });
  await assert.rejects(m.change({...sample,revision:(await m.list()).revision},8443),
    mode==='external'?/未能确认.*再次变化/:/未能确认.*重载失败/);
  if(mode==='external')assert.equal(await readFile(join(m.root,'data/sites/websites.conf'),'utf8'),external);
});
test('首次发布与编辑重载失败均恢复原配置',async t=>{
  let fail=true,active;
  const m=await manager(t,async hash=>{
    if(hash&&fail){fail=false;throw Error('reload')}
    active=hash;
  });
  const before=await m.list(),input={...sample,revision:before.revision};
  await assert.rejects(m.change(input,8443),/已恢复/);
  assert.deepEqual(await m.list(),before);
  await assert.rejects(readFile(join(m.root,'sites/demo/public/index.html')),{code:'ENOENT'});
  fail=false;await m.change(input,8443);
  const expected=active;
  const saved=await m.list();
  fail=true;
  await assert.rejects(m.change({...saved.sites[0],cache:30,revision:saved.revision},8443),/已恢复/);
  assert.deepEqual(await m.list(),saved);
  assert.equal(active,expected);
});
