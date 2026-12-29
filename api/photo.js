import { put, get } from '@vercel/blob';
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

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'GET') {
    const path = String(req.query.path || '');
    if (!isAdmin(req.query.user)) return res.status(403).json({ ok: false, message: '관리자만 볼 수 있습니다.' });
    if (!PATH_RE.test(path)) return res.status(400).json({ ok: false, message: '잘못된 경로' });
    try {
      const blob = await get(path, { access: 'private', ...BLOB_OPT });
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
      return res.status(200).json({ ok: true, path });
    } catch (e) {
      return res.status(500).json({ ok: false, message: String(e && e.message || e) });
    }
  }

  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ ok: false });
}
