// 2026-12-11 선생님 요청: 묶음 결제에 등록 안 된 상품(넘버스 클래스)이 섞여도 MOREH 같은 정규 수강권은 만든다
import { it, expect, beforeEach } from 'vitest';
import { openDb } from '../src/db.js';
import { seedIfEmpty } from '../src/domain/seed.js';
import { createStaff } from '../src/auth/sessions.js';
import { createApp } from '../src/app.js';
import { attend } from '../src/domain/attendance.js';
const ORIGIN = 'https://studio.test';
let db: any, app: any, o: string, d: string;
const req = (path: string, init: any = {}, cookie?: string) => app.request('/api' + path, { ...init, headers: { 'content-type': 'application/json', origin: ORIGIN, ...(cookie ? { cookie } : {}) }, body: init.body ? JSON.stringify(init.body) : undefined });
const login = async (id: string) => { const r = await req('/auth/login', { method: 'POST', body: { loginId: id, password: 'pw-12345678' } }); return (r.headers.get('set-cookie') ?? '').split(';')[0]; };
const post = async (path: string, body?: unknown, c = o) => req(path, { method: 'POST', body }, c);
beforeEach(async () => {
  db = openDb(':memory:'); seedIfEmpty(db);
  await createStaff(db, { loginId: 'owner', name: '원장', role: 'OWNER', password: 'pw-12345678' });
  await createStaff(db, { loginId: 'desk', name: '인포', role: 'DESK', password: 'pw-12345678' });
  app = createApp({ db, secureCookies: false, allowedOrigin: ORIGIN, now: () => new Date('2026-11-17T10:30:00Z') });
  o = await login('owner'); d = await login('desk');
});
const member = async (name = '가', phone = '01012340000') => (await (await post('/members', { name, phone })).json()).id as string;


it('a combo with an unregistered part still makes passes for the parts it knows', async () => {
  const cid = (db.prepare("select id from courses where note is null and weekday=4 limit 1").get() as { id: string }).id;
  db.prepare("insert into products(id,name,course_id,pass_kind,count,period_days,price,drop_in) values('p_tk','(1 TICKET) TESTER',?,'COUNT',1,7,35000,1)").run(cid);
  db.prepare("insert into products(id,name,course_id,pass_kind,count,period_days,price,drop_in) values('p_tk2','(1 TICKET) TESTER SPECIAL',?,'COUNT',1,7,40000,1)").run(cid);
  db.prepare("insert into products(id,name,course_id,pass_kind,count,period_days,price,drop_in) values('p_reg','MOREHX',?,'COUNT',4,27,130000,0)").run(cid);
  const ins = (db.prepare('select instructor_id from courses where id=?').get(cid) as { instructor_id: string }).instructor_id;
  const m = await member();
  // 12/11 유민진 결제와 같은 모양: 원데이 + 모르는 상품 + 정규 + 원데이
  const name = '(1 TICKET) TESTER + (1개월) 넘버스 클래스 + MOREHX + (1 TICKET) TESTER SPECIAL';
  await post('/payments/import', { rows: [{ source: 'KIOSK', externalId: 'n1', paidAt: '2026-12-11T10:20:37Z', amount: 525000, productName: name }] });
  const pay = (db.prepare("select id from payments where external_id='n1'").get() as { id: string }).id;
  // 예전 코드로 이미 연결돼 수강권이 없는 결제: 같은 회원으로 '다시 연결' 하면 생긴다
  db.prepare('update payments set member_id=? where id=?').run(m, pay);
  await post(`/payments/${pay}/assign`, { memberId: m });
  expect(db.prepare('select product_id, price from passes where payment_id=?').all(pay)).toEqual([{ product_id: 'p_reg', price: 130000 }]);
  expect((db.prepare('select pass_id from payments where id=?').get(pay) as { pass_id: string | null }).pass_id).not.toBeNull();
  // 원데이 조각 둘은 그대로 원데이로 정산되고, 넘버스 몫(320,000)은 어느 강사에게도 안 간다
  const line = (await (await req('/settlement?month=2026-12', {}, o)).json()).find((l: any) => l.instructorId === ins);
  const drops = line.courses.flatMap((c: any) => c.days).flatMap((d: any) => d.people).filter((x: any) => x.kind === 'DROP_IN').map((x: any) => x.value).sort();
  expect(drops).toEqual([35000, 40000]);
});

it('a combo of only unregistered parts stays without a pass', async () => {
  const m = await member();
  await post('/payments/import', { rows: [{ source: 'KIOSK', externalId: 'n2', paidAt: '2026-12-11T12:46:35Z', amount: 340000, productName: '넘버스 참가비 + (1개월) 넘버스 클래스' }] });
  const pay = (db.prepare("select id from payments where external_id='n2'").get() as { id: string }).id;
  await post(`/payments/${pay}/assign`, { memberId: m });
  expect(db.prepare('select count(*) n from passes where payment_id=?').get(pay)).toEqual({ n: 0 });
});
