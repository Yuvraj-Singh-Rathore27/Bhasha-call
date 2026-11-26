// Browser test: two real Chrome windows sign up, become friends and call each
// other (ring, answer, translate, hang up, decline, cancel, call at once).
// Catches problems in public/app.js that `npm test` (server only) can't see.
//
//   npm run test:browser                 -> starts a temporary local server
//   node scripts/e2e-calls.js <url> <userA> <passA> <userB> <passB>
//                                         -> runs against a live site with existing accounts
// Needs Google Chrome; set CHROME_PATH if it isn't in the usual place.
const puppeteer = require('puppeteer-core');
const os = require('os');
const path = require('path');
const fs = require('fs');

let [base, userA, passA, userB, passB] = process.argv.slice(2);
const REGISTER = !base;
if (REGISTER) [userA, passA, userB, passB] = ['e2e_english', 'secret1', 'e2e_hindi', 'secret1'];
const CHROME = process.env.CHROME_PATH || [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].find((p) => fs.existsSync(p));
if (!CHROME) { console.error('Chrome not found. Set CHROME_PATH.'); process.exit(1); }

// No URL given: run our own server in memory with the mock translator.
async function startLocalServer() {
  Object.assign(process.env, { DB_FILE: ':memory:', DATABASE_URL: '', TRANSLATOR: 'mock', TRANSLATOR_LIVE: 'mock', TRANSLATOR_FALLBACK: '', VAPID_PUBLIC_KEY: '' });
  const { server } = require('../src/server');
  await require('../src/store').init();
  await new Promise((r) => server.listen(0, r));
  return `http://localhost:${server.address().port}`;
}
const results = [];
const t0 = Date.now();
const log = (...a) => console.log(`${String(Date.now() - t0).padStart(6)}ms`, ...a);
const pass = (name) => { results.push([name, true]); log('PASS', name); };
const failStep = (name, why) => { results.push([name, false, why]); log('FAIL', name, '-', why); };

async function launch(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bc-${name}-`));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    userDataDir: dir,
    args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--no-first-run'],
  });
  const page = await browser.newPage();
  // A fake speech recognizer we control: window.__say(text, isFinal) makes the
  // app receive a result as if the user had said it (real recognition needs a
  // real voice and Google's servers, so it can't be tested reliably here).
  await page.evaluateOnNewDocument(() => {
    window.SpeechRecognition = window.webkitSpeechRecognition = class FakeRecognition {
      start() { window.__sr = this; this.running = true; setTimeout(() => this.onstart?.(), 5); }
      stop() { this.running = false; setTimeout(() => this.onend?.(), 5); }
      abort() { this.stop(); }
    };
    window.__say = (text, isFinal = true) => {
      const sr = window.__sr;
      if (!sr || !sr.running) return false;
      const alt = [{ transcript: text }];
      alt.isFinal = isFinal;
      sr.onresult?.({ resultIndex: 0, results: [alt] });
      return true;
    };
  });
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') page.errors.push(m.text()); });
  await page.goto(base, { waitUntil: 'networkidle2' });
  return { browser, page, name };
}

const visible = (page, id) => page.waitForFunction((i) => {
  const el = document.getElementById(i);
  return el && !el.classList.contains('hidden');
}, { timeout: 15000 }, id);
const hidden = (page, id) => page.waitForFunction((i) => {
  const el = document.getElementById(i);
  return el && el.classList.contains('hidden');
}, { timeout: 15000 }, id);
const text = (page, id) => page.$eval('#' + id, (el) => el.textContent.trim());
const toastText = (page) => page.waitForFunction(() => {
  const t = document.getElementById('toast');
  return !t.classList.contains('hidden') && t.textContent.trim();
}, { timeout: 15000 }).then((h) => h.jsonValue());

async function login(page, user, pass, lang) {
  if (REGISTER) {
    await page.click('#tabSignup');
    await page.type('#authUser', user);
    await page.type('#authName', user);
    await page.type('#authPass', pass);
    await page.select('#authLang', lang);
  } else {
    await page.type('#authUser', user);
    await page.type('#authPass', pass);
  }
  await page.click('#authSubmit');
  await visible(page, 'homeView');
}

async function clickCall(page) {
  try {
    await page.waitForFunction(() => document.querySelector('#friends .item button.primary:not([disabled])'), { timeout: 20000 });
  } catch {
    const state = await page.evaluate(() => ({
      friends: document.getElementById('friends').innerText.replace(/\s+/g, ' '),
      buttons: [...document.querySelectorAll('#friends .item button.primary')].map((b) => b.textContent + (b.disabled ? ' (disabled)' : '')),
      callView: !document.getElementById('callView').classList.contains('hidden'),
      status: document.getElementById('callStatus').textContent,
    }));
    throw new Error('no enabled Call button: ' + JSON.stringify(state));
  }
  await page.click('#friends .item button.primary');
}

async function step(name, fn) {
  try { await fn(); pass(name); } catch (e) { failStep(name, e.message.split('\n')[0]); }
}

(async () => {
  if (REGISTER) base = await startLocalServer();
  const A = await launch('A');
  const B = await launch('B');
  const a = A.page;
  const b = B.page;
  try {
    await step('log in both users', async () => {
      await login(a, userA, passA, 'en');
      await login(b, userB, passB, 'hi');
    });

    if (REGISTER) {
      await step('friend request shows up and is accepted', async () => {
        await a.type('#addUser', userB);
        await a.click('#addForm button');
        await visible(b, 'requestsCard'); // must appear without reloading
        await b.click('#requests .item button.primary');
        await b.waitForFunction(() => document.querySelectorAll('#friends .item').length === 1, { timeout: 15000 });
        await a.waitForFunction(() => document.querySelectorAll('#friends .item').length === 1, { timeout: 15000 });
      });
    }

    await step('A calls B: B sees "A is calling" popup', async () => {
      await clickCall(a);
      await visible(b, 'incoming');
      const who = await text(b, 'inName');
      if (!/calling/i.test(who)) throw new Error('popup text: ' + who);
      log('   B popup:', who, '|', await text(b, 'inInfo'));
    });

    await step('B accepts: both are in the call', async () => {
      await b.click('#acceptBtn');
      await visible(a, 'callView');
      await visible(b, 'callView');
      await a.waitForFunction(() => /🟢|Connecting audio/.test(document.getElementById('callStatus').textContent), { timeout: 15000 });
      log('   A status:', await text(a, 'callStatus'), '| B status:', await text(b, 'callStatus'));
    });

    await step('A types English, B receives it in Hindi', async () => {
      await a.type('#typeInput', 'Hello, how are you?');
      await a.click('#typeForm button');
      const got = await b.waitForFunction(() => document.querySelector('#log .msg.them:not(.interim) .main')?.textContent, { timeout: 15000 });
      log('   B got:', await got.jsonValue());
    });

    await step('B replies in Hindi, A receives it in English', async () => {
      await b.type('#typeInput', 'मैं ठीक हूँ, तुम कहाँ हो?');
      await b.click('#typeForm button');
      const got = await a.waitForFunction(() => document.querySelector('#log .msg.them:not(.interim) .main')?.textContent, { timeout: 15000 });
      log('   A got:', await got.jsonValue());
    });

    await step('A speaks (microphone) -> B gets the translation', async () => {
      await a.waitForFunction(() => window.__sr && window.__sr.running, { timeout: 10000 });
      await a.evaluate(() => { window.__say('good morning my friend', false); window.__say('good morning my friend', true); });
      const got = await b.waitForFunction(() => [...document.querySelectorAll('#log .msg.them:not(.interim)')].map((m) => m.innerText).find((t) => /good morning|सुप्रभात|शुभ/i.test(t)), { timeout: 15000 });
      log('   B got:', (await got.jsonValue()).replace(/\s+/g, ' '));
    });

    await step("A is heard even while B's mic sends noise captions", async () => {
      // B's phone mic picks up room noise: it keeps sending live captions...
      await b.waitForFunction(() => window.__sr && window.__sr.running, { timeout: 10000 });
      await b.evaluate(() => { window.__noise = setInterval(() => window.__say('डिस्क्रिप्शन में जाते', false), 300); });
      await a.waitForFunction(() => document.querySelector('#log .msg.them.interim'), { timeout: 15000 }); // A sees B's captions
      // ...and A speaks at the same time: A's words must still go through.
      await a.evaluate(() => window.__say('see you tomorrow evening', true));
      const got = await b.waitForFunction(() => [...document.querySelectorAll('#log .msg.them:not(.interim)')].map((m) => m.innerText).find((t) => /tomorrow evening|कल शाम/i.test(t)), { timeout: 15000 });
      log('   B got:', (await got.jsonValue()).replace(/\s+/g, ' '));
      await b.evaluate(() => clearInterval(window.__noise));
    });

    await step('A hangs up: both screens go back home with a message', async () => {
      await a.click('#hangBtn');
      await visible(a, 'homeView');
      await visible(b, 'homeView');
      await hidden(b, 'callView');
      log('   B message:', await toastText(b));
    });

    await step('second call right after works (no stuck state)', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await clickCall(b);
      await visible(a, 'incoming');
      await a.click('#acceptBtn');
      await visible(b, 'callView');
      await b.waitForFunction(() => /🟢|Connecting audio/.test(document.getElementById('callStatus').textContent), { timeout: 15000 });
      await b.click('#hangBtn');
      await visible(a, 'homeView');
    });

    await step('B declines: A is told', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await clickCall(a);
      await visible(b, 'incoming');
      await b.click('#declineBtn');
      await visible(a, 'homeView');
      log('   A message:', await toastText(a));
    });

    await step('A cancels while ringing: B\'s popup goes away', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await clickCall(a);
      await visible(b, 'incoming');
      await a.click('#hangBtn');
      await hidden(b, 'incoming');
      log('   B message:', await toastText(b));
    });

    await step('A hangs up instantly (before ringing starts): B is not left ringing', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await clickCall(a);
      await a.click('#hangBtn'); // immediately
      await new Promise((r) => setTimeout(r, 2500));
      const ringing = await b.$eval('#incoming', (el) => !el.classList.contains('hidden'));
      if (ringing) throw new Error('B is still ringing for a call A already hung up');
    });

    await step('both press Call at the same moment: one call connects', async () => {
      await new Promise((r) => setTimeout(r, 1500));
      await Promise.all([clickCall(a), clickCall(b)]);
      await visible(a, 'callView');
      await visible(b, 'callView');
      await Promise.all([
        a.waitForFunction(() => /🟢|Connecting audio/.test(document.getElementById('callStatus').textContent), { timeout: 15000 }),
        b.waitForFunction(() => /🟢|Connecting audio/.test(document.getElementById('callStatus').textContent), { timeout: 15000 }),
      ]);
      await a.click('#hangBtn');
      await visible(b, 'homeView');
    });
  } finally {
    for (const [p, n] of [[a, 'A'], [b, 'B']]) {
      const errs = p.errors.filter((e) => !/favicon|speech|recognition|net::ERR/i.test(e));
      if (errs.length) log(`browser ${n} errors:`, errs.slice(0, 5));
    }
    await A.browser.close();
    await B.browser.close();
    const failed = results.filter((r) => !r[1]);
    console.log(`\n${results.length - failed.length}/${results.length} passed`);
    process.exit(failed.length ? 1 : 0);
  }
})().catch((e) => { console.error('CRASH', e); process.exit(1); });
