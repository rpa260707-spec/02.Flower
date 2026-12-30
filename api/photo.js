import { put, get, list, del } from '@vercel/blob';
/* 배송 사진 — 2026-12-28
   리본에 고인 · 신랑신부 이름이 찍혀 있어 개인정보입니다.
   올리기 · 보기 모두 관리자(전략구매팀) 이름일 때만. CORS 열지 않음.
   저장 위치: Blob photos/<시각>-<난수>.jpg (private). 건과의 연결은 deliveries.json 의 r.photos 배열. */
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

const ADMIN_USER_NAMES = ['전략구매팀', '관리자'];
const MAX_BYTES = 3 * 1024 * 1024;
const PATH_RE = /^photos\/[0-9]{13}-[a-z0-9]{6}\.jpg$/;

const isAdmin = (n) => ADMIN_USER_NAMES.includes(String(n || '').trim());

export const config = { api: { bodyParser: { sizeLimit: '4mb' } } };

/* 원본 정리 (12-30 사용자: 「1주 지나면 원본 삭제, 썸네일만 남기고」)
   파일 이름 앞 13자리 = 올린 시각(ms). 7일 넘은 원본 중 **썸네일(.t.jpg)이 있는 것만** 지웁니다.
   썸네일이 없는 옛 사진(12-30 이전)은 지우면 아무것도 안 남으니 그대로 둡니다.
   r.photos 의 경로는 그대로 — 원본이 없으면 보기 쪽이 썸네일로 대신 보여 줍니다.
   매일 03:00(KST) Vercel Cron(vercel.json) + 사진을 올릴 때마다 한 번씩. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
async function cleanupOriginals() {
  const all = [];
  let cursor;
  do {
    const r = await list({ prefix: 'photos/', cursor, limit: 1000, ...BLOB_OPT });
    all.push(...r.blobs);
    cursor = r.hasMore ? r.cursor : undefined;
  } while (cursor);
  const thumbs = new Set(all.filter((b) => b.pathname.endsWith('.t.jpg')).map((b) => b.pathname));
  const old = all.filter((b) => {
    const m = /^photos\/([0-9]{13})-[a-z0-9]{6}\.jpg$/.exec(b.pathname);
    return m && Date.now() - Number(m[1]) > KEEP_MS && thumbs.has(b.pathname.replace(/\.jpg$/, '.t.jpg'));
  });
  if (old.length) await del(old.map((b) => b.url), BLOB_OPT);
  return old.length;
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET' && String(req.query.cleanup || '') === '1') {
    // Vercel Cron 만 — CRON_SECRET 이 있으면 Bearer 확인, 없으면 cron 의 User-Agent 확인
    const secret = process.env.CRON_SECRET;
    const okCall = secret ? req.headers.authorization === 'Bearer ' + secret : /vercel-cron/i.test(String(req.headers['user-agent'] || ''));
    if (!okCall) return res.status(403).json({ ok: false });
    try { return res.status(200).json({ ok: true, deleted: await cleanupOriginals() }); }
    catch (e) { return res.status(500).json({ ok: false, message: String(e && e.message || e) }); }
  }

  if (req.method === 'GET') {
    const path = String(req.query.path || '');
    if (!isAdmin(req.query.user)) return res.status(403).json({ ok: false, message: '관리자만 볼 수 있습니다.' });
    if (!PATH_RE.test(path)) return res.status(400).json({ ok: false, message: '잘못된 경로' });
    try {
      // 1주 지나 원본이 지워졌으면 썸네일로
      let blob = null;
      try { blob = await get(path, { access: 'private', ...BLOB_OPT }); } catch (e) { blob = null; }
      if (!blob || !blob.stream) blob = await get(path.replace(/\.jpg$/, '.t.jpg'), { access: 'private', ...BLOB_OPT });
      if (!blob || !blob.stream) return res.status(404).json({ ok: false, message: '사진 없음' });
      const buf = Buffer.from(await new Response(blob.stream).arrayBuffer());
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.status(200).send(buf);
    } catch (e) {
      return res.status(500).json({ ok: false, message: String(e && e.message || e) });
    }
  }

  if (req.method === 'POST') {
    const body = req.body || {};
    if (!isAdmin(body.user)) return res.status(403).json({ ok: false, message: '사진은 관리자(전략구매팀) 계정에서만 올릴 수 있습니다.' });
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data || ''));
    if (!m) return res.status(400).json({ ok: false, message: 'JPEG 이미지가 아닙니다.' });
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > MAX_BYTES) return res.status(413).json({ ok: false, message: '사진이 너무 큽니다(3MB).' });
    const path = 'photos/' + Date.now() + '-' + Math.random().toString(36).slice(2, 8).padEnd(6, '0') + '.jpg';
    try {
      await put(path, buf, { access: 'private', contentType: 'image/jpeg', addRandomSuffix: false, ...BLOB_OPT });
      // 썸네일(12-30) — 수요부서 확인 화면(api/status ?photo=)이 원본 대신 이걸 내려보냅니다. 실패해도 원본은 살림
      const t = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.thumb || ''));
      if (t) {
        const tb = Buffer.from(t[1], 'base64');
        if (tb.length <= 200 * 1024) {
          try { await put(path.replace(/\.jpg$/, '.t.jpg'), tb, { access: 'private', contentType: 'image/jpeg', addRandomSuffix: false, ...BLOB_OPT }); } catch (e) {}
        }
      }
      try { await cleanupOriginals(); } catch (e) {}   // cron 이 안 돌아도 올릴 때마다 정리
      return res.status(200).json({ ok: true, path });
    } catch (e) {
      return res.status(500).json({ ok: false, message: String(e && e.message || e) });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ ok: false });
}
