import {existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';

if (existsSync('package.json')) {
  const app = spawn('npm', ['run', process.env.NODE_SCRIPT], {stdio: 'inherit'});
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => app.kill(signal));
  }
  app.on('exit', code => process.exit(code ?? 1));
} else {
  createServer((_, res) => res.end(`DNMP Node ${process.version}\n`))
    .listen(Number(process.env.PORT), process.env.HOST);
}
