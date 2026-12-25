export const PAGE = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>UOM 适飞空域工作台</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:0;background:#f6f7f9;color:#111}
 header{background:#0f172a;color:#fff;padding:12px 22px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;position:sticky;top:0;z-index:10}
 header b{font-size:15px}
 .badge{padding:4px 10px;border-radius:999px;font-size:12px;background:#334155;color:#e2e8f0}
 .badge.ok{background:#059669}.badge.err{background:#dc2626}.badge.busy{background:#d97706}
 main{max-width:1240px;margin:0 auto;padding:14px;display:grid;grid-template-columns:1fr 1fr;gap:12px}
 @media(max-width:960px){main{grid-template-columns:1fr}}
 .card{background:#fff;border:1px solid #e5e7eb;border-radius:12px;padding:14px}
 .full{grid-column:1/-1}
 h2{margin:0 0 8px;font-size:15px}
 .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:6px 0}
 input,select{padding:7px 8px;border:1px solid #d1d5db;border-radius:8px;font-size:13px}
 input[type=number]{width:84px}
 button{cursor:pointer;border:0;border-radius:8px;padding:8px 12px;background:#2563eb;color:#fff;font-size:13px}
 button:disabled{opacity:.45;cursor:not-allowed}
 button.secondary{background:#eef2ff;color:#1e3a8a}
 button.ghost{background:#f1f5f9;color:#334155}
 .muted{color:#6b7280;font-size:12px}
 .ok{color:#059669}.err{color:#dc2626}
 table{width:100%;border-collapse:collapse;font-size:13px}
 th,td{text-align:left;padding:6px;border-bottom:1px solid #eef0f2}
 #map{width:100%;height:480px;border-radius:10px;border:1px solid #d1d5db;display:block;cursor:crosshair;background:#e5e7eb}
 code{background:#f3f4f6;padding:1px 5px;border-radius:4px}
 .path{font-family:ui-monospace,Consolas,monospace;font-size:12px;background:#f8fafc;border:1px solid #e5e7eb;border-radius:6px;padding:5px 8px;word-break:break-all}
 .bar{height:14px;background:#e5e7eb;border-radius:999px;overflow:hidden;margin:8px 0}
 .bar>div{height:100%;width:0;background:linear-gradient(90deg,#2563eb,#38bdf8);transition:width .3s}
 .big{font-size:20px;font-weight:600}
</style></head>
<body>
<header>
  <b>UOM 适飞空域工作台</b>
  <span id="authBadge" class="badge">未登录</span>
  <span id="fetchBadge" class="badge" style="display:none">抓取中</span>
  <span id="who" class="muted" style="color:#cbd5e1"></span>
  <span style="flex:1"></span>
  <button class="ghost" onclick="showLogin()" id="loginToggle">登录</button>
  <button class="ghost" onclick="logout()" id="logoutBtn">退出</button>
</header>
<main>
  <div class="card full" id="loginCard">
    <div class="row">
      <b>登录 UOM</b>
      <img id="captchaImg" alt="图形验证码" style="height:38px;border:1px solid #ddd;border-radius:6px;cursor:pointer" onclick="newCaptcha()" title="点击换一张">
      <button class="secondary" onclick="newCaptcha()">换一张</button>
      <input id="phone" placeholder="手机号" style="width:130px">
      <input id="captchaCode" placeholder="图形验证码" style="width:110px">
      <button onclick="sendSms()">发送短信</button>
      <input id="smsCode" placeholder="短信验证码" style="width:120px">
      <button onclick="login()">登录</button>
      <span id="loginMsg" class="muted"></span>
    </div>
    <div class="muted">登录在本地完成，token 只保存在本机 data/auth.json，不会下发给浏览器。刷新页面不会掉登录。</div>
  </div>

  <div class="card full">
    <div class="row">
      <b>在地图上框选抓取范围</b>
      <select id="basemap" onchange="redrawMap()">
        <option value="osm">OpenStreetMap</option>
        <option value="tdt">天地图（需 tk）</option>
      </select>
      <input id="tdtTk" placeholder="天地图 tk" style="width:160px">
      <select id="mode" onchange="mapMode()">
        <option value="select">拖拽框选</option>
        <option value="pan">拖拽平移</option>
      </select>
      <button class="ghost" onclick="zoomBy(1)">＋</button>
      <button class="ghost" onclick="zoomBy(-1)">－</button>
      <button class="ghost" onclick="useChina()">全国</button>
      <button class="ghost" onclick="useChangsha()">长沙示例</button>
      <span class="muted">滚轮缩放；框选后自动填入下方经纬度</span>
    </div>
    <canvas id="map" width="1000" height="480"></canvas>
    <div class="row">
      <input id="minLng" placeholder="minLng" style="width:92px">
      <input id="minLat" placeholder="minLat" style="width:92px">
      <input id="maxLng" placeholder="maxLng" style="width:92px">
      <input id="maxLat" placeholder="maxLat" style="width:92px">
      <span id="bboxInfo" class="muted"></span>
    </div>
  </div>

  <div class="card">
    <h2>抓取设置（从 UOM 在线抓取）</h2>
    <div class="muted">这里是从 UOM 官方 WMS 下载数据；「导入已有文件」是另一条离线路径，两者互不影响。</div>
    <div class="row">
      <input id="fetchName" placeholder="工作文件名称（可留空）" style="width:200px">
      <label class="muted">尺寸</label>
      <select id="size"><option>512</option><option selected>1024</option><option>2048</option></select>
    </div>
    <div class="row">
      <label class="muted">QPS</label><input id="qps" type="number" value="30" min="1" max="30">
      <label class="muted">重试</label><input id="retries" type="number" value="5" min="0" max="10" style="width:60px">
      <label class="muted">级别</label>
      <input id="minZoom" type="number" value="3" min="0" max="18" style="width:60px">-
      <input id="maxZoom" type="number" value="15" min="0" max="18" style="width:60px">
    </div>
    <div class="row">
      <label class="muted"><input id="resume" type="checkbox"> 续传已有工作文件</label>
      <select id="resumeFile"><option value="">（选择 uom-wms 文件）</option></select>
      <label class="muted"><input id="autoExport" type="checkbox" checked> 抓完自动导出 App 包</label>
    </div>
    <div class="row">
      <button id="startBtn" onclick="startFetch()">开始抓取</button>
      <span id="estimate" class="muted"></span>
    </div>
    <div class="muted">数据目录：<span id="dataDir" class="path"></span></div>
    <div class="row"><button class="secondary" onclick="reveal('data')">打开数据目录</button><button class="secondary" onclick="reveal('exports')">打开导出目录</button></div>
  </div>

  <div class="card">
    <h2>抓取状态</h2>
    <div class="big" id="stateTitle">空闲</div>
    <div class="bar"><div id="progressBar"></div></div>
    <div id="stateDetail" class="muted">登录后在地图上框选，点「开始抓取」。</div>
    <div class="row" id="resultRow" style="display:none">
      <div>工作文件：<span id="outPath" class="path"></span></div>
      <div id="packRow" style="display:none">App 包：<a id="packLink" href="#">下载</a> <span id="packPath" class="path"></span></div>
    </div>
  </div>

  <div class="card full">
    <h2>工作文件（本地 .uomcap）</h2>
    <table><thead><tr><th>名称</th><th>文件</th><th>来源</th><th>状态</th><th>Roots</th><th>单元格</th><th>操作</th></tr></thead>
    <tbody id="files"></tbody></table>
    <div class="row">
      <button class="secondary" onclick="demo()">生成演示数据</button>
      <span class="muted">演示数据是长沙“回”字环，非真实空域。</span>
    </div>
  </div>

  <div class="card">
    <h2>导入已有文件（离线，不是抓取）</h2>
    <p class="muted">
      如果你已经有 <code>.mbtiles</code>（例如 uomtiles 导出的）或 <code>.uomcap</code>，
      在这里上传即可变成工作文件；不需要登录，也不会联网。
    </p>
    <input id="file" type="file" accept=".mbtiles,.uomcap">
    <button onclick="upload()">上传并导入</button>
    <span id="upMsg" class="muted"></span>
  </div>

  <div class="card">
    <h2>导出与下载（生成 App 包）</h2>
    <p class="muted">把工作文件转换成 App 能导入的 zip（GCJ-02）或通用 MBTiles，然后下载到电脑。</p>
    <div id="exports" class="muted">暂无导出文件</div>
  </div>

  <div class="card full">
    <h2>数据目录结构（文件都在这里）</h2>
    <table>
      <thead><tr><th>路径</th><th>内容</th></tr></thead>
      <tbody>
        <tr><td><span id="wsDir" class="path"></span></td><td>工作文件 <code>*.uomcap</code>（抓取/导入/演示的成果）</td></tr>
        <tr><td><span id="impDir" class="path"></span></td><td>上传的原始文件（mbtiles/uomcap），仅留档</td></tr>
        <tr><td><span id="expDir" class="path"></span></td><td>导出的 App 包 <code>*.zip</code> / MBTiles</td></tr>
        <tr><td><span id="authPath" class="path"></span></td><td>UOM 登录凭据（0600，勿分享/勿提交）</td></tr>
      </tbody>
    </table>
    <div class="row">
      <button class="secondary" onclick="reveal('data')">打开数据目录</button>
      <button class="secondary" onclick="reveal('exports')">打开导出目录</button>
    </div>
  </div>

  <div class="card full">
    <h2>怎么用到手机上（Drone Scanner）</h2>
    <ol class="muted">
      <li>在「工作文件」点 <b>导出 App 包</b>，等待出现下载链接；</li>
      <li>点下载得到 <code>*.zip</code>（也可在导出目录里找到）；</li>
      <li>把 zip 传到手机：USB 拷贝 / 微信文件传输 / <code>adb push</code>；</li>
      <li>手机 App → <b>设置 → 图层设置 → 适飞空域 → 导入</b>，选择该 zip；</li>
      <li>回到地图，点左上角图层按钮 → 打开「适飞空域」开关。</li>
    </ol>
  </div>
</main>
<script>
const TILE=256;
const mapState={center:[112.94,28.22],zoom:8,mode:'select',sel:null,tiles:new Map(),dragging:false,start:null,panFrom:null};
const canvas=document.getElementById('map');const ctx=canvas.getContext('2d');
function ws(z){return TILE*Math.pow(2,z);}
function lngLatToWorld(lng,lat,z){const s=ws(z);const lat2=Math.max(-85.0511,Math.min(85.0511,lat));const x=(lng+180)/360*s;const r=lat2*Math.PI/180;const y=(1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*s;return {x,y};}
function worldToLngLat(x,y,z){const s=ws(z);const lng=x/s*360-180;const n=Math.PI-2*Math.PI*y/s;const lat=180/Math.PI*Math.atan(Math.sinh(n));return [lng,lat];}
function tileUrl(x,y,z){
  const base=document.getElementById('basemap').value;
  if(base==='tdt'){
    const tk=document.getElementById('tdtTk').value.trim(); if(!tk) return null;
    return 'https://t0.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX='+z+'&TILEROW='+y+'&TILECOL='+x+'&tk='+encodeURIComponent(tk);
  }
  return 'https://tile.openstreetmap.org/'+z+'/'+x+'/'+y+'.png';
}
function redrawMap(){resizeCanvas();drawMap();}
function resizeCanvas(){const rect=canvas.getBoundingClientRect();const dpr=window.devicePixelRatio||1;canvas.width=Math.round(rect.width*dpr);canvas.height=Math.round(rect.height*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);canvas._cssW=rect.width;canvas._cssH=rect.height;}
function drawMap(){
  if(!canvas._cssW) resizeCanvas();
  const w=canvas._cssW,h=canvas._cssH,z=mapState.zoom;
  const c=lngLatToWorld(mapState.center[0],mapState.center[1],z);
  const ox=c.x-w/2, oy=c.y-h/2;
  ctx.clearRect(0,0,w,h);ctx.fillStyle='#e5e7eb';ctx.fillRect(0,0,w,h);
  const tileZ=Math.max(0,Math.min(18,Math.round(z)));
  const scale=Math.pow(2,tileZ-z);
  const minX=Math.floor(ox/(TILE*scale)), maxX=Math.floor((ox+w)/(TILE*scale));
  const minY=Math.floor(oy/(TILE*scale)), maxY=Math.floor((oy+h)/(TILE*scale));
  const n=Math.pow(2,tileZ);
  for(let ty=minY;ty<=maxY;ty++)for(let tx=minX;tx<=maxX;tx++){
    if(tx<0||ty<0||tx>=n||ty>=n) continue;
    const key=tileZ+'/'+tx+'/'+ty;let img=mapState.tiles.get(key);
    const sx=tx*TILE*scale-ox, sy=ty*TILE*scale-oy;
    if(img&&img.complete&&img.naturalWidth){ctx.drawImage(img,sx,sy,TILE*scale,TILE*scale);}
    else if(!img){const url=tileUrl(tx,ty,tileZ);if(!url)continue;img=new Image();img.onload=()=>drawMap();img.src=url;mapState.tiles.set(key,img);}
  }
  if(mapState.sel){
    const p0=lngLatToWorld(mapState.sel[0],mapState.sel[1],z);const p1=lngLatToWorld(mapState.sel[2],mapState.sel[3],z);
    const x0=Math.min(p0.x,p1.x)-ox,y0=Math.min(p0.y,p1.y)-oy,x1=Math.max(p0.x,p1.x)-ox,y1=Math.max(p0.y,p1.y)-oy;
    ctx.fillStyle='rgba(37,99,235,.15)';ctx.fillRect(x0,y0,x1-x0,y1-y0);
    ctx.strokeStyle='#2563eb';ctx.lineWidth=2;ctx.strokeRect(x0,y0,x1-x0,y1-y0);
  }
}
function screenToLngLat(px,py){const z=mapState.zoom,w=canvas._cssW,h=canvas._cssH;const c=lngLatToWorld(mapState.center[0],mapState.center[1],z);return worldToLngLat(c.x-w/2+px,c.y-h/2+py,z);}
function updateBboxInputs(){if(!mapState.sel)return;document.getElementById('minLng').value=mapState.sel[0].toFixed(5);document.getElementById('minLat').value=mapState.sel[1].toFixed(5);document.getElementById('maxLng').value=mapState.sel[2].toFixed(5);document.getElementById('maxLat').value=mapState.sel[3].toFixed(5);updateEstimate();}
function readBbox(){return {minLng:+document.getElementById('minLng').value,minLat:+document.getElementById('minLat').value,maxLng:+document.getElementById('maxLng').value,maxLat:+document.getElementById('maxLat').value};}
function tileRange(b,z){const n=Math.pow(2,z);const x=(lng)=>{const v=(lng+180)/360*n;return Math.max(0,Math.min(n-1,Math.floor(v)));};const y=(lat)=>{const r=lat*Math.PI/180;const v=(1-Math.log(Math.tan(r)+1/Math.cos(r))/Math.PI)/2*n;return Math.max(0,Math.min(n-1,Math.floor(v)));};const minX=x(b.minLng),maxX=x(b.maxLng),minY=y(b.maxLat),maxY=y(b.minLat);return {minX,maxX,minY,maxY,count:(maxX-minX+1)*(maxY-minY+1)};}
function updateEstimate(){try{const b=readBbox();if(![b.minLng,b.minLat,b.maxLng,b.maxLat].every(Number.isFinite)){document.getElementById('estimate').textContent='';return;}const r=tileRange(b,9);const qps=+document.getElementById('qps').value||30;const req=r.count*6;document.getElementById('estimate').textContent='约 '+r.count+' 个 z9 root · '+req+' 次 WMS · ~'+Math.max(1,Math.round(req/qps))+' 秒';}catch(e){document.getElementById('estimate').textContent='';}}
function mapMode(){mapState.mode=document.getElementById('mode').value;canvas.style.cursor=mapState.mode==='select'?'crosshair':'grab';}
canvas.addEventListener('mousedown',(e)=>{const r=canvas.getBoundingClientRect();const px=e.clientX-r.left,py=e.clientY-r.top;if(mapState.mode==='pan'){mapState.dragging=true;mapState.panFrom={px,py,center:[...mapState.center]};return;}mapState.dragging=true;mapState.start=screenToLngLat(px,py);});
canvas.addEventListener('mousemove',(e)=>{if(!mapState.dragging)return;const r=canvas.getBoundingClientRect();const px=e.clientX-r.left,py=e.clientY-r.top;if(mapState.mode==='pan'&&mapState.panFrom){const z=mapState.zoom;const dx=px-mapState.panFrom.px,dy=py-mapState.panFrom.py;const c=lngLatToWorld(mapState.panFrom.center[0],mapState.panFrom.center[1],z);mapState.center=worldToLngLat(c.x-dx,c.y-dy,z);drawMap();return;}const cur=screenToLngLat(px,py);mapState.sel=[Math.min(mapState.start[0],cur[0]),Math.min(mapState.start[1],cur[1]),Math.max(mapState.start[0],cur[0]),Math.max(mapState.start[1],cur[1])];drawMap();});
window.addEventListener('mouseup',()=>{if(!mapState.dragging)return;mapState.dragging=false;mapState.panFrom=null;if(mapState.mode==='select'&&mapState.sel)updateBboxInputs();});
canvas.addEventListener('wheel',(e)=>{e.preventDefault();const r=canvas.getBoundingClientRect();const px=e.clientX-r.left,py=e.clientY-r.top;const before=screenToLngLat(px,py);mapState.zoom=Math.max(2,Math.min(16,mapState.zoom+(e.deltaY<0?1:-1)));const after=screenToLngLat(px,py);mapState.center=[mapState.center[0]+(before[0]-after[0]),mapState.center[1]+(before[1]-after[1])];drawMap();},{passive:false});
function zoomBy(d){mapState.zoom=Math.max(2,Math.min(16,mapState.zoom+d));drawMap();}
function setBbox(b){mapState.sel=[b.minLng,b.minLat,b.maxLng,b.maxLat];mapState.center=[(b.minLng+b.maxLng)/2,(b.minLat+b.maxLat)/2];updateBboxInputs();drawMap();}
function useChina(){setBbox({minLng:73,minLat:17.5,maxLng:135.5,maxLat:54});mapState.zoom=4;drawMap();}
function useChangsha(){setBbox({minLng:112.90,minLat:28.19,maxLng:112.98,maxLat:28.27});mapState.zoom=11;drawMap();}

async function api(path,opts){const r=await fetch(path,opts);const j=await r.json();if(!j.ok)throw new Error(j.error||'失败');return j;}
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
async function refresh(){
  const s=await api('/api/state');
  document.getElementById('dataDir').textContent=s.dataDir;
  document.getElementById('wsDir').textContent=s.workspacesDir;
  document.getElementById('impDir').textContent=s.importsDir;
  document.getElementById('expDir').textContent=s.exportsDir;
  document.getElementById('authPath').textContent=s.authFile;
  const tb=document.getElementById('files');
  tb.innerHTML=(s.files||[]).map(f=>f.error?'<tr><td>'+esc(f.file)+'</td><td colspan="6" class="err">'+esc(f.error)+'</td></tr>':'<tr><td>'+esc(f.name)+'</td><td class="muted">'+esc(f.file)+'</td><td>'+esc(f.source)+'</td><td>'+esc(f.state)+'</td><td>'+f.roots+'</td><td>'+f.cells+'</td><td><button onclick="exportPack(\''+esc(f.file)+'\')">导出 App 包</button> <button class="secondary" onclick="exportMb(\''+esc(f.file)+'\')">导出 MBTiles</button></td></tr>').join('')||'<tr><td colspan="7" class="muted">暂无工作文件</td></tr>';
  document.getElementById('exports').innerHTML=(s.exports||[]).map(e=>'<div><a href="/api/download?file='+encodeURIComponent(e.file)+'">'+esc(e.file)+'</a> <span class="muted">'+Math.round(e.size/1024)+' KB</span></div>').join('')||'暂无导出文件';
  const rf=document.getElementById('resumeFile');rf.innerHTML='<option value="">（选择 uom-wms 文件）</option>'+(s.files||[]).filter(f=>!f.error&&f.source==='uom-wms').map(f=>'<option value="'+esc(f.file)+'">'+esc(f.name)+'</option>').join('');
}
async function refreshAuth(){
  const a=await api('/api/auth/state');const badge=document.getElementById('authBadge');
  badge.textContent=a.authenticated?('已登录'+(a.mapTokenReady?' · token 有效':'')):'未登录';badge.className='badge '+(a.authenticated?'ok':'err');
  document.getElementById('who').textContent=a.username?('UOM 用户：'+a.username):'';
  document.getElementById('loginCard').style.display=a.authenticated?'none':'block';
  document.getElementById('loginToggle').style.display=a.authenticated?'inline-block':'none';
  document.getElementById('logoutBtn').style.display=a.authenticated?'inline-block':'none';
}
function showLogin(){document.getElementById('loginCard').style.display='block';}
async function newCaptcha(){try{const j=await api('/api/auth/captcha');document.getElementById('captchaImg').src=j.image;window.__challenge=j.challengeId;}catch(e){document.getElementById('loginMsg').textContent=e.message;}}
async function sendSms(){try{const j=await api('/api/auth/sms',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({challengeId:window.__challenge,phone:document.getElementById('phone').value,captcha:document.getElementById('captchaCode').value})});document.getElementById('loginMsg').textContent=j.message||'已发送';}catch(e){document.getElementById('loginMsg').textContent=e.message;}}
async function login(){try{await api('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({smsCode:document.getElementById('smsCode').value})});document.getElementById('loginMsg').textContent='登录成功';}catch(e){document.getElementById('loginMsg').textContent=e.message;}refreshAuth();}
async function logout(){await fetch('/api/auth/logout',{method:'POST'});refreshAuth();}
async function demo(){try{await api('/api/demo',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({name:'demo-'+Date.now()})});}catch(e){alert(e.message);}refresh();}
async function upload(){const f=document.getElementById('file').files[0];if(!f){alert('请选择文件');return;}document.getElementById('upMsg').textContent='导入中…';try{await api('/api/import',{method:'POST',headers:{'x-filename':f.name},body:f});document.getElementById('upMsg').textContent='导入成功';}catch(e){document.getElementById('upMsg').textContent='失败：'+e.message;}refresh();}
async function exportPack(file){try{const j=await api('/api/export',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({file,format:'drone-pack',minZoom:3,maxZoom:15})});location.href='/api/download?file='+encodeURIComponent(j.result.file);}catch(e){alert(e.message);}refresh();}
async function exportMb(file){try{const j=await api('/api/export',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({file,format:'mbtiles'})});location.href='/api/download?file='+encodeURIComponent(j.result.file);}catch(e){alert(e.message);}refresh();}
async function reveal(target){try{await api('/api/reveal',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target})});}catch(e){alert(e.message);}}
function setProgress(f){
  const pct=f.total>0?Math.round(f.done/f.total*100):0;
  document.getElementById('progressBar').style.width=(f.running?pct:(f.error?100:100))+'%';
  document.getElementById('progressBar').style.background=f.error?'#dc2626':(f.running?'linear-gradient(90deg,#2563eb,#38bdf8)':'#059669');
  document.getElementById('stateTitle').textContent=f.running?('抓取中 '+pct+'%'):(f.error?'失败':(f.output?'完成':'空闲'));
  document.getElementById('stateDetail').textContent=f.running
    ?('已处理 '+f.done+'/'+f.total+' 个 root · 有数据 '+f.roots+' · cells '+f.cells+' · 已发请求 '+f.requests)
    :(f.error?f.error:(f.output?('工作文件：'+f.output):'登录后在地图上框选，点「开始抓取」。'));
  const badge=document.getElementById('fetchBadge');
  badge.style.display=f.running?'inline-block':'none';badge.textContent=f.running?('抓取中 '+pct+'%'):'';
  document.getElementById('startBtn').disabled=f.running;
  document.getElementById('resultRow').style.display=f.output?'block':'none';
  if(f.outputAbs)document.getElementById('outPath').textContent=f.outputAbs;
  document.getElementById('packRow').style.display=f.pack?'block':'none';
  if(f.pack){document.getElementById('packLink').href='/api/download?file='+encodeURIComponent(f.pack);document.getElementById('packPath').textContent=f.packAbs||'';}
}
async function startFetch(){
  const b=readBbox();
  const body={minLng:b.minLng,minLat:b.minLat,maxLng:b.maxLng,maxLat:b.maxLat,name:document.getElementById('fetchName').value||undefined,size:+document.getElementById('size').value,qps:+document.getElementById('qps').value,retries:+document.getElementById('retries').value,resumeFrom:document.getElementById('resume').checked?document.getElementById('resumeFile').value:'',autoExport:document.getElementById('autoExport').checked,minZoom:+document.getElementById('minZoom').value,maxZoom:+document.getElementById('maxZoom').value};
  try{await api('/api/fetch',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});}catch(e){document.getElementById('stateDetail').textContent=e.message;return;}
  pollFetch();
}
async function pollFetch(){
  try{const f=await api('/api/fetch/state');setProgress(f);if(f.running)setTimeout(pollFetch,600);else refresh();}
  catch(e){setTimeout(pollFetch,2000);}
}
mapMode();resizeCanvas();drawMap();refresh();refreshAuth();newCaptcha();updateEstimate();pollFetch();
['minLng','minLat','maxLng','maxLat'].forEach(id=>document.getElementById(id).addEventListener('input',updateEstimate));
document.getElementById('qps').addEventListener('input',updateEstimate);
</script>
</body></html>`;
