"""artifact용 index.html -> 서버 버전 public/index.html 변환 (개발용, 배포에는 필요 없음)."""
import sys
src, dst = sys.argv[1], sys.argv[2]
s = open(src).read()

def rep(old, new):
    global s
    assert s.count(old) == 1, (s.count(old), old[:80])
    s = s.replace(old, new)

# 1) 독립 문서로 감싸기
head = '<!doctype html>\n<html lang="ko">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">\n'
s = s.replace('<meta name="claude:viewport-fit-sides" content="cover">\n', '')
s = head + s.rstrip() + '\n'
# <title>.. <link> .. <style> .. </style> 뒤에 </head><body> 삽입
i = s.index('</style>') + len('</style>')
s = s[:i] + '\n</head>\n<body>' + s[i:] + '</body>\n</html>\n'
rep('html,body{height:100%}', 'html,body{height:100%;margin:0}')

# 2) 접속 계층: claude.use('room') -> 직접 만든 웹소켓 클라이언트
a = s.index("(async()=>{try{if(!window.claude")
b = s.index("function allPeers()")
shim = r"""/* ───────── network (WebSocket 서버) ───────── */
const NET={ws:null,id:null,open:false,chans:new Map()};
function netSend(o){if(NET.open&&NET.ws&&NET.ws.readyState===1)NET.ws.send(JSON.stringify(o))}
function chanOf(name){let c=NET.chans.get(name);if(c)return c;
  c={name,peers:new Map(),mine:{}};
  c.api={
    peers:()=>[...c.peers].map(([peer,presence])=>({peer,presence,sameTab:peer===NET.id,guest:false,by:peer})),
    presence:patch=>{for(const k in patch){if(patch[k]==null)delete c.mine[k];else c.mine[k]=patch[k]}if(NET.id)c.peers.set(NET.id,c.mine);netSend({t:'pres',ch:name,patch});return Promise.resolve()},
    join:n=>{const j=chanOf(n);netSend({t:'join',ch:n});return Promise.resolve(j.api)},
    leave:()=>{NET.chans.delete(name);netSend({t:'leave',ch:name});return Promise.resolve()}};
  NET.chans.set(name,c);return c}
function myName(){let n='';try{n=($('nameIn').value||'').trim()}catch(e){}return n.slice(0,10)||'플레이어'}
function connectNet(){if(NET.ws)return;NET.chans.clear();net.lobbyDead=false;let ws;
  try{ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws')}catch(e){net.lobbyDead=true;return}
  NET.ws=ws;NET.id=null;net.lobby=chanOf('').api;
  ws.onopen=()=>{NET.open=true;net.lobby.presence({nm:myName()});if(state==='lobby')renderLobby(true)};
  ws.onclose=()=>{NET.open=false;NET.ws=null;net.lobbyDead=true;if(state==='lobby')renderLobby(true)};
  ws.onerror=()=>{};
  ws.onmessage=ev=>{let m;try{m=JSON.parse(ev.data)}catch(e){return}if(!m||typeof m!=='object')return;
    if(m.t==='hello'){NET.id=m.id;net.myPeer=m.id;for(const c of NET.chans.values())c.peers.set(NET.id,c.mine);return}
    if(m.t==='full'){NET.chans.delete(m.ch);toastLobby('파티가 가득 찼어요');if(state==='party')leaveParty().then(openLobby);return}
    const c=NET.chans.get(m.ch);if(!c)return;
    if(m.t==='snap'){for(const id in m.peers){if(id!==NET.id)c.peers.set(id,m.peers[id]||{})}}
    else if(m.t==='in'){if(!c.peers.has(m.peer))c.peers.set(m.peer,{})}
    else if(m.t==='out'){c.peers.delete(m.peer)}
    else if(m.t==='p'&&m.patch&&typeof m.patch==='object'){const cur=c.peers.get(m.peer)||{};for(const k in m.patch){if(m.patch[k]==null)delete cur[k];else cur[k]=m.patch[k]}c.peers.set(m.peer,cur)}}}
"""
s = s[:a] + shim + s[b:]

# 3) 이름: 로비 presence의 nm 사용
a = s.index("function nameOfPeer(peer)")
b = s.index("function members()")
s = s[:a] + """function nameOfPeer(peer){const l=net.lobby&&net.lobby.peers().find(q=>q.peer===peer);return String((l&&l.presence&&l.presence.nm)||'플레이어').slice(0,12)}
function refreshNames(){}
""" + s[b:]

# 4) 로비 화면
rep("function openLobby(){hideAll();state='lobby';net.mode='solo';$('lobby').hidden=false;",
    "function openLobby(){hideAll();state='lobby';net.mode='solo';$('lobby').hidden=false;connectNet();")
a = s.index("function renderLobby(force){")
b = s.index("  const list=ok?net.lobby.peers()")
s = s[:a] + """function renderLobby(force){if(state!=='lobby')return;const ok=!!net.lobby&&NET.open&&!net.lobbyDead;
  $('lobbyWarn').hidden=ok;$('createBtn').disabled=!ok;$('codeBtn').disabled=!ok;$('quickBtn').disabled=!ok;
  if(!ok){$('lobbyStatus').textContent='서버에 연결하는 중…';
    $('lobbyWarn').textContent='서버에 연결되지 않았어요. 잠시 기다려도 안 되면 새로고침하거나 혼자 하기로 플레이하세요. 무료 호스팅은 한동안 아무도 없으면 잠들어서, 처음 접속할 때 깨어나는 데 30초쯤 걸릴 수 있어요.'}
  else $('lobbyStatus').textContent='연결됨 · 지금 '+net.lobby.peers().length+'명 접속 중';
""" + s[b:]
rep("async function createParty(){if(!net.lobby)return;", "async function createParty(){if(!net.lobby||!NET.open)return;")
rep("async function joinParty(code){if(!net.lobby)return;", "async function joinParty(code){if(!net.lobby||!NET.open)return;")
rep("function toastLobby(s)",
    """$('quickBtn').onclick=()=>{if(!NET.open)return;const l=net.lobby.peers().filter(p=>!p.sameTab&&p.presence&&p.presence.lob&&typeof p.presence.lob.code==='string'&&p.presence.lob.st!=='play'&&(p.presence.lob.n|0)<5);
  if(l.length)joinParty(String(l[Math.floor(Math.random()*l.length)].presence.lob.code).slice(0,4).toUpperCase());else createParty()};
let nameT=null;$('nameIn').oninput=()=>{clearTimeout(nameT);nameT=setTimeout(()=>{if(net.lobby&&NET.open)net.lobby.presence({nm:myName()});try{localStorage.setItem('saegye-name',$('nameIn').value)}catch(e){}},250)};
try{$('nameIn').value=localStorage.getItem('saegye-name')||''}catch(e){}
function toastLobby(s)""")
rep('<div class="plist" id="partyList"></div>', '<div class="plist" id="partyList"></div>')
rep('<h4 class="lbl">열린 파티</h4>',
    '<h4 class="lbl">닉네임</h4><div class="codeRow" style="margin-bottom:14px"><input id="nameIn" maxlength="10" placeholder="닉네임" aria-label="닉네임" autocomplete="off" style="text-transform:none;letter-spacing:0;width:11rem;font-weight:600"></div>\n          <h4 class="lbl">열린 파티</h4>')
rep('<button class="btn" id="createBtn">파티 만들기</button>',
    '<div class="codeRow"><button class="btn" id="quickBtn">빠른 참가</button><button class="btn ghost" id="createBtn">파티 만들기</button></div>')
rep("위에서 영웅을 고른 뒤 파티를 만드세요. 지금 이 게임을 열어 둔 사람들의 '열린 파티' 목록에 바로 올라가고, 4자리 코드를 친구에게 알려줘도 됩니다.",
    "위에서 영웅을 고르세요. 빠른 참가는 자리가 있는 파티에 바로 들어가고, 없으면 새로 만들어요. 만든 파티는 '열린 파티' 목록에 올라가고, 4자리 코드를 친구에게 알려줘도 됩니다.")
rep("같이 하려면 상대도 이 게임에 접근할 수 있어야 해요 (공유 메뉴에서 초대).", "누구나 들어와서 파티에 참가할 수 있어요. 친구는 파티 코드로 바로 초대하세요.")
open(dst, 'w').write(s)
print('ok', len(s))
