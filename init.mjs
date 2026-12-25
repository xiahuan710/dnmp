import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const file = name => new URL(name, import.meta.url);
let config = await readFile(file('.env.example'), 'utf8');
for (const key of ['MYSQL_PASSWORD', 'MYSQL_ROOT_PASSWORD', 'MONGO_PASSWORD', 'RABBIT_PASSWORD']) {
  const field = new RegExp(`^${key}=$`, 'm');
  if (!field.test(config)) throw new Error(`模板缺少空白项 ${key}`);
  config = config.replace(field, `${key}=${randomBytes(24).toString('hex')}`);
}
try {
  await writeFile(file('.env'), config, { flag: 'wx', mode: 0o600 });
  console.log('已创建 .env');
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
  console.log('.env 已存在，保留原配置');
}
