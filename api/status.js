import { get } from '@vercel/blob';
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
function deliveryDateOf(r, today) {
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
  const t = new Date(today + 'T00:00:00Z');
  if (y === null) {   // 연도가 없으면 오늘에서 가장 가까운 해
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
const REGION_RE = /(서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)[가-힣]*\s+([가-힣]{1,5}(?:시|군|구))(?:\s+([가-힣]{1,5}구))?/;
function regionOf(r) {
  const m = String(r?.recipient || '').match(REGION_RE);
  if (!m) return '';
  return [m[1], m[2], m[3]].filter(Boolean).join(' ');
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=60, stale-while-revalidate=120');
  // 17.flower-status(별도 사이트)가 읽습니다. 민감정보가 없는 칸만 나가므로 열어 둡니다.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ success: false });
  try {
    const rows = await readRows();
    const today = kstToday();
    const from = shiftDays(today, -60);
    const list = [];
    for (const r of rows) {
      const date = String(r?.date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
      const dd = deliveryDateOf(r, today);
      if (date < from && !(dd && dd >= shiftDays(today, -14))) continue;
      list.push({
        date,
        doc: String(r?.docNo || '').trim().slice(0, 40),
        item: String(r?.item || '').trim().slice(0, 30),
        delivery: dd,
        region: regionOf(r),
        status: STATUS_LABEL[r?.status] || '확인중'
      });
    }
    list.sort((a, b) => (b.delivery || b.date).localeCompare(a.delivery || a.date));
    return res.status(200).json({ success: true, asOf: today, rows: list.slice(0, 300) });
  } catch (e) {
    return res.status(200).json({ success: false, rows: [], message: '목록을 불러오지 못했습니다.' });
  }
}
