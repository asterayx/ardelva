import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';

// Only repair an identified host dependency problem. A crash, timeout or test
// failure must be visible to CI, not retried after a system package upgrade.
export async function ensureChromium(probe, installDependencies) {
  try {
    await probe();
  } catch (error) {
    if (!/Host system is missing dependencies|error while loading shared libraries|Missing libraries:/i.test(error.message)) throw error;
    await installDependencies();
    await probe();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const {chromium} = await import('playwright');
  const playwright = (...args) => execFileSync('node_modules/.bin/playwright',args,{stdio:'inherit'});
  // The locked CLI checks revisions and fills missing binaries on a cache miss.
  playwright('install','--only-shell','chromium');
  await ensureChromium(async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<p>知识库</p>');
      console.log('Chromium ready',browser.version());
    } finally {
      await browser.close();
    }
  }, () => {
    console.log('Chromium needs additional host libraries. Running Playwright install-deps.');
    playwright('install-deps','chromium');
  });
}
