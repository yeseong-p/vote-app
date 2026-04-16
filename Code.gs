// ============================================================
// 🍽️  회식 참석 투표 — Google Apps Script 백엔드
// ============================================================
//
// 배포 방법:
//   1. https://script.google.com → 새 프로젝트
//   2. 이 파일 내용 전체 붙여넣기 후 저장
//   3. SHEET_ID를 구글 시트 ID로 변경
//      (시트 URL: https://docs.google.com/spreadsheets/d/{이 부분}/edit)
//   4. 배포 → 새 배포 → 웹 앱
//      실행 계정: 나 / 액세스: 모든 사용자 → URL 복사
//   5. index.html의 CONFIG.API_URL에 붙여넣기
//
// 시트 구성 (자동 생성):
//   - "참석투표"  : 이름, 투표, 시간
//   - "메뉴목록"  : 메뉴명
//   - "메뉴투표"  : 이름, 메뉴, 투표, 시간
// ============================================================

const SHEET_ID = 'YOUR_GOOGLE_SHEET_ID_HERE';  // ← 반드시 변경

const SH = {
    ATT:       '참석투표',
    MENU_LIST: '메뉴목록',
    MENU_VOTE: '메뉴투표',
};

// ── GET 핸들러 ─────────────────────────────────────────────────
function doGet(e) {
    const p        = e.parameter;
    const action   = p.action || 'get';
    const callback = p.callback;

    let result;
    try {
        switch (action) {
            case 'get':        result = getAttendance();             break;
            case 'vote':       result = setAttendance(p.name, p.vote); break;
            case 'getMenus':   result = getMenus();                  break;
            case 'addMenu':    result = addMenu(p.menu);             break;
            case 'deleteMenu': result = deleteMenu(p.menu);          break;
            case 'menuVote':   result = setMenuVote(p.name, p.menu, p.vote); break;
            default:           result = { success: false, error: '알 수 없는 action입니다.' };
        }
    } catch (err) {
        result = { success: false, error: err.message };
    }

    const json = JSON.stringify(result);
    const body = callback ? `${callback}(${json})` : json;
    const mime = callback ? ContentService.MimeType.JAVASCRIPT : ContentService.MimeType.JSON;
    return ContentService.createTextOutput(body).setMimeType(mime);
}

// ══════════════════════════════════════════════════════════════
// 참석 여부
// ══════════════════════════════════════════════════════════════
function getAttendance() {
    const sheet = getOrCreate(SH.ATT, ['이름', '투표', '시간']);
    const tz    = Session.getScriptTimeZone();
    const rows  = sheet.getDataRange().getValues();
    const votes = [];
    for (let i = 1; i < rows.length; i++) {
        const [name, vote, ts] = rows[i];
        if (!name) continue;
        votes.push({
            name: String(name),
            vote: String(vote),
            time: ts ? Utilities.formatDate(new Date(ts), tz, 'M/d HH:mm') : '',
        });
    }
    return { success: true, votes };
}

function setAttendance(name, vote) {
    if (!name || !vote)                    return { success: false, error: '이름과 투표를 입력해주세요.' };
    name = String(name).trim();
    vote = String(vote).trim();
    if (name.length < 2 || name.length > 20) return { success: false, error: '이름은 2~20자이어야 합니다.' };
    if (!['참여', '불참'].includes(vote))     return { success: false, error: '올바르지 않은 투표값입니다.' };

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
        const sheet = getOrCreate(SH.ATT, ['이름', '투표', '시간']);
        const rows  = sheet.getDataRange().getValues();
        for (let i = 1; i < rows.length; i++) {
            if (String(rows[i][0]).trim() === name) {
                sheet.getRange(i + 1, 2).setValue(vote);
                sheet.getRange(i + 1, 3).setValue(new Date());
                return { success: true, action: 'updated' };
            }
        }
        sheet.appendRow([name, vote, new Date()]);
        return { success: true, action: 'added' };
    } finally { lock.releaseLock(); }
}

// ══════════════════════════════════════════════════════════════
// 메뉴 선정
// ══════════════════════════════════════════════════════════════
function getMenus() {
    const listSheet = getOrCreate(SH.MENU_LIST, ['메뉴명']);
    const voteSheet = getOrCreate(SH.MENU_VOTE, ['이름', '메뉴', '투표', '시간']);

    // 메뉴 목록
    const listRows = listSheet.getDataRange().getValues();
    const items    = [];
    for (let i = 1; i < listRows.length; i++) {
        if (listRows[i][0]) items.push(String(listRows[i][0]));
    }

    // 메뉴 투표
    const voteRows = voteSheet.getDataRange().getValues();
    const votes    = {};
    items.forEach(m => { votes[m] = {}; });
    for (let i = 1; i < voteRows.length; i++) {
        const [name, menu, vote] = voteRows[i];
        if (name && menu && vote && votes[menu] !== undefined) {
            votes[menu][String(name)] = String(vote);
        }
    }

    return { success: true, items, votes };
}

function addMenu(menu) {
    if (!menu || String(menu).trim().length === 0)
        return { success: false, error: '메뉴 이름을 입력해주세요.' };
    menu = String(menu).trim();
    if (menu.length > 30)
        return { success: false, error: '메뉴 이름은 최대 30자입니다.' };

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
        const sheet = getOrCreate(SH.MENU_LIST, ['메뉴명']);
        const rows  = sheet.getDataRange().getValues();
        for (let i = 1; i < rows.length; i++) {
            if (String(rows[i][0]).trim() === menu)
                return { success: false, error: '이미 존재하는 메뉴입니다.' };
        }
        sheet.appendRow([menu]);
        return { success: true, action: 'added' };
    } finally { lock.releaseLock(); }
}

function deleteMenu(menu) {
    if (!menu) return { success: false, error: '메뉴를 지정해주세요.' };
    menu = String(menu).trim();

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
        // 메뉴 목록에서 삭제
        const listSheet = getOrCreate(SH.MENU_LIST, ['메뉴명']);
        const listRows  = listSheet.getDataRange().getValues();
        for (let i = listRows.length - 1; i >= 1; i--) {
            if (String(listRows[i][0]).trim() === menu)
                listSheet.deleteRow(i + 1);
        }
        // 메뉴 투표에서 삭제
        const voteSheet = getOrCreate(SH.MENU_VOTE, ['이름', '메뉴', '투표', '시간']);
        const voteRows  = voteSheet.getDataRange().getValues();
        for (let i = voteRows.length - 1; i >= 1; i--) {
            if (String(voteRows[i][1]).trim() === menu)
                voteSheet.deleteRow(i + 1);
        }
        return { success: true };
    } finally { lock.releaseLock(); }
}

function setMenuVote(name, menu, vote) {
    if (!name || !menu || !vote)              return { success: false, error: '필수 파라미터가 없습니다.' };
    name = String(name).trim();
    menu = String(menu).trim();
    vote = String(vote).trim();
    if (name.length < 2 || name.length > 20) return { success: false, error: '올바르지 않은 이름입니다.' };
    if (!['호', '불호'].includes(vote))        return { success: false, error: '올바르지 않은 투표값입니다.' };

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
        const sheet = getOrCreate(SH.MENU_VOTE, ['이름', '메뉴', '투표', '시간']);
        const rows  = sheet.getDataRange().getValues();
        for (let i = 1; i < rows.length; i++) {
            if (String(rows[i][0]).trim() === name && String(rows[i][1]).trim() === menu) {
                sheet.getRange(i + 1, 3).setValue(vote);
                sheet.getRange(i + 1, 4).setValue(new Date());
                return { success: true, action: 'updated' };
            }
        }
        sheet.appendRow([name, menu, vote, new Date()]);
        return { success: true, action: 'added' };
    } finally { lock.releaseLock(); }
}

// ── 시트 가져오기 / 없으면 생성 ─────────────────────────────────
function getOrCreate(sheetName, headers) {
    const ss    = SpreadsheetApp.openById(SHEET_ID);
    let   sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
        sheet = ss.insertSheet(sheetName);
        const hdr = sheet.getRange(1, 1, 1, headers.length);
        hdr.setValues([headers]);
        hdr.setFontWeight('bold');
        headers.forEach((_, i) => sheet.setColumnWidth(i + 1, 120));
    }
    return sheet;
}
