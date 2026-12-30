// 推送前的本机快检：把 CI 里最常因为小疏漏而失败、又不需要浏览器和服务器的几项先跑一遍，
// 大约半分钟。在 server/ 下运行 npm run precheck。全部测试仍由 CI 跑（scripts/ci-checks.sh）。
import {spawn, execFileSync} from 'node:child_process';

// 和 CI 用同一个时区（scripts/ci-checks.sh）
process.env.TZ = process.env.CI_TZ || 'Asia/Shanghai';
const bin = name => 'node_modules/.bin/' + name + (process.platform === 'win32' ? '.cmd' : '');
const artifacts = ['../Ardelva/Resources/WebEmbed', '../Ardelva/Resources/ArdelvaCore.js'];

function run(label, command, args) {
  const started = Date.now();
  return new Promise(resolve => {
    const child = spawn(command, args, {stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32'});
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', error => resolve({label, ok: false, output: String(error), seconds: 0}));
    child.on('close', code => resolve({label, ok: code === 0, output, seconds: Math.round((Date.now() - started) / 1000)}));
  });
}

// 重新构建 App 内置的两个产物，和提交的不一样就是过期了。
async function builtArtifacts() {
  const started = Date.now();
  for (const config of ['vite.embed.config.ts', 'vite.core.config.ts']) {
    const built = await run('', bin('vite'), ['build', '-c', config]);
    if (!built.ok) return {...built, label: 'App 内置网页和规则包能构建'};
  }
  const changed = execFileSync('git', ['status', '--porcelain', '--', ...artifacts], {encoding: 'utf8'});
  return {
    label: 'App 内置网页和规则包没过期',
    ok: !changed,
    output: changed && changed + '\n已经重新构建，把上面这些文件一起提交即可。\n',
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

const results = await Promise.all([
  run('类型检查（服务器）', bin('tsc'), ['--noEmit']),
  run('类型检查（网页）', bin('tsc'), ['--noEmit', '-p', 'tsconfig.web.json']),
  run('设计刻度、三端英文、测试登记等静态检查', bin('tsx'), ['--test', '--test-reporter=dot',
    'test/i18n-consistency.test.ts', 'test/design-tokens.test.ts', 'test/web-boundaries.test.mjs',
    'test/ci-coverage.test.ts', 'test/tool-titles.test.ts', 'test/ci-scope.test.mjs']),
  builtArtifacts(),
]);

for (const {label, ok, output, seconds} of results) {
  console.log(`${ok ? '✓' : '✗'} ${label}（${seconds} 秒）`);
  if (!ok) console.log(output.trimEnd().split('\n').map(line => '    ' + line).join('\n'));
}
if (results.some(result => !result.ok)) {
  console.log('\n快检没通过，修好再推送。');
  process.exit(1);
}
console.log('\n快检通过。');
