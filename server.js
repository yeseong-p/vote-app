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
    SEATS_FILE:    './seats.json',   // 자리 배정 데이터
    EVENT_FILE:    './event.json',   // 회식 메타데이터(날짜·장소·좌석 시작 시각)
    POSTS_FILE:    './posts.json',   // 대나무숲(익명 게시판) 데이터
    UPLOADS_DIR:   './uploads',      // 대나무숲 첨부 이미지 저장 폴더
    MAX_UPLOAD_BYTES: 10 * 1024 * 1024, // 이미지 1장 최대 용량(10MB)
    STATIC_DIR:    './',
    DELETE_MENU_PW: '패스워드',       // 메뉴 삭제 / 자리 초기화 / 회식 정보 수정 패스워드
    SEAT_DEADLINE_HOUR: 17,          // event.json 기본값 보정용(현재 좌석 로직에선 미사용)
    SEAT_DEADLINE_MIN:  0,
};

// ── 자리 배정 규칙 상수 ────────────────────────────────────────
const SEATS_PER_TABLE     = 4;                 // 한 테이블에 앉는 인원
const RESHUFFLE_PENDING_MS = 10 * 60 * 1000;   // 권한 도전: 10분간 권한자가 응답 안 하면 신청자가 권한 획득
const RESHUFFLE_PICK_MS    = 5 * 60 * 1000;    // 가위바위보 수락 후 5분간 카드 없으면 도전 만료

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

function nextDeadlineMs() {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(),
                       CONFIG.SEAT_DEADLINE_HOUR, CONFIG.SEAT_DEADLINE_MIN, 0, 0);
    if (d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
    return d.getTime();
}

// ── 회식 메타데이터 헬퍼 ───────────────────────────────────────
// 회식 이름·날짜·장소·이모지와 "좌석 시작 시점"을 event.json에서 관리한다.
const DEFAULT_EVENT = {
    name:         '파타 회식',
    date:         '2026년 4월 24일 (금)',
    place:        '여의도 미나리삼겹 본점',
    emoji:        '🍽️',
    seatsEnabled: true, // 자리 배정 기능 on/off (false면 자리 탭 숨김 + 자리 액션 거부)
    seatOpen:     '',   // 자리 활성 시작 시각. 빈 값이면 즉시 활성, 미래면 그 전까지 '시작 전'
    seatDeadline: '',   // (호환용) 더 이상 좌석 로직에 영향 없음
};

// 'YYYY-MM-DDTHH:mm' → 로컬 시각 ms. 형식이 잘못되거나 비어 있으면 null
function deadlineStrToMs(str) {
    if (!str) return null;
    const t = new Date(str).getTime();
    return Number.isFinite(t) ? t : null;
}

// ms → 'YYYY-MM-DDTHH:mm' (로컬 시각)
function msToDeadlineStr(ms) {
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function readEvent() {
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(CONFIG.EVENT_FILE, 'utf8')) || {}; }
    catch (e) { raw = {}; }
    const ev = Object.assign({}, DEFAULT_EVENT, raw);
    ev.seatsEnabled = ev.seatsEnabled !== false;   // 명시적으로 false일 때만 비활성
    // 좌석 시작 시점(ms). 비어 있거나 형식이 잘못되면 null(=시작 제한 없음)
    ev.seatOpenMs = deadlineStrToMs(ev.seatOpen);
    return ev;
}

function saveEvent(ev) {
    const out = {
        name:         ev.name,
        date:         ev.date,
        place:        ev.place,
        emoji:        ev.emoji,
        seatsEnabled: ev.seatsEnabled !== false,
        seatOpen:     ev.seatOpen || '',
        seatDeadline: ev.seatDeadline || '',
    };
    fs.writeFileSync(CONFIG.EVENT_FILE, JSON.stringify(out, null, 2), 'utf8');
}

// 자리 기능 활성 상태 확인. 비활성/시작 전이면 에러 응답 후 false 반환
function seatActiveGuard(res, requireOpen = true) {
    const ev = readEvent();
    if (!ev.seatsEnabled) {
        sendJson(res, { success: false, error: '자리 배정 기능이 비활성화되어 있어요.', code: 'seats_disabled' }, 403);
        return false;
    }
    if (requireOpen && ev.seatOpenMs && Date.now() < ev.seatOpenMs) {
        sendJson(res, { success: false, error: '아직 자리 배정 시작 전이에요.', code: 'seats_pending' }, 400);
        return false;
    }
    return true;
}

// event.json 초기화: 없으면 기본값으로 생성
if (!fs.existsSync(CONFIG.EVENT_FILE)) {
    saveEvent(Object.assign({}, DEFAULT_EVENT));
}

// ── 대나무숲(익명 게시판) 데이터 헬퍼 ──────────────────────────
// posts.json: 게시글 배열. 각 글은 익명 작성자 이름(형용사+종목명)과
// 작성자 식별용 token(브라우저별, 외부 비노출), 좋아요/싫어요(reactions: ip→상태),
// 댓글(comments)을 갖는다.
//  - 댓글 닉네임은 게시글별로 ip→닉네임(nickMap)을 고정해, 같은 글 안에선 같은 IP가
//    같은 닉네임(형용사+종목명)으로 보인다. 다른 글에선 새 닉네임을 받아 익명성을 유지한다.
//  - 글 작성자 IP(authorIp, 비노출)와 같은 IP의 댓글은 게시글 작성자명 그대로 '글쓴이'로 표시한다.
if (!fs.existsSync(CONFIG.POSTS_FILE))
    fs.writeFileSync(CONFIG.POSTS_FILE, '[]', 'utf8');

// 첨부 이미지 저장 폴더
if (!fs.existsSync(CONFIG.UPLOADS_DIR))
    fs.mkdirSync(CONFIG.UPLOADS_DIR, { recursive: true });

// 허용 이미지 확장자(업로드 시 서버가 직접 결정) → 저장 확장자
const ALLOWED_IMAGE_EXT = { png: 'png', jpg: 'jpg', jpeg: 'jpg', gif: 'gif', webp: 'webp' };
const UPLOAD_URL_RE = /^\/uploads\/([A-Za-z0-9._-]+)$/;   // 안전한 첨부 URL 형식

// 클라이언트가 보낸 이미지 URL 목록을 검증(형식·개수 제한). 위조 경로/경로탈출 차단.
function sanitizeImageList(arr) {
    if (!Array.isArray(arr)) return [];
    const out = [];
    for (const u of arr) {
        if (typeof u !== 'string') continue;
        const m = UPLOAD_URL_RE.exec(u);
        if (!m || m[1].includes('..')) continue;
        if (!out.includes(u)) out.push(u);
        if (out.length >= 6) break;   // 글당 이미지 최대 6장
    }
    return out;
}

// 첨부 이미지 파일 삭제(uploads 폴더 내부만). 글 삭제 시 디스크 정리용.
function deleteImageFiles(list) {
    if (!Array.isArray(list)) return;
    const dir = path.resolve(CONFIG.UPLOADS_DIR);
    for (const u of list) {
        const m = UPLOAD_URL_RE.exec(u || '');
        if (!m || m[1].includes('..')) continue;
        const fp = path.join(dir, m[1]);
        if (fp !== dir && !fp.startsWith(dir + path.sep)) continue;
        try { fs.unlinkSync(fp); } catch (e) { /* 이미 없으면 무시 */ }
    }
}

function readPosts() {
    try {
        const d = JSON.parse(fs.readFileSync(CONFIG.POSTS_FILE, 'utf8'));
        return Array.isArray(d) ? d : [];
    } catch (e) { return []; }
}

function savePosts(data) {
    fs.writeFileSync(CONFIG.POSTS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// 익명 작성자 이름 재료: "형용사 + 종목명" (예: 귀여운 삼성전자)
const BAMBOO_ADJECTIVES = [
    '귀여운', '깐족거리는', '얄궂은', '당당한', '수줍은', '까칠한', '엉뚱한',
    '진지한', '느긋한', '새침한', '활기찬', '우아한', '심술궂은', '천진난만한',
    '호기심 많은', '의젓한', '발랄한', '도도한', '뻔뻔한', '소심한', '용감한',
    '게으른', '부지런한', '변덕스러운', '능청맞은', '시크한', '화끈한', '차분한',
    '엄격한', '자유로운', '명랑한', '까불대는', '점잖은', '행복한', '배고픈',
    '졸린', '신난', '토라진', '엉큼한', '사랑스러운', '넉살 좋은', '음흉한',
    '천하태평한', '시무룩한', '들뜬', '까탈스러운', '능글맞은', '뚱한',
];

const BAMBOO_STOCKS = [
    '삼성전자', 'SK하이닉스', '효성중공업', '하이젠알앤엠', 'LG에너지솔루션',
    '현대차', '기아', 'NAVER', '카카오', '셀트리온', '포스코홀딩스',
    '삼성바이오로직스', '삼성SDI', 'LG화학', '현대모비스', 'KB금융', '신한지주',
    '한화에어로스페이스', '두산에너빌리티', 'HD현대중공업', '한미반도체', '에코프로',
    '에코프로비엠', '알테오젠', '삼성전기', 'SK이노베이션', 'LG전자', '크래프톤',
    '고려아연', 'HMM', '포스코퓨처엠', '카카오뱅크', '현대로템', '한국전력',
    'KT', 'SK텔레콤', '삼성화재', '삼성중공업', '한화오션', '두산로보틱스',
    '리노공업', '펄어비스', '엔씨소프트', '하이브', 'JYP Ent.', 'CJ제일제당',
    '오리온', '농심', '카카오페이', '셀트리온제약',
];

function randomBambooName() {
    const a = BAMBOO_ADJECTIVES[Math.floor(Math.random() * BAMBOO_ADJECTIVES.length)];
    const s = BAMBOO_STOCKS[Math.floor(Math.random() * BAMBOO_STOCKS.length)];
    return `${a} ${s}`;
}

// 다음 게시글 id (기존 최대 숫자 id + 1). 핸들러가 동기 실행이라 충돌 없음.
function nextPostId(posts) {
    let max = 0;
    for (const p of posts) {
        const n = Number(p.id);
        if (Number.isFinite(n) && n > max) max = n;
    }
    return String(max + 1);
}

// 게시글 안에서 다음 댓글 id (그 글의 댓글 중 최대 숫자 id + 1).
function nextCommentId(post) {
    let max = 0;
    for (const c of (post.comments || [])) {
        const n = Number(c.id);
        if (Number.isFinite(n) && n > max) max = n;
    }
    return String(max + 1);
}

// 댓글 작성자 닉네임을 IP 기준으로 "게시글별"로 고정해 돌려준다.
//  - 글 작성자(authorIp)와 같은 IP면 게시글 작성자명을 그대로 쓰고 글쓴이로 표시.
//  - 그 외에는 글의 nickMap(ip→닉네임)에서 찾고, 없으면 그 글에서 안 겹치는
//    새 이름(형용사+종목명)을 뽑아 저장한다 → 같은 글에선 같은 IP가 같은 닉네임 유지.
function assignCommentNick(post, ip) {
    if (post.authorIp && ip === post.authorIp)
        return { nick: post.author, isAuthor: true };
    if (!post.nickMap || typeof post.nickMap !== 'object') post.nickMap = {};
    if (post.nickMap[ip])
        return { nick: post.nickMap[ip], isAuthor: false };
    const used = new Set([post.author, ...Object.values(post.nickMap)]);
    let nick = randomBambooName();
    for (let i = 0; i < 50 && used.has(nick); i++) nick = randomBambooName();
    if (used.has(nick)) {                       // 후보가 모두 겹치면 숫자 접미사로 유일성 보장
        let n = 2;
        while (used.has(`${nick} ${n}`)) n++;
        nick = `${nick} ${n}`;
    }
    post.nickMap[ip] = nick;
    return { nick, isAuthor: false };
}

// 게시글을 클라이언트 응답용으로 가공: token은 절대 노출하지 않고,
// 좋아요/싫어요 합계·요청자(ip)의 반응·요청자(token)의 본인 글 여부를 계산해 붙인다.
function postView(p, ip, token) {
    const reactions = p.reactions || {};
    let likes = 0, dislikes = 0;
    for (const r of Object.values(reactions)) {
        if (r === 'like') likes++;
        else if (r === 'dislike') dislikes++;
    }
    // 댓글: 작성자 token·ip는 절대 노출하지 않고, 본인 댓글 여부(mine)만 계산해 붙인다.
    const comments = (Array.isArray(p.comments) ? p.comments : []).map(c => ({
        id:        c.id,
        nick:      c.nick,
        text:      c.text,
        isAuthor:  !!c.isAuthor,
        createdAt: c.createdAt,
        mine:      !!(token && c.token && c.token === token),
    }));
    return {
        id:         p.id,
        author:     p.author,
        text:       p.text,
        images:     Array.isArray(p.images) ? p.images : [],
        createdAt:  p.createdAt,
        updatedAt:  p.updatedAt,
        edited:     !!p.edited,
        likes,
        dislikes,
        myReaction: reactions[ip] || null,
        mine:       !!(token && p.token && p.token === token),
        comments,
        commentCount: comments.length,
    };
}

// ── 자리 배정 데이터 헬퍼 ──────────────────────────────────────
// 좌석에는 "참여"에 투표한 사람들의 이름이 자동 배치된다(테이블당 SEATS_PER_TABLE명).
// 닉네임(IP별)은 재배치 버튼·가위바위보를 다루는 "조작자" 식별용이다.
function defaultSeatsData() {
    return {
        users:            {},    // ip -> { name, color }  (닉네임)
        arrangement:      [],    // 참여자 이름 배열(좌석 순서). SEATS_PER_TABLE명씩 끊어 테이블 구성
        holderIp:         null,  // 현재 재배치 권한 보유자 ip (없으면 null → 누구나 배치 가능)
        lastReshuffleByIp: null, // 마지막으로 실제 재배치한 사람 ip
        lastReshuffleAt:  0,     // 마지막 재배치 시각(ms)
        challenge:        null,  // 진행 중 권한 도전(최대 1개) { id, challengerIp, holderIp, status, picks, ... }
        rpsHistory:       [],    // 가위바위보 기록
        messages:         [],    // 공지 메시지
        lastId:           0,
    };
}

if (!fs.existsSync(CONFIG.SEATS_FILE))
    fs.writeFileSync(CONFIG.SEATS_FILE, JSON.stringify(defaultSeatsData(), null, 2), 'utf8');

function readSeats() {
    try {
        const d = JSON.parse(fs.readFileSync(CONFIG.SEATS_FILE, 'utf8'));
        const base = defaultSeatsData();
        return Object.assign(base, d);
    } catch (e) { return defaultSeatsData(); }
}

function saveSeats(data) {
    fs.writeFileSync(CONFIG.SEATS_FILE, JSON.stringify(data, null, 2), 'utf8');
}

function randomColor() {
    const hue = Math.floor(Math.random() * 360);
    return `hsl(${hue}, 72%, 52%)`;
}

function ensureUser(data, ip) {
    if (!data.users[ip]) data.users[ip] = { name: '', color: randomColor() };
    return data.users[ip];
}

// ── 참여자 명단 / 배치 헬퍼 ────────────────────────────────────
// "참여"에 투표한 사람들의 이름 목록
function participantNames() {
    return readVotes()
        .filter(v => v && v.vote === '참여' && v.name)
        .map(v => v.name);
}

// Fisher-Yates 셔플(원본 보존)
function shuffled(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
}

// 참여자 명단과 arrangement 동기화: 빠진 사람 제거, 새로 참여한 사람은 뒤에 추가.
// 배치 순서는 최대한 유지한다. 변경되면 true 반환.
function syncArrangement(data) {
    const names = participantNames();
    const set   = new Set(names);
    const arr   = (data.arrangement || []).filter(n => set.has(n));
    const have  = new Set(arr);
    for (const n of names) if (!have.has(n)) arr.push(n);
    const before  = data.arrangement || [];
    const changed = arr.length !== before.length || arr.some((n, i) => n !== before[i]);
    data.arrangement = arr;
    return changed;
}

// ── 가위바위보 헬퍼 ────────────────────────────────────────────
function hasBatchim(s) {
    if (!s) return false;
    const c = s.charCodeAt(s.length - 1);
    if (c < 0xAC00 || c > 0xD7A3) return false;
    return (c - 0xAC00) % 28 !== 0;
}
const josaWa  = name => hasBatchim(name) ? '과' : '와';
const josaIGa = name => hasBatchim(name) ? '이' : '가';

function rpsResult(a, b) {
    if (a === b) return 0;
    const beats = { rock: 'scissors', paper: 'rock', scissors: 'paper' };
    return beats[a] === b ? 1 : -1;
}

function addMessage(data, text) {
    data.lastId = (data.lastId || 0) + 1;
    const m = { id: data.lastId, text, at: Date.now() };
    if (!data.messages) data.messages = [];
    data.messages.push(m);
    if (data.messages.length > 30) data.messages.splice(0, data.messages.length - 30);
    return m;
}

function newId(data) {
    data.lastId = (data.lastId || 0) + 1;
    return String(data.lastId);
}

// 권한자 지정
function grantHolder(data, ip) {
    data.holderIp = ip;
}

// 진행 중 도전의 타임아웃 처리. 변경되면 true 반환.
//  - pending 10분 무응답 → 신청자가 권한 획득
//  - picking 5분 무응답 → 도전 만료(권한 유지)
function processChallenge(data) {
    const ch = data.challenge;
    if (!ch) return false;
    const now = Date.now();
    if (ch.status === 'pending') {
        if (now - ch.createdAt > RESHUFFLE_PENDING_MS) {
            grantHolder(data, ch.challengerIp);
            ch.status = 'timeout';
            ch.completedAt = now;
            const cName = data.users[ch.challengerIp]?.name || '?';
            const hName = data.users[ch.holderIp]?.name || '?';
            addMessage(data, `${hName}님이 10분간 응답하지 않아 ${cName}님에게 재배치 권한이 넘어갔어요.`);
            return true;
        }
    } else if (ch.status === 'picking') {
        const anchor = Math.max(ch.acceptedAt || 0, ch.lastDraw || 0);
        if (anchor && now - anchor > RESHUFFLE_PICK_MS) {
            ch.status = 'expired';
            ch.completedAt = now;
            addMessage(data, '가위바위보 응답이 없어 권한 도전이 만료됐어요.');
            return true;
        }
    }
    return false;
}

// 요청자(ip)에게 보낼 도전 정보. picking 단계에선 상대 카드를 숨긴다.
function challengeView(ch, ip) {
    if (!ch) return null;
    const v = Object.assign({}, ch);
    if (ch.status === 'picking') {
        const picks = ch.picks || {};
        v.picked = {
            [ch.challengerIp]: !!picks[ch.challengerIp],
            [ch.holderIp]:     !!picks[ch.holderIp],
        };
        v.picks = {};
        if (picks[ip]) v.picks[ip] = picks[ip];   // 본인 카드만 노출
    }
    return v;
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
    '.jpeg': 'image/jpeg',
    '.gif' : 'image/gif',
    '.webp': 'image/webp',
};

// ── JSON 응답 헬퍼 ─────────────────────────────────────────────
function sendJson(res, data, status = 200) {
    res.writeHead(status, {
        'Content-Type':                'application/json; charset=utf-8',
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
        res.writeHead(204, {
            'Access-Control-Allow-Origin':  '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        });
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

        // ── 대나무숲: 이미지 업로드 (POST raw 바이너리) ─────────
        // 본문(이미지 바이트)을 비동기로 읽으므로 다른 동기 액션보다 먼저 처리한다.
        if (action === 'uploadImage') {
            if (req.method !== 'POST') {
                sendJson(res, { success: false, error: '이미지 업로드는 POST로 보내주세요.' }, 405);
                return;
            }
            const ext = String(params.ext || '').toLowerCase().replace(/[^a-z0-9]/g, '');
            const saveExt = ALLOWED_IMAGE_EXT[ext];
            if (!saveExt) {
                sendJson(res, { success: false, error: '지원하지 않는 이미지 형식이에요. (png/jpg/gif/webp)' }, 400);
                return;
            }
            const chunks = [];
            let size = 0, aborted = false;
            req.on('data', c => {
                if (aborted) return;
                size += c.length;
                if (size > CONFIG.MAX_UPLOAD_BYTES) {
                    aborted = true;
                    sendJson(res, { success: false, error: '이미지가 너무 커요. (최대 10MB)' }, 413);
                    req.destroy();
                    return;
                }
                chunks.push(c);
            });
            req.on('end', () => {
                if (aborted) return;
                if (size === 0) {
                    sendJson(res, { success: false, error: '빈 파일이에요.' }, 400);
                    return;
                }
                const name = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}.${saveExt}`;
                const dest = path.join(path.resolve(CONFIG.UPLOADS_DIR), name);
                try {
                    fs.writeFileSync(dest, Buffer.concat(chunks));
                    console.info(`[대나무숲 이미지] ${name}  (${size} bytes, IP: ${ip})`);
                    sendJson(res, { success: true, url: `/uploads/${name}`, name });
                } catch (e) {
                    sendJson(res, { success: false, error: '이미지 저장에 실패했어요.' }, 500);
                }
            });
            req.on('error', () => {
                if (!aborted) { try { sendJson(res, { success: false, error: '업로드 중 오류가 발생했어요.' }, 500); } catch (_) {} }
            });
            return;
        }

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
                sseBroadcast('seats');   // 참여 명단 변동 → 좌석 배치도 갱신
                sendJson(res, { success: true, action: 'updated' });
            } else {
                votes.push({ name, vote, time: now });
                saveVotes(votes);
                console.info(`[참석 추가] ${name} → ${vote}  (IP: ${ip})`);
                sseBroadcast('attendance');
                sseBroadcast('seats');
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

        // ── 시간 동기화 ────────────────────────────────────────
        if (action === 'time') {
            sendJson(res, { success: true, now: Date.now() });
            return;
        }

        // ── 회식 정보: 조회 ─────────────────────────────────────
        if (action === 'getEvent') {
            const ev = readEvent();
            sendJson(res, {
                success:      true,
                name:         ev.name,
                date:         ev.date,
                place:        ev.place,
                emoji:        ev.emoji,
                seatsEnabled: ev.seatsEnabled,
                seatOpen:     ev.seatOpen,
                seatOpenMs:   ev.seatOpenMs,
            });
            return;
        }

        // ── 회식 정보: 수정 (관리자) ─────────────────────────────
        if (action === 'setEvent') {
            const pw = params.pw || '';
            if (pw !== CONFIG.DELETE_MENU_PW) {
                sendJson(res, { success: false, error: '패스워드가 일치하지 않습니다.' }, 403);
                return;
            }
            const ev = readEvent();
            if (params.name  !== undefined) ev.name  = String(params.name).trim();
            if (params.date  !== undefined) ev.date  = String(params.date).trim();
            if (params.place !== undefined) ev.place = String(params.place).trim();
            if (params.emoji !== undefined) ev.emoji = String(params.emoji).trim();

            if (params.seatsEnabled !== undefined) {
                const v = String(params.seatsEnabled).trim().toLowerCase();
                ev.seatsEnabled = (v === 'true' || v === '1' || v === 'on' || v === 'yes');
            }
            if (params.seatOpen !== undefined) {
                const s = String(params.seatOpen).trim();
                if (s && deadlineStrToMs(s) === null) {
                    sendJson(res, { success: false, error: '시작 시각 형식이 올바르지 않습니다 (예: 2026-04-24T17:00).' }, 400);
                    return;
                }
                ev.seatOpen = s;
            }
            saveEvent(ev);
            console.info(`[회식 정보] 수정됨  날짜:${ev.date} / 장소:${ev.place} / 자리:${ev.seatsEnabled ? 'ON' : 'OFF'} / 시작:${ev.seatOpen || '(즉시)'}  (IP: ${ip})`);
            sseBroadcast('event');
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 자리 배정: 전체 상태 조회 ───────────────────────────
        if (action === 'getSeats') {
            const data = readSeats();
            let mutated = false;
            if (!data.users[ip]) { ensureUser(data, ip); mutated = true; }
            if (syncArrangement(data)) mutated = true;
            if (processChallenge(data)) { mutated = true; sseBroadcast('seats'); }
            if (mutated) saveSeats(data);
            const ev = readEvent();
            sendJson(res, {
                success:          true,
                users:            data.users,
                arrangement:      data.arrangement,
                seatsPerTable:    SEATS_PER_TABLE,
                participantCount: data.arrangement.length,
                holderIp:         data.holderIp,
                holderName:       data.holderIp ? (data.users[data.holderIp]?.name || '') : '',
                lastReshuffleByIp: data.lastReshuffleByIp || null,
                lastReshuffleBy:  data.lastReshuffleByIp ? (data.users[data.lastReshuffleByIp]?.name || '') : '',
                lastReshuffleAt:  data.lastReshuffleAt || 0,
                challenge:        challengeView(data.challenge, ip),
                pendingMs:        RESHUFFLE_PENDING_MS,
                rpsHistory:       data.rpsHistory || [],
                messages:         data.messages || [],
                seatsEnabled:     ev.seatsEnabled,
                openMs:           ev.seatOpenMs,
                me:               { ip, ...data.users[ip] },
                now:              Date.now(),
            });
            return;
        }

        // ── 자리 배정: 닉네임 설정/수정 ─────────────────────────
        if (action === 'setName') {
            if (!seatActiveGuard(res, false)) return;
            const name = (params.name || '').trim();
            if (!name || name.length < 1 || name.length > 20) {
                sendJson(res, { success: false, error: '닉네임은 1~20자이어야 합니다.' }, 400);
                return;
            }
            const data = readSeats();
            ensureUser(data, ip);
            for (const [otherIp, u] of Object.entries(data.users)) {
                if (otherIp !== ip && u.name === name) {
                    sendJson(res, { success: false, error: 'ㅋ 되겠냐?', code: 'dup' }, 400);
                    return;
                }
            }
            data.users[ip].name = name;
            saveSeats(data);
            console.info(`[자리 배정] 닉네임 설정 ${name}  (IP: ${ip})`);
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 자리 배정: 좌석 재배치 ──────────────────────────────
        if (action === 'reshuffleSeats') {
            if (!seatActiveGuard(res, true)) return;
            const data = readSeats();
            const user = ensureUser(data, ip);
            if (!user.name) {
                sendJson(res, { success: false, error: '먼저 닉네임을 설정해주세요.' }, 400);
                return;
            }
            // 권한자가 있는데 내가 권한자가 아니면 거부
            if (data.holderIp && data.holderIp !== ip) {
                const hName = data.users[data.holderIp]?.name || '?';
                sendJson(res, {
                    success: false,
                    error: `재배치 권한이 ${hName}님에게 있어요. 가위바위보로 권한을 가져오세요.`,
                    code: 'no_perm',
                }, 403);
                return;
            }
            const names = participantNames();
            if (names.length === 0) {
                sendJson(res, { success: false, error: '"참여"에 투표한 사람이 아직 없어요.' }, 400);
                return;
            }
            data.arrangement       = shuffled(names);
            data.holderIp          = ip;            // 권한 확보(없었다면 획득)
            data.lastReshuffleByIp = ip;
            data.lastReshuffleAt   = Date.now();
            // 내가 권한을 확정했으니, 나를 향하던 도전이 진행 중이면 정리하지 않고 그대로 둔다.
            addMessage(data, `${user.name}님이 좌석을 재배치했어요.`);
            saveSeats(data);
            console.info(`[자리 재배치] ${user.name}  (IP: ${ip})`);
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 가위바위보: 권한 도전 신청 ──────────────────────────
        if (action === 'challengeReshuffle') {
            if (!seatActiveGuard(res, true)) return;
            const data = readSeats();
            const me = ensureUser(data, ip);
            if (!me.name) {
                sendJson(res, { success: false, error: '먼저 닉네임을 설정해주세요.' }, 400);
                return;
            }
            if (!data.holderIp) {
                sendJson(res, { success: false, error: '현재 권한자가 없어요. 바로 재배치할 수 있어요.', code: 'no_holder' }, 400);
                return;
            }
            if (data.holderIp === ip) {
                sendJson(res, { success: false, error: '이미 재배치 권한을 가지고 있어요.' }, 400);
                return;
            }
            if (!data.users[data.holderIp] || !data.users[data.holderIp].name) {
                sendJson(res, { success: false, error: '권한자 정보를 찾을 수 없어요.' }, 400);
                return;
            }
            processChallenge(data);   // 만료된 도전 먼저 정리
            if (data.challenge && ['pending', 'picking'].includes(data.challenge.status)) {
                sendJson(res, { success: false, error: '이미 진행 중인 권한 도전이 있어요.' }, 400);
                return;
            }
            const id = newId(data);
            data.challenge = {
                id,
                challengerIp: ip,
                holderIp:     data.holderIp,
                status:       'pending',
                picks:        {},
                lastDraw:     null,
                winnerIp:     null,
                loserIp:      null,
                createdAt:    Date.now(),
                acceptedAt:   null,
                completedAt:  null,
            };
            saveSeats(data);
            console.info(`[권한 도전] ${me.name} → ${data.users[data.holderIp].name}`);
            sseBroadcast('seats');
            sendJson(res, { success: true, id });
            return;
        }

        // ── 가위바위보: 권한자 수락 ─────────────────────────────
        if (action === 'respondReshuffle') {
            if (!seatActiveGuard(res, false)) return;
            const id = (params.id || '').trim();
            const data = readSeats();
            const ch = data.challenge;
            if (!ch || ch.id !== id) { sendJson(res, { success: false, error: '도전을 찾을 수 없어요.' }, 400); return; }
            if (ch.holderIp !== ip)  { sendJson(res, { success: false, error: '권한자만 수락할 수 있어요.' }, 403); return; }
            if (ch.status !== 'pending') { sendJson(res, { success: false, error: '이미 처리된 도전이에요.' }, 400); return; }
            ch.status     = 'picking';
            ch.acceptedAt = Date.now();
            saveSeats(data);
            console.info(`[권한 도전] ${id}: 수락됨`);
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 가위바위보: 도전 취소 (신청자) ──────────────────────
        if (action === 'cancelReshuffle') {
            if (!seatActiveGuard(res, false)) return;
            const id = (params.id || '').trim();
            const data = readSeats();
            const ch = data.challenge;
            if (!ch || ch.id !== id) { sendJson(res, { success: false, error: '도전을 찾을 수 없어요.' }, 400); return; }
            if (ch.challengerIp !== ip) { sendJson(res, { success: false, error: '신청자만 취소할 수 있어요.' }, 403); return; }
            if (!['pending', 'picking'].includes(ch.status)) {
                sendJson(res, { success: false, error: '이미 끝난 도전이에요.' }, 400); return;
            }
            ch.status = 'cancelled';
            ch.completedAt = Date.now();
            saveSeats(data);
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 가위바위보: 카드 제출 ───────────────────────────────
        if (action === 'pickReshuffle') {
            if (!seatActiveGuard(res, false)) return;
            const id   = (params.id || '').trim();
            const pick = (params.pick || '').trim();
            if (!['rock', 'paper', 'scissors'].includes(pick)) {
                sendJson(res, { success: false, error: '올바른 카드를 선택해주세요.' }, 400);
                return;
            }
            const data = readSeats();
            const ch = data.challenge;
            if (!ch || ch.id !== id) { sendJson(res, { success: false, error: '도전을 찾을 수 없어요.' }, 400); return; }
            if (ch.status !== 'picking') { sendJson(res, { success: false, error: '지금은 낼 수 없어요.' }, 400); return; }
            if (ip !== ch.challengerIp && ip !== ch.holderIp) {
                sendJson(res, { success: false, error: '참가자가 아니에요.' }, 403); return;
            }
            if (!ch.picks) ch.picks = {};
            if (ch.picks[ip]) { sendJson(res, { success: false, error: '이미 카드를 냈어요.' }, 400); return; }
            ch.picks[ip] = pick;
            ch.lastDraw = null;

            if (ch.picks[ch.challengerIp] && ch.picks[ch.holderIp]) {
                const cp = ch.picks[ch.challengerIp];
                const hp = ch.picks[ch.holderIp];
                const r  = rpsResult(cp, hp);   // 1 → 신청자 승, -1 → 권한자 승
                if (r === 0) {
                    ch.lastDraw = { challengerPick: cp, holderPick: hp, at: Date.now() };
                    ch.picks = {};
                } else {
                    const winnerIp = r === 1 ? ch.challengerIp : ch.holderIp;
                    const loserIp  = r === 1 ? ch.holderIp     : ch.challengerIp;
                    ch.winnerIp    = winnerIp;
                    ch.loserIp     = loserIp;
                    ch.status      = 'completed';
                    ch.completedAt = Date.now();
                    ch.finalChallengerPick = cp;
                    ch.finalHolderPick     = hp;
                    grantHolder(data, winnerIp);   // 이긴 사람이 재배치 권한 획득
                    const cName = data.users[ch.challengerIp]?.name || '?';
                    const hName = data.users[ch.holderIp]?.name     || '?';
                    const wName = data.users[winnerIp]?.name         || '?';
                    const lName = data.users[loserIp]?.name          || '?';
                    addMessage(data, `${cName}님${josaWa(cName)} ${hName}님이 재배치 권한을 두고 가위바위보를 하여 ${wName}님${josaIGa(wName)} 이겼어요.`);
                    if (!data.rpsHistory) data.rpsHistory = [];
                    data.rpsHistory.unshift({
                        id:             ++data.lastId,
                        at:             Date.now(),
                        challengerIp:   ch.challengerIp,
                        challengerName: cName,
                        challengerPick: cp,
                        opponentIp:     ch.holderIp,
                        opponentName:   hName,
                        opponentPick:   hp,
                        winnerIp,
                        winnerName:     wName,
                        loserIp,
                        loserName:      lName,
                    });
                    if (data.rpsHistory.length > 50) data.rpsHistory.length = 50;
                }
            }
            saveSeats(data);
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 자리 배정: 초기화 (관리자) ──────────────────────────
        if (action === 'resetSeats') {
            const pw = params.pw || '';
            if (pw !== CONFIG.DELETE_MENU_PW) {
                sendJson(res, { success: false, error: '패스워드가 일치하지 않습니다.' }, 403);
                return;
            }
            const data = readSeats();
            data.arrangement       = [];
            data.holderIp          = null;
            data.lastReshuffleByIp = null;
            data.lastReshuffleAt   = 0;
            data.challenge         = null;
            data.rpsHistory        = [];
            data.messages          = [];
            syncArrangement(data);   // 참여자 명단을 명단 순서대로 채워둠(권한자 없음)
            saveSeats(data);
            console.info('[자리 배정] 초기화 완료');
            sseBroadcast('seats');
            sendJson(res, { success: true });
            return;
        }

        // ── 대나무숲: 글 목록 조회 ──────────────────────────────
        if (action === 'getPosts') {
            const token = (params.token || '').trim();
            const posts = readPosts()
                .slice()
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))   // 최신 글 먼저
                .map(p => postView(p, ip, token));
            sendJson(res, { success: true, posts });
            return;
        }

        // ── 대나무숲: 글 작성 ───────────────────────────────────
        if (action === 'addPost') {
            const text  = (params.text  || '').trim();
            const token = (params.token || '').trim();
            let images = [];
            try { images = sanitizeImageList(JSON.parse(params.images || '[]')); } catch (e) { images = []; }
            if (!text && images.length === 0) {
                sendJson(res, { success: false, error: '내용이나 이미지를 입력해주세요.' }, 400);
                return;
            }
            if (text.length > 1000) {
                sendJson(res, { success: false, error: '내용은 1000자 이내로 작성해주세요.' }, 400);
                return;
            }
            if (!token) {
                sendJson(res, { success: false, error: '작성자 식별 정보가 없어요. 새로고침 후 다시 시도해주세요.' }, 400);
                return;
            }
            const posts = readPosts();
            const now   = Date.now();
            const post  = {
                id:        nextPostId(posts),
                author:    randomBambooName(),
                text,
                images,
                token,
                authorIp:  ip,     // 글쓴이 댓글 매칭용(외부 비노출)
                createdAt: now,
                updatedAt: now,
                edited:    false,
                reactions: {},
                comments:  [],     // 댓글 목록
                nickMap:   {},     // ip→댓글 닉네임(게시글별, 외부 비노출)
            };
            posts.push(post);
            savePosts(posts);
            console.info(`[대나무숲 작성] "${post.author}"  (IP: ${ip})`);
            sseBroadcast('bamboo');
            sendJson(res, { success: true, post: postView(post, ip, token) });
            return;
        }

        // ── 대나무숲: 글 수정 (작성자 본인만, 본문만 수정 — 이미지는 유지) ──
        if (action === 'editPost') {
            const id    = (params.id || '').trim();
            const text  = (params.text || '').trim();
            const token = (params.token || '').trim();
            if (text.length > 1000) {
                sendJson(res, { success: false, error: '내용은 1000자 이내로 작성해주세요.' }, 400);
                return;
            }
            const posts = readPosts();
            const p = posts.find(x => x.id === id);
            if (!p) {
                sendJson(res, { success: false, error: '게시글을 찾을 수 없어요.' }, 404);
                return;
            }
            if (!token || p.token !== token) {
                sendJson(res, { success: false, error: '본인이 쓴 글만 수정할 수 있어요.' }, 403);
                return;
            }
            const hasImages = Array.isArray(p.images) && p.images.length > 0;
            if (!text && !hasImages) {
                sendJson(res, { success: false, error: '내용을 입력해주세요.' }, 400);
                return;
            }
            p.text      = text;
            p.updatedAt = Date.now();
            p.edited    = true;
            savePosts(posts);
            console.info(`[대나무숲 수정] #${id} "${p.author}"  (IP: ${ip})`);
            sseBroadcast('bamboo');
            sendJson(res, { success: true, post: postView(p, ip, token) });
            return;
        }

        // ── 대나무숲: 글 삭제 (작성자 본인만) ───────────────────
        if (action === 'deletePost') {
            const id    = (params.id || '').trim();
            const token = (params.token || '').trim();
            const posts = readPosts();
            const idx = posts.findIndex(x => x.id === id);
            if (idx < 0) {
                sendJson(res, { success: false, error: '게시글을 찾을 수 없어요.' }, 404);
                return;
            }
            if (!token || posts[idx].token !== token) {
                sendJson(res, { success: false, error: '본인이 쓴 글만 삭제할 수 있어요.' }, 403);
                return;
            }
            const removed = posts.splice(idx, 1)[0];
            savePosts(posts);
            deleteImageFiles(removed.images);   // 첨부 이미지 파일 정리
            console.info(`[대나무숲 삭제] #${id} "${removed.author}"  (IP: ${ip})`);
            sseBroadcast('bamboo');
            sendJson(res, { success: true });
            return;
        }

        // ── 대나무숲: 좋아요/싫어요 (IP당 1회, 재클릭 취소·전환) ──
        if (action === 'reactPost') {
            const id       = (params.id || '').trim();
            const reaction = (params.reaction || '').trim();
            if (!['like', 'dislike'].includes(reaction)) {
                sendJson(res, { success: false, error: '올바르지 않은 반응이에요.' }, 400);
                return;
            }
            const posts = readPosts();
            const p = posts.find(x => x.id === id);
            if (!p) {
                sendJson(res, { success: false, error: '게시글을 찾을 수 없어요.' }, 404);
                return;
            }
            if (!p.reactions) p.reactions = {};
            if (p.reactions[ip] === reaction) {
                delete p.reactions[ip];          // 같은 버튼 재클릭 → 취소
            } else {
                p.reactions[ip] = reaction;      // 신규 또는 좋아요↔싫어요 전환
            }
            savePosts(posts);
            sseBroadcast('bamboo');
            sendJson(res, { success: true, post: postView(p, ip, '') });
            return;
        }

        // ── 대나무숲: 댓글 작성 ─────────────────────────────────
        if (action === 'addComment') {
            const id    = (params.id || '').trim();
            const text  = (params.text || '').trim();
            const token = (params.token || '').trim();
            if (!text) {
                sendJson(res, { success: false, error: '댓글 내용을 입력해주세요.' }, 400);
                return;
            }
            if (text.length > 500) {
                sendJson(res, { success: false, error: '댓글은 500자 이내로 작성해주세요.' }, 400);
                return;
            }
            if (!token) {
                sendJson(res, { success: false, error: '작성자 식별 정보가 없어요. 새로고침 후 다시 시도해주세요.' }, 400);
                return;
            }
            const posts = readPosts();
            const p = posts.find(x => x.id === id);
            if (!p) {
                sendJson(res, { success: false, error: '게시글을 찾을 수 없어요.' }, 404);
                return;
            }
            if (!Array.isArray(p.comments)) p.comments = [];
            const { nick, isAuthor } = assignCommentNick(p, ip);   // 같은 글·같은 IP면 같은 닉네임
            const comment = {
                id:        nextCommentId(p),
                nick,
                isAuthor,
                text,
                token,                 // 본인 댓글 삭제 확인용(외부 비노출)
                ip,                    // 닉네임 매핑·글쓴이 확인용(외부 비노출)
                createdAt: Date.now(),
            };
            p.comments.push(comment);
            savePosts(posts);
            console.info(`[대나무숲 댓글] #${id} ← "${nick}"${isAuthor ? '(글쓴이)' : ''}  (IP: ${ip})`);
            sseBroadcast('bamboo');
            sendJson(res, { success: true, post: postView(p, ip, token) });
            return;
        }

        // ── 대나무숲: 댓글 삭제 (작성자 본인만) ──────────────────
        if (action === 'deleteComment') {
            const id        = (params.id || '').trim();
            const commentId = (params.commentId || '').trim();
            const token     = (params.token || '').trim();
            const posts = readPosts();
            const p = posts.find(x => x.id === id);
            if (!p || !Array.isArray(p.comments)) {
                sendJson(res, { success: false, error: '게시글을 찾을 수 없어요.' }, 404);
                return;
            }
            const idx = p.comments.findIndex(c => c.id === commentId);
            if (idx < 0) {
                sendJson(res, { success: false, error: '댓글을 찾을 수 없어요.' }, 404);
                return;
            }
            if (!token || p.comments[idx].token !== token) {
                sendJson(res, { success: false, error: '본인이 쓴 댓글만 삭제할 수 있어요.' }, 403);
                return;
            }
            // nickMap은 지우지 않는다 → 같은 사람이 그 글에 다시 댓글 달면 같은 닉네임 유지.
            p.comments.splice(idx, 1);
            savePosts(posts);
            console.info(`[대나무숲 댓글 삭제] #${id}/${commentId}  (IP: ${ip})`);
            sseBroadcast('bamboo');
            sendJson(res, { success: true, post: postView(p, ip, token) });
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
    // 업로드 이미지는 파일명이 고유·불변이라 길게 캐시(목록 갱신 때마다 재다운로드 방지).
    // 그 외(특히 index.html)는 항상 최신을 받도록 no-cache 유지.
    const headers = pathname.startsWith('/uploads/')
        ? { 'Content-Type': mimeType, 'Cache-Control': 'public, max-age=31536000, immutable' }
        : { 'Content-Type': mimeType, 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' };
    res.writeHead(200, headers);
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
    const ev    = readEvent();
    const seats = readSeats();
    console.log(`  🎉 회식: ${ev.name} · ${ev.date} · ${ev.place}`);
    if (ev.seatsEnabled) {
        const openStr = ev.seatOpenMs ? new Date(ev.seatOpenMs).toLocaleString('ko-KR') : '즉시';
        const holder  = seats.holderIp ? (seats.users[seats.holderIp]?.name || '?') : '(없음)';
        console.log(`  🪑 자리 배정: 활성  (시작: ${openStr} / 참여자: ${participantNames().length}명 / 재배치 권한: ${holder})`);
    } else {
        console.log('  🪑 자리 배정: 비활성 (event.json의 seatsEnabled를 true로 바꾸면 활성화)');
    }
    console.log('  📝 회식 정보는 event.json에서 수정할 수 있어요.\n');
});
