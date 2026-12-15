let currentUser = null, currentRoom = null, socket = null, authMode = "login", ytPlayer = null, ytApiLoading = false, suppressPlaybackEvents = false, typingTimer = null;
const $ = s => document.querySelector(s);
const escapeHtml = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function api(url, options={}) {
  const res = await fetch(url, { credentials:"same-origin", headers:{"Content-Type":"application/json",...(options.headers||{})}, ...options });
  const data = await res.json().catch(()=>({}));
  if (!res.ok) throw new Error(data.error || "Что-то пошло не так");
  return data;
}
function toast(msg){const el=$("#toast");el.textContent=msg;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),2600)}
function show(view){["authView","dashboardView","roomView"].forEach(id=>$("#"+id).classList.toggle("hidden",id!==view))}
function setAuthMode(mode){authMode=mode;$("#loginForm").classList.toggle("hidden",mode!=="login");$("#registerForm").classList.toggle("hidden",mode!=="register");$("#authTitle").textContent=mode==="login"?"С возвращением":"Создадим ваше пространство";$("#authSubtitle").textContent=mode==="login"?"Войдите в ваше пространство":"Каждому — свой аккаунт";$("#switchText").textContent=mode==="login"?"Впервые здесь?":"Уже есть аккаунт?";$("#switchAuth").textContent=mode==="login"?"Создать аккаунт":"Войти";$("#authError").textContent=""}
$("#switchAuth").onclick=()=>setAuthMode(authMode==="login"?"register":"login");
$("#loginForm").onsubmit=async e=>{e.preventDefault();try{const f=new FormData(e.target);const d=await api("/api/login",{method:"POST",body:JSON.stringify(Object.fromEntries(f))});currentUser=d.user;await enterApp()}catch(err){$("#authError").textContent=err.message}};
$("#registerForm").onsubmit=async e=>{e.preventDefault();try{const f=new FormData(e.target);const d=await api("/api/register",{method:"POST",body:JSON.stringify(Object.fromEntries(f))});currentUser=d.user;await enterApp()}catch(err){$("#authError").textContent=err.message}};
$("#logoutBtn").onclick=async()=>{await api("/api/logout",{method:"POST"});if(socket)socket.disconnect();currentUser=null;currentRoom=null;$("#topUser").classList.add("hidden");show("authView")};
async function enterApp(){ $("#topUser").classList.remove("hidden");$("#topName").textContent=currentUser.username;$("#welcomeName").textContent=currentUser.username;show("dashboardView");await Promise.all([loadRooms(),loadWatchlist()])}
async function loadRooms(){const d=await api("/api/rooms");$("#roomsList").innerHTML=d.rooms.length?d.rooms.map(r=>`<article class="room-card glass" data-room="${r.id}"><div class="room-heart">♡</div><h3>${escapeHtml(r.title)}</h3><p>Код: ${escapeHtml(r.code)} · ${r.member_count}/2 участников</p></article>`).join(""):`<div class="empty-state">Пока комнат нет. Создайте вашу первую ❤️</div>`;document.querySelectorAll("[data-room]").forEach(el=>el.onclick=()=>openRoom(el.dataset.room))}
$("#createRoomForm").onsubmit=async e=>{e.preventDefault();try{const title=new FormData(e.target).get("title");const d=await api("/api/rooms",{method:"POST",body:JSON.stringify({title})});await openRoom(d.room.id)}catch(err){toast(err.message)}};
$("#joinRoomForm").onsubmit=async e=>{e.preventDefault();try{const code=new FormData(e.target).get("code");const d=await api("/api/rooms/join",{method:"POST",body:JSON.stringify({code})});await openRoom(d.room.id)}catch(err){toast(err.message)}};
async function loadWatchlist(){const d=await api("/api/watchlist");$("#watchlistItems").innerHTML=d.items.length?d.items.map(i=>`<div class="watch-item"><div class="${i.watched?"watched":""}"><b>${escapeHtml(i.title)}</b><small>${escapeHtml(i.note||i.url)}</small></div><div><button data-toggle="${i.id}">${i.watched?"↶":"✓"}</button> <button data-delete="${i.id}">✕</button></div></div>`).join(""):`<p class="muted">Сохраняйте то, что хотите посмотреть вместе.</p>`;document.querySelectorAll("[data-toggle]").forEach(b=>b.onclick=async()=>{await api("/api/watchlist/"+b.dataset.toggle,{method:"PATCH"});loadWatchlist()});document.querySelectorAll("[data-delete]").forEach(b=>b.onclick=async()=>{await api("/api/watchlist/"+b.dataset.delete,{method:"DELETE"});loadWatchlist()})}
$("#watchlistForm").onsubmit=async e=>{e.preventDefault();try{const data=Object.fromEntries(new FormData(e.target));await api("/api/watchlist",{method:"POST",body:JSON.stringify(data)});e.target.reset();loadWatchlist();toast("Добавлено в список ❤️")}catch(err){toast(err.message)}};
async function openRoom(id){try{const d=await api("/api/rooms/"+id);currentRoom=d.room;show("roomView");$("#roomTitle").textContent=d.room.title;$("#roomCode").textContent=d.room.code;renderMembers(d.members);renderMessages(d.messages);renderNotes(d.notes);renderMedia(d.room.current_url,d.room.current_title);if(socket)socket.disconnect();socket=io();socket.on("connect",()=>socket.emit("room:join",currentRoom.id));socket.on("chat:message",m=>appendMessage(m));socket.on("playback:state",s=>{if(s.url)renderMedia(s.url,s.title).then(()=>setTimeout(()=>syncPlayback(s),1200));$("#playerStatus").textContent=s.isPlaying?"Воспроизводится":"На паузе"});socket.on("playback:sync",s=>syncPlayback(s));socket.on("media:set",m=>{renderMedia(m.url,m.title);toast("Видео обновлено ❤️")});socket.on("chat:typing",p=>{$("#typingStatus").textContent=p.typing?`${p.username} печатает…`:""});socket.on("room:heart",p=>{toast(`${p.username} отправил(а) ${p.emoji}`);showFloatingHeart(p.emoji)});socket.on("note:new",n=>appendNote(n));socket.on("presence:update",p=>toast(p.online?`${p.username} в комнате`:`${p.username} вышел`))}catch(err){toast(err.message)}}
function renderMembers(members){$("#members").innerHTML=members.map(m=>`<span class="member-pill">● ${escapeHtml(m.username)}</span>`).join("")}
function renderMessages(messages){$("#chatMessages").innerHTML="";messages.forEach(appendMessage);$("#chatMessages").scrollTop=$("#chatMessages").scrollHeight}
function appendMessage(m){if(document.querySelector(`[data-message-id="${m.id}"]`))return;const el=document.createElement("div");el.dataset.messageId=m.id;el.className="message "+(String(m.user_id)===String(currentUser.id)?"mine":"");el.innerHTML=`<div class="author">${escapeHtml(m.username||"Вы")}</div><div class="bubble">${escapeHtml(m.body)}</div><time>${new Date(m.created_at).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})}</time>`;$("#chatMessages").append(el);$("#chatMessages").scrollTop=$("#chatMessages").scrollHeight}
$("#chatForm input").addEventListener("input",()=>{if(socket&&currentRoom){socket.emit("chat:typing",{roomId:currentRoom.id,username:currentUser.username,typing:true});clearTimeout(typingTimer);typingTimer=setTimeout(()=>socket.emit("chat:typing",{roomId:currentRoom.id,username:currentUser.username,typing:false}),1000)}});
$("#chatForm").onsubmit=async e=>{e.preventDefault();try{const body=new FormData(e.target).get("body");await api(`/api/rooms/${currentRoom.id}/messages`,{method:"POST",body:JSON.stringify({body})});e.target.reset();socket?.emit("chat:typing",{roomId:currentRoom.id,username:currentUser.username,typing:false})}catch(err){toast(err.message)}};
function renderNotes(notes){$("#notesList").innerHTML=notes.map(n=>`<div class="note-item">${escapeHtml(n.body)}<small>${escapeHtml(n.username||"Мы")} · ${new Date(n.created_at).toLocaleDateString("ru-RU")}</small></div>`).join("")}
function appendNote(n){const el=document.createElement("div");el.className="note-item";el.textContent=n.body;$("#notesList").prepend(el)}
$("#noteForm").onsubmit=async e=>{e.preventDefault();try{const body=new FormData(e.target).get("body");await api(`/api/rooms/${currentRoom.id}/notes`,{method:"POST",body:JSON.stringify({body})});e.target.reset()}catch(err){toast(err.message)}};
function embedFor(raw){let u;try{u=new URL(raw)}catch{return null}const host=u.hostname.replace(/^www\./,"");
if(host==="youtube.com"||host==="m.youtube.com"||host==="youtu.be"||host==="youtube-nocookie.com"){let id=host==="youtu.be"?u.pathname.slice(1):u.searchParams.get("v");if(!id&&u.pathname.includes("/embed/"))id=u.pathname.split("/embed/")[1];return id?{type:"youtube",id:id.split("/")[0]}:null}
if(host==="rutube.ru"){let m=u.pathname.match(/(?:video|play)\/([a-zA-Z0-9]+)/);return m?{type:"iframe",src:`https://rutube.ru/play/embed/${m[1]}/`,platform:"rutube"}:null}
if(host==="vk.com"||host==="vkvideo.ru"){let oid=u.searchParams.get("oid"),id=u.searchParams.get("id");if(oid&&id)return{type:"iframe",src:`https://vk.com/video_ext.php?oid=${encodeURIComponent(oid)}&id=${encodeURIComponent(id)}&autoplay=0`,platform:"vk"};return null}
if(/\.(mp4|webm|ogg)(\?.*)?$/i.test(u.pathname+u.search))return{type:"video",src:raw};
return null}
$("#mediaForm").onsubmit=async e=>{
  e.preventDefault();
  if(!currentUser){
    show("authView");
    toast("Сначала войдите в аккаунт");
    return;
  }
  if(!currentRoom){
    toast("Сначала откройте комнату");
    return;
  }
  const form=new FormData(e.target);
  const url=String(form.get("url")||"").trim();
  const title=String(form.get("title")||"").trim()||"Совместный просмотр";
  const parsed=embedFor(url);
  if(!parsed){
    toast("Не удалось распознать ссылку. Проверьте адрес видео.");
    return;
  }
  const button=e.target.querySelector('button[type="submit"],button:not([type])');
  if(button){button.disabled=true;button.textContent="Загрузка…"}
  try{
    await api(`/api/rooms/${currentRoom.id}/media`,{
      method:"POST",
      body:JSON.stringify({url,title})
    });
    await renderMedia(url,title);
    e.target.reset();
    toast("Видео добавлено в комнату ❤️");
  }catch(err){
    if(/авториз|войдите|сесс|401/i.test(err.message)){
      show("authView");
      toast("Сессия закончилась. Войдите снова.");
    }else{
      toast(err.message);
    }
  }finally{
    if(button){button.disabled=false;button.textContent="Открыть видео →"}
  }
};

function loadYouTubeApi(){if(window.YT&&window.YT.Player)return Promise.resolve();if(window.__ytPromise)return window.__ytPromise;window.__ytPromise=new Promise(resolve=>{const previous=window.onYouTubeIframeAPIReady;window.onYouTubeIframeAPIReady=()=>{if(previous)previous();resolve()};const script=document.createElement("script");script.src="https://www.youtube.com/iframe_api";document.head.append(script)});return window.__ytPromise}
async function renderMedia(url,title){const stage=$("#playerStage");stage.innerHTML="";ytPlayer=null;if(!url){stage.innerHTML='<div class="player-placeholder"><div class="big-play">▶</div><h3>Ваш вечер начинается здесь</h3><p>Добавьте ссылку на видео ниже</p></div>';$ ("#playerStatus").textContent="Ожидаем видео";return}const e=embedFor(url);if(!e){stage.innerHTML=`<div class="player-placeholder"><h3>Не удалось встроить этот ролик</h3><p>Проверьте ссылку или разрешение на встраивание.</p><a target="_blank" rel="noopener" href="${escapeHtml(url)}" style="color:#ff9ac7">Открыть видео отдельно ↗</a></div>`;$("#playerStatus").textContent=title||"Видео";return}
if(e.type==="youtube"){const holder=document.createElement("div");holder.id="ytPlayer";stage.append(holder);$("#playerStatus").textContent=(title||"YouTube")+" · синхронизация";try{await loadYouTubeApi();if(!document.getElementById("ytPlayer"))return;ytPlayer=new YT.Player("ytPlayer",{width:"100%",height:"100%",videoId:e.id,playerVars:{playsinline:1,origin:location.origin,rel:0},events:{onReady:()=>{},onStateChange:event=>{if(suppressPlaybackEvents)return;if(event.data===1||event.data===2){socket?.emit("playback:update",{roomId:currentRoom.id,isPlaying:event.data===1,currentTime:ytPlayer.getCurrentTime(),action:event.data===1?"play":"pause"})}}}})}catch{toast("YouTube API не загрузился")};return}
const node=document.createElement(e.type==="video"?"video":"iframe");if(e.type==="video"){node.src=e.src;node.controls=true;node.playsInline=true;node.addEventListener("play",()=>sendPlayback(true,node.currentTime,"play"));node.addEventListener("pause",()=>sendPlayback(false,node.currentTime,"pause"));node.addEventListener("seeked",()=>sendPlayback(!node.paused,node.currentTime,"seek"));let lastTick=0;node.addEventListener("timeupdate",()=>{if(Math.floor(node.currentTime)%5===0&&Math.floor(node.currentTime)!==lastTick){lastTick=Math.floor(node.currentTime);sendPlayback(!node.paused,node.currentTime,"tick",true)}})}else{node.src=e.src;node.allow="autoplay; encrypted-media; picture-in-picture; fullscreen";node.allowFullscreen=true;node.referrerPolicy="strict-origin-when-cross-origin"}stage.append(node);$("#playerStatus").textContent=(title||"Совместный просмотр")+(e.type==="video"?" · синхронизация":" · управление зависит от платформы")}
function sendPlayback(isPlaying,currentTime,action,silent=false){if(suppressPlaybackEvents)return;socket?.emit("playback:update",{roomId:currentRoom.id,isPlaying,currentTime,action})}
function syncPlayback(s){suppressPlaybackEvents=true;const video=$("#playerStage video");if(ytPlayer&&typeof ytPlayer.getPlayerState==="function"){try{if(Math.abs(ytPlayer.getCurrentTime()-s.currentTime)>2)ytPlayer.seekTo(s.currentTime,true);if(s.isPlaying)ytPlayer.playVideo();else ytPlayer.pauseVideo()}catch{}}else if(video){if(Math.abs(video.currentTime-s.currentTime)>2)video.currentTime=s.currentTime;if(s.isPlaying)video.play().catch(()=>{});else video.pause()}setTimeout(()=>suppressPlaybackEvents=false,500)}
function showFloatingHeart(emoji){const h=document.createElement("div");h.className="floating-heart";h.textContent=emoji;$("#playerStage").append(h);setTimeout(()=>h.remove(),1800)}
document.querySelectorAll("[data-heart]").forEach(b=>b.onclick=()=>{if(socket&&currentRoom){socket.emit("room:heart",{roomId:currentRoom.id,username:currentUser.username,emoji:b.dataset.heart});showFloatingHeart(b.dataset.heart)}});
$("#copyCode").onclick=()=>copyText(currentRoom.code);
$("#copyInvite").onclick=()=>copyText(`${location.origin}/?room=${currentRoom.code}`);
async function copyText(text){try{await navigator.clipboard.writeText(text);toast("Скопировано ❤️")}catch{toast("Не удалось скопировать — выделите код вручную")}}
$("#backBtn").onclick=async()=>{if(socket)socket.disconnect();currentRoom=null;show("dashboardView");await loadRooms()};
(async()=>{try{const d=await api("/api/me");if(d.user){currentUser=d.user;await enterApp();const invite=new URLSearchParams(location.search).get("room");if(invite){const joined=await api("/api/rooms/join",{method:"POST",body:JSON.stringify({code:invite})});history.replaceState({},"",location.pathname);await openRoom(joined.room.id)}}else show("authView")}catch(err){show("authView");if(err.message)toast(err.message)}})();
