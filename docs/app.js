"use strict";
const $ = id => document.getElementById(id);
const video = document.querySelector("video"), screenCanvas = document.querySelector("canvas");
const ctx = screenCanvas.getContext("2d");
function canvas() { return document.createElement("canvas"); }
const raw = canvas(), input = canvas(), size = 512, plane = size * size;
input.width = input.height = size;
const prep = input.getContext("2d", {willReadFrequently:true});
let model, stream, run, running=false, busy=false, loading=false, opening=false, saved=true;
const fields=["building","floor","hall","plan","conf"];
let pending=false, cameraTask, modelTask, generation=0;
function controls() {
  $("start").disabled = running || busy || pending;
  $("start").textContent=running?"Попис во тек":pending?"Подготовка…":"Почни попис";
  $("stop").disabled = !stream && !running && !pending && !opening;
  $("stop").textContent=running?"Заврши и затвори камера":pending?"Откажи старт":"Затвори камера";
  $("save").disabled = running || busy || pending || !run;
  $("file").disabled = running || busy || pending || loading;
  // Прегледот е опционален. Пописот може сам да ја отвори камерата.
  $("retry").hidden = !!stream || opening || pending;
  $("retry").style.display=$("retry").hidden?"none":"block";
  $("retry").textContent="Само преглед на камерата";
  $("retry").disabled = busy;
  fields.forEach(id => $(id).disabled=running || pending);
}
$("conf").oninput=()=>document.querySelector("output").value=$("conf").value+"%";

// Сите модели и библиотеки се читаат локално или од истата GitHub Pages папка.
async function load(file) {
  loading=true; controls();
  $("model").textContent="Вчитување ONNX…";
  try {
    ort.env.wasm.numThreads=1;
    ort.env.wasm.wasmPaths=new URL("./lib/",location.href).href;
    const data=file ? new Uint8Array(await file.arrayBuffer()) : "best.onnx";
    const next=await ort.InferenceSession.create(data,{executionProviders:["wasm"]});
    if(model) await model.release();
    model=next;
    $("model").textContent="Подготвен модел · "+(file?.name || "best.onnx");
  } catch(e) {
    console.error(e);
    $("model").textContent="Неуспешно вчитување. Избери ONNX од export_model.py."+(model?" Активен е претходниот модел.":"");
  } finally {loading=false;controls();}
}
$("file").onchange=e=>{if(e.target.files[0])modelTask=load(e.target.files[0]);};

// Секој кадар се копира пред пресметката за рамките да останат усогласени со сликата.
// Ако страницата веќе побарала дозвола, почекај го истиот повик.
function camera() {
  if(opening)return cameraTask;
  if(stream?.active)return Promise.resolve(true);
  cameraTask=openCamera(generation);
  return cameraTask;
}
async function openCamera(token) {
  opening=true; controls();
  try {
    const cam=await navigator.mediaDevices.getUserMedia({audio:false,video:{facingMode:{ideal:"environment"},width:{ideal:960}}});
    if(token!==generation){cam.getTracks().forEach(t=>t.stop());return false;}
    stream=cam; video.srcObject=cam; await video.play();
    if(stream!==cam)return;
    screenCanvas.width=raw.width=video.videoWidth;
    raw.height=video.videoHeight; screenCanvas.height=raw.height+62;
    $("empty").hidden=true; $("camera").textContent="● Камера во живо";
    cam.getVideoTracks()[0].onended=()=>{if(cam===stream)stop("Прекинат видеосигнал.");};
    schedule(cam);
    return true;
  } catch(e) {
    if(token!==generation)return false;
    stop("Дозволи камера преку HTTPS или localhost. "+e.message);
  } finally {if(token===generation){opening=false;controls();}}
}
$("retry").onclick=camera;
function stop(reason="") {
  generation++;
  pending=false;opening=false;
  running=false;
  if(run && !run.end)run.end=new Date().toISOString();
  stream?.getTracks().forEach(t=>t.stop());
  stream=null;video.srcObject=null;
  $("camera").textContent="Камерата е исклучена";
  $("status").textContent=reason || (run?"Пописот заврши. Преземи го ZIP-извештајот.":"Прегледот е затворен.");
  controls();
}
$("stop").onclick=()=>stop();
window.addEventListener("pagehide",()=>stop());
window.addEventListener("beforeunload",e=>{if(!saved){e.preventDefault();e.returnValue="";}});
$("start").onclick=async()=>{
  if(pending||running||busy)return;
  const location=fields.slice(0,3).map(id=>$(id).value.trim());
  if(!location.every(Boolean)||!$("plan").checkValidity()){
    $("status").textContent="Внеси зграда, кат и ходник. Планот е цел број или празно поле.";return;
  }
  if(!saved&&!confirm("Претходниот попис не е преземен. Да започне нов попис?"))return;
  const token=generation;
  pending=true;controls();
  $("status").textContent="Се подготвуваат камерата и моделот…";
  if(!model && !loading)modelTask=load();
  const ready=await camera();
  if(!ready || token!==generation)return;
  await modelTask;
  if(token!==generation)return;
  pending=false;
  if(!model || !stream?.active){
    $("status").textContent=!model?"Не се вчита best.onnx. Избери локален ONNX и притисни Почни попис.":"Камерата е исклучена.";
    controls();return;
  }
  $("visible").textContent=$("count").textContent="0";
  $("fps").textContent=$("delta").textContent="—";
  run={location,plan:$("plan").value,threshold:Number($("conf").value)/100,
       start:new Date().toISOString(),tracks:[],photos:[],id:0,frames:0,ms:0};
  $("photos").replaceChildren();running=true;saved=false;
  $("status").textContent="Попис во тек · задржи го апаратот во најмалку три обработени кадри.";
  controls();
};

// IoU е однос на заедничката површина и површината на унијата на две рамки.
function iou(a,b) {
  const w=Math.max(0,Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x));
  const h=Math.max(0,Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y));
  return w*h/(a.w*a.h+b.w*b.h-w*h);
}
async function detect() {
  // Задржи го односот на страните, пополни ги рабовите со сиво и нормализирај RGB.
  const k=Math.min(size/raw.width,size/raw.height);
  const dx=(size-raw.width*k)/2,dy=(size-raw.height*k)/2;
  prep.fillStyle="rgb(114,114,114)";prep.fillRect(0,0,size,size);
  prep.drawImage(raw,dx,dy,raw.width*k,raw.height*k);
  const pixels=prep.getImageData(0,0,size,size).data, rgb=new Float32Array(3*plane);
  for(let i=0;i<plane;i++)for(let c=0;c<3;c++)rgb[c*plane+i]=pixels[4*i+c]/255;
  const tensor=new ort.Tensor("float32",rgb,[1,3,size,size]);
  const result=await model.run({[model.inputNames[0]]:tensor});
  const out=result[model.outputNames[0]],d=out.data;
  const [batch,rows,cols]=out.dims;
  // YOLO26 end-to-end враќа редови [x1,y1,x2,y2,score,class_id].
  // Координатите се во пиксели на сликата со сиви рабови.
  if(batch===1 && cols===6){
    const boxes=[];
    for(let i=0;i<rows*6;i+=6){
      const score=d[i+4];
      if(d[i+5]!==0 || !(score>=run.threshold))continue;
      const x=Math.max(0,(d[i]-dx)/k), y=Math.max(0,(d[i+1]-dy)/k);
      const r=Math.min(raw.width,(d[i+2]-dx)/k), b=Math.min(raw.height,(d[i+3]-dy)/k);
      if(r-x>=1 && b-y>=1)boxes.push({x,y,w:r-x,h:b-y,score});
    }
    return boxes;
  }
  if(batch!==1 || rows!==5)throw Error("Неподдржан излез: "+out.dims.join(" × "));
  const n=cols;
  const candidates=[];
  // Суровиот излез содржи центар X, центар Y, ширина, висина и оценка за класата 0.
  for(let i=0;i<n;i++){
    const score=d[4*n+i];if(!(score>=run.threshold))continue;
    const cx=(d[i]-dx)/k,cy=(d[n+i]-dy)/k,w=d[2*n+i]/k,h=d[3*n+i]/k;
    const x=Math.max(0,cx-w/2),y=Math.max(0,cy-h/2);
    const r=Math.min(raw.width,cx+w/2),b=Math.min(raw.height,cy+h/2);
    if(r-x>=1&&b-y>=1)candidates.push({x,y,w:r-x,h:b-y,score});
  }
  // NMS задржува една рамка од група преклопени предвидувања.
  const keep=[];
  for(const box of candidates.sort((a,b)=>b.score-a.score)){
    if(!keep.some(other=>iou(box,other)>.45))keep.push(box);
  }
  return keep;
}

// Поврзи рамки со претходни ID според преклопувањето. Секој ID се користи еднаш по кадар.
function track(boxes,now) {
  const pairs=[],used=new Set();
  run.tracks=run.tracks.filter(t=>now-t.last<1800);
  for(const t of run.tracks)for(const b of boxes){
    const score=iou(t.box,b);
    if(score>.2)pairs.push({t,b,score});
  }
  for(const {t,b} of pairs.sort((p,q)=>q.score-p.score)){
    if(!used.has(t)&&!b.track){b.track=t;used.add(t);}
  }
  for(const t of run.tracks)if(!used.has(t))t.hits=0;
  for(const b of boxes){
    if(!b.track){b.track={id:++run.id,hits:0};run.tracks.push(b.track);}
    const t=b.track;
    t.last=now;t.box={x:b.x,y:b.y,w:b.w,h:b.h};t.hits++;
    if(t.hits>=3&&!t.counted){
      t.counted=true;
      const crop=canvas();crop.width=Math.round(b.w);crop.height=Math.round(b.h);
      crop.getContext("2d").drawImage(raw,b.x,b.y,b.w,b.h,0,0,crop.width,crop.height);
      const url=crop.toDataURL("image/jpeg",.93);
      run.photos.push({id:t.id,at:new Date().toISOString(),score:b.score,name:"ID_"+t.id+".jpg",url});
      const figure=document.createElement("figure"),img=new Image(),caption=document.createElement("figcaption");
      img.src=url;caption.textContent="ID "+t.id+" · "+Math.round(b.score*100)+"%";
      figure.append(img,caption);$("photos").append(figure);
    }
  }
}
function render(boxes) {
  const {width:w,height:h}=raw;
  ctx.drawImage(raw,0,0);ctx.font="bold 16px sans-serif";
  for(const b of boxes){
    ctx.strokeStyle=ctx.fillStyle=b.track.counted?"#60e6bf":"#ffcd68";
    ctx.lineWidth=3;ctx.strokeRect(b.x,b.y,b.w,b.h);
    const text="fire_extinguisher  #"+b.track.id+"  "+Math.round(b.score*100)+"%";
    const length=ctx.measureText(text).width+12,left=Math.max(0,Math.min(b.x,w-length)),top=Math.max(0,b.y-24);
    ctx.fillRect(left,top,length,24);ctx.fillStyle="#081527";ctx.fillText(text,left+5,top+18);
  }
  ctx.fillStyle="#102539";ctx.fillRect(0,h,w,62);ctx.fillStyle="white";
  if(!running){ctx.fillText("Преглед · пописот не е започнат",12,h+36);return;}
  const count=run.photos.length,fps=(1000*run.frames/run.ms).toFixed(1);
  $("visible").textContent=boxes.length;$("count").textContent=count;
  $("delta").textContent=run.plan===""?"—":count-Number(run.plan);$("fps").textContent=fps;
  ctx.fillText(run.location.join(" / "),12,h+24,w-24);
  ctx.fillText("Во кадар "+boxes.length+"    Изброени "+count+"    FPS "+fps,12,h+49,w-24);
}
function schedule(cam) {
  if(video.requestVideoFrameCallback)video.requestVideoFrameCallback(()=>loop(cam));
  else requestAnimationFrame(()=>{
    const n=video.getVideoPlaybackQuality?.().totalVideoFrames || video.currentTime;
    if(cam!==stream)return;
    if(cam.previous===n)return schedule(cam);
    cam.previous=n;loop(cam);
  });
}
async function loop(cam) {
  if(stream!==cam)return;
  try{
    if(video.readyState>=2){
      raw.getContext("2d").drawImage(video,0,0,raw.width,raw.height);
      if(running){
        busy=true;
        const now=performance.now(),boxes=await detect();
        if(!running||stream!==cam)return;
        track(boxes,now);
        run.first ??= now;run.frames++;run.ms=Math.max(1,performance.now()-run.first);render(boxes);
      }else render([]);
    }
    schedule(cam);
  }catch(e){
    console.error(e);
    if(stream!==cam)return;
    if(!running){stop("Грешка на камерата · "+e.message);return;}
    // При грешка на моделот задржи го прегледот и овозможи повторен старт.
    running=false;
    run.end=new Date().toISOString();
    $("status").textContent="Детекцијата е прекината · "+e.message;
    schedule(cam);
  }
  finally{if(busy){busy=false;if(!running)controls();}}
}

// Во CSV заштити ги внесените текстуални полиња од толкување како формули.
function csv(rows){
  return "\ufeff"+rows.map(row=>row.map(v=>{
    let s=String(v);
    if(typeof v==="string"&&/^[=+@-]/.test(s))s="'"+s;
    return '"'+s.replaceAll('"','""')+'"';
  }).join(",")).join("\r\n");
}
$("save").onclick=async()=>{
  busy=true;controls();
  try{
    const z=new JSZip(),n=run.photos.length;
    z.file("inventory.csv",csv([
      ["building","floor","corridor","start_utc","end_utc","unique_ids","plan","delta","confidence","frames","processed_fps","snapshots"],
      [...run.location,run.start,run.end,n,run.plan,run.plan===""?"":n-Number(run.plan),run.threshold,run.frames,
       (run.frames*1000/Math.max(1,run.ms)).toFixed(2),run.photos.map(p=>p.name).join(" | ")]]));
    z.file("detections.csv",csv([["building","floor","corridor","id","utc","confidence","snapshot"],
      ...run.photos.map(p=>[...run.location,p.id,p.at,p.score.toFixed(4),p.name])]));
    for(const p of run.photos)z.file(p.name,p.url.split(",")[1],{base64:true});
    const link=document.createElement("a");
    link.href=URL.createObjectURL(await z.generateAsync({type:"blob"}));
    link.download="inventory_"+run.start.replaceAll(":","-")+".zip";link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),10000);saved=true;
  }catch(e){$("status").textContent=e.message;}
  finally{busy=false;controls();}
};
$("status").textContent="Дозволи пристап до камерата и внеси локација.";
modelTask=load();camera();
