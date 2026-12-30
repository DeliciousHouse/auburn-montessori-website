import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {extname} from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer';

test('1024px layout-shift ceiling with fonts deferred 550ms', async () => {
  const types={'.html':'text/html','.css':'text/css','.js':'text/javascript','.woff2':'font/woff2'};
  const server=createServer(async(req,res)=>{
    let path=new URL(req.url,'http://localhost').pathname;
    if(path==='/fees-hours/') path+='index.html';
    try {
      const type=types[extname(path)];
      if(!type || !/^\/(?:fees-hours|_astro|fonts)\/[\w.-]+$/.test(path)) throw new Error();
      const data=await readFile(`dist${path}`);
      res.writeHead(200,{'Content-Type':type}).end(data);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  let browser;
  try {
    const origin=`http://127.0.0.1:${server.address().port}`;
    browser=await puppeteer.launch({executablePath:process.env.CHROME_PATH,headless:true});
    const page=await browser.newPage();
    await page.setViewport({width:1024,height:844,deviceScaleFactor:1});
    await page.setCacheEnabled(false);
    await page.evaluateOnNewDocument(()=>{
      window.shift=[];
      new PerformanceObserver(list=>window.shift.push(...list.getEntries().filter(e=>!e.hadRecentInput).map(e=>[e.startTime,e.value]))).observe({type:'layout-shift',buffered:true});
    });
    const held=[];
    let released=false;
    await page.setRequestInterception(true);
    page.on('request',req=>{
      if(!req.url().startsWith(origin+'/')) return req.abort();
      if(!released&&req.resourceType()==='font') return held.push(req);
      return req.continue();
    });
    assert.equal((await page.goto(origin+'/fees-hours/',{waitUntil:'domcontentloaded'})).status(),200);
    await page.waitForFunction(()=>document.fonts.status==='loading');
    await new Promise(r=>setTimeout(r,550));
    assert.ok(held.length);
    released=true;
    await Promise.all(held.map(req=>req.continue()));
    assert.ok(await page.evaluate(async()=>{await document.fonts.ready;return [...document.fonts].some(f=>f.family==='Inter'&&f.status==='loaded');}));
    await new Promise(r=>setTimeout(r,150));
    const entries=await page.evaluate(()=>window.shift);
    let cls=0, score=0, start=-Infinity, prev=-Infinity;
    for(const [time,value] of entries){
      if(time-prev>=1000||time-start>=5000){start=time;score=0;}
      prev=time;score+=value;cls=Math.max(cls,score);
    }
    assert.ok(Number(cls.toFixed(3))<=.006, `measured CLS ${cls} exceeds 0.006 at 1024px`);
  } finally {await browser?.close();await new Promise(r=>server.close(r));}
});
