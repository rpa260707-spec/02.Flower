import { get } from '@vercel/blob';
import { createHash } from 'crypto';
/* Vercel Blob 자격 찾기
   Storage 를 연결할 때 접두사가 붙으면(`housing_STORE_ID`, `procurement_STORE_ID` …)
   기본 이름(BLOB_READ_WRITE_TOKEN)이 없어서 SDK 가 엉뚱한 자격으로 붙고 403 이 납니다.
   그래서 기본 이름 → 접두사가 뭐든 끝이 맞는 이름 순으로 찾아 명시적으로 넘깁니다. */
const BLOB_OPT = (() => {
  const pick = (suffix) => {
    if (process.env['BLOB' + suffix]) return process.env['BLOB' + suffix];
    const key = Object.keys(process.env).find((n) => n.endsWith(suffix) && process.env[n]);
    return key ? process.env[key] : undefined;
  };
  const token = pick('_READ_WRITE_TOKEN');
  const storeId = pick('_STORE_ID');
  const o = {};
  if (token) o.token = token;
  else if (storeId) o.storeId = storeId;
  return o;
})();


// 수요부서 · 화환업체용 「신청 확인」 목록 API (12-28)
//
// /api/deliveries 는 고인 성함·상주 연락처·빈소 같은 개인정보를 그대로 담고 있어
// 외부(포털)에 열어 주면 안 됩니다. 이 엔드포인트는 건수와 금액만 계산해서 내보내며
// 개인정보 항목은 한 건도 포함하지 않습니다.

const FILE_NAME = 'deliveries.json';

// 상태 코드가 화면 라벨과 다르게 매핑되어 있습니다. (index.html STATUS_OPTIONS 기준)
const STATUS_LABEL = {
  pending: '배송준비',
  processing: '배송중',
  completed: '배송요청',
  issue: '확인필요',
  cancelled: '배송완료'
};

function setHeaders(res) {
  // 숫자만 나가므로 어디서든 읽을 수 있게 열어 둡니다.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  // 5분 캐시 — 포털 방문자가 많아도 Blob 을 자주 읽지 않습니다.
  res.setHeader('Cache-Control', 's-maxage=300, stale-while-revalidate=600');
}

async function streamToText(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let result = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    result += decoder.decode(value, { stream: true });
  }

  result += decoder.decode();
  return result;
}

async function readRows() {
  try {
    const blob = await get(FILE_NAME, { access: 'private', ...BLOB_OPT });
    if (!blob || !blob.stream) return [];

    const text = await streamToText(blob.stream);
    if (!text) return [];

    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
    return Array.isArray(parsed?.data) ? parsed.data : [];
  } catch (error) {
    const status = error?.status || error?.statusCode || error?.cause?.status;
    const message = String(error?.message || '').toLowerCase();

    if (status === 404 || message.includes('404') || message.includes('not found')) {
      return [];
    }

    throw error;
  }
}

// 배송일 — index.html parseDeliverySchedule 과 같은 규칙(날짜만). 배송일 칸이 있으면 그것, 없으면 글에서 찾음.
// 글(수신자 · 장소 · 메모)은 여기서 날짜만 읽고 밖으로 내보내지 않습니다.
function deliveryDateOf(r, base) {
  const p = (n) => String(n).padStart(2, '0');
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(r?.deliveryDate || ''))) return String(r.deliveryDate);
  const text = [r?.recipient, r?.memo, r?.message, r?.notice].filter(Boolean).join('\n');
  if (!text.trim()) return '';
  let y = null, mo = null, d = null, m;
  if ((m = text.match(/(20\d{2})\s*[.\-\/년]\s*(\d{1,2})\s*[.\-\/월]\s*(\d{1,2})/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = text.match(/(?:^|[^\d])(\d{2})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})(?!\d)/))) { y = 2000 + +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = text.match(/(\d{1,2})\s*월\s*(\d{1,2})\s*일/))) { mo = +m[1]; d = +m[2]; }
  else if ((m = text.match(/(?:^|[^\d:])(\d{1,2})\s*[.\-\/]\s*(\d{1,2})(?!\d)(?!\s*[.\-\/]\s*\d)/))) { mo = +m[1]; d = +m[2]; }
  if (!mo || !d || mo < 1 || mo > 12 || d < 1 || d > 31) return '';
  const t = new Date(base + 'T00:00:00Z');
  if (y === null) {   // 연도가 없으면 신청일 기준 — 신청일보다 반년 넘게 앞이면 다음 해 (오늘 기준이면 6월 건이 내년 6월로 읽힘)
    y = t.getUTCFullYear();
    if ((Date.UTC(y, mo - 1, d) - t.getTime()) / 864e5 < -180) y += 1;
  }
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${p(mo)}-${p(d)}`;
}

function kstToday() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${kst.getUTCFullYear()}-${p(kst.getUTCMonth() + 1)}-${p(kst.getUTCDate())}`;
}

function shiftDays(ymd, days) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/* 내보내는 칸 — 신청일 · 문서번호 · 품목 · 배송일 · 지역(시 · 구까지) · 상태.
   수신자 · 연락처 · 상세주소 · 고인 · 발송사유 · 문구 · 거래처 · 담당자 · 단가는 내보내지 않습니다.
   글(수신자 · 메모)은 서버 안에서 날짜 · 지역만 읽고 버립니다. */
const REGION_RE = /(충청북|충청남|전라북|전라남|경상북|경상남|서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)[가-힣]*\s+([가-힣]{1,5}(?:시|군|구))(?![가-힣])(?:\s+([가-힣]{1,5}구)(?![가-힣]))?/;   // 뒤에 글자가 붙으면 제외 — 「대기환경연구원」의 「…연구」를 구로 읽던 것
function regionOf(r) {
  const m = String(r?.recipient || '').match(REGION_RE);
  if (!m) return '';
  const sido = m[1].length === 3 ? m[1][0] + m[1][2] : m[1];   // 충청북(도) → 충북
  return [sido, m[2], m[3]].filter(Boolean).join(' ');
}

/* 신청 1건 열쇠 — 날짜 · 품목 · 수신자및장소 글을 SHA-256 → 앞 12자리.
   index.html flowerKey() 와 같은 식. 수신자 글을 모르면 열쇠를 만들 수 없어 남의 건을 못 봅니다.
   그 건의 날짜 · 품목 · 수신자 글을 고치면 열쇠가 바뀌어 옛 단추로는 안 보입니다(안내문 다시 보내기). */
// 신청부서 — 신청자 칸(예: 홍길동 · 섬유소재평가팀)에서 부서 이름만. 사람 이름은 내보내지 않습니다.
function deptOf(r) {
  const m = String(r?.manager || '').match(/[가-힣A-Za-z0-9]{2,20}(?:팀|센터|본부|TF|실)(?![가-힣])/);
  return m ? m[0] : '';
}

// (주)비에스 건 — 양식이 BS 이거나 품목이 BS_ 로 시작
function isBsRow(r) { return r?.formType === 'bs' || /^BS[_ ]/i.test(String(r?.item || '')); }

function keyOf(r) {
  const s = [String(r?.date || '').slice(0, 10), String(r?.item || '').trim(), String(r?.recipient || '').trim()].join('|');
  return createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 12);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  // 17.flower-status(별도 사이트)가 읽습니다. 민감정보가 없는 칸만 나가므로 열어 둡니다.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'x-status-key');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ success: false });
  // 목록 — 비밀번호(머리글 x-status-key)로 보는 범위가 정해집니다. Vercel 환경변수:
  //   STATUS_LIST_KEY  = 전략구매팀(17) — 전체
  //   STATUS_KEY_FLOWER = 꽃과향기 — BS 건 빼고
  //   STATUS_KEY_BS     = (주)비에스 — BS 건만
  // 환경변수가 없는 범위는 열리지 않습니다.
  if (String((req.query && req.query.all) || '') === '1') {
    const got = String(req.headers['x-status-key'] || '');
    const SC = [['all', process.env.STATUS_LIST_KEY], ['flower', process.env.STATUS_KEY_FLOWER], ['bs', process.env.STATUS_KEY_BS]];
    const hit = got ? SC.find(([, v]) => v && v === got) : null;
    const scope = hit ? hit[0] : '';
    if (!scope) {
      return res.status(401).json({ success: false, rows: [], message: SC.some(([, v]) => v) ? '비밀번호가 맞지 않습니다.' : '목록 비밀번호(STATUS_LIST_KEY 등)가 설정되지 않았습니다.' });
    }
    res.setHeader('Cache-Control', 'no-store');
    try {
      const rows = await readRows();
      const today = kstToday();
      const from = shiftDays(today, -60);
      const list = [];
      for (const r of rows) {
        const date = String(r?.date || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
        const dd = deliveryDateOf(r, date) || (isBsRow(r) ? date : '');   // BS 근조는 배송일이 안 적혀도 신청 당일 즉시
        if (date < from && !(dd && dd >= shiftDays(today, -14))) continue;
        const isBs = isBsRow(r);
        if ((scope === 'flower' && isBs) || (scope === 'bs' && !isBs)) continue;
        list.push({ date, doc: String(r?.docNo || '').trim().slice(0, 40), item: String(r?.item || '').trim().slice(0, 30),
          delivery: dd, region: regionOf(r), dept: deptOf(r), status: STATUS_LABEL[r?.status] || '확인중' });
      }
      list.sort((a, b) => (b.delivery || b.date).localeCompare(a.delivery || a.date));
      return res.status(200).json({ success: true, asOf: today, scope, rows: list.slice(0, 300) });
    } catch (e) {
      return res.status(200).json({ success: false, rows: [], message: '목록을 불러오지 못했습니다.' });
    }
  }
  // 열쇠(k)가 맞는 1건만 돌려줍니다. 열쇠가 없으면 아무것도 안 나갑니다 — 목록은 공개하지 않습니다.
  const k = String((req.query && req.query.k) || '').toLowerCase();
  if (!/^[0-9a-f]{12}$/.test(k)) return res.status(200).json({ success: true, rows: [] });
  // 배송 사진 (12-30) — ?k=…&photo=0. 열쇠가 맞고 「배송완료」인 건의 사진만.
  // 리본에 이름이 찍혀 있어 열쇠(수신자 글을 알아야 만들 수 있음) 없이는 안 나갑니다. 공용 캐시에 남기지 않습니다.
  const pq = (req.query && req.query.photo);
  if (pq !== undefined) {
    const i = Number(pq);
    try {
      const rows = await readRows();
      const r = rows.find((x) => /^\d{4}-\d{2}-\d{2}/.test(String(x?.date || '')) && x?.status === 'cancelled' && keyOf(x) === k);
      const path = r && Array.isArray(r.photos) && Number.isInteger(i) ? String(r.photos[i] || '') : '';
      if (!/^photos\/[0-9]{13}-[a-z0-9]{6}\.jpg$/.test(path)) return res.status(404).json({ success: false });
      // 기본은 썸네일(.t.jpg, 약 10~20KB). &full=1 일 때만 원본. 썸네일이 없는 옛 사진은 원본으로
      let blob = null;
      if (String(req.query.full || '') !== '1') {
        try { blob = await get(path.replace(/\.jpg$/, '.t.jpg'), { access: 'private', ...BLOB_OPT }); } catch (e) { blob = null; }
      }
      if (!blob || !blob.stream) { try { blob = await get(path, { access: 'private', ...BLOB_OPT }); } catch (e) { blob = null; } }
      // 원본은 1주 뒤 지워짐(api/photo.js) → full=1 이어도 썸네일로
      if (!blob || !blob.stream) blob = await get(path.replace(/\.jpg$/, '.t.jpg'), { access: 'private', ...BLOB_OPT });
      if (!blob || !blob.stream) return res.status(404).json({ success: false });
      const buf = Buffer.from(await new Response(blob.stream).arrayBuffer());
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).send(buf);
    } catch (e) {
      return res.status(404).json({ success: false });
    }
  }
  try {
    const rows = await readRows();
    const today = kstToday();
    const list = [];
    for (const r of rows) {
      const date = String(r?.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || keyOf(r) !== k) continue;
      list.push({
        date,
        doc: String(r?.docNo || '').trim().slice(0, 40),
        item: String(r?.item || '').trim().slice(0, 30),
        delivery: deliveryDateOf(r, date) || (isBsRow(r) ? date : ''),
        region: regionOf(r),
        dept: deptOf(r),
        status: STATUS_LABEL[r?.status] || '확인중',
        photos: r?.status === 'cancelled' && Array.isArray(r.photos) ? r.photos.length : 0   // 배송완료일 때만 사진 장수
      });
    }
    return res.status(200).json({ success: true, asOf: today, rows: list.slice(0, 3) });
  } catch (e) {
    return res.status(200).json({ success: false, rows: [], message: '목록을 불러오지 못했습니다.' });
  }
}
