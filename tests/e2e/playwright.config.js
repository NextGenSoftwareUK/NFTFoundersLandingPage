const { defineConfig, devices } = require('@playwright/test');
const engines = { chromium: 'Desktop Chrome', firefox: 'Desktop Firefox', webkit: 'Desktop Safari' };
const sel = process.env.E2E_ENGINE;
const sizes = { desktop: null, tablet: 'iPad (gen 7)', phone: 'Pixel 7' };
const projects = Object.entries(engines).filter(([e]) => !sel || sel === e).flatMap(([browserName, desk]) => Object.entries(sizes).map(([size, dev]) => {
  const { defaultBrowserType, isMobile, ...o } = devices[dev || desk]; return { name: browserName + '-' + size, use: { ...o, browserName, ...(browserName === 'firefox' ? {} : { isMobile }), ...(dev ? {} : { viewport: { width: 1440, height: 900 } }) } };
}));
module.exports = defineConfig({ testDir: '.', timeout: 60000, workers: 3, expect: { timeout: 15000 }, projects, use: { baseURL: 'http://127.0.0.1:4173' }, webServer: { command: 'node serve.js', cwd: __dirname, url: 'http://127.0.0.1:4173/index.html', reuseExistingServer: true } });
