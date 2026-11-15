// Renderer decode micro-benchmark: what is the cheapest way to turn a JPEG tile into canvas pixels?
//   env -u ELECTRON_RUN_AS_NODE DISPLAY=:99 npx electron test/perf-decode.js --no-sandbox --disable-gpu
// Compares createImageBitmap(Blob) per tile, createImageBitmap on a batch with Promise.all, and WebCodecs ImageDecoder. Reports wall ms per tile
// and renderer CPU (from /proc) per tile. Tiles: 64x64 noisy JPEGs (~1.7 KB) and 256x128 (~15 KB).
const { app, BrowserWindow, nativeImage } = require('electron');
const P = require('./perf-common');
function jpeg(w, h, v) { const px = Buffer.alloc(w * h * 4); for (let i = 0; i < px.length; i += 4) { const n = (Math.random() * 60) | 0; px[i] = (i * 3 + v * 20 + n) & 255; px[i + 1] = (i + v * 40 + n) & 255; px[i + 2] = ((i >> 3) + n) & 255; px[i + 3] = 255; } return nativeImage.createFromBitmap(px, { width: w, height: h }).toJPEG(60); }
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 800, height: 600, webPreferences: { sandbox: true } });
  await win.loadURL('data:text/html,<canvas id=c width=1280 height=800></canvas>');
  const pid = win.webContents.getOSProcessId();
  for (const [w, h] of [[64, 64], [256, 128]]) {
    const b64 = [0, 1, 2, 3].map((v) => jpeg(w, h, v).toString('base64'));
    const N = w === 64 ? 3000 : 1000;
    const code = `(async()=>{
      const ctx=document.getElementById('c').getContext('2d',{alpha:false});
      const tiles=${JSON.stringify(b64)}.map(s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0)));
      const N=${N}, out={};
      const run=async(name,fn)=>{ const t=performance.now(); await fn(); out[name]=performance.now()-t; };
      await run('warm',async()=>{for(let i=0;i<50;i++){const b=await createImageBitmap(new Blob([tiles[i&3]],{type:'image/jpeg'}));ctx.drawImage(b,0,0);b.close();}});
      const t0=performance.now();
      await run('bitmap-sequential',async()=>{for(let i=0;i<N;i++){const b=await createImageBitmap(new Blob([tiles[i&3]],{type:'image/jpeg'}));ctx.drawImage(b,(i%20)*64,0);b.close();}});
      await run('bitmap-parallel-batch16',async()=>{for(let i=0;i<N;i+=16){const ps=[];for(let j=0;j<16;j++)ps.push(createImageBitmap(new Blob([tiles[(i+j)&3]],{type:'image/jpeg'})));const bs=await Promise.all(ps);bs.forEach((b,j)=>{ctx.drawImage(b,(j%20)*64,0);b.close();});}});
      const OPT={colorSpaceConversion:'none',premultiplyAlpha:'none',imageOrientation:'none'};
      await run('bitmap-batch16-opts(no colorspace/premult)',async()=>{for(let i=0;i<N;i+=16){const ps=[];for(let j=0;j<16;j++)ps.push(createImageBitmap(new Blob([tiles[(i+j)&3]],{type:'image/jpeg'}),OPT));const bs=await Promise.all(ps);bs.forEach((b,j)=>{ctx.drawImage(b,(j%20)*64,0);b.close();});}});
      await run('bitmap-batch16-opts-noblobtype',async()=>{for(let i=0;i<N;i+=16){const ps=[];for(let j=0;j<16;j++)ps.push(createImageBitmap(new Blob([tiles[(i+j)&3]]),OPT));const bs=await Promise.all(ps);bs.forEach((b,j)=>{ctx.drawImage(b,(j%20)*64,0);b.close();});}});
      await run('bitmap-batch64-opts',async()=>{for(let i=0;i<N;i+=64){const ps=[];for(let j=0;j<64;j++)ps.push(createImageBitmap(new Blob([tiles[(i+j)&3]],{type:'image/jpeg'}),OPT));const bs=await Promise.all(ps);bs.forEach((b,j)=>{ctx.drawImage(b,(j%20)*64,0);b.close();});}});
      if(typeof ImageDecoder!=='undefined') await run('imagedecoder-batch16',async()=>{for(let i=0;i<N;i+=16){const ps=[];for(let j=0;j<16;j++){const d=new ImageDecoder({type:'image/jpeg',data:tiles[(i+j)&3]});ps.push(d.decode().then(r=>{d.close();return r.image;}));}const fs=await Promise.all(ps);fs.forEach((f,j)=>{ctx.drawImage(f,(j%20)*64,0);f.close();});}});
      return out;})()`;
    for (const label of ['A', 'B']) { // run twice: second pass shows steady state
      const s0 = P.snap(win.webContents.getOSProcessId ? process.pid : process.pid);
      const out = await win.webContents.executeJavaScript(code);
      const s1 = P.snap(process.pid);
      const cpuMs = (((s1.renderer || {}).ticks || 0) - ((s0.renderer || {}).ticks || 0)) * 10;
      console.log(`${w}x${h} pass ${label}: ` + Object.entries(out).filter(([k]) => k !== 'warm').map(([k, v]) => `${k}=${(v / N * 1000).toFixed(0)}us/tile`).join('  ') + `  renderer CPU total=${cpuMs}ms for ${Object.keys(out).length - 1}x${N} tiles`);
    }
  }
  app.exit(0);
});
