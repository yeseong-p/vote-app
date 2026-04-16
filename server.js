// ============================================================
// 🍽️  회식 참석 투표 — Node.js LAN 서버
// ============================================================
//
// 사용 방법:
//   1. 아래 CONFIG를 필요에 따라 수정하세요.
//   2. 터미널에서: node server.js
//   3. 출력된 LAN IP를 팀원에게 공유하세요.
//
// 요구 사항: Node.js 16 이상 / 외부 패키지 불필요
// ============================================================

const CONFIG = {
    PORT:          8282,
    VOTES_FILE:    './votes.json',   // 참석 투표 데이터
    MENUS_FILE:    './menus.json',   // 메뉴 데이터
    PEOPLE_FILE:   './people.json',  // 인원 목록
    STATIC_DIR:    './',
    DELETE_MENU_PW: '패스워드',       // 메뉴 삭제 패스워드
};

// ── 기본 모듈 ──────────────────────────────────────────────────
const http = require('http');
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ── 데이터 파일 초기화 ─────────────────────────────────────────
if (!fs.existsSync(CONFIG.VOTES_FILE))
    fs.writeFileSync(CONFIG.VOTES_FILE, '[]', 'utf8');

if (!fs.existsSync(CONFIG.MENUS_FILE))
    fs.writeFileSync(CONFIG.MENUS_FILE, JSON.stringify({ items: [], votes: {} }, null, 2), 'utf8');

const DEFAULT_PEOPLE = [
    '김대휘', '김인혜', '김환', '문하늘', '박다영',
    '박예성', '박지원', '서한나', '신현우', '안선우',
    '오영채', '옥준하', '이인섭', '장여은', '정현진',
    '진현아', '최우영',
];
if (!fs.existsSync(CONFIG.PEOPLE_FILE))
    fs.writeFileSync(CONFIG.PEOPLE_FILE, JSON.stringify(DEFAULT_PEOPLE, null, 2), 'utf8');

// ── 참석 데이터 헬퍼 ───────────────────────────────────────────
function readVotes() {
    try { return JSON.parse(fs.readFileSync(CONFIG.VOTES_FILE, 'utf8')); }
    catch (e) { return []; }
}

function saveVotes(data) {
    fs.writeFileSync(CONFIG.VOTES_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// ── 인원 데이터 헬퍼 ───────────────────────────────────────────
function readPeople() {
    try { return JSON.parse(fs.readFileSync(CONFIG.PEOPLE_FILE, 'utf8')); }
    catch (e) { return []; }
}

function savePeople(data) {
    fs.writeFileSync(CONFIG.PEOPLE_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// ── 메뉴 데이터 헬퍼 ───────────────────────────────────────────
function readMenus() {
    try {
        const d = JSON.parse(fs.readFileSync(CONFIG.MENUS_FILE, 'utf8'));
        if (!d.items) d.items = [];
        if (!d.votes) d.votes = {};
        return d;
    } catch (e) { return { items: [], votes: {} }; }
}

function saveMenus(data) {
    fs.writeFileSync(CONFIG.MENUS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// ── SSE (실시간 푸시) ──────────────────────────────────────────
const sseClients = new Set();

function sseBroadcast(type) {
    const payload = `event: update\ndata: ${JSON.stringify({ type, at: Date.now() })}\n\n`;
    for (const res of sseClients) {
        try { res.write(payload); } catch (e) { /* ignore */ }
    }
}

// ── LAN IP 감지 ────────────────────────────────────────────────
function getLanIp() {
    for (const ifaces of Object.values(os.networkInterfaces()))
        for (const iface of ifaces)
            if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    return 'localhost';
}

// ── 클라이언트 IP 추출 ────────────────────────────────────────
function getClientIp(req) {
    const fwd = req.headers['x-forwarded-for'];
    let ip = (fwd ? fwd.split(',')[0].trim() : '') || req.socket.remoteAddress || '';
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip || 'unknown';
}

// ── MIME 타입 ──────────────────────────────────────────────────
const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css' : 'text/css',
    '.js'  : 'application/javascript',
    '.ico' : 'image/x-icon',
    '.png' : 'image/png',
    '.jpg' : 'image/jpeg',
};

// ── JSON 응답 헬퍼 ─────────────────────────────────────────────
function sendJson(res, data, status = 200) {
    res.writeHead(status, {
        'Content-Type':                'application/json',
        'Access-Control-Allow-Origin': '*',
    });
    res.end(JSON.stringify(data));
}

// ── 서버 ───────────────────────────────────────────────────────
const server = http.createServer((req, res) => {
    const parsed   = new URL(req.url, 'http://localhost');
    const pathname = parsed.pathname;
    const params   = Object.fromEntries(parsed.searchParams);

    // CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' });
        res.end();
        return;
    }

    // ── /api/events : SSE 실시간 스트림 ─────────────────────────
    if (pathname === '/api/events') {
        res.writeHead(200, {
            'Content-Type':                'text/event-stream',
            'Cache-Control':               'no-cache, no-transform',
            'Connection':                  'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Accel-Buffering':           'no',
        });
        res.write('retry: 3000\n\n');
        res.write(`event: hello\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
        req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
        return;
    }

    // ── /api 엔드포인트 ─────────────────────────────────────────
    if (pathname === '/api') {
        const action = params.action || 'get';
        const ip     = getClientIp(req);

        // ── 인원: 목록 조회 ──────────────────────────────────────
        if (action === 'getPeople') {
            sendJson(res, { success: true, people: readPeople() });
            return;
        }

        // ── 인원: 추가 ──────────────────────────────────────────
        if (action === 'addPerson') {
            const name = (params.name || '').trim();
            if (!name || name.length < 2 || name.length > 20) {
                sendJson(res, { success: false, error: '이름은 2~20자이어야 합니다.' }, 400);
                return;
            }
            const people = readPeople();
            if (people.includes(name)) {
                sendJson(res, { success: false, error: '이미 등록된 이름입니다.' }, 400);
                return;
            }
            people.push(name);
            people.sort((a, b) => a.localeCompare(b, 'ko'));
            savePeople(people);
            console.info(`[인원 추가] ${name}  (IP: ${ip})`);
            sseBroadcast('people');
            sendJson(res, { success: true });
            return;
        }

        // ── 참석 여부: 목록 조회 ────────────────────────────────
        if (action === 'get') {
            sendJson(res, { success: true, votes: readVotes() });
            return;
        }

        // ── 참석 여부: 투표 ─────────────────────────────────────
        if (action === 'vote') {
            const name = (params.name || '').trim();
            const vote = (params.vote || '').trim();
            if (!name || name.length < 2 || name.length > 20) {
                sendJson(res, { success: false, error: '이름은 2~20자이어야 합니다.' }, 400);
                return;
            }
            if (!['참여', '불참'].includes(vote)) {
                sendJson(res, { success: false, error: '올바르지 않은 투표값입니다.' }, 400);
                return;
            }
            const now   = new Date().toLocaleString('ko-KR', { timeZone: 'Asia/Seoul' });
            const votes = readVotes();
            const idx   = votes.findIndex(v => v.name === name);
            if (idx >= 0) {
                votes[idx].vote = vote;
                votes[idx].time = now;
                saveVotes(votes);
                console.info(`[참석 수정] ${name} → ${vote}  (IP: ${ip})`);
                sseBroadcast('attendance');
                sendJson(res, { success: true, action: 'updated' });
            } else {
                votes.push({ name, vote, time: now });
                saveVotes(votes);
                console.info(`[참석 추가] ${name} → ${vote}  (IP: ${ip})`);
                sseBroadcast('attendance');
                sendJson(res, { success: true, action: 'added' });
            }
            return;
        }

        // ── 메뉴: 목록 조회 ─────────────────────────────────────
        if (action === 'getMenus') {
            const d = readMenus();
            sendJson(res, { success: true, items: d.items, votes: d.votes });
            return;
        }

        // ── 메뉴: 추가 ──────────────────────────────────────────
        if (action === 'addMenu') {
            const menu = (params.menu || '').trim();
            if (!menu || menu.length > 30) {
                sendJson(res, { success: false, error: '메뉴 이름을 입력해주세요 (최대 30자).' }, 400);
                return;
            }
            const d = readMenus();
            if (d.items.includes(menu)) {
                sendJson(res, { success: false, error: '이미 존재하는 메뉴입니다.' }, 400);
                return;
            }
            d.items.push(menu);
            d.votes[menu] = { ho: 0, buho: 0 };
            saveMenus(d);
            console.info(`[메뉴 추가] ${menu}  (IP: ${ip})`);
            sseBroadcast('menu');
            sendJson(res, { success: true, action: 'added' });
            return;
        }

        // ── 메뉴: 삭제 ──────────────────────────────────────────
        if (action === 'deleteMenu') {
            const menu = (params.menu || '').trim();
            const pw   = params.pw || '';
            if (pw !== CONFIG.DELETE_MENU_PW) {
                console.warn(`[메뉴 삭제 거부] ${menu} (패스워드 불일치)  (IP: ${ip})`);
                sendJson(res, { success: false, error: '패스워드가 일치하지 않습니다.' }, 403);
                return;
            }
            const d    = readMenus();
            d.items    = d.items.filter(m => m !== menu);
            delete d.votes[menu];
            saveMenus(d);
            console.info(`[메뉴 삭제] ${menu}  (IP: ${ip})`);
            sseBroadcast('menu');
            sendJson(res, { success: true });
            return;
        }

        // ── 메뉴: 투표 (카운트 방식) ─────────────────────────────
        if (action === 'menuVote') {
            const menu = (params.menu || '').trim();
            const vote = (params.vote || '').trim();
            if (!menu) {
                sendJson(res, { success: false, error: '메뉴를 지정해주세요.' }, 400);
                return;
            }
            if (!['호', '불호'].includes(vote)) {
                sendJson(res, { success: false, error: '올바르지 않은 투표값입니다.' }, 400);
                return;
            }
            const d = readMenus();
            if (!d.items.includes(menu)) {
                sendJson(res, { success: false, error: '존재하지 않는 메뉴입니다.' }, 400);
                return;
            }
            if (!d.votes[menu]) d.votes[menu] = { ho: 0, buho: 0 };
            if (vote === '호') d.votes[menu].ho++;
            else               d.votes[menu].buho++;
            saveMenus(d);
            console.info(`[메뉴 투표] ${menu}: ${vote} (호:${d.votes[menu].ho} 불호:${d.votes[menu].buho})  (IP: ${ip})`);
            sseBroadcast('menu');
            sendJson(res, { success: true });
            return;
        }

        sendJson(res, { success: false, error: '알 수 없는 action입니다.' }, 400);
        return;
    }

    // ── 정적 파일 서빙 ──────────────────────────────────────────
    const safe     = path.normalize(pathname).replace(/^(\.\.[\\/])+/, '');
    let   filePath = path.join(path.resolve(CONFIG.STATIC_DIR), safe === '/' ? 'index.html' : safe);

    let stat;
    try { stat = fs.statSync(filePath); } catch (e) { stat = null; }

    if (!stat) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
        return;
    }
    if (stat.isDirectory()) {
        const idx = path.join(filePath, 'index.html');
        if (fs.existsSync(idx)) filePath = idx;
        else { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('403 Forbidden'); return; }
    }

    const ext      = path.extname(filePath).toLowerCase();
    const mimeType = MIME[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': mimeType });
    fs.createReadStream(filePath).pipe(res);
});

// ── 시작 ───────────────────────────────────────────────────────
server.listen(CONFIG.PORT, '0.0.0.0', () => {
    const lanIp = getLanIp();
    console.log('\n🍽️  회식 투표 서버가 실행되었습니다!\n');
    console.log(`  📍 로컬:      http://localhost:${CONFIG.PORT}`);
    console.log(`  📡 사내 LAN:  http://${lanIp}:${CONFIG.PORT}\n`);
    console.log('  ✅ LAN URL을 팀원들에게 공유하세요.');
    console.log('  ⛔ 종료: Ctrl + C\n');
});
