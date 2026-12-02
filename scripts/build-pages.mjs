import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const output = join(root, '_site');

await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await cp(join(root, 'public'), output, { recursive: true });
await mkdir(join(output, 'server'), { recursive: true });

for (const file of ['GameRoom.js', 'BotController.js', 'deck.js', 'random.js']) {
  await cp(join(root, 'server', file), join(output, 'server', file));
}

const source = await readFile(join(root, 'index.html'), 'utf8');
const marker = '  <script type="module" src="./js/app.js"></script>';
if (!source.includes(marker)) throw new Error('Не найдена точка подключения приложения в index.html.');
const html = source.replace(marker, '  <script>window.UNO_P2P = true;</script>\n' + marker);

await writeFile(join(output, 'index.html'), html);
await writeFile(join(output, '.nojekyll'), '');
console.log('GitHub Pages: статическая версия собрана в _site/.');
