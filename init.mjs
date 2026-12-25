import { randomBytes } from 'node:crypto';
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

const file = name => new URL(name, import.meta.url);
let config = await readFile(file('.env.example'), 'utf8');
if(process.argv.includes('--audit')){
  const project=process.env.COMPOSE_PROJECT_NAME||'';
  if(!/^dnmp_audit[a-z0-9_]+$/.test(project))throw Error('需要独立的 dnmp_audit 测试项目名');
  config=config.replace(/^COMPOSE_PROJECT_NAME=.*$/m,`COMPOSE_PROJECT_NAME=${project}`);
}
for (const key of ['MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'MONGO_PASSWORD', 'RABBIT_PASSWORD','REDIS_ADMIN_PASSWORD']) {
  const field = new RegExp(`^${key}=$`, 'm');
  if (!field.test(config)) throw new Error(`模板缺少空白项 ${key}`);
  config = config.replace(field, `${key}=${randomBytes(24).toString('hex')}`);
}
try {
  await writeFile(file('.env'), config, { flag: 'wx', mode: 0o600 });
  console.log('已创建 .env');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  if(process.argv.includes('--audit'))throw Error('测试初始化需要全新目录，不能覆盖已有 .env');
  const current=await readFile(file('.env'),'utf8');
  if(!Object.hasOwn(parseEnv(current),'REDIS_ADMIN_PASSWORD')){
    const line=config.match(/^REDIS_ADMIN_PASSWORD=[a-f0-9]+$/m)[0];
    await appendFile(file('.env'),`${current.endsWith('\n')?'':'\n'}${line}\n`);
    console.log('已补充 REDIS_ADMIN_PASSWORD，保留原配置');
  }else console.log('.env 已存在，保留原配置');
}
